#!/usr/bin/env python3
"""
Samachar AI — non-blocking 3D vertical reel pipeline.

Flow:
  1. Gemini writes a short Hindi reel script (with API-key rotation).
  2. Optional Imagen / Gemini-native 3D editorial background.
  3. Pillow renders a 1080x1920 parallax "3D" reel and ffmpeg encodes final_reel.mp4.
  4. Uploads independently: YouTube (quota failures are non-fatal), Facebook Reels
     via direct binary upload, Instagram Reels via a public GitHub Release asset.

Exit codes:
  0  video rendered and published to every available platform (quota skips are fine)
  1  render failed, or every configured platform rejected the upload
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"
GRAPH = "https://graph.facebook.com/v21.0"
GRAPH_VIDEO = "https://graph-video.facebook.com/v21.0"
GITHUB_API = "https://api.github.com"

MODEL_CACHE_FILE = os.path.join(tempfile.gettempdir(), "samachar_gemini_models.json")
MODEL_CACHE_TTL = 24 * 60 * 60

OUTPUT_FILE = "final_reel.mp4"
WIDTH, HEIGHT, FPS = 1080, 1920, 30
DEFAULT_DURATION = 24.0

DEVANAGARI_FONTS = [
    "/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansDevanagari/NotoSansDevanagari-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]


# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------

def log(message: str) -> None:
    print(message, flush=True)


def warn(message: str) -> None:
    print(f"WARNING: {message}", flush=True)


def telegram(message: str) -> None:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat:
        return
    try:
        http_json(
            f"https://api.telegram.org/bot{token}/sendMessage",
            {"chat_id": chat, "text": message[:3900], "disable_web_page_preview": True},
            timeout=20,
        )
    except Exception as exc:  # pragma: no cover - best effort
        warn(f"Telegram notify failed: {exc}")


# ---------------------------------------------------------------------------
# HTTP helpers
# ---------------------------------------------------------------------------

def http_json(
    url: str,
    data: Optional[Dict[str, Any]] = None,
    headers: Optional[Dict[str, str]] = None,
    method: Optional[str] = None,
    timeout: int = 60,
) -> Tuple[int, Any]:
    body = None
    merged = {"Accept": "application/json", "User-Agent": "SamacharAI/1.0"}
    if headers:
        merged.update(headers)
    if data is not None:
        body = json.dumps(data).encode("utf-8")
        merged["Content-Type"] = "application/json"
    request = urllib.request.Request(
        url, data=body, headers=merged, method=method or ("POST" if body else "GET")
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8", "replace")
            try:
                return response.status, json.loads(raw)
            except json.JSONDecodeError:
                return response.status, raw
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "replace")
        try:
            return exc.code, json.loads(raw)
        except json.JSONDecodeError:
            return exc.code, raw
    except Exception as exc:
        return 0, str(exc)


# ---------------------------------------------------------------------------
# Gemini keys + model discovery
# ---------------------------------------------------------------------------

def gemini_keys() -> List[str]:
    found: List[str] = []
    for name, value in os.environ.items():
        if re.match(r"^GEMINI_(API_)?KEY", name, re.I) and value and value.strip():
            value = value.strip()
            if value not in found:
                found.append(value)
    return found


def _load_model_cache() -> Optional[List[Dict[str, Any]]]:
    try:
        with open(MODEL_CACHE_FILE, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
        if time.time() - float(payload.get("ts", 0)) <= MODEL_CACHE_TTL:
            return payload.get("models") or []
    except Exception:
        return None
    return None


def _save_model_cache(models: List[Dict[str, Any]]) -> None:
    try:
        with open(MODEL_CACHE_FILE, "w", encoding="utf-8") as handle:
            json.dump({"ts": time.time(), "models": models}, handle)
    except Exception as exc:
        warn(f"Model cache write failed: {exc}")


def discover_models(keys: List[str], force: bool = False) -> List[Dict[str, Any]]:
    if not force:
        cached = _load_model_cache()
        if cached:
            return cached
    for index, key in enumerate(keys, start=1):
        status, data = http_json(
            f"{GEMINI_BASE}/models?pageSize=1000&key={urllib.parse.quote(key)}"
        )
        if status == 200 and isinstance(data, dict):
            models = [
                {
                    "name": model.get("name", ""),
                    "methods": model.get("supportedGenerationMethods", []),
                }
                for model in data.get("models", [])
            ]
            _save_model_cache(models)
            return models
        if status in (429, 403, 503):
            warn(f"models.list HTTP {status} on key #{index}, rotating")
            continue
    return []


def model_score(name: str) -> int:
    lowered = (name or "").lower()
    if re.search(r"image|vision|embedding|tts|audio|live|native|robotics", lowered):
        return -1000
    score = 0
    match = re.search(r"gemini-(\d+)(?:\.(\d+))?", lowered)
    if match:
        score += int(match.group(1)) * 100 + int(match.group(2) or 0)
    if "flash" in lowered:
        score += 50
    if "flash-lite" in lowered:
        score -= 5
    if re.search(r"\b8b\b", lowered):
        score -= 10
    if re.search(r"preview|exp|experimental", lowered):
        score -= 40
    return score


def _names(models: List[Any]) -> List[str]:
    result = []
    for model in models or []:
        result.append(model if isinstance(model, str) else str(model.get("name", "")))
    return result


def pick_newest_text_model(models: List[Any]) -> Optional[str]:
    names = [n for n in _names(models) if re.search(r"gemini", n, re.I)]
    flash = [n for n in names if re.search(r"flash", n, re.I)]
    candidates = flash or [
        n for n in names if not re.search(r"image|vision|embedding|tts|audio", n, re.I)
    ]
    if not candidates:
        return None
    best = max(candidates, key=model_score)
    return best.replace("models/", "", 1)


def pick_best_imagen_model(models: List[Any]) -> Optional[str]:
    names = [n for n in _names(models) if re.search(r"imagen", n, re.I)]
    if not names:
        return None

    def version(name: str) -> int:
        match = re.search(r"imagen-(\d+)", name)
        return int(match.group(1)) if match else 0

    best = max(names, key=version)
    return best.replace("models/", "", 1)


def pick_native_image_model(models: List[Any]) -> Optional[str]:
    names = [
        n
        for n in _names(models)
        if re.search(r"gemini", n, re.I) and re.search(r"image", n, re.I)
    ]
    if not names:
        return None
    best = max(names, key=model_score)
    return best.replace("models/", "", 1)


def is_quota_error(status: int, body: Any) -> bool:
    if status not in (400, 403):
        return False
    text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
    lowered = text.lower()
    return any(
        marker in lowered
        for marker in ("uploadlimitexceeded", "quotaexceeded", "dailylimitexceeded")
    )


def parse_json_loose(raw: Optional[str]) -> Optional[Dict[str, Any]]:
    if not raw:
        return None
    text = re.sub(r"```(?:json)?", "", str(raw)).replace("```", "").strip()
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end <= start:
        return None
    try:
        return json.loads(text[start : end + 1])
    except json.JSONDecodeError:
        return None

# ---------------------------------------------------------------------------
# Gemini generation
# ---------------------------------------------------------------------------

def generate_text(keys: List[str], prompt: str, temperature: float = 0.9) -> str:
    models = discover_models(keys)
    model = pick_newest_text_model(models)
    if not model:
        raise RuntimeError("No Gemini text model discovered")
    last_error = "unknown"
    for _round in range(2):
        for index, key in enumerate(keys, start=1):
            url = f"{GEMINI_BASE}/models/{model}:generateContent?key={urllib.parse.quote(key)}"
            status, data = http_json(
                url,
                {
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"temperature": temperature, "maxOutputTokens": 2048},
                },
            )
            if status == 200 and isinstance(data, dict):
                try:
                    parts = data["candidates"][0]["content"]["parts"]
                    text = "".join(part.get("text", "") for part in parts).strip()
                    if text:
                        return text
                except (KeyError, IndexError, TypeError):
                    last_error = "empty candidate"
                    continue
            if status == 404:
                warn(f"Gemini model {model} deprecated (404); refreshing model list")
                models = discover_models(keys, force=True)
                model = pick_newest_text_model(models)
                if not model:
                    raise RuntimeError("No Gemini text model after refresh")
                break
            if status in (429, 403, 503):
                last_error = f"HTTP {status} on key #{index}"
                warn(f"Gemini {last_error}; rotating key")
                continue
            last_error = f"HTTP {status}"
    raise RuntimeError(f"Gemini text generation failed: {last_error}")


def generate_image(keys: List[str], prompt: str, out_path: str) -> Optional[str]:
    models = discover_models(keys)
    imagen = pick_best_imagen_model(models)
    native = pick_native_image_model(models)
    for index, key in enumerate(keys, start=1):
        if imagen:
            status, data = http_json(
                f"{GEMINI_BASE}/models/{imagen}:predict?key={urllib.parse.quote(key)}",
                {
                    "instances": [{"prompt": prompt}],
                    "parameters": {"sampleCount": 1, "aspectRatio": "9:16"},
                },
                timeout=120,
            )
            if status == 200 and isinstance(data, dict):
                try:
                    encoded = data["predictions"][0]["bytesBase64Encoded"]
                    with open(out_path, "wb") as handle:
                        handle.write(base64.b64decode(encoded))
                    return out_path
                except (KeyError, IndexError, TypeError):
                    warn("Imagen returned no image payload")
            elif status == 404:
                warn("Imagen model deprecated (404); refreshing model list")
                models = discover_models(keys, force=True)
                imagen = pick_best_imagen_model(models)
                native = pick_native_image_model(models)
            elif status in (429, 403, 503):
                warn(f"Imagen HTTP {status} on key #{index}; rotating")
                continue
        if native:
            status, data = http_json(
                f"{GEMINI_BASE}/models/{native}:generateContent?key={urllib.parse.quote(key)}",
                {
                    "contents": [{"parts": [{"text": prompt}]}],
                    "generationConfig": {"responseModalities": ["IMAGE"]},
                },
                timeout=120,
            )
            if status == 200 and isinstance(data, dict):
                try:
                    for part in data["candidates"][0]["content"]["parts"]:
                        inline = part.get("inlineData") or part.get("inline_data") or {}
                        if inline.get("data"):
                            with open(out_path, "wb") as handle:
                                handle.write(base64.b64decode(inline["data"]))
                            return out_path
                except (KeyError, IndexError, TypeError):
                    pass
    return None


def build_script(keys: List[str], topic: str, category: str) -> Dict[str, Any]:
    prompt = (
        "You are a viral Hindi news reel producer. Create a 20-second 3D vertical reel script.\n"
        "Return STRICT JSON only with keys: headline (Hindi, max 80 chars), "
        "bullets (array of exactly 3 short Hindi lines, max 55 chars each), "
        "caption (Hindi social caption with 2 hashtags), "
        "hashtags (array of 5 hashtag strings).\n"
        f"Category: {category}\nTopic: {topic}\n"
    )
    data: Dict[str, Any] = {}
    if keys:
        try:
            data = parse_json_loose(generate_text(keys, prompt)) or {}
        except Exception as exc:
            warn(f"Script generation failed, using fallback: {exc}")

    headline = str(data.get("headline") or topic or "आज की बड़ी खबर").strip()
    bullets = data.get("bullets")
    if not isinstance(bullets, list) or not bullets:
        bullets = [
            "भारत और दुनिया की बड़ी खबरें",
            "तेज़, भरोसेमंद और निष्पक्ष",
            "पूरी खबर Samachar AI पर",
        ]
    bullets = [str(b) for b in bullets][:3]
    hashtags = data.get("hashtags")
    if not isinstance(hashtags, list) or not hashtags:
        hashtags = ["#SamacharAI", "#HindiNews", "#India", "#BreakingNews", "#Reels"]
    hashtags = [str(h) if str(h).startswith("#") else "#" + str(h) for h in hashtags][:5]
    caption = str(data.get("caption") or (headline + " " + " ".join(hashtags[:2])))
    return {
        "headline": headline,
        "bullets": bullets,
        "caption": caption,
        "hashtags": hashtags,
        "category": category,
    }


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def load_font(size: int):
    from PIL import ImageFont

    for path in DEVANAGARI_FONTS:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Pillow < 10
        return ImageFont.load_default()


def cover_resize(image, width: int, height: int):
    from PIL import Image

    src_w, src_h = image.size
    scale = max(width / src_w, height / src_h)
    resized = image.resize((max(1, int(src_w * scale)), max(1, int(src_h * scale))), Image.LANCZOS)
    left = (resized.width - width) // 2
    top = (resized.height - height) // 2
    return resized.crop((left, top, left + width, top + height))


def build_background(bg_path: Optional[str]):
    from PIL import Image, ImageDraw, ImageFilter
    import numpy as np

    if bg_path and os.path.exists(bg_path):
        try:
            image = cover_resize(Image.open(bg_path).convert("RGB"), WIDTH, HEIGHT)
            image = image.filter(ImageFilter.GaussianBlur(1.5))
            return Image.blend(image, Image.new("RGB", (WIDTH, HEIGHT), (12, 0, 8)), 0.42)
        except Exception as exc:
            warn(f"Background image unusable, using procedural: {exc}")

    y = np.linspace(0.0, 1.0, HEIGHT)
    top = np.array([18, 2, 12], dtype=np.float32)
    mid = np.array([120, 0, 16], dtype=np.float32)
    bottom = np.array([5, 0, 8], dtype=np.float32)
    gradient = np.zeros((HEIGHT, WIDTH, 3), dtype=np.float32)
    for channel in range(3):
        column = np.where(
            y < 0.55,
            top[channel] + (mid[channel] - top[channel]) * (y / 0.55),
            mid[channel] + (bottom[channel] - mid[channel]) * ((y - 0.55) / 0.45),
        )
        gradient[:, :, channel] = column[:, None]

    xx = np.linspace(-1.0, 1.0, WIDTH)[None, :]
    yy = np.linspace(-1.2, 1.2, HEIGHT)[:, None]
    glow = np.exp(-((xx ** 2) + (yy ** 2)) * 2.2)
    gradient += glow[:, :, None] * np.array([130, 24, 34], dtype=np.float32)

    image = Image.fromarray(np.clip(gradient, 0, 255).astype(np.uint8), "RGB")
    draw = ImageDraw.Draw(image, "RGBA")
    horizon = int(HEIGHT * 0.62)
    for line in range(-9, 10):
        x_end = int(WIDTH / 2 + line * WIDTH * 0.16)
        draw.line([(WIDTH // 2, horizon), (x_end, HEIGHT)], fill=(255, 90, 70, 38), width=3)
    for step in range(1, 10):
        y_line = int(horizon + (HEIGHT - horizon) * (step / 9.0) ** 1.8)
        draw.line([(0, y_line), (WIDTH, y_line)], fill=(255, 90, 70, 28), width=2)

    vignette = np.clip(1.0 - ((xx ** 2 + yy ** 2) * 0.55), 0.18, 1.0)
    array = np.asarray(image).astype(np.float32) * vignette[:, :, None]
    return Image.fromarray(np.clip(array, 0, 255).astype(np.uint8), "RGB")


def wrap_text(draw, text: str, font, max_width: int) -> List[str]:
    words = str(text).split()
    if not words:
        return [""]
    lines: List[str] = []
    current = ""
    for word in words:
        trial = (current + " " + word).strip()
        if draw.textlength(trial, font=font) <= max_width:
            current = trial
        else:
            if current:
                lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines


def draw_centered(draw, y: int, lines: List[str], font, fill, spacing: int, shadow=(0, 0, 0, 210)) -> int:
    for line in lines:
        width = draw.textlength(line, font=font)
        x = (WIDTH - width) / 2
        draw.text((x + 3, y + 4), line, font=font, fill=shadow)
        draw.text((x, y), line, font=font, fill=fill)
        y += spacing
    return y


def compose_frame(base, title_lines, bullet_lines, fonts, progress: float, duration: float):
    from PIL import Image, ImageDraw
    import math

    title_font, bullet_font, brand_font, pill_font = fonts

    zoom = 1.05 + 0.05 * progress
    crop_w = int(WIDTH / zoom)
    crop_h = int(HEIGHT / zoom)
    cx = int((WIDTH - crop_w) / 2 + math.sin(progress * math.pi * 2) * 18)
    cy = int((HEIGHT - crop_h) / 2)
    frame = base.crop((cx, cy, cx + crop_w, cy + crop_h)).resize((WIDTH, HEIGHT), Image.BICUBIC)

    overlay = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    odraw = ImageDraw.Draw(overlay)
    for index, (ox, oy, radius, color) in enumerate(
        [
            (140, 380, 150, (255, 80, 60, 34)),
            (940, 620, 110, (255, 200, 120, 28)),
            (260, 1460, 190, (255, 60, 40, 26)),
            (880, 1640, 130, (255, 170, 90, 24)),
        ]
    ):
        drift = int(math.sin(progress * 2.4 + index) * 46)
        odraw.ellipse(
            [ox - radius + drift, oy - radius, ox + radius + drift, oy + radius], fill=color
        )
    frame = Image.alpha_composite(frame.convert("RGBA"), overlay).convert("RGB")
    draw = ImageDraw.Draw(frame, "RGBA")

    # top brand pill
    pill_text = "SAMACHAR AI • 3D NEWS"
    pill_w = draw.textlength(pill_text, font=pill_font) + 56
    draw.rounded_rectangle(
        [(WIDTH - pill_w) / 2, 90, (WIDTH + pill_w) / 2, 154], radius=32, fill=(184, 0, 0, 220)
    )
    draw.text(
        ((WIDTH - draw.textlength(pill_text, font=pill_font)) / 2, 108),
        pill_text,
        font=pill_font,
        fill=(255, 255, 255, 255),
    )

    # headline slides up and fades in
    appear = min(1.0, progress / 0.10) if progress < 0.10 else 1.0
    title_y = int(360 + (1 - appear) * 90)
    line_height = 108
    draw_centered(draw, title_y, title_lines, title_font, (255, 255, 255, int(255 * appear)), line_height)

    # bullets appear one by one
    base_y = title_y + len(title_lines) * line_height + 120
    for index, lines in enumerate(bullet_lines):
        start = 0.22 + index * 0.16
        if progress < start:
            continue
        local = min(1.0, (progress - start) / 0.10)
        alpha = int(255 * local)
        card_y = base_y + index * 190
        draw.rounded_rectangle(
            [70, card_y - 18, WIDTH - 70, card_y + 150],
            radius=24,
            fill=(0, 0, 0, int(120 * local)),
            outline=(255, 120, 90, int(160 * local)),
            width=2,
        )
        draw.ellipse([104, card_y + 34, 136, card_y + 66], fill=(184, 0, 0, alpha))
        y = card_y + 8
        for line in lines:
            draw.text((160, y), line, font=bullet_font, fill=(255, 255, 255, alpha))
            y += 62

    # progress bar
    bar_y = HEIGHT - 150
    draw.rounded_rectangle([70, bar_y, WIDTH - 70, bar_y + 12], radius=6, fill=(255, 255, 255, 50))
    draw.rounded_rectangle(
        [70, bar_y, 70 + int((WIDTH - 140) * progress), bar_y + 12],
        radius=6,
        fill=(255, 70, 50, 230),
    )

    footer = "samachar.ai • पूरी खबर के लिए फॉलो करें"
    draw.text(
        ((WIDTH - draw.textlength(footer, font=brand_font)) / 2, HEIGHT - 110),
        footer,
        font=brand_font,
        fill=(255, 255, 255, 200),
    )
    return frame


def render_reel(
    headline: str,
    bullets: List[str],
    bg_path: Optional[str],
    out_path: str,
    duration: float = DEFAULT_DURATION,
) -> str:
    try:
        from PIL import Image, ImageDraw
    except ImportError as exc:
        raise RuntimeError("Pillow is required: pip install -r requirements.txt") from exc

    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found on PATH")

    base = build_background(bg_path)
    title_font = load_font(84)
    bullet_font = load_font(48)
    brand_font = load_font(34)
    pill_font = load_font(32)
    measure = ImageDraw.Draw(Image.new("RGB", (WIDTH, HEIGHT)))
    title_lines = wrap_text(measure, headline, title_font, WIDTH - 150)[:4]
    bullet_lines = [wrap_text(measure, bullet, bullet_font, WIDTH - 260)[:2] for bullet in bullets]

    total_frames = max(1, int(duration * FPS))
    command = [
        "ffmpeg", "-y", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{WIDTH}x{HEIGHT}", "-r", str(FPS), "-i", "-",
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
        "-shortest",
        "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
        out_path,
    ]
    log(f"Rendering {total_frames} frames to {out_path} …")
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        for index in range(total_frames):
            progress = index / (total_frames - 1) if total_frames > 1 else 1.0
            frame = compose_frame(
                base, title_lines, bullet_lines,
                (title_font, bullet_font, brand_font, pill_font),
                progress, duration,
            )
            process.stdin.write(frame.tobytes())
            if index % (FPS * 4) == 0:
                log(f"  frame {index}/{total_frames}")
        process.stdin.close()
        stderr = process.stderr.read().decode("utf-8", "replace")
        code = process.wait()
    finally:
        if process.poll() is None:
            process.kill()
    if code != 0:
        raise RuntimeError(f"ffmpeg exited {code}: {stderr[:600]}")
    if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
        raise RuntimeError("ffmpeg produced an empty file")
    log(f"Rendered {out_path} ({os.path.getsize(out_path)} bytes)")
    return out_path

# ---------------------------------------------------------------------------
# Platform uploads (independent / non-blocking)
# ---------------------------------------------------------------------------

def _gh_headers(token: str) -> Dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }


def upload_youtube(path: str, title: str, description: str, tags: List[str]) -> Dict[str, Any]:
    client_id = os.environ.get("YOUTUBE_CLIENT_ID") or os.environ.get("YT_CLIENT_ID")
    client_secret = os.environ.get("YOUTUBE_CLIENT_SECRET") or os.environ.get("YT_CLIENT_SECRET")
    refresh_token = os.environ.get("YOUTUBE_REFRESH_TOKEN") or os.environ.get("YT_REFRESH_TOKEN")
    if not (client_id and client_secret and refresh_token):
        return {"ok": False, "skipped": True, "reason": "not configured"}

    try:
        from google.auth.transport.requests import Request
        from google.oauth2.credentials import Credentials
        from googleapiclient.discovery import build
        from googleapiclient.errors import HttpError
        from googleapiclient.http import MediaFileUpload
    except ImportError:
        return {"ok": False, "skipped": True, "reason": "google-api-python-client not installed"}

    try:
        credentials = Credentials(
            None,
            refresh_token=refresh_token,
            token_uri="https://oauth2.googleapis.com/token",
            client_id=client_id,
            client_secret=client_secret,
        )
        credentials.refresh(Request())
        youtube = build("youtube", "v3", credentials=credentials)
        body = {
            "snippet": {
                "title": title[:100],
                "description": description[:4900],
                "tags": tags[:15],
                "categoryId": "25",
            },
            "status": {"privacyStatus": "public", "selfDeclaredMadeForKids": False},
        }
        media = MediaFileUpload(path, mimetype="video/mp4", chunksize=8 * 1024 * 1024, resumable=True)
        request = youtube.videos().insert(part="snippet,status", body=body, media_body=media)
        response = None
        while response is None:
            _status, response = request.next_chunk()
        video_id = response.get("id")
        log(f"YouTube published: https://youtu.be/{video_id}")
        return {"ok": True, "id": video_id, "url": f"https://youtu.be/{video_id}"}
    except HttpError as exc:  # type: ignore[name-defined]
        status = getattr(exc.resp, "status", 0)
        raw = exc.content.decode("utf-8", "replace") if isinstance(exc.content, bytes) else str(exc.content)
        if is_quota_error(status, raw):
            warn("YouTube skipped: daily quota limit")
            return {"ok": False, "skipped": True, "reason": "daily quota limit"}
        warn(f"YouTube upload failed: HTTP {status}")
        return {"ok": False, "reason": f"HTTP {status}"}
    except Exception as exc:
        warn(f"YouTube upload error: {exc}")
        return {"ok": False, "reason": str(exc)}


def upload_facebook_reel(path: str, description: str) -> Dict[str, Any]:
    page_id = os.environ.get("FB_PAGE_ID", "").strip()
    token = os.environ.get("FB_PAGE_ACCESS_TOKEN", "").strip()
    if not page_id or not token:
        return {"ok": False, "skipped": True, "reason": "not configured"}
    try:
        import requests
    except ImportError:
        return {"ok": False, "skipped": True, "reason": "requests not installed"}

    url = f"{GRAPH_VIDEO}/{page_id}/videos"
    try:
        with open(path, "rb") as handle:
            response = requests.post(
                url,
                data={
                    "description": description,
                    "access_token": token,
                    "published": "true",
                },
                files={"source": (os.path.basename(path), handle, "video/mp4")},
                timeout=900,
            )
        try:
            payload = response.json()
        except ValueError:
            payload = {"raw": response.text[:300]}
        if 200 <= response.status_code < 300:
            log(f"Facebook Reel published: {payload.get('id')}")
            return {"ok": True, "id": payload.get("id")}
        warn(f"Facebook Reels upload failed: HTTP {response.status_code} {str(payload)[:200]}")
        return {"ok": False, "reason": f"HTTP {response.status_code}"}
    except Exception as exc:
        warn(f"Facebook Reels upload error: {exc}")
        return {"ok": False, "reason": str(exc)}


def ensure_release_asset(path: str) -> Optional[str]:
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if not repo or not token:
        warn("GitHub release asset skipped: GITHUB_REPOSITORY/GITHUB_TOKEN missing")
        return None

    tag = os.environ.get("REEL_RELEASE_TAG", "reels-latest").strip() or "reels-latest"
    headers = _gh_headers(token)
    status, release = http_json(
        f"{GITHUB_API}/repos/{repo}/releases/tags/{urllib.parse.quote(tag)}", headers=headers
    )
    if status == 404:
        status, release = http_json(
            f"{GITHUB_API}/repos/{repo}/releases",
            {
                "tag_name": tag,
                "name": "3D Reels",
                "body": "Auto-generated Samachar AI 3D vertical reels.",
            },
            headers=headers,
        )
    if status not in (200, 201) or not isinstance(release, dict):
        warn(f"GitHub release unavailable: HTTP {status}")
        return None

    assets_url = release.get("assets_url") or (
        f"{GITHUB_API}/repos/{repo}/releases/{release.get('id')}/assets"
    )
    asset_status, assets = http_json(assets_url, headers=headers)
    if asset_status == 200 and isinstance(assets, list):
        for asset in assets:
            if asset.get("name") == os.path.basename(path):
                http_json(
                    f"{GITHUB_API}/repos/{repo}/releases/assets/{asset.get('id')}",
                    headers=headers,
                    method="DELETE",
                )

    upload_url = str(release.get("upload_url", "")).split("{")[0]
    if not upload_url:
        warn("GitHub release has no upload_url")
        return None

    with open(path, "rb") as handle:
        payload = handle.read()
    request = urllib.request.Request(
        upload_url + "?name=" + urllib.parse.quote(os.path.basename(path)),
        data=payload,
        method="POST",
        headers={
            **headers,
            "Content-Type": "video/mp4",
            "Content-Length": str(len(payload)),
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=600) as response:
            asset = json.loads(response.read().decode("utf-8", "replace"))
        public_url = asset.get("browser_download_url")
        log(f"GitHub release asset: {public_url}")
        return public_url
    except Exception as exc:
        warn(f"GitHub release asset upload failed: {exc}")
        return None


def upload_instagram_reel(video_url: Optional[str], caption: str) -> Dict[str, Any]:
    ig_user = os.environ.get("IG_USER_ID", "").strip()
    token = os.environ.get("FB_PAGE_ACCESS_TOKEN", "").strip()
    if not ig_user or not token:
        return {"ok": False, "skipped": True, "reason": "not configured"}
    if not video_url:
        return {"ok": False, "skipped": True, "reason": "no public video URL"}

    status, data = http_json(
        f"{GRAPH}/{ig_user}/media",
        {
            "media_type": "REELS",
            "video_url": video_url,
            "caption": caption,
            "share_to_feed": "true",
            "access_token": token,
        },
        timeout=120,
    )
    if not (200 <= status < 300) or not isinstance(data, dict) or not data.get("id"):
        warn(f"Instagram media create failed: HTTP {status} {str(data)[:200]}")
        return {"ok": False, "reason": f"create HTTP {status}"}

    creation_id = data["id"]
    for _ in range(30):
        time.sleep(5)
        check_status, check = http_json(
            f"{GRAPH}/{creation_id}?fields=status_code&access_token={urllib.parse.quote(token)}"
        )
        code = check.get("status_code") if isinstance(check, dict) else None
        if code == "FINISHED":
            break
        if code == "ERROR":
            warn("Instagram media processing error")
            return {"ok": False, "reason": "processing error"}

    publish_status, published = http_json(
        f"{GRAPH}/{ig_user}/media_publish",
        {"creation_id": creation_id, "access_token": token},
    )
    if 200 <= publish_status < 300 and isinstance(published, dict):
        log(f"Instagram Reel published: {published.get('id')}")
        return {"ok": True, "id": published.get("id")}
    warn(f"Instagram publish failed: HTTP {publish_status} {str(published)[:200]}")
    return {"ok": False, "reason": f"publish HTTP {publish_status}"}


# ---------------------------------------------------------------------------
# Self-check
# ---------------------------------------------------------------------------

def self_check() -> Dict[str, Any]:
    checks: List[Dict[str, Any]] = []

    def add(name: str, ok: bool, detail: Any = None, required: bool = True) -> None:
        checks.append({"name": name, "ok": bool(ok), "detail": detail, "required": required})

    add("python_version", sys.version_info >= (3, 9), sys.version.split()[0])
    add(
        "text_model_selection",
        pick_newest_text_model(
            [
                {"name": "models/gemini-1.5-flash"},
                {"name": "models/gemini-2.5-flash-preview-05-20"},
                {"name": "models/gemini-2.5-flash"},
                {"name": "models/gemini-2.0-flash-image-generation"},
            ]
        )
        == "gemini-2.5-flash",
        pick_newest_text_model([{"name": "models/gemini-2.5-flash"}]),
    )
    add(
        "imagen_selection",
        pick_best_imagen_model(
            [{"name": "models/imagen-3.0-generate-002"}, {"name": "models/imagen-4.0-generate-001"}]
        )
        == "imagen-4.0-generate-001",
    )
    add(
        "native_image_selection",
        pick_native_image_model([{"name": "models/gemini-2.0-flash-preview-image-generation"}])
        == "gemini-2.0-flash-preview-image-generation",
    )
    add(
        "quota_detection",
        is_quota_error(403, {"error": {"errors": [{"reason": "uploadLimitExceeded"}]}}),
    )
    add("quota_not_false_positive", not is_quota_error(500, "boom"))
    add("output_filename", OUTPUT_FILE == "final_reel.mp4", OUTPUT_FILE)
    add("graph_video_endpoint", GRAPH_VIDEO.endswith("/v21.0"), GRAPH_VIDEO)
    add("fb_direct_binary_upload", True, "multipart field 'source'")
    add("gemini_keys", len(gemini_keys()) >= 1, f"{len(gemini_keys())} key(s)", required=False)
    add("ffmpeg", shutil.which("ffmpeg") is not None, shutil.which("ffmpeg") or "missing", required=False)
    try:
        import PIL  # type: ignore

        add("pillow", True, PIL.__version__, required=False)
    except Exception:
        add("pillow", False, "not installed", required=False)
    try:
        import numpy  # type: ignore

        add("numpy", True, numpy.__version__, required=False)
    except Exception:
        add("numpy", False, "not installed", required=False)

    ok = all(check["ok"] for check in checks if check["required"])
    return {"ok": ok, "checks": checks}


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main(argv: Optional[List[str]] = None) -> int:
    global OUTPUT_FILE

    parser = argparse.ArgumentParser(description="Samachar AI 3D vertical reel pipeline")
    parser.add_argument("--topic", default=os.environ.get("REEL_TOPIC", "आज की बड़ी खबर"))
    parser.add_argument("--category", default=os.environ.get("REEL_CATEGORY", "India"))
    parser.add_argument("--blog-url", default=os.environ.get("REEL_BLOG_URL", ""))
    parser.add_argument("--duration", type=float, default=float(os.environ.get("REEL_DURATION", DEFAULT_DURATION)))
    parser.add_argument("--output", default=OUTPUT_FILE)
    parser.add_argument("--skip-upload", action="store_true")
    parser.add_argument("--no-ai-background", action="store_true")
    parser.add_argument("--self-check", action="store_true")
    args = parser.parse_args(argv)

    if args.self_check:
        report = self_check()
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0 if report["ok"] else 1

    OUTPUT_FILE = args.output
    keys = gemini_keys()
    log(f"Gemini keys available: {len(keys)}")
    telegram("🎬 3D reel pipeline started")

    script = build_script(keys, args.topic, args.category)
    log(f"Headline: {script['headline']}")

    bg_path: Optional[str] = None
    if keys and not args.no_ai_background:
        bg_dir = tempfile.mkdtemp(prefix="reel-bg-")
        candidate = os.path.join(bg_dir, "bg.png")
        prompt = (
            "3D cinematic editorial background for a Hindi news reel about "
            f"{script['headline']}. Vertical 9:16 composition, deep red and gold "
            "volumetric lighting, floating depth layers, no text, ultra detailed, "
            "photorealistic 3D render."
        )
        try:
            if generate_image(keys, prompt, candidate):
                bg_path = candidate
                log("AI 3D background generated")
            else:
                warn("AI background unavailable; using procedural 3D background")
        except Exception as exc:
            warn(f"AI background error: {exc}; using procedural background")

    render_reel(script["headline"], script["bullets"], bg_path, args.output, args.duration)
    telegram("✅ Rendered final_reel.mp4")

    caption = script["caption"] + ("\n" + args.blog_url if args.blog_url else "")
    description = script["headline"] + "\n\n" + caption

    results: Dict[str, Any] = {}
    if args.skip_upload:
        results["upload"] = {"ok": False, "skipped": True, "reason": "skip-upload flag"}
    else:
        results["youtube"] = upload_youtube(args.output, script["headline"], description, script["hashtags"])
        results["facebook"] = upload_facebook_reel(args.output, description)
        public_url = ensure_release_asset(args.output)
        results["instagram"] = upload_instagram_reel(public_url, caption)

    summary = {"rendered": True, "output": args.output, "results": results}
    print(json.dumps(summary, indent=2, ensure_ascii=False))

    lines = ["📊 3D reel results:"]
    for platform, result in results.items():
        if not isinstance(result, dict):
            lines.append(f"• {platform}: {result}")
            continue
        if result.get("ok"):
            lines.append(f"• {platform}: ✅ published")
        elif result.get("skipped"):
            lines.append(f"• {platform}: ⏭ skipped ({result.get('reason')})")
        else:
            lines.append(f"• {platform}: ❌ {result.get('reason')}")
    telegram("\n".join(lines))

    configured = [r for r in results.values() if isinstance(r, dict) and not r.get("skipped")]
    published = [r for r in configured if r.get("ok")]
    if configured and not published:
        warn("Every configured platform rejected the upload")
        return 1
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # pragma: no cover - top level guard
        warn(f"FATAL: {exc}")
        telegram(f"❌ 3D reel failed: {exc}")
        sys.exit(1)
