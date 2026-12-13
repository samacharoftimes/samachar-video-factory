"""Samachar Of Times — viral faceless 1080x1920 vertical reel factory.

Pipeline:
  1. Natural Hindi neural voiceover with edge-tts (gTTS fallback) and a
     low-volume ambient music bed.
  2. Pillow/NumPy viral compositor: blurred dark backdrop, sharp rounded
     visual card with Ken Burns motion across multiple images, and Hindi
     Devanagari caption pills rendered directly by Pillow.
  3. MoviePy H.264/AAC export at 1080x1920, 30 fps, yuv420p, under 58 seconds.
  4. YouTube Shorts upload with explicit OAuth refresh.
  5. Optional Instagram Reels upload using a temporary GitHub Release asset.

Run `python generate_video.py --self-test` for offline payload validation and
`DRY_RUN=1 python generate_video.py` for a local render without publishing.
"""

import argparse
import asyncio
import base64
import bisect
import io
import json
import math
import os
import re
import subprocess
import sys
import time
import wave
from datetime import datetime, timezone

import numpy as np
import requests
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, features

# MoviePy 1.0.3 still references Image.ANTIALIAS, removed in Pillow 10.
if not hasattr(Image, "ANTIALIAS"):
    Image.ANTIALIAS = Image.Resampling.LANCZOS

# MoviePy 1.0.3 legacy aliases removed in NumPy 2.
if int(np.__version__.split(".")[0]) >= 2:
    for _alias, _builtin in (
        ("float", float),
        ("int", int),
        ("bool", bool),
        ("complex", complex),
        ("object", object),
    ):
        if _alias not in np.__dict__:
            setattr(np, _alias, _builtin)

import edge_tts
from gtts import gTTS
from moviepy.audio.fx.all import audio_loop
from moviepy.editor import AudioFileClip, CompositeAudioClip, VideoClip, VideoFileClip

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
W, H = 1080, 1920
FPS = 30
MAX_DURATION = 56.0
OUTPUT_FILE = "final_reel.mp4"
VOICEOVER_FILE = "voiceover.mp3"
FIT_VOICEOVER_FILE = "voiceover_fit.wav"
AMBIENT_FILE = "ambient_bed.wav"
BLOG_URL = "https://samacharoftimes.blogspot.com"
MUSIC_VOLUME = 0.08
TELEGRAM_CHAT_ID = "688027594"
GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta"
GEMINI_MODEL_CACHE_TTL = 24 * 60 * 60
GEMINI_MODEL_CACHE_FILE = "/tmp/sot_gemini_models.json"
GEMINI_MODELS = []
GEMINI_MODELS_TS = 0.0
VEO_POLL_SECONDS = 180
VEO_POLL_INTERVAL = 5
ENABLE_VEO = (os.environ.get("ENABLE_VEO") or "").strip().lower() in ("1", "true", "yes", "on", "y")
VIDEO_CATEGORY_RE = re.compile(
    r"INDIA|WORLD|TECH|TECHNOLOGY|ENTERTAINMENT|SPORT|CRICKET|BUSINESS|FINANC|POLITICS|ASTROLOG|BOLLYWOOD",
    re.I,
)
TECH_CATEGORY_RE = re.compile(r"TECH|TECHNOLOGY", re.I)
TECH_3D_SUFFIX = (
    "3D isometric render, Unreal Engine 5 lighting, glossy futuristic studio aesthetic, "
    "macro depth of field, 9:16 vertical composition, clean visual without text or watermarks"
)
BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)


def collect_gemini_keys():
    keys, seen = [], set()

    def add(value):
        value = str(value or "").strip()
        if value and value not in seen:
            seen.add(value)
            keys.append(value)

    for name in sorted(os.environ):
        if re.fullmatch(r"GEMINI_.*KEY(?:_\d+)?", name, re.I):
            add(os.environ.get(name))
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_KEY"):
        add(os.environ.get(name))
    return keys


GEMINI_KEYS = collect_gemini_keys()
GEMINI_API_KEY = GEMINI_KEYS[0] if GEMINI_KEYS else ""

DEFAULT_SCRIPT = (
    "नमस्कार, समाचार ऑफ टाइम्स में आपका स्वागत है। आज की सबसे बड़ी खबर पर "
    "नजर डालते हैं। इस खबर से जुड़ी हर नई जानकारी के लिए हमारे चैनल को "
    "सब्सक्राइब करें और नोटिफिकेशन बेल दबाएं।"
)
DEFAULT_HEADLINE = "समाचार ऑफ टाइम्स की बड़ी खबर"

# Layout — modern vertical reel with a top 3D badge and scrolling ticker.
CARD_X, CARD_Y, CARD_W, CARD_H = 80, 300, 920, 930
CARD_RADIUS = 44
CAPTION_Y = 1495
HEADLINE_Y = 1248
HEADLINE_MAX_H = 210
TICKER_Y, TICKER_H = 1812, 62
PROGRESS_Y, PROGRESS_H = 1906, 6
IG_CATEGORY_RE = VIDEO_CATEGORY_RE

FONT_DEVANAGARI_BOLD = [
    "/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansDevanagari-SemiBold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf",
]
FONT_LATIN_BOLD = [
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
FONT_LATIN = [
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]
HAS_RAQM = features.check("raqm")
_FONT_CACHE = {}


def _discover_font(pattern):
    try:
        result = subprocess.run(
            ["fc-match", "-f", "%{file}", pattern],
            capture_output=True,
            text=True,
            timeout=5,
        )
        path = result.stdout.strip()
        return path if path and os.path.exists(path) else None
    except Exception:
        return None


_discovered_devanagari = _discover_font("Noto Sans Devanagari:bold")
if _discovered_devanagari and "Devanagari" in os.path.basename(_discovered_devanagari):
    if _discovered_devanagari not in FONT_DEVANAGARI_BOLD:
        FONT_DEVANAGARI_BOLD.insert(0, _discovered_devanagari)
_discovered_latin = _discover_font("Noto Sans:bold")
if _discovered_latin and _discovered_latin not in FONT_LATIN_BOLD:
    FONT_LATIN_BOLD.insert(0, _discovered_latin)


def log(message):
    print(message, flush=True)


def env(*names, default=""):
    for name in names:
        value = (os.environ.get(name) or "").strip()
        if value:
            return value
    return default


def env_bool(*names, default=False):
    for name in names:
        value = (os.environ.get(name) or "").strip().lower()
        if value:
            return value in ("1", "true", "yes", "on", "y")
    return default


HEADLINE = env("HEADLINE", "NEWS_HEADLINE", "TITLE", "NEWS_TITLE", default=DEFAULT_HEADLINE)
SCRIPT = env("SCRIPT_TEXT", "SCRIPT", "NEWS_SCRIPT", default=DEFAULT_SCRIPT)
CATEGORY = env("CATEGORY", "NEWS_CATEGORY", default="NEWS").upper()
IMAGE_SOURCES_RAW = env("IMAGE_URLS", "IMAGE_URL", "NEWS_IMAGE_URL")
PUBLISH_IG_REEL = env_bool("PUBLISH_IG_REEL", "PUBLISH_IG")
BLOG_URL = env("BLOG_URL", "BLOG_LINK", default=BLOG_URL)
META_GRAPH_VERSION = env("META_GRAPH_VERSION", default="v23.0")
META_GRAPH = f"https://graph.facebook.com/{META_GRAPH_VERSION}"
META_VIDEO_GRAPH_VERSION = env("META_VIDEO_GRAPH_VERSION", default="v21.0")
META_VIDEO_GRAPH = f"https://graph-video.facebook.com/{META_VIDEO_GRAPH_VERSION}"


# ---------------------------------------------------------------------------
# Text and font helpers
# ---------------------------------------------------------------------------
def has_devanagari(text):
    return any("\u0900" <= ch <= "\u097f" for ch in str(text or ""))


def load_font(size, devanagari=False, bold=True):
    key = (int(size), bool(devanagari), bool(bold))
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    candidates = []
    if devanagari:
        candidates += FONT_DEVANAGARI_BOLD
    candidates += FONT_LATIN_BOLD if bold else FONT_LATIN
    kwargs = {"layout_engine": ImageFont.Layout.RAQM} if HAS_RAQM else {}
    for path in candidates:
        if os.path.exists(path):
            try:
                font = ImageFont.truetype(path, size, **kwargs)
                _FONT_CACHE[key] = font
                return font
            except Exception as exc:  # noqa: BLE001 - try the next font
                log(f"Font load failed ({path}): {exc}")
    font = ImageFont.load_default()
    _FONT_CACHE[key] = font
    return font


def text_kwargs(text):
    if not HAS_RAQM:
        return {}
    return {
        "layout_engine": ImageFont.Layout.RAQM,
        "language": "hi" if has_devanagari(text) else "en",
    }


def measure(draw, text, font):
    return draw.textlength(
        text,
        font=font,
        language="hi" if has_devanagari(text) else "en",
    )


def draw_text(draw, xy, text, font, fill, shadow=None, shadow_offset=3):
    kwargs = text_kwargs(text)
    if shadow:
        draw.text(
            (xy[0] + shadow_offset, xy[1] + shadow_offset),
            text,
            font=font,
            fill=shadow,
            **kwargs,
        )
    draw.text(xy, text, font=font, fill=fill, **kwargs)


def split_runs(text):
    runs, current, current_dev = [], "", None
    for char in str(text or ""):
        is_dev = "\u0900" <= char <= "\u097f"
        if current_dev is None:
            current, current_dev = char, is_dev
        elif is_dev == current_dev:
            current += char
        else:
            runs.append((current, current_dev))
            current, current_dev = char, is_dev
    if current:
        runs.append((current, current_dev))
    return runs


def mixed_width(draw, text, size):
    width = 0.0
    for run, is_dev in split_runs(text):
        font = load_font(size, devanagari=is_dev, bold=True)
        width += measure(draw, run, font)
    return width


def draw_mixed_text(draw, xy, text, size, fill, shadow=None, shadow_offset=3):
    x, y = xy
    for run, is_dev in split_runs(text):
        font = load_font(size, devanagari=is_dev, bold=True)
        draw_text(draw, (x, y), run, font, fill, shadow=shadow, shadow_offset=shadow_offset)
        x += measure(draw, run, font)


def mixed_wrap(draw, text, size, max_width):
    lines, current = [], []
    for word in str(text or "").split():
        trial = current + [word]
        trial_text = " ".join(trial)
        if current and mixed_width(draw, trial_text, size) > max_width:
            lines.append(current)
            current = [word]
        else:
            current = trial
    if current:
        lines.append(current)
    return lines


def fit_mixed_lines(draw, text, max_width, max_lines, sizes):
    candidates = []
    for size in sizes:
        lines = mixed_wrap(draw, text, size, max_width)
        if len(lines) <= max_lines:
            candidates.append((len(lines), size, lines))
    if candidates:
        first_count, first_size, first_lines = candidates[0]
        if first_lines and len(first_lines[-1]) > 1:
            return first_lines, first_size
        for count, size, lines in candidates[1:]:
            if count == first_count and lines and len(lines[-1]) > 1:
                return lines, size
        return first_lines, first_size

    size = sizes[-1]
    lines = mixed_wrap(draw, text, size, max_width)[:max_lines]
    if lines:
        lines[-1] = lines[-1] + ["…"]
    return lines, size


def humanize_script(text):
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    if not text:
        text = DEFAULT_SCRIPT
    text = text.replace("।", ".").replace("|", ", ")
    text = re.sub(r"\s+(लेकिन|और|पर|क्योंकि|मगर)\s+", r", \1 ", text)
    text = re.sub(r"([.!?])\s+", r"\1.. ", text)
    text = re.sub(r"\.{3,}", "...", text)
    text = re.sub(r"\s+", " ", text).strip()
    if not re.search(r"[.!?…]$", text):
        text += "..."
    return text


def trim_script(text, max_chars=1000):
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(text) <= max_chars:
        return text
    cut = text[:max_chars]
    for sep in ("...", ".", "!", "?", "।", " "):
        index = cut.rfind(sep)
        if index > int(max_chars * 0.55):
            return cut[: index + len(sep)].strip()
    return cut.strip()


def pick_voice(category):
    return "hi-IN-MadhurNeural"


# ---------------------------------------------------------------------------
# Audio: neural voiceover, duration guard, ambient bed
# ---------------------------------------------------------------------------
async def _edge_generate(text, path, voice):
    try:
        communicate = edge_tts.Communicate(
            text,
            voice,
            rate="+6%",
            pitch="-1Hz",
            boundary="WordBoundary",
        )
    except TypeError:  # older edge-tts releases
        communicate = edge_tts.Communicate(text, voice, rate="+6%", pitch="-1Hz")

    word_timings = []
    with open(path, "wb") as handle:
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                handle.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                text_value = (chunk.get("text") or "").strip()
                if not text_value:
                    continue
                start = float(chunk.get("offset") or 0) / 10_000_000
                duration = float(chunk.get("duration") or 0) / 10_000_000
                word_timings.append(
                    {
                        "text": text_value,
                        "start": max(0.0, start),
                        "duration": max(0.08, duration),
                    }
                )
    return word_timings


def generate_voiceover(text, path, voice):
    try:
        word_timings = asyncio.run(_edge_generate(text, path, voice))
        if os.path.exists(path) and os.path.getsize(path) > 5000:
            log(f"Edge-TTS voiceover generated with {voice} ({len(word_timings)} word timings).")
            return word_timings
        log(f"Edge-TTS {voice} produced an empty/short file; using gTTS.")
    except Exception as exc:  # noqa: BLE001 - network/service fallback
        log(f"Edge-TTS {voice} failed ({exc}); using gTTS.")

    gTTS(text=text, lang="hi", slow=False).save(path)
    if not os.path.exists(path) or os.path.getsize(path) < 2000:
        raise RuntimeError("Voiceover generation failed in both edge-tts and gTTS.")
    log("gTTS voiceover generated; captions will use proportional timing.")
    return []


def ffprobe_json(path):
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(result.stdout)


def media_duration(path):
    try:
        data = ffprobe_json(path)
        return float(data.get("format", {}).get("duration") or 0.0)
    except Exception:
        clip = AudioFileClip(path)
        duration = float(clip.duration or 0.0)
        clip.close()
        return duration


def fit_audio_duration(path, max_seconds):
    duration = media_duration(path)
    if duration <= max_seconds:
        return path, duration, 1.0

    factor = duration / max_seconds
    filters = []
    remaining = factor
    while remaining > 2.0:
        filters.append("atempo=2.0")
        remaining /= 2.0
    while remaining < 0.5:
        filters.append("atempo=0.5")
        remaining /= 0.5
    filters.append(f"atempo={remaining:.6f}")

    command = [
        "ffmpeg",
        "-y",
        "-i",
        path,
        "-filter:a",
        ",".join(filters),
        "-ac",
        "2",
        "-ar",
        "44100",
        "-c:a",
        "pcm_s16le",
        FIT_VOICEOVER_FILE,
    ]
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg audio fit failed: {result.stderr[-2000:]}")
    fitted = media_duration(FIT_VOICEOVER_FILE)
    if fitted > max_seconds + 0.5:
        raise RuntimeError(f"Audio is still {fitted:.2f}s after fitting.")
    speed_factor = duration / fitted if fitted > 0 else 1.0
    log(f"Voiceover fitted from {duration:.2f}s to {fitted:.2f}s (speed x{speed_factor:.3f}).")
    return FIT_VOICEOVER_FILE, fitted, speed_factor


def find_music_file():
    explicit = env("MUSIC_PATH", "BACKGROUND_MUSIC")
    if explicit and os.path.exists(explicit):
        return explicit
    for folder in ("assets/music", "music", "."):
        if not os.path.isdir(folder):
            continue
        for name in sorted(os.listdir(folder)):
            lower = name.lower()
            if lower.startswith(("voiceover", "ambient_bed", "final_reel")):
                continue
            if lower.endswith((".mp3", ".wav", ".m4a", ".aac", ".ogg")):
                return os.path.join(folder, name)
    return None


def generate_ambient_bed(path, duration, sample_rate=44100):
    total = max(1, int(sample_rate * max(0.1, duration)))
    t = np.arange(total, dtype=np.float32) / sample_rate
    signal = np.zeros(total, dtype=np.float32)
    for index, freq in enumerate((110.0, 164.81, 220.0, 329.63)):
        swell = 0.62 + 0.38 * np.sin(2 * math.pi * 0.045 * t + index)
        signal += (0.26 / (index + 1)) * np.sin(2 * math.pi * freq * t + index * 0.7) * swell
    signal += 0.12 * np.sin(2 * math.pi * 55.0 * t)
    signal *= 0.55 + 0.45 * np.sin(2 * math.pi * 0.028 * t)
    left = signal * (0.92 + 0.08 * np.sin(2 * math.pi * 0.019 * t))
    right = signal * (0.92 + 0.08 * np.cos(2 * math.pi * 0.021 * t))
    stereo = np.stack([left, right], axis=1)
    peak = float(np.max(np.abs(stereo))) or 1.0
    stereo = np.clip(stereo / peak * 0.5, -1.0, 1.0)
    pcm = (stereo * 32767.0).astype(np.int16)

    with wave.open(path, "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm.tobytes())
    log(f"Generated subtle ambient bed: {path}")
    return path


def build_mixed_audio(voice, duration):
    music_path = find_music_file()
    if not music_path:
        music_path = generate_ambient_bed(AMBIENT_FILE, duration)
    try:
        music = AudioFileClip(music_path)
    except Exception as exc:  # noqa: BLE001 - corrupt user music must not stop the reel
        log(f"Music file failed ({exc}); generating ambient bed instead.")
        music_path = generate_ambient_bed(AMBIENT_FILE, duration)
        music = AudioFileClip(music_path)

    music = audio_loop(music, duration=duration)
    music = music.volumex(MUSIC_VOLUME).audio_fadein(1.0).audio_fadeout(min(2.0, duration * 0.15))
    return CompositeAudioClip([music, voice])


# ---------------------------------------------------------------------------
# Visual helpers
# ---------------------------------------------------------------------------
def gradient(width, height, start, end):
    t = np.linspace(0.0, 1.0, width, dtype=np.float32)[:, None]
    start = np.array(start, dtype=np.float32)[None, :]
    end = np.array(end, dtype=np.float32)[None, :]
    column = (start * (1.0 - t) + end * t).astype(np.uint8)
    return Image.fromarray(np.repeat(column[None, :, :], height, axis=0), "RGB")


def cover_resize(image, width, height):
    scale = max(width / image.width, height / image.height)
    resized = image.resize(
        (max(1, math.ceil(image.width * scale)), max(1, math.ceil(image.height * scale))),
        Image.Resampling.LANCZOS,
    )
    left = (resized.width - width) // 2
    top = (resized.height - height) // 2
    return resized.crop((left, top, left + width, top + height))


def parse_image_sources(raw):
    raw = (raw or "").strip()
    if not raw:
        return []
    if raw.startswith("["):
        try:
            data = json.loads(raw)
            if isinstance(data, list):
                return [str(item).strip() for item in data if str(item).strip()]
        except Exception:
            pass
    output, seen = [], set()
    for part in re.split(r"[\n,;|]+", raw):
        part = part.strip().strip("\"'")
        if part and part not in seen:
            output.append(part)
            seen.add(part)
    return output


def load_image_source(source):
    source = str(source or "").strip()
    if "pollinations.ai" in source.lower():
        raise RuntimeError("pollinations.ai is disabled; use Google-generated visuals only")
    if source.startswith("file://"):
        source = source[7:]
    if source.startswith(("http://", "https://")):
        response = requests.get(
            source,
            headers={"User-Agent": BROWSER_UA, "Accept": "image/*,*/*;q=0.8"},
            timeout=30,
        )
        if response.status_code != 200:
            raise RuntimeError(f"HTTP {response.status_code}")
        if len(response.content) < 15000:
            raise RuntimeError("image too small")
        image = Image.open(io.BytesIO(response.content)).convert("RGB")
    else:
        image = Image.open(source).convert("RGB")
    if image.width < 200 or image.height < 200:
        raise RuntimeError("image too small")
    return image


def fetch_wikimedia_images(query, limit=4):
    output, seen = [], set()
    queries = [query, f"{CATEGORY} India", "India news"]
    for search in queries:
        if len(output) >= limit:
            break
        try:
            response = requests.get(
                "https://commons.wikimedia.org/w/api.php",
                params={
                    "action": "query",
                    "format": "json",
                    "generator": "search",
                    "gsrnamespace": 6,
                    "gsrlimit": 8,
                    "gsrsearch": f"filetype:bitmap {search}",
                    "prop": "imageinfo",
                    "iiprop": "url|size",
                    "iiurlwidth": 1600,
                },
                headers={"User-Agent": BROWSER_UA},
                timeout=30,
            )
            if response.status_code != 200:
                continue
            pages = response.json().get("query", {}).get("pages", {})
            for page in pages.values():
                info = (page.get("imageinfo") or [{}])[0]
                url = info.get("thumburl") or info.get("url")
                if not url or url in seen:
                    continue
                if int(info.get("width") or 0) < 800:
                    continue
                try:
                    image = load_image_source(url)
                except Exception:
                    continue
                output.append((image, url))
                seen.add(url)
                if len(output) >= limit:
                    break
        except Exception as exc:  # noqa: BLE001 - optional visual enrichment
            log(f"Wikimedia image search failed ({exc}).")
    return output


def abstract_card(index):
    palettes = [
        ((10, 14, 38), (84, 18, 72)),
        ((4, 32, 44), (10, 74, 92)),
        ((36, 12, 44), (120, 28, 38)),
        ((8, 18, 30), (50, 40, 90)),
    ]
    top, bottom = palettes[index % len(palettes)]
    width, height = 1080, 1350
    y = np.linspace(0.0, 1.0, height, dtype=np.float32)[:, None]
    top_arr = np.array(top, dtype=np.float32)[None, :]
    bottom_arr = np.array(bottom, dtype=np.float32)[None, :]
    rows = (top_arr * (1.0 - y) + bottom_arr * y).astype(np.float32)
    arr = np.repeat(rows[:, None, :], width, axis=1)

    yy, xx = np.mgrid[0:height, 0:width]
    rng = np.random.default_rng(1000 + index)
    colors = ((255, 214, 0), (80, 180, 255), (255, 80, 160))
    for i in range(3):
        cx = width * (0.2 + 0.3 * i) + int(rng.integers(-60, 60))
        cy = height * (0.2 + 0.25 * i) + int(rng.integers(-80, 80))
        radius = width * (0.25 + 0.1 * i)
        dist = np.sqrt(((xx - cx) / radius) ** 2 + ((yy - cy) / radius) ** 2)
        glow = np.clip(1.0 - dist, 0.0, 1.0) ** 2
        color = np.array(colors[i % len(colors)], dtype=np.float32)
        arr += color[None, None, :] * glow[..., None] * 0.18

    arr += rng.normal(0, 3.5, arr.shape)
    return Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), "RGB")


class GeminiHttpError(RuntimeError):
    def __init__(self, status, label, body):
        self.status = int(status or 0)
        self.label = label
        self.body = str(body or "")[:2000]
        super().__init__(f"{label} HTTP {self.status}: {self.body[:300]}")


def gemini_post(model_action, payload, label, timeout=120, key=None):
    keys = [key] if key else GEMINI_KEYS
    if not keys:
        raise RuntimeError("GEMINI_API_KEY / GEMINI_API_KEY_1 / GEMINI_KEY is missing.")
    last_error = ""
    for attempt, api_key in enumerate(keys):
        try:
            response = requests.post(
                f"{GEMINI_API_BASE}/models/{model_action}",
                headers={"x-goog-api-key": api_key},
                json=payload,
                timeout=timeout,
            )
        except Exception as exc:  # noqa: BLE001 - rotate to the next key
            last_error = f"key {attempt + 1}: {type(exc).__name__}: {exc}"
            log(f"[{label}] {last_error}")
            continue
        if response.status_code == 200:
            return response.json()
        body = response.text[:2000]
        log(f"[{label}] HTTP {response.status_code} (key {attempt + 1}/{len(keys)}): {body[:500]}")
        if response.status_code in (429, 403, 503):
            last_error = f"HTTP {response.status_code}: {body[:300]}"
            continue
        raise GeminiHttpError(response.status_code, label, body)
    raise RuntimeError(f"{label} failed after rotating {len(keys)} key(s): {last_error}")


def gemini_get(path, params=None):
    if not GEMINI_KEYS:
        raise RuntimeError("GEMINI_API_KEY is missing.")
    last_error = ""
    for api_key in GEMINI_KEYS:
        try:
            response = requests.get(
                f"{GEMINI_API_BASE}/{path.lstrip('/')}",
                headers={"x-goog-api-key": api_key},
                params=params or {},
                timeout=60,
            )
        except Exception as exc:  # noqa: BLE001
            last_error = f"{type(exc).__name__}: {exc}"
            continue
        if response.status_code == 200:
            return response.json()
        last_error = f"HTTP {response.status_code}: {response.text[:300]}"
        if response.status_code in (429, 403, 503):
            continue
        raise GeminiHttpError(response.status_code, path, response.text)
    raise RuntimeError(f"{path} failed after rotating keys: {last_error}")


def _read_model_cache_file(allow_stale=False):
    try:
        with open(GEMINI_MODEL_CACHE_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        ts = float(data.get("ts") or 0)
        models = data.get("models") or []
        if models and (allow_stale or time.time() - ts < GEMINI_MODEL_CACHE_TTL):
            return models, ts
    except Exception:
        pass
    return [], 0.0


def _write_model_cache_file(models):
    try:
        with open(GEMINI_MODEL_CACHE_FILE, "w", encoding="utf-8") as handle:
            json.dump({"ts": time.time(), "models": models}, handle)
    except Exception:
        pass


def fetch_gemini_catalog(force=False):
    global GEMINI_MODELS, GEMINI_MODELS_TS
    now = time.time()
    stale_models, _ = _read_model_cache_file(allow_stale=True)
    if not force:
        if GEMINI_MODELS and now - GEMINI_MODELS_TS < GEMINI_MODEL_CACHE_TTL:
            return GEMINI_MODELS
        cached, cached_ts = _read_model_cache_file()
        if cached:
            GEMINI_MODELS, GEMINI_MODELS_TS = cached, cached_ts
            return cached
    if not GEMINI_KEYS:
        return GEMINI_MODELS or stale_models

    for api_key in GEMINI_KEYS:
        models = []
        page_token = ""
        try:
            while True:
                params = {"pageSize": 200}
                if page_token:
                    params["pageToken"] = page_token
                response = requests.get(
                    f"{GEMINI_API_BASE}/models",
                    headers={"x-goog-api-key": api_key},
                    params=params,
                    timeout=60,
                )
                if response.status_code != 200:
                    log(f"[Gemini models] HTTP {response.status_code}: {response.text[:300]}")
                    break
                data = response.json()
                models.extend(data.get("models") or [])
                page_token = data.get("nextPageToken") or ""
                if not page_token:
                    break
        except Exception as exc:  # noqa: BLE001
            log(f"[Gemini models] {type(exc).__name__}: {exc}")
        if models:
            GEMINI_MODELS, GEMINI_MODELS_TS = models, now
            _write_model_cache_file(models)
            return models
    return GEMINI_MODELS or stale_models


def model_version_score(name):
    lower = str(name or "").lower()
    match = re.search(r"(\d+)(?:\.(\d+))?", lower)
    score = int(match.group(1)) * 1000 + int(match.group(2) or 0) * 10 if match else 0
    if "flash-latest" in lower:
        score += 500
    if "lite" in lower:
        score -= 100
    if "thinking" in lower:
        score -= 50
    if re.search(r"preview|exp|experimental", lower):
        score -= 300
    return score


def discover_text_models(force=False):
    catalog = fetch_gemini_catalog(force=force)
    candidates = []
    for item in catalog:
        name = str(item.get("name") or "").replace("models/", "")
        methods = item.get("supportedGenerationMethods") or []
        if not re.match(r"gemini-", name, re.I) or "flash" not in name.lower():
            continue
        if "generateContent" not in methods:
            continue
        if re.search(r"image|audio|tts|embedding|vision|robotics|computer-use", name, re.I):
            continue
        candidates.append(name)
    stable = [name for name in candidates if not re.search(r"preview|exp|experimental", name, re.I)]
    if stable:
        candidates = stable
    candidates = sorted(set(candidates), key=model_version_score, reverse=True)
    if not candidates:
        candidates = [
            env("GEMINI_TEXT_MODEL", "GEMINI_MODEL", default="gemini-flash-latest"),
            "gemini-2.5-flash",
        ]
    return candidates


def discover_image_models(force=False):
    catalog = fetch_gemini_catalog(force=force)
    image_candidates, generic_candidates = [], []
    for item in catalog:
        name = str(item.get("name") or "").replace("models/", "")
        methods = item.get("supportedGenerationMethods") or []
        outputs = item.get("outputModalities") or item.get("output_modalities") or []
        declares_image = any(str(value).upper() == "IMAGE" for value in outputs)
        if re.match(r"imagen", name, re.I) and "predict" in methods:
            image_candidates.append({"name": name, "method": "predict"})
        elif re.match(r"gemini-", name, re.I) and "generateContent" in methods:
            if re.search(r"image", name, re.I) or declares_image:
                image_candidates.append({"name": name, "method": "generateContent"})
            elif not re.search(r"embedding|vision|tts|audio|robotics|computer-use|learnlm", name, re.I):
                generic_candidates.append({"name": name, "method": "generateContent"})

    def score(item):
        name = item["name"].lower()
        value = model_version_score(name)
        if item["method"] == "predict":
            value += 1000
        if "image" in name:
            value += 200
        return value

    image_candidates.sort(key=score, reverse=True)
    generic_candidates.sort(key=score, reverse=True)
    seen = set()
    discovered = []
    for item in image_candidates + generic_candidates[:6]:
        if item["name"] not in seen:
            seen.add(item["name"])
            discovered.append(item)
    return discovered


def discover_video_models(force=False):
    catalog = fetch_gemini_catalog(force=force)
    models = []
    for item in catalog:
        name = str(item.get("name") or "").replace("models/", "")
        methods = item.get("supportedGenerationMethods") or []
        if re.match(r"veo", name, re.I) and "predictLongRunning" in methods:
            models.append(name)
    return sorted(set(models), key=model_version_score, reverse=True)


def is_tech_category(category=None):
    return bool(TECH_CATEGORY_RE.search(category or CATEGORY or ""))


def enrich_visual_prompt(prompt):
    text = str(prompt or "").strip().rstrip(".")
    if not text:
        return text
    if is_tech_category() and "3D isometric render" not in text:
        text = f"{text}. {TECH_3D_SUFFIX}."
    elif "9:16 vertical composition" not in text:
        text = f"{text}. 9:16 vertical composition, clean visual without text or watermarks."
    return text


def gemini_text_request(prompt, generation_config=None, label="Gemini text"):
    models = discover_text_models()
    if not models:
        raise RuntimeError("No Gemini text model discovered.")
    refreshed = False
    index = 0
    last_error = ""
    while index < len(models):
        model = models[index]
        payload = {
            "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        }
        if generation_config:
            payload["generationConfig"] = generation_config
        try:
            return gemini_post(f"{model}:generateContent", payload, label)
        except GeminiHttpError as exc:
            last_error = f"{model}: {exc}"
            log(f"[{label}] {last_error}")
            if exc.status == 404 and not refreshed:
                refreshed = True
                models = discover_text_models(force=True)
                index = 0
                continue
        except Exception as exc:  # noqa: BLE001
            last_error = f"{model}: {type(exc).__name__}: {exc}"
            log(f"[{label}] {last_error}")
        index += 1
    raise RuntimeError(f"{label} failed across discovered models: {last_error}")


def find_first_video_uri(value):
    if isinstance(value, dict):
        for key in ("uri", "videoUri", "video_uri"):
            candidate = value.get(key)
            if isinstance(candidate, str) and candidate.startswith("http"):
                return candidate
        for item in value.values():
            found = find_first_video_uri(item)
            if found:
                return found
    elif isinstance(value, list):
        for item in value:
            found = find_first_video_uri(item)
            if found:
                return found
    return ""


def generate_pixar_prompts(script):
    category = (CATEGORY or "NEWS").upper()
    if is_tech_category(category):
        scenes = [
            "a 3D isometric cutaway of a futuristic Indian AI startup office with floating holograms",
            "a glossy 3D isometric smartphone city with glowing data streams and drones",
            "a cinematic 3D isometric robot assembling a next-generation Indian tech device",
            "a futuristic Bikaner innovation lab rendered as a polished 3D isometric diorama",
        ]
    elif "ASTROLOG" in category:
        scenes = [
            "a glowing cosmic zodiac observatory above an Indian temple town",
            "a mystical astrologer studying planets and constellations",
            "a golden zodiac wheel floating in a starry night sky",
            "a serene Himalayan astrology sanctuary with glowing crystals",
        ]
    elif "FINANC" in category or "BUSINESS" in category:
        scenes = [
            "a futuristic Indian stock exchange floor with glowing market charts",
            "a glossy cartoon Indian entrepreneur celebrating a financial breakthrough",
            "gold coins and rupee symbols floating around a modern Bikaner office",
            "a cinematic 3D vault of glowing investment charts and gold bars",
        ]
    else:
        scenes = [
            "a futuristic Indian city skyline with glowing AI screens and flying drones",
            "a friendly 3D Pixar-style robot working in a high-tech Indian startup office",
            "a cinematic close-up of a glowing smartphone with futuristic technology holograms",
            "a joyful Indian family using advanced technology in a cozy modern home",
        ]

    fallback = [
        enrich_visual_prompt(
            f"{scene}, glossy 3D Pixar-style cartoon realism, cinematic lighting, "
            f"rich colors, expressive characters, no text, no logos, no watermarks."
        )
        for scene in scenes
    ]
    if not GEMINI_KEYS:
        log("GEMINI_API_KEY missing; using built-in English 3D visual prompts.")
        return fallback

    style = (
        "3D isometric tech diorama with Unreal Engine 5 lighting"
        if is_tech_category(category)
        else "glossy 3D Pixar-style animated news reel"
    )
    prompt = (
        "You are a visual director for a Hindi news channel. Read this Hindi/Hinglish "
        f"voiceover script and write exactly 4 vivid English prompts for a {style}. "
        "Each prompt must describe a different cinematic scene, Indian setting, dramatic "
        "lighting, rich colors, 9:16 vertical composition, and no text, logos, or watermarks. "
        'Return strict JSON: {"prompts": ["...", "...", "...", "..."]}.\n\n'
        f"Category: {category}\nScript: {script[:1500]}"
    )
    try:
        data = gemini_text_request(
            prompt,
            generation_config={"responseMimeType": "application/json", "temperature": 0.9},
            label="Gemini 3D visual prompts",
        )
        candidates = data.get("candidates") or []
        parts = (candidates[0].get("content") or {}).get("parts") if candidates else []
        text = "".join(str(part.get("text") or "") for part in (parts or []))
        parsed = json.loads(text)
        prompts = parsed.get("prompts") if isinstance(parsed, dict) else parsed
        if isinstance(prompts, list):
            clean = [enrich_visual_prompt(item) for item in prompts if str(item).strip()]
            if len(clean) >= 4:
                return clean[:4]
    except Exception as exc:  # noqa: BLE001 - fallback prompts are safe
        log(f"Gemini 3D prompt fallback: {type(exc).__name__}: {exc}")
    return fallback


def try_veo_clip(prompt, index):
    if not ENABLE_VEO or not GEMINI_KEYS:
        return None
    try:
        models = discover_video_models()
        if not models:
            log("No auto-discovered Veo model; using AI images with 3D motion.")
            return None
        data = gemini_post(
            f"{models[0]}:predictLongRunning",
            {
                "instances": [{"prompt": enrich_visual_prompt(prompt)}],
                "parameters": {"aspectRatio": "9:16", "durationSeconds": 5, "sampleCount": 1},
            },
            "Veo 3D video start",
            timeout=120,
        )
        operation_name = data.get("name")
        if not operation_name:
            raise RuntimeError("Veo returned no operation name.")
        deadline = time.time() + VEO_POLL_SECONDS
        while time.time() < deadline:
            operation = gemini_get(operation_name)
            if operation.get("error"):
                log(f"Veo operation error: {operation['error']}")
                return None
            if operation.get("done"):
                uri = find_first_video_uri(operation.get("response") or {})
                if not uri:
                    log("Veo finished without a video URI.")
                    return None
                if "key=" not in uri and "generativelanguage.googleapis.com" in uri:
                    uri += ("&" if "?" in uri else "?") + "key=" + requests.utils.quote(
                        GEMINI_KEYS[0], safe=""
                    )
                video_response = requests.get(uri, timeout=300)
                if video_response.status_code != 200:
                    log_http_response("Veo video download", video_response)
                    return None
                path = f"/tmp/sot_veo_{index}.mp4"
                with open(path, "wb") as handle:
                    handle.write(video_response.content)
                clip = VideoFileClip(path, audio=False)
                if not clip.duration or clip.duration <= 0:
                    clip.close()
                    return None
                log(f"Veo 3D video clip {index + 1} ready ({clip.duration:.1f}s).")
                return clip
            time.sleep(VEO_POLL_INTERVAL)
        log("Veo polling timed out; falling back to auto-discovered image models.")
    except Exception as exc:  # noqa: BLE001 - fallback to images
        log(f"Veo fallback: {type(exc).__name__}: {exc}")
    return None


def _image_from_prediction(data):
    predictions = data.get("predictions") or []
    if not predictions:
        raise RuntimeError("Image model returned no predictions.")
    prediction = predictions[0]
    encoded = prediction.get("bytesBase64Encoded") or prediction.get("image") or ""
    if isinstance(encoded, dict):
        encoded = encoded.get("data") or ""
    if not encoded:
        raise RuntimeError("Image model returned no image bytes.")
    encoded = re.sub(r"^data:[^;]+;base64,", "", str(encoded))
    return Image.open(io.BytesIO(base64.b64decode(encoded))).convert("RGB")


def _image_from_candidates(data):
    candidates = data.get("candidates") or []
    parts = (candidates[0].get("content") or {}).get("parts") if candidates else []
    for part in parts or []:
        inline = part.get("inlineData") or part.get("inline_data")
        if not inline or not inline.get("data"):
            continue
        encoded = re.sub(r"^data:[^;]+;base64,", "", str(inline["data"]))
        return Image.open(io.BytesIO(base64.b64decode(encoded))).convert("RGB")
    raise RuntimeError("Gemini image response had no inline image.")


def generate_image_visual(prompt, index):
    if not GEMINI_KEYS:
        return None
    prompt = enrich_visual_prompt(prompt)
    models = discover_image_models()
    if not models:
        log("No auto-discovered Imagen/Gemini image model available.")
        return None

    refreshed = False
    model_index = 0
    attempts = []
    while model_index < len(models):
        model = models[model_index]
        name, method = model["name"], model["method"]
        try:
            if method == "predict":
                payload = {
                    "instances": [{"prompt": prompt}],
                    "parameters": {"sampleCount": 1, "aspectRatio": "9:16"},
                }
                try:
                    data = gemini_post(f"{name}:predict", payload, f"Imagen {name}", timeout=180)
                except GeminiHttpError as exc:
                    if exc.status != 400:
                        raise
                    payload["parameters"] = {"sampleCount": 1}
                    data = gemini_post(f"{name}:predict", payload, f"Imagen {name}", timeout=180)
                image = _image_from_prediction(data)
            else:
                payload = {
                    "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                    "generationConfig": {"responseModalities": ["IMAGE"]},
                }
                try:
                    data = gemini_post(f"{name}:generateContent", payload, f"Gemini image {name}", timeout=180)
                except GeminiHttpError as exc:
                    if exc.status != 400:
                        raise
                    payload["generationConfig"]["responseModalities"] = ["TEXT", "IMAGE"]
                    data = gemini_post(f"{name}:generateContent", payload, f"Gemini image {name}", timeout=180)
                image = _image_from_candidates(data)
            image.save(f"/tmp/sot_ai_scene_{index}.png")
            log(f"AI 3D scene {index + 1} ready via {name} ({method}).")
            return image
        except GeminiHttpError as exc:
            attempts.append(f"{name}: HTTP {exc.status}")
            log(f"[AI image] {name} HTTP {exc.status}: {exc.body[:300]}")
            if exc.status == 404 and not refreshed:
                refreshed = True
                models = discover_image_models(force=True)
                model_index = 0
                continue
        except Exception as exc:  # noqa: BLE001 - try the next model
            attempts.append(f"{name}: {type(exc).__name__}")
            log(f"[AI image] {name} failed: {type(exc).__name__}: {exc}")
        model_index += 1
    log("AI image model attempts: " + (" | ".join(attempts[-6:]) or "none"))
    return None


def load_payload_images():
    raw = str(IMAGE_SOURCES_RAW or "").strip()
    if not raw:
        return []
    items = [item.strip() for item in re.split(r"[,\n]+", raw) if item.strip()]
    images = []
    for index, item in enumerate(items[:4]):
        try:
            if os.path.exists(item):
                image = Image.open(item).convert("RGB")
            else:
                response = requests.get(item, headers={"User-Agent": BROWSER_UA}, timeout=60)
                if response.status_code != 200 or not response.content:
                    log(f"Payload image {index + 1} skipped: HTTP {response.status_code}")
                    continue
                image = Image.open(io.BytesIO(response.content)).convert("RGB")
            images.append(image)
            log(f"Payload news image {index + 1} loaded.")
        except Exception as exc:  # noqa: BLE001 - fall back to AI visuals
            log(f"Payload image {index + 1} failed: {type(exc).__name__}: {exc}")
    return images


def prepare_visuals():
    if not GEMINI_KEYS:
        log("GEMINI_API_KEY missing; using local 3D-style fallback cards only.")
    prompts = generate_pixar_prompts(SCRIPT)
    payload_images = load_payload_images()
    visuals = []
    for index, prompt in enumerate(prompts[:4]):
        if index < len(payload_images):
            visuals.append(payload_images[index])
            continue
        clip = try_veo_clip(prompt, index) if ENABLE_VEO else None
        if clip is not None:
            visuals.append(clip)
            continue
        image = generate_image_visual(prompt, index)
        if image is None:
            image = abstract_card(index)
            log(f"Local 3D-style fallback card {index + 1} ready.")
        visuals.append(image)
    while len(visuals) < 4:
        visuals.append(abstract_card(len(visuals)))
    log(f"3D visual sources ready: {len(visuals)}")
    return visuals[:6]


def build_background(image):
    background = cover_resize(image, W, H)
    background = background.filter(ImageFilter.GaussianBlur(44))
    background = ImageEnhance.Brightness(background).enhance(0.34)
    background = ImageEnhance.Color(background).enhance(0.75)
    background = Image.blend(background, Image.new("RGB", (W, H), (6, 7, 16)), 0.55)

    shade = Image.new("L", (1, H))
    pixels = shade.load()
    for y in range(H):
        edge = min(1.0, min(y, H - y) / 300.0)
        pixels[0, y] = int(150 * (1.0 - edge))
    shade = shade.resize((W, H))
    return Image.composite(Image.new("RGB", (W, H), (2, 3, 10)), background, shade)


def rounded_mask(size, radius):
    width, height = size
    mask = Image.new("L", (width * 2, height * 2), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, width * 2 - 1, height * 2 - 1],
        radius=radius * 2,
        fill=255,
    )
    return mask.resize(size, Image.Resampling.LANCZOS)


def build_card_shadow():
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        [CARD_X - 14, CARD_Y - 14, CARD_X + CARD_W + 14, CARD_Y + CARD_H + 14],
        radius=CARD_RADIUS + 14,
        fill=(0, 0, 0, 190),
    )
    return shadow.filter(ImageFilter.GaussianBlur(28))


def build_card_overlay():
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gradient_card = Image.new("RGBA", (CARD_W, CARD_H), (0, 0, 0, 0))
    draw_card = ImageDraw.Draw(gradient_card)
    for y in range(CARD_H):
        if y < CARD_H * 0.62:
            continue
        alpha = int(150 * ((y - CARD_H * 0.62) / (CARD_H * 0.38)) ** 1.5)
        draw_card.line([(0, y), (CARD_W, y)], fill=(4, 4, 10, alpha))
    overlay.alpha_composite(gradient_card, (CARD_X, CARD_Y))

    draw = ImageDraw.Draw(overlay)
    draw.rounded_rectangle(
        [CARD_X, CARD_Y, CARD_X + CARD_W, CARD_Y + CARD_H],
        radius=CARD_RADIUS,
        outline=(255, 255, 255, 50),
        width=3,
    )
    draw.rounded_rectangle(
        [CARD_X + 40, CARD_Y + CARD_H - 6, CARD_X + CARD_W - 40, CARD_Y + CARD_H - 2],
        radius=2,
        fill=(255, 214, 0, 200),
    )
    return overlay


def build_static_overlay():
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    brand = "SAMACHAR OF TIMES | TECH 3D" if is_tech_category() else "SAMACHAR OF TIMES"
    brand_font = load_font(24, devanagari=False, bold=True)
    brand_width = measure(draw, brand, brand_font)
    badge_w = int(brand_width) + 64
    badge_x = (W - badge_w) // 2
    badge_y = 42
    draw.rounded_rectangle(
        [badge_x, badge_y, badge_x + badge_w, badge_y + 52],
        radius=26,
        fill=(15, 15, 25, 225),
        outline=(255, 214, 0, 160),
        width=2,
    )
    draw_text(
        draw,
        (badge_x + 32, badge_y + 11),
        brand,
        brand_font,
        (255, 214, 0, 255),
        shadow=(0, 0, 0, 180),
        shadow_offset=2,
    )
    draw.rounded_rectangle([(W - 90) // 2, 112, (W + 90) // 2, 115], radius=2, fill=(255, 214, 0, 220))

    category = (CATEGORY or "NEWS").upper()[:24]
    category_width = int(mixed_width(draw, category, 26))
    chip_x, chip_y = 80, 160
    chip_w, chip_h = category_width + 56, 54
    draw.rounded_rectangle(
        [chip_x, chip_y, chip_x + chip_w, chip_y + chip_h],
        radius=27,
        fill=(15, 15, 25, 221),
        outline=(255, 214, 0, 110),
        width=2,
    )
    draw.ellipse([chip_x + 18, chip_y + 22, chip_x + 28, chip_y + 32], fill=(255, 214, 0, 255))
    draw_mixed_text(draw, (chip_x + 38, chip_y + 12), category, 26, (255, 214, 0, 255))

    headline = HEADLINE or DEFAULT_HEADLINE
    headline_lines, headline_size = fit_mixed_lines(
        draw,
        headline,
        920,
        3,
        (62, 58, 54, 50, 46, 42),
    )
    line_height = int(headline_size * 1.2)
    total_height = len(headline_lines) * line_height
    y = HEADLINE_Y + max(0, (HEADLINE_MAX_H - total_height) // 2)
    draw.rounded_rectangle([(W - 70) // 2, 1220, (W + 70) // 2, 1223], radius=2, fill=(255, 214, 0, 180))
    for line in headline_lines:
        line_text = " ".join(line)
        line_width = mixed_width(draw, line_text, headline_size)
        draw_mixed_text(
            draw,
            ((W - line_width) // 2, y),
            line_text,
            headline_size,
            (255, 255, 255, 255),
            shadow=(0, 0, 0, 220),
            shadow_offset=3,
        )
        y += line_height

    cta = "FOLLOW  @samacharoftimes"
    cta_font = load_font(26, devanagari=False, bold=True)
    cta_width = measure(draw, cta, cta_font)
    draw_text(
        draw,
        ((W - cta_width) // 2, 1768),
        cta,
        cta_font,
        (255, 255, 255, 190),
        shadow=(0, 0, 0, 160),
        shadow_offset=2,
    )

    draw.rounded_rectangle([60, PROGRESS_Y, W - 60, PROGRESS_Y + PROGRESS_H], radius=3, fill=(255, 255, 255, 45))
    return overlay


def ken_burns_crop(image, progress, zoom_start, zoom_end, pan_direction):
    progress = max(0.0, min(1.0, progress))
    eased = progress * progress * (3.0 - 2.0 * progress)
    zoom = zoom_start + (zoom_end - zoom_start) * eased
    crop_w = image.width / zoom
    crop_h = image.height / zoom
    center_x = image.width / 2.0 + pan_direction * image.width * 0.026 * math.sin(progress * math.pi)
    center_y = image.height / 2.0 + image.height * 0.018 * math.cos(progress * math.pi)
    left = max(0.0, min(image.width - crop_w, center_x - crop_w / 2.0))
    top = max(0.0, min(image.height - crop_h, center_y - crop_h / 2.0))
    return image.crop((int(left), int(top), int(left + crop_w), int(top + crop_h)))


def visual_frame(visual, local_time=0.0):
    if hasattr(visual, "get_frame"):
        duration = float(getattr(visual, "duration", 0.0) or 0.0)
        if duration <= 0:
            raise RuntimeError("Video visual has no duration.")
        timestamp = max(0.0, min(duration - 0.01, float(local_time) % duration))
        return Image.fromarray(visual.get_frame(timestamp)).convert("RGB")
    return visual


def render_visual(segment, progress, sources, backgrounds, mask, shadow, card_overlay, segment_duration):
    direction = 1 if segment % 2 == 0 else -1
    background = ken_burns_crop(backgrounds[segment], progress, 1.0, 1.06, direction)
    background = background.resize((W, H), Image.Resampling.LANCZOS)

    source = sources[segment]
    if hasattr(source, "get_frame"):
        card = cover_resize(visual_frame(source, progress * segment_duration), CARD_W, CARD_H).convert("RGBA")
    else:
        zoom_start, zoom_end = (1.0, 1.16) if segment % 2 == 0 else (1.16, 1.0)
        card = ken_burns_crop(source, progress, zoom_start, zoom_end, direction)
        card = card.resize((CARD_W, CARD_H), Image.Resampling.LANCZOS).convert("RGBA")
    card.putalpha(mask)

    canvas = background.convert("RGBA")
    canvas.alpha_composite(shadow)
    canvas.alpha_composite(card, (CARD_X, CARD_Y))
    canvas.alpha_composite(card_overlay)
    return canvas.convert("RGB")


# ---------------------------------------------------------------------------
# Captions
# ---------------------------------------------------------------------------
def group_word_objects(words, max_words=4, max_chars=28):
    groups, current = [], []
    for word in words:
        candidate = current + [word]
        text = " ".join(item["text"] for item in candidate)
        if current and (len(candidate) > max_words or len(text) > max_chars):
            groups.append(current)
            current = [word]
        else:
            current = candidate
    if current:
        groups.append(current)
    return groups


def build_word_caption_track(script, duration, word_timings):
    words = []
    for item in word_timings or []:
        text = (item.get("text") or "").strip()
        if not text:
            continue
        start = max(0.0, float(item.get("start") or 0.0))
        span = float(item.get("duration") or 0.0)
        if span <= 0:
            span = max(0.18, len(text) * 0.055)
        words.append({"text": text, "start": start, "end": min(duration, start + span)})

    if not words:
        raw_words = [word for word in str(script or "").split() if word]
        if not raw_words:
            return []
        weights = [max(1, len(word)) for word in raw_words]
        total = float(sum(weights) or 1)
        cursor = 0.0
        usable = max(0.1, duration - 0.05)
        for word, weight in zip(raw_words, weights):
            span = usable * weight / total
            words.append({"text": word, "start": cursor, "end": min(duration, cursor + span)})
            cursor += span

    return group_word_objects(words)


def layout_word_lines(draw, group, size, max_width):
    lines, current = [], []
    for word in group:
        candidate = current + [word]
        text = " ".join(item["text"] for item in candidate)
        if current and mixed_width(draw, text, size) > max_width:
            lines.append(current)
            current = [word]
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def prepare_captions(groups):
    scratch = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    prepared = []
    for group in groups:
        if not group:
            continue
        lines, size = [], 52
        for size in (52, 48, 44, 40, 36, 32):
            lines = layout_word_lines(scratch, group, size, 800)
            if len(lines) <= 2:
                break
        lines = lines[:2]
        space = int(measure(scratch, " ", load_font(size, devanagari=False, bold=True)))
        line_data, line_widths = [], []
        for line in lines:
            entries = [
                (item, int(mixed_width(scratch, item["text"], size)))
                for item in line
            ]
            total = sum(width for _, width in entries) + space * max(0, len(entries) - 1)
            line_data.append((entries, total))
            line_widths.append(total)
        if not line_data:
            continue
        line_height = int(size * 1.24)
        pill_w = max(line_widths) + 64
        pill_h = len(line_data) * line_height + 36
        pill_x = (W - pill_w) // 2
        pill_y = CAPTION_Y

        positioned = []
        for entries, total in line_data:
            x = pill_x + 32 + (pill_w - 64 - total) // 2
            positioned_line = []
            for item, width in entries:
                positioned_line.append((item, x, width))
                x += width + space
            positioned.append(positioned_line)
        prepared.append((group[0]["start"], group[-1]["end"], size, positioned, (pill_x, pill_y, pill_w, pill_h)))
    return prepared


def draw_caption(frame, caption, t):
    start, end, size, lines, pill = caption
    if not (start <= t <= end + 0.04):
        return
    x, y, width, height = pill
    overlay = Image.new("RGBA", frame.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    draw.rounded_rectangle([x, y + 6, x + width, y + height + 6], radius=28, fill=(0, 0, 0, 100))
    draw.rounded_rectangle(
        [x, y, x + width, y + height],
        radius=28,
        fill=(15, 15, 25, 221),  # #0F0F19DD
        outline=(255, 214, 0, 70),
        width=2,
    )
    line_height = int(size * 1.24)
    top = y + 18
    for entries in lines:
        for item, word_x, word_width in entries:
            active = item["start"] <= t <= item["end"] + 0.04
            if active:
                draw.rounded_rectangle(
                    [word_x - 6, top - 4, word_x + word_width + 6, top + line_height - 4],
                    radius=8,
                    fill=(255, 214, 0, 42),
                )
            fill = (255, 214, 0, 255) if active else (255, 255, 255, 255)
            draw_mixed_text(draw, (word_x, top), item["text"], size, fill, shadow=(0, 0, 0, 230), shadow_offset=2)
        top += line_height
    frame.alpha_composite(overlay)


def draw_ticker(frame, t):
    suffix = "TECH 3D" if is_tech_category() else (CATEGORY or "NEWS")
    text = f"BREAKING NEWS • {HEADLINE} • SAMACHAR OF TIMES • {suffix} • "
    scratch = ImageDraw.Draw(Image.new("RGB", (8, 8)))
    text_width = max(1, int(mixed_width(scratch, text, 28)))
    gap = 90
    overlay = Image.new("RGBA", frame.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    draw.rectangle([0, TICKER_Y, W, TICKER_Y + TICKER_H], fill=(184, 0, 0, 238))
    label = "BREAKING"
    label_font = load_font(24, devanagari=False, bold=True)
    label_width = int(measure(draw, label, label_font)) + 44
    draw.rectangle([0, TICKER_Y, label_width, TICKER_Y + TICKER_H], fill=(255, 214, 0, 255))
    draw_text(
        draw,
        (22, TICKER_Y + 15),
        label,
        label_font,
        (90, 0, 0, 255),
        shadow=None,
    )
    offset = int((max(0.0, t) * 115) % (text_width + gap))
    x = label_width + 18 - offset
    while x < W:
        draw_mixed_text(
            draw,
            (x, TICKER_Y + 13),
            text,
            28,
            (255, 255, 255, 255),
            shadow=(0, 0, 0, 170),
            shadow_offset=2,
        )
        x += text_width + gap
    frame.alpha_composite(overlay)


# ---------------------------------------------------------------------------
# Video rendering
# ---------------------------------------------------------------------------
def render_video(images, audio_path, output_path, script, word_timings, duration_limit):
    voice = AudioFileClip(audio_path)
    voice_duration = float(voice.duration or 0.0)
    if voice_duration <= 0:
        voice.close()
        raise RuntimeError("Voiceover has no duration.")

    duration = min(voice_duration, duration_limit)
    duration = max(3.0, duration)
    if voice_duration > duration:
        voice = voice.subclip(0, duration)

    audio = build_mixed_audio(voice, duration)
    backgrounds = [build_background(visual_frame(image, 0.0)) for image in images]
    mask = rounded_mask((CARD_W, CARD_H), CARD_RADIUS)
    shadow = build_card_shadow()
    card_overlay = build_card_overlay()
    static_overlay = build_static_overlay()
    captions = prepare_captions(build_word_caption_track(script, duration, word_timings))
    caption_starts = [caption[0] for caption in captions]
    progress_gradient = gradient(W - 120, PROGRESS_H, (255, 214, 0), (255, 120, 40))
    segment_duration = duration / max(1, len(images))
    fade_duration = min(0.45, segment_duration * 0.28)
    log(f"Rendering {duration:.1f}s | {len(images)} visuals | {len(captions)} captions | {W}x{H}@{FPS}fps")

    def make_frame(t):
        segment = min(int(t / segment_duration), len(images) - 1)
        local = (t - segment * segment_duration) / segment_duration
        frame = render_visual(
            segment, local, images, backgrounds, mask, shadow, card_overlay, segment_duration
        )

        if segment < len(images) - 1 and local * segment_duration > segment_duration - fade_duration:
            alpha = (local * segment_duration - (segment_duration - fade_duration)) / fade_duration
            next_frame = render_visual(
                segment + 1, 0.0, images, backgrounds, mask, shadow, card_overlay, segment_duration
            )
            frame = Image.blend(frame, next_frame, max(0.0, min(1.0, alpha)))

        frame = frame.convert("RGBA")
        frame.alpha_composite(static_overlay)
        if captions:
            index = bisect.bisect_right(caption_starts, t) - 1
            if index >= 0:
                draw_caption(frame, captions[index], t)

        draw_ticker(frame, t)

        progress = min(max(t / duration, 0.0), 1.0)
        filled = int((W - 120) * progress)
        if filled > 0:
            frame.alpha_composite(progress_gradient.convert("RGBA").crop((0, 0, filled, PROGRESS_H)), (60, PROGRESS_Y))
        return np.asarray(frame.convert("RGB"))

    clip = VideoClip(make_frame, duration=duration).set_audio(audio)
    clip.write_videofile(
        output_path,
        fps=FPS,
        codec="libx264",
        audio_codec="aac",
        audio_bitrate="192k",
        audio_fps=44100,
        bitrate="6000k",
        preset="medium",
        threads=4,
        ffmpeg_params=["-pix_fmt", "yuv420p", "-movflags", "+faststart", "-profile:v", "high", "-level", "4.2"],
        logger=None,
    )
    clip.close()
    audio.close()
    voice.close()
    for visual in images:
        if hasattr(visual, "get_frame"):
            try:
                visual.close()
            except Exception:
                pass

    if not os.path.exists(output_path) or os.path.getsize(output_path) < 100000:
        raise RuntimeError("Video export produced an empty file.")
    validate_video_file(output_path)
    log(f"Video exported: {output_path} ({os.path.getsize(output_path) / 1e6:.1f} MB)")


def validate_video_file(path):
    if not os.path.exists(path):
        raise RuntimeError(f"Video file not found: {path}")
    size = os.path.getsize(path)
    if size < 100000:
        raise RuntimeError(f"Video file is too small: {size} bytes")
    data = ffprobe_json(path)
    streams = data.get("streams", [])
    video = next((item for item in streams if item.get("codec_type") == "video"), None)
    audio = next((item for item in streams if item.get("codec_type") == "audio"), None)
    if not video:
        raise RuntimeError("No video stream found.")
    if not audio:
        raise RuntimeError("No audio stream found.")
    width = int(video.get("width") or 0)
    height = int(video.get("height") or 0)
    codec = video.get("codec_name")
    pixel_format = video.get("pix_fmt")
    audio_codec = audio.get("codec_name")
    duration = float(data.get("format", {}).get("duration") or video.get("duration") or 0.0)
    fps_text = video.get("avg_frame_rate") or video.get("r_frame_rate") or "0/1"
    try:
        numerator, denominator = fps_text.split("/")
        fps = float(numerator) / float(denominator) if float(denominator) else 0.0
    except Exception:
        fps = 0.0

    problems = []
    if (width, height) != (1080, 1920):
        problems.append(f"resolution {width}x{height} (expected 1080x1920)")
    if codec != "h264":
        problems.append(f"video codec {codec} (expected h264)")
    if pixel_format != "yuv420p":
        problems.append(f"pixel format {pixel_format} (expected yuv420p)")
    if audio_codec != "aac":
        problems.append(f"audio codec {audio_codec} (expected aac)")
    if not (0 < duration <= 58.0):
        problems.append(f"duration {duration:.2f}s (expected under 58s)")
    if abs(fps - 30.0) > 0.5:
        problems.append(f"fps {fps:.2f} (expected 30)")
    if problems:
        raise RuntimeError("Video validation failed: " + "; ".join(problems))

    log(
        f"VALID_VIDEO_OK {width}x{height} {codec}/{pixel_format} "
        f"{audio_codec} {fps:.1f}fps {duration:.2f}s {size / 1e6:.1f}MB"
    )
    return {"width": width, "height": height, "duration": duration, "fps": fps, "size": size}


# ---------------------------------------------------------------------------
# YouTube Shorts
# ---------------------------------------------------------------------------
YOUTUBE_UPLOAD_LIMIT_WARNING = "YouTube daily upload limit reached; will retry after 24h reset"


class YouTubeUploadLimitExceeded(RuntimeError):
    """YouTube's daily channel upload cap was reached."""


def sanitize_youtube_text(value, max_len=None, collapse_whitespace=True):
    text = str(value or "")
    text = text.replace("<", "").replace(">", "")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if collapse_whitespace:
        text = re.sub(r"\s+", " ", text)
    else:
        text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", text)
    text = text.strip()
    if max_len:
        text = text[:max_len].rstrip()
    return text


def build_youtube_body(headline, script):
    suffix = " #Shorts #SamacharOfTimes"
    title = sanitize_youtube_text(headline or DEFAULT_HEADLINE)
    if not title:
        title = DEFAULT_HEADLINE
    if len(title) + len(suffix) > 100:
        title = title[: 100 - len(suffix)].rstrip()
    title = f"{title}{suffix}"
    description = sanitize_youtube_text(
        f"{script or ''}\n\nRead full report: {BLOG_URL}\n\n"
        "#Shorts #SamacharOfTimes #BreakingNews #HindiNews #IndiaNews",
        max_len=5000,
        collapse_whitespace=False,
    )
    tags = [
        sanitize_youtube_text(tag, max_len=100)
        for tag in ("Samachar Of Times", "Breaking News", "Hindi News", "Shorts", "India News")
    ]
    tags = [tag for tag in tags if tag]
    return {
        "snippet": {
            "title": title,
            "description": description,
            "tags": tags,
            "categoryId": "25",
            "defaultLanguage": "hi",
            "defaultAudioLanguage": "hi",
        },
        "status": {
            "privacyStatus": "public",
            "selfDeclaredMadeForKids": False,
        },
    }


def log_google_error(label, exc):
    log(f"[{label}] {type(exc).__name__}: {exc}")
    response = getattr(exc, "resp", None)
    if response is not None:
        log(f"[{label}] HTTP status: {getattr(response, 'status', '?')} {getattr(response, 'reason', '')}")
        try:
            for key, value in response.items():
                log(f"[{label}] Header {key}: {value}")
        except Exception:
            pass
    content = getattr(exc, "content", None)
    if content:
        try:
            body = content.decode("utf-8", "replace")
        except Exception:
            body = str(content)
        log(f"[{label}] Response body: {body[:4000]}")
    details = getattr(exc, "error_details", None)
    if details:
        log(f"[{label}] Details: {details}")


def google_error_reason(exc):
    content = getattr(exc, "content", None)
    if content:
        try:
            raw = content.decode("utf-8", "replace") if isinstance(content, bytes) else str(content)
            payload = json.loads(raw)
            error = payload.get("error") or {}
            for item in error.get("errors") or []:
                reason = item.get("reason")
                if reason:
                    return str(reason)
            status = str(error.get("status") or "")
            if status:
                return status
        except Exception:
            pass
    details = getattr(exc, "error_details", None)
    if isinstance(details, list):
        for item in details:
            if isinstance(item, dict):
                reason = item.get("reason")
                if reason:
                    return str(reason)
    return ""


def youtube_credentials():
    refresh_token = env("YT_REFRESH_TOKEN")
    client_id = env("YT_CLIENT_ID")
    client_secret = env("YT_CLIENT_SECRET")
    missing = [
        name
        for name, value in (
            ("YT_CLIENT_ID", client_id),
            ("YT_CLIENT_SECRET", client_secret),
            ("YT_REFRESH_TOKEN", refresh_token),
        )
        if not value
    ]
    if missing:
        raise RuntimeError("Missing YouTube OAuth secrets: " + ", ".join(missing))

    credentials = Credentials(
        token=None,
        refresh_token=refresh_token,
        token_uri="https://oauth2.googleapis.com/token",
        client_id=client_id,
        client_secret=client_secret,
    )
    try:
        credentials.refresh(Request())
    except Exception as exc:  # noqa: BLE001 - surface the exact OAuth error
        log_google_error("YouTube OAuth refresh", exc)
        raise
    if not credentials.token:
        raise RuntimeError("YouTube OAuth refresh returned no access token.")
    log(f"YouTube OAuth refreshed; token expires at {credentials.expiry}.")
    return credentials


def upload_to_youtube(video_path, headline, script, dry_run=False, mock=False):
    validate_video_file(video_path)
    body = build_youtube_body(headline, script)
    log("YouTube payload: " + json.dumps(body, ensure_ascii=False)[:1200])
    if dry_run:
        log("DRY_RUN: YouTube upload skipped after payload validation.")
        return None
    if mock:
        log("MOCK_YOUTUBE_UPLOAD_OK: payload and video validated; no network call made.")
        return "MOCK_VIDEO_ID"

    credentials = youtube_credentials()
    youtube = build("youtube", "v3", credentials=credentials, cache_discovery=False)
    media = MediaFileUpload(video_path, chunksize=4 * 1024 * 1024, resumable=True, mimetype="video/mp4")
    request = youtube.videos().insert(
        part="snippet,status",
        body=body,
        media_body=media,
        notifySubscribers=True,
    )
    try:
        response = request.execute(num_retries=3)
    except HttpError as exc:
        reason = google_error_reason(exc)
        log_google_error("YouTube upload", exc)
        if reason:
            log(f"[YouTube upload] Reason: {reason}")
        if reason == "uploadLimitExceeded":
            log(YOUTUBE_UPLOAD_LIMIT_WARNING)
            raise YouTubeUploadLimitExceeded(YOUTUBE_UPLOAD_LIMIT_WARNING) from exc
        raise
    except Exception as exc:  # noqa: BLE001 - print full transport details
        log_google_error("YouTube upload", exc)
        raise

    video_id = response.get("id")
    if not video_id:
        raise RuntimeError(f"YouTube upload returned no video id: {response}")
    log(f"YouTube Short uploaded: https://youtu.be/{video_id}")
    log(f"YouTube Shorts URL: https://youtube.com/shorts/{video_id}")
    return video_id


# ---------------------------------------------------------------------------
# Instagram Reels via temporary GitHub Release asset
# ---------------------------------------------------------------------------
def build_instagram_caption(headline, script):
    caption = (
        f"{headline}\n\n{script[:1200]}\n\n"
        "#SamacharOfTimes #Shorts #Reels #HindiNews #BreakingNews #IndiaNews"
    )
    return caption[:2200]


def build_instagram_container_payload(video_url, caption):
    return {
        "media_type": "REELS",
        "video_url": video_url,
        "caption": caption[:2200],
        "share_to_feed": "true",
    }


def github_headers(token):
    return {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "samachar-video-factory",
    }


def log_http_response(label, response):
    log(f"[{label}] HTTP {response.status_code} {response.reason}")
    log(f"[{label}] URL: {response.url}")
    try:
        body = response.text
    except Exception:
        body = ""
    if body:
        log(f"[{label}] Body: {body[:4000]}")


def cleanup_temp_release(release):
    token = env("GITHUB_TOKEN", "GH_TOKEN")
    repo = env("GITHUB_REPOSITORY", "GITHUB_REPO")
    if not token or not repo or not release:
        return
    headers = github_headers(token)
    release_id = release.get("release_id")
    tag = release.get("tag")
    if release_id:
        try:
            response = requests.delete(
                f"https://api.github.com/repos/{repo}/releases/{release_id}",
                headers=headers,
                timeout=60,
            )
            log(f"Temporary release cleanup: HTTP {response.status_code}")
        except Exception as exc:  # noqa: BLE001 - cleanup must never mask publish result
            log(f"Temporary release cleanup failed: {exc}")
    if tag:
        try:
            response = requests.delete(
                f"https://api.github.com/repos/{repo}/git/refs/tags/{tag}",
                headers=headers,
                timeout=60,
            )
            log(f"Temporary tag cleanup: HTTP {response.status_code}")
        except Exception as exc:  # noqa: BLE001
            log(f"Temporary tag cleanup failed: {exc}")


def create_temp_release(video_path):
    token = env("GITHUB_TOKEN", "GH_TOKEN")
    repo = env("GITHUB_REPOSITORY", "GITHUB_REPO")
    if not token or not repo:
        raise RuntimeError("GITHUB_TOKEN and GITHUB_REPOSITORY are required for the temporary release asset.")

    tag = f"reel-{int(time.time())}-{os.getpid()}"
    headers = github_headers(token)
    release_response = requests.post(
        f"https://api.github.com/repos/{repo}/releases",
        headers=headers,
        json={
            "tag_name": tag,
            "target_commitish": "main",
            "name": f"Temporary Reel {tag}",
            "body": "Temporary Instagram Reels asset. Auto-deleted after publishing.",
            "draft": False,
            "prerelease": True,
        },
        timeout=60,
    )
    if release_response.status_code != 201:
        log_http_response("GitHub release", release_response)
        raise RuntimeError(f"Could not create temporary GitHub release (HTTP {release_response.status_code}).")
    release_id = release_response.json().get("id")
    if not release_id:
        raise RuntimeError("GitHub release response did not include an id.")

    asset_name = f"reel_{tag}.mp4"
    upload_headers = github_headers(token)
    upload_headers["Content-Type"] = "video/mp4"
    upload_headers["Content-Length"] = str(os.path.getsize(video_path))
    try:
        with open(video_path, "rb") as handle:
            upload_response = requests.post(
                f"https://uploads.github.com/repos/{repo}/releases/{release_id}/assets",
                headers=upload_headers,
                params={"name": asset_name},
                data=handle,
                timeout=600,
            )
        if upload_response.status_code != 201:
            log_http_response("GitHub release asset", upload_response)
            raise RuntimeError(f"Could not upload release asset (HTTP {upload_response.status_code}).")
    except Exception:
        cleanup_temp_release({"release_id": release_id, "tag": tag})
        raise

    asset_url = f"https://github.com/{repo}/releases/download/{tag}/{asset_name}"
    check = requests.head(asset_url, allow_redirects=True, timeout=60)
    if check.status_code != 200:
        log_http_response("GitHub release asset check", check)
        cleanup_temp_release({"release_id": release_id, "tag": tag})
        raise RuntimeError(
            "Temporary release asset is not publicly reachable. "
            "Make the repository public so Meta can fetch the MP4."
        )

    log(f"Temporary release asset ready: {asset_url}")
    return {"release_id": release_id, "tag": tag, "asset_url": asset_url}


def meta_post(label, url, data):
    response = requests.post(url, data=data, timeout=120)
    if response.status_code not in (200, 201):
        log_http_response(label, response)
        raise RuntimeError(f"{label} failed with HTTP {response.status_code}.")
    return response.json()


def meta_get(label, url, params):
    response = requests.get(url, params=params, timeout=60)
    if response.status_code != 200:
        log_http_response(label, response)
        raise RuntimeError(f"{label} failed with HTTP {response.status_code}.")
    return response.json()


def wait_for_instagram_container(container_id, access_token):
    for attempt in range(1, 61):
        data = meta_get(
            "Instagram container status",
            f"{META_GRAPH}/{container_id}",
            {"fields": "status_code,status", "access_token": access_token},
        )
        status = data.get("status_code")
        log(f"Instagram container {container_id}: {status} ({attempt}/60)")
        if status == "FINISHED":
            return
        if status in ("ERROR", "EXPIRED"):
            raise RuntimeError(f"Instagram container failed: {json.dumps(data, ensure_ascii=False)}")
        time.sleep(5)
    raise TimeoutError("Instagram container did not finish within 5 minutes.")


def get_instagram_permalink(media_id, access_token):
    if not media_id or not access_token:
        return ""
    try:
        data = meta_get(
            "Instagram permalink",
            f"{META_GRAPH}/{media_id}",
            {"fields": "permalink", "access_token": access_token},
        )
        return data.get("permalink") or ""
    except Exception as exc:  # noqa: BLE001 - permalink is optional
        log(f"Instagram permalink lookup failed: {exc}")
        return ""


def meta_cooldown_active():
    if env_bool("META_COOLDOWN"):
        log("Meta cooldown guard is active (META_COOLDOWN=true); Reels skipped.")
        return True
    raw = env("META_COOLDOWN_UNTIL")
    if not raw:
        return False
    try:
        until = float(raw) if re.fullmatch(r"\d+(?:\.\d+)?", raw) else datetime.fromisoformat(
            raw.replace("Z", "+00:00")
        ).timestamp()
    except Exception:
        log(f"Meta cooldown value could not be parsed: {raw}")
        return False
    if until > time.time():
        log(
            "Meta cooldown guard is active until "
            + datetime.fromtimestamp(until, tz=timezone.utc).isoformat()
            + "; Reels skipped."
        )
        return True
    return False


def publish_to_instagram_reel(video_path, headline, script, dry_run=False):
    caption = build_instagram_caption(headline, script)
    if dry_run:
        payload = build_instagram_container_payload("https://github.com/OWNER/REPO/releases/download/tag/final_reel.mp4", caption)
        log("DRY_RUN Instagram payload: " + json.dumps(payload, ensure_ascii=False)[:1200])
        return None
    if meta_cooldown_active():
        return None

    ig_user_id = env("IG_USER_ID")
    access_token = env("IG_ACCESS_TOKEN", "META_ACCESS_TOKEN", "FB_PAGE_ACCESS_TOKEN")
    if not ig_user_id or not access_token:
        raise RuntimeError("Missing Instagram secrets: IG_USER_ID and one of IG_ACCESS_TOKEN / META_ACCESS_TOKEN / FB_PAGE_ACCESS_TOKEN.")

    release = None
    try:
        release = create_temp_release(video_path)
        data = build_instagram_container_payload(release["asset_url"], caption)
        data["access_token"] = access_token
        container = meta_post(
            "Instagram container",
            f"{META_GRAPH}/{ig_user_id}/media",
            data,
        )
        container_id = container.get("id")
        if not container_id:
            raise RuntimeError(f"Instagram container response missing id: {container}")
        wait_for_instagram_container(container_id, access_token)
        published = meta_post(
            "Instagram publish",
            f"{META_GRAPH}/{ig_user_id}/media_publish",
            {"creation_id": container_id, "access_token": access_token},
        )
        media_id = published.get("id")
        if not media_id:
            raise RuntimeError(f"Instagram publish response missing id: {published}")
        permalink = get_instagram_permalink(media_id, access_token)
        log(f"Instagram Reel published: {media_id} {permalink}")
        return {"id": media_id, "permalink": permalink}
    finally:
        cleanup_temp_release(release)


def publish_to_facebook_reel(video_path, headline, script, dry_run=False):
    page_id = env("FB_PAGE_ID")
    token = env("FB_PAGE_ACCESS_TOKEN", "META_ACCESS_TOKEN")
    if not page_id or not token:
        log("Facebook Reel skipped: FB_PAGE_ID/FB_PAGE_ACCESS_TOKEN not configured.")
        return None

    caption = build_instagram_caption(headline, script)
    if dry_run:
        log(f"DRY_RUN Facebook Reel: direct binary upload to {META_VIDEO_GRAPH}/{page_id}/videos skipped.")
        return None
    if meta_cooldown_active():
        return None

    size = os.path.getsize(video_path)
    url = f"{META_VIDEO_GRAPH}/{page_id}/videos"
    log(f"Facebook Reel direct binary upload: {url} ({size} bytes)")
    try:
        with open(video_path, "rb") as handle:
            response = requests.post(
                url,
                data={
                    "access_token": token,
                    "description": caption,
                    "title": (headline or DEFAULT_HEADLINE)[:200],
                    "published": "true",
                },
                files={"source": (os.path.basename(video_path), handle, "video/mp4")},
                timeout=900,
            )
    except Exception as exc:  # noqa: BLE001 - keep other platforms independent
        log(f"Facebook Reel upload transport error: {type(exc).__name__}: {exc}")
        raise

    if response.status_code not in (200, 201):
        log_http_response("Facebook Reel direct upload", response)
        raise RuntimeError(f"Facebook Reel direct upload failed with HTTP {response.status_code}.")
    result = response.json()
    video_id = result.get("id")
    if not video_id:
        raise RuntimeError(f"Facebook Reel response missing id: {result}")
    log(f"Facebook Reel published: {video_id}")
    return {"id": video_id, "response": result}


def is_video_category(category):
    return bool(VIDEO_CATEGORY_RE.search(category or ""))


def is_ig_category(category):
    return is_video_category(category)


def should_publish_ig(category, flag):
    if env_bool("FORCE_IG_REEL"):
        return True
    return bool(flag) or is_video_category(category)


# ---------------------------------------------------------------------------
# Telegram
# ---------------------------------------------------------------------------
def send_telegram_notification(youtube_id, instagram, headline, blog_url, warnings=None, facebook=None):
    token = env("TELEGRAM_BOT_TOKEN", "TELEGRAM_TOKEN")
    chat_id = env("TELEGRAM_CHAT_ID", default=TELEGRAM_CHAT_ID)
    if not token:
        log("Telegram token not configured; notification skipped.")
        return

    lines = ["🎬 New viral reel published!", headline]
    if youtube_id:
        lines.append(f"YouTube Shorts: https://youtube.com/shorts/{youtube_id}")
    if instagram:
        lines.append(f"Instagram Reel: {instagram.get('permalink') or instagram.get('id')}")
    if facebook:
        lines.append(f"Facebook Reel: {facebook.get('id')}")
    if blog_url:
        lines.append(blog_url)
    for warning in warnings or []:
        lines.append(f"⚠️ {warning}")

    try:
        response = requests.post(
            f"https://api.telegram.org/bot{token}/sendMessage",
            json={"chat_id": chat_id, "text": "\n".join(lines), "disable_web_page_preview": False},
            timeout=30,
        )
        if response.status_code == 200:
            log("Telegram notification sent.")
        else:
            log(f"Telegram notification failed: HTTP {response.status_code}")
    except Exception as exc:  # noqa: BLE001 - never leak the bot token
        log(f"Telegram notification failed: {type(exc).__name__}")


# ---------------------------------------------------------------------------
# Self-test and CLI
# ---------------------------------------------------------------------------
def run_self_test():
    global GEMINI_API_KEY, GEMINI_KEYS
    log("SELF_TEST: validating fonts, payloads, and optional rendered video.")
    if not os.path.exists(FONT_DEVANAGARI_BOLD[0]):
        raise RuntimeError(f"Missing Hindi font: {FONT_DEVANAGARI_BOLD[0]}")
    if not HAS_RAQM:
        log("SELF_TEST warning: Pillow RAQM is unavailable; Devanagari shaping may be weaker.")

    sample_script = "AI TECH भारत में तकनीक का नया युग... यह एक परीक्षण है।"
    groups = build_word_caption_track(sample_script, 6.0, [])
    captions = prepare_captions(groups)
    frame = Image.new("RGBA", (W, H), (8, 8, 16, 255))
    frame.alpha_composite(build_static_overlay())
    if captions:
        draw_caption(frame, captions[0], captions[0][0] + 0.1)
    draw_ticker(frame, 1.0)
    frame.convert("RGB").save("/tmp/sot_caption_self_test.png")
    log("SELF_TEST caption image: /tmp/sot_caption_self_test.png")

    body = build_youtube_body("AI <TECH> भारत\nतकनीक का नया युग", sample_script)
    assert "#Shorts" in body["snippet"]["title"]
    assert "#Shorts" in body["snippet"]["description"]
    assert body["status"]["privacyStatus"] == "public"
    assert body["snippet"]["categoryId"] == "25"
    assert "<" not in body["snippet"]["title"] and ">" not in body["snippet"]["title"]
    assert "<" not in body["snippet"]["description"] and ">" not in body["snippet"]["description"]
    assert len(body["snippet"]["title"]) <= 100
    assert len(body["snippet"]["description"]) <= 5000

    payload = build_instagram_container_payload("https://example.com/reel.mp4", "test")
    assert payload["media_type"] == "REELS"
    assert payload["video_url"].endswith(".mp4")
    assert should_publish_ig("Tech", False)
    assert should_publish_ig("Technology", False)
    assert should_publish_ig("Astrology", False)
    assert should_publish_ig("Finance", False)
    assert should_publish_ig("Business", False)
    assert should_publish_ig("Sports", False)
    assert is_video_category("Tech")
    assert is_video_category("Technology")
    assert is_video_category("Astrology")
    assert is_video_category("Finance")
    assert is_video_category("Business")

    saved_keys = GEMINI_KEYS
    saved_key = GEMINI_API_KEY
    GEMINI_KEYS = []
    GEMINI_API_KEY = ""
    try:
        pixar_prompts = generate_pixar_prompts(sample_script)
    finally:
        GEMINI_KEYS = saved_keys
        GEMINI_API_KEY = saved_key
    assert len(pixar_prompts) == 4
    assert all("3D Pixar" in prompt for prompt in pixar_prompts)

    class FakeHttpError:
        content = json.dumps({
            "error": {
                "code": 400,
                "errors": [{"reason": "uploadLimitExceeded", "message": "limit"}],
            }
        }).encode("utf-8")

    assert google_error_reason(FakeHttpError()) == "uploadLimitExceeded"

    class FakeDetailsError:
        content = None
        error_details = [{"reason": "uploadLimitExceeded"}]

    assert google_error_reason(FakeDetailsError()) == "uploadLimitExceeded"

    if os.path.exists(OUTPUT_FILE):
        validate_video_file(OUTPUT_FILE)
    log("SELF_TEST_OK")


def parse_args():
    parser = argparse.ArgumentParser(description="Samachar Of Times viral reel factory")
    parser.add_argument("--dry-run", action="store_true", help="Render and validate without publishing")
    parser.add_argument("--mock-upload", action="store_true", help="Validate upload payload without network")
    parser.add_argument("--skip-render", action="store_true", help="Reuse an existing final_reel.mp4")
    parser.add_argument("--self-test", action="store_true", help="Run offline validation")
    parser.add_argument("--max-duration", type=float, default=None, help="Override maximum reel duration")
    return parser.parse_args()


def main():
    global MAX_DURATION
    args = parse_args()
    if args.self_test:
        run_self_test()
        return

    dry_run = args.dry_run or env_bool("DRY_RUN")
    mock_upload = args.mock_upload or env_bool("MOCK_UPLOAD")
    skip_render = args.skip_render or env_bool("SKIP_RENDER")
    max_duration = args.max_duration or float(env("MAX_DURATION", default=str(MAX_DURATION)))
    MAX_DURATION = min(58.0, max(3.0, max_duration))

    if not is_video_category(CATEGORY):
        log(f"PIPELINE_SKIPPED_CATEGORY: {CATEGORY} is not in the standard news category set.")
        return

    log(f"Headline : {HEADLINE}")
    log(f"Category : {CATEGORY}")
    log(f"Voice    : {pick_voice(CATEGORY)}")
    log("Visuals  : auto-discovered Gemini/Imagen 3D scenes with Ken Burns motion (9:16)")
    log(f"IG Reel  : {'enabled' if should_publish_ig(CATEGORY, PUBLISH_IG_REEL) else 'disabled'}")
    log(f"Mode     : {'DRY_RUN' if dry_run else 'PUBLISH'}{' / MOCK_UPLOAD' if mock_upload else ''}")
    log(f"Max dur  : {MAX_DURATION:.1f}s")

    if skip_render:
        if not os.path.exists(OUTPUT_FILE):
            raise RuntimeError(f"--skip-render requested but {OUTPUT_FILE} does not exist.")
        validate_video_file(OUTPUT_FILE)
    else:
        script_for_voice = humanize_script(trim_script(SCRIPT))
        log(f"Script   : {script_for_voice[:160]}{'...' if len(script_for_voice) > 160 else ''}")
        voice = pick_voice(CATEGORY)
        word_timings = generate_voiceover(script_for_voice, VOICEOVER_FILE, voice)
        audio_path, audio_duration, speed_factor = fit_audio_duration(VOICEOVER_FILE, MAX_DURATION)
        if speed_factor > 1.001:
            for item in word_timings:
                item["start"] = float(item.get("start") or 0.0) / speed_factor
                item["duration"] = float(item.get("duration") or 0.0) / speed_factor
            log(f"Caption timings rescaled by 1/{speed_factor:.3f} to match the fitted voiceover.")
        log(f"Audio    : {audio_path} ({audio_duration:.2f}s)")
        images = prepare_visuals()
        render_video(images, audio_path, OUTPUT_FILE, script_for_voice, word_timings, MAX_DURATION)

    youtube_id = None
    instagram = None
    facebook = None
    youtube_warning = ""
    errors = []
    try:
        youtube_id = upload_to_youtube(OUTPUT_FILE, HEADLINE, SCRIPT, dry_run=dry_run, mock=mock_upload)
    except YouTubeUploadLimitExceeded as exc:
        youtube_warning = str(exc) or YOUTUBE_UPLOAD_LIMIT_WARNING
        log(f"YouTube upload skipped: {youtube_warning}")
    except Exception as exc:  # noqa: BLE001 - keep Meta publishing isolated
        log(f"YouTube step failed: {type(exc).__name__}: {exc}; continuing to Instagram/Facebook Reels.")
        errors.append(("YouTube", exc))

    if should_publish_ig(CATEGORY, PUBLISH_IG_REEL):
        try:
            instagram = publish_to_instagram_reel(OUTPUT_FILE, HEADLINE, SCRIPT, dry_run=dry_run)
        except Exception as exc:  # noqa: BLE001 - keep YouTube result intact
            log(f"Instagram step failed: {type(exc).__name__}: {exc}")
            errors.append(("Instagram", exc))
    else:
        log("Instagram Reel skipped: PUBLISH_IG_REEL is false or category is not eligible.")

    try:
        facebook = publish_to_facebook_reel(OUTPUT_FILE, HEADLINE, SCRIPT, dry_run=dry_run)
    except Exception as exc:  # noqa: BLE001 - keep YouTube/Instagram results intact
        log(f"Facebook Reel step failed: {type(exc).__name__}: {exc}")
        errors.append(("Facebook", exc))

    warnings = [youtube_warning] if youtube_warning else []
    warnings += [f"{name} skipped: {type(exc).__name__}: {exc}" for name, exc in errors]
    if not dry_run and not mock_upload:
        send_telegram_notification(
            youtube_id, instagram, HEADLINE, BLOG_URL, warnings=warnings, facebook=facebook
        )

    published = [name for name, value in (
        ("YouTube", youtube_id), ("Instagram", instagram), ("Facebook", facebook)
    ) if value]
    if warnings:
        log("PIPELINE_OK_WITH_WARNINGS: " + " | ".join(warnings))
        log("Published platforms: " + (", ".join(published) if published else "none"))
    else:
        log("PIPELINE_OK")
        log("Published platforms: " + (", ".join(published) if published else "none"))


if __name__ == "__main__":
    main()
