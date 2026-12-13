/**
 * Samachar AI — Google Apps Script publisher (Code.gs)
 *
 * Production pipeline: RSS news -> Gemini article -> 4-layer image waterfall
 * -> Blogger -> Facebook (photo + first comment) -> Instagram -> X -> 3D video dispatch.
 *
 * State discipline: ONLY three JSON state keys are ever written
 * (STATE_SEEN_TITLES, STATE_DAILY_COUNTS, STATE_COOLDOWNS). All per-article
 * bookkeeping lives inside those values so the Script Properties UI never hits
 * the 50-property read-only limit.
 */

/* ------------------------------------------------------------------ */
/* Constants                                                          */
/* ------------------------------------------------------------------ */

var DEPLOYED_WEB_APP_URL = 'https://script.google.com/macros/s/AKfycbwTEnryhqqg_jm00AAO10KGvedAz71-v7G50On88cuyNsaps27RRXFMfRf5GoA82Mbd/exec';

var SEEN_TITLES_MAX = 40;
var DAILY_BLOG_LIMIT = 20;
var DAILY_VIDEO_LIMIT = 8;
var CATEGORY_COOLDOWN_MS = 20 * 60 * 1000;
var MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
var FB_GRAPH_VERSION = 'v21.0';
var MODEL_CACHE_KEY = '_models';

var STATE_KEYS = ['STATE_SEEN_TITLES', 'STATE_DAILY_COUNTS', 'STATE_COOLDOWNS'];

var CONFIG_PREFIXES = [
  'GEMINI_', 'FB_', 'IG_', 'X_', 'TWITTER_', 'BLOGGER_',
  'TELEGRAM_', 'GITHUB_', 'WEBHOOK_', 'GOOGLE_'
];
var CONFIG_EXACT = ['WEB_APP_URL'];
var OPTIONAL_CONFIG_KEYS = ['PEXELS_API_KEY', 'PIXABAY_API_KEY', 'NEWS_API_KEY', 'RSS_FEEDS'];

var ALL_CATEGORIES = [
  'Technology', 'Tech', 'Politics', 'Business', 'India',
  'World', 'Entertainment', 'Sports', 'Astrology'
];

var CATEGORY_QUERIES = {
  Technology: 'technology OR gadgets OR artificial intelligence',
  Tech: 'tech news OR smartphone OR software',
  Politics: 'politics India OR parliament OR election',
  Business: 'business OR economy OR stock market India',
  India: 'India news',
  World: 'world news OR international',
  Entertainment: 'entertainment OR Bollywood OR cinema',
  Sports: 'sports OR cricket OR football',
  Astrology: 'astrology OR rashifal OR horoscope'
};

/* ------------------------------------------------------------------ */
/* Property helpers                                                   */
/* ------------------------------------------------------------------ */

function getProp_(key, fallback) {
  var value = PropertiesService.getScriptProperties().getProperty(key);
  if (value === null || value === undefined) return fallback;
  value = String(value).trim();
  return value === '' ? fallback : value;
}

function setProp_(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, String(value));
}

function getWebAppUrl_() {
  return getProp_('WEB_APP_URL', DEPLOYED_WEB_APP_URL) || DEPLOYED_WEB_APP_URL;
}

function getGeminiKeys_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  return Object.keys(props)
    .filter(function (k) { return /^GEMINI_(API_)?KEY/i.test(k); })
    .map(function (k) { return String(props[k] || '').trim(); })
    .filter(function (v) { return v.length > 0; });
}

/* ------------------------------------------------------------------ */
/* State: exactly three JSON keys                                     */
/* ------------------------------------------------------------------ */

function stateRead_(key, fallback) {
  var raw = PropertiesService.getScriptProperties().getProperty(key);
  if (!raw) return fallback;
  try {
    var parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (e) {
    Logger.log('State parse failure for ' + key + ': ' + e.message);
    return fallback;
  }
}

function stateWrite_(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(value));
}

function stateMutate_(key, mutator) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var current = stateRead_(key, null);
    var next = mutator(current);
    stateWrite_(key, next === undefined ? current : next);
    return next;
  } finally {
    lock.releaseLock();
  }
}

function todayKey_() {
  var tz = Session.getScriptTimeZone() || 'Asia/Kolkata';
  return Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
}

function normalizeTitle_(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d]/g, '')
    .replace(/\s+-\s+[^-]+$/, '')
    .replace(/[^a-z0-9\u0900-\u097F]+/g, ' ')
    .trim();
}

function capSeenTitles_(list) {
  list = Array.isArray(list) ? list : [];
  return list.length > SEEN_TITLES_MAX ? list.slice(list.length - SEEN_TITLES_MAX) : list;
}

function getSeenTitles_() {
  return capSeenTitles_(stateRead_('STATE_SEEN_TITLES', []));
}

function isSeen_(title) {
  return getSeenTitles_().indexOf(normalizeTitle_(title)) !== -1;
}

function markSeen_(title) {
  return stateMutate_('STATE_SEEN_TITLES', function (list) {
    list = Array.isArray(list) ? list : [];
    list.push(normalizeTitle_(title));
    return capSeenTitles_(list);
  });
}

function getDailyState_() {
  var today = todayKey_();
  var state = stateRead_('STATE_DAILY_COUNTS', null);
  if (!state || state.date !== today) {
    state = { date: today, blog: 0, social: 0, video: 0 };
  }
  return state;
}

function bumpDaily_(field, amount) {
  return stateMutate_('STATE_DAILY_COUNTS', function (state) {
    var today = todayKey_();
    if (!state || state.date !== today) state = { date: today, blog: 0, social: 0, video: 0 };
    state[field] = (state[field] || 0) + (amount || 1);
    state.updated = Date.now();
    return state;
  });
}

function getCooldowns_() {
  return stateRead_('STATE_COOLDOWNS', {}) || {};
}

function cooldownActive_(category) {
  var stamp = getCooldowns_()[category];
  return typeof stamp === 'number' && (Date.now() - stamp) < CATEGORY_COOLDOWN_MS;
}

function touchCooldown_(category) {
  return stateMutate_('STATE_COOLDOWNS', function (obj) {
    obj = obj || {};
    obj[category] = Date.now();
    return obj;
  });
}

function pruneState_() {
  stateMutate_('STATE_SEEN_TITLES', function (list) {
    return capSeenTitles_(Array.isArray(list) ? list : []);
  });
  var daily = getDailyState_();
  stateWrite_('STATE_DAILY_COUNTS', daily);
  stateMutate_('STATE_COOLDOWNS', function (obj) {
    obj = obj || {};
    var cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    Object.keys(obj).forEach(function (k) {
      if (k.charAt(0) === '_') return;
      if (typeof obj[k] === 'number' && obj[k] < cutoff) delete obj[k];
    });
    return obj;
  });
}

/* ------------------------------------------------------------------ */
/* Pure helpers (unit-testable)                                       */
/* ------------------------------------------------------------------ */

function classifyPropertyKey_(key) {
  if (CONFIG_EXACT.indexOf(key) !== -1) return 'config';
  if (OPTIONAL_CONFIG_KEYS.indexOf(key) !== -1) return 'config';
  for (var i = 0; i < CONFIG_PREFIXES.length; i++) {
    if (key.indexOf(CONFIG_PREFIXES[i]) === 0) return 'config';
  }
  if (STATE_KEYS.indexOf(key) !== -1) return 'state';
  if (key.indexOf('STATE_') === 0) return 'stale_state';
  return 'junk';
}

function planPropertyPrune_(keys) {
  return (keys || []).filter(function (k) {
    var kind = classifyPropertyKey_(k);
    return kind === 'junk' || kind === 'stale_state';
  });
}

function shouldAutoPublish_(category) {
  return ALL_CATEGORIES.indexOf(category) !== -1;
}

function extractFbPostId_(response) {
  if (!response || typeof response !== 'object') return null;
  return response.post_id || response.id || null;
}

function buildFirstComment_(blogUrl) {
  return 'पूरी खबर पढ़ें 👇\n' + String(blogUrl || '');
}

function modelScore_(name) {
  var n = String(name || '').toLowerCase();
  if (/image|vision|embedding|tts|audio|live|native|robotics/.test(n)) return -1000;
  var score = 0;
  var m = n.match(/gemini-(\d+)(?:\.(\d+))?/);
  if (m) score += parseInt(m[1], 10) * 100 + parseInt(m[2] || '0', 10);
  if (/flash/.test(n)) score += 50;
  if (/flash-lite/.test(n)) score -= 5;
  if (/\b8b\b/.test(n)) score -= 10;
  if (/preview|exp|experimental/.test(n)) score -= 40;
  return score;
}

function pickNewestTextModel_(models) {
  var names = (models || []).map(function (m) { return typeof m === 'string' ? m : m.name; })
    .filter(function (n) { return /gemini/i.test(n) && /flash/i.test(n); });
  if (!names.length) {
    names = (models || []).map(function (m) { return typeof m === 'string' ? m : m.name; })
      .filter(function (n) { return /gemini/i.test(n) && !/image|vision|embedding|tts|audio/.test(n); });
  }
  if (!names.length) return null;
  names.sort(function (a, b) { return modelScore_(b) - modelScore_(a); });
  return names[0].replace(/^models\//, '');
}

function pickBestImagenModel_(models) {
  var names = (models || []).map(function (m) { return typeof m === 'string' ? m : m.name; })
    .filter(function (n) { return /imagen/i.test(n); });
  if (!names.length) return null;
  names.sort(function (a, b) {
    return parseInt((b.match(/imagen-(\d+)/) || [0, 0])[1], 10) -
           parseInt((a.match(/imagen-(\d+)/) || [0, 0])[1], 10);
  });
  return names[0].replace(/^models\//, '');
}

function pickBestNativeImageModel_(models) {
  var names = (models || []).map(function (m) { return typeof m === 'string' ? m : m.name; })
    .filter(function (n) { return /gemini/i.test(n) && /image/i.test(n); });
  if (!names.length) return null;
  names.sort(function (a, b) { return modelScore_(b) - modelScore_(a); });
  return names[0].replace(/^models\//, '');
}

function parseImageDimensions_(bytes, mime) {
  if (!bytes || bytes.length < 10) return null;
  function b(i) { return bytes[i] & 0xff; }
  var m = String(mime || '').toLowerCase();

  if (m.indexOf('png') !== -1 || (b(0) === 0x89 && b(1) === 0x50)) {
    if (bytes.length >= 24) {
      var w = ((b(16) << 24) | (b(17) << 16) | (b(18) << 8) | b(19)) >>> 0;
      var h = ((b(20) << 24) | (b(21) << 16) | (b(22) << 8) | b(23)) >>> 0;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }

  if (m.indexOf('gif') !== -1 || (b(0) === 0x47 && b(1) === 0x49)) {
    var gw = b(6) | (b(7) << 8);
    var gh = b(8) | (b(9) << 8);
    if (gw > 0 && gh > 0) return { width: gw, height: gh };
  }

  if (m.indexOf('jpeg') !== -1 || m.indexOf('jpg') !== -1 || (b(0) === 0xFF && b(1) === 0xD8)) {
    var i = 2;
    while (i + 9 < bytes.length) {
      if (b(i) !== 0xFF) { i++; continue; }
      var marker = b(i + 1);
      if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        var hh = (b(i + 5) << 8) | b(i + 6);
        var ww = (b(i + 7) << 8) | b(i + 8);
        if (ww > 0 && hh > 0) return { width: ww, height: hh };
      }
      var len = (b(i + 2) << 8) | b(i + 3);
      if (len <= 0) break;
      i += 2 + len;
    }
  }
  return null;
}

function isLogoImage_(url, dims) {
  var u = String(url || '').toLowerCase();
  if (/logo|favicon|sprite|icon[-_]|placeholder|default[-_]avatar|example\.(jpg|png)/.test(u)) return true;
  if (!dims) return false;
  if (dims.width < 400) return true;
  if (dims.height && dims.height < 200) return true;
  return false;
}

/* ------------------------------------------------------------------ */
/* Gemini: dynamic model discovery + key rotation                     */
/* ------------------------------------------------------------------ */

function readModelCache_() {
  var obj = getCooldowns_()[MODEL_CACHE_KEY];
  if (!obj || !obj.ts || !Array.isArray(obj.models)) return null;
  if (Date.now() - obj.ts > MODEL_CACHE_TTL_MS) return null;
  return obj;
}

function writeModelCache_(models) {
  var compact = (models || []).filter(function (m) {
    return /gemini|imagen/i.test(m.name || '');
  }).map(function (m) {
    return { name: m.name, methods: m.methods || [] };
  });
  var payload = { ts: Date.now(), models: compact };
  if (JSON.stringify(payload).length > 8500) {
    payload.models = compact.map(function (m) { return { name: m.name }; });
  }
  if (JSON.stringify(payload).length > 8500) {
    payload.models = compact.filter(function (m) {
      return /flash|imagen/i.test(m.name);
    }).slice(0, 24).map(function (m) { return { name: m.name }; });
  }
  stateMutate_('STATE_COOLDOWNS', function (obj) {
    obj = obj || {};
    obj[MODEL_CACHE_KEY] = payload;
    return obj;
  });
}

function discoverModels_(force) {
  if (!force) {
    var cached = readModelCache_();
    if (cached) return cached;
  }
  var keys = getGeminiKeys_();
  if (!keys.length) throw new Error('No GEMINI_API_KEY* configured');
  var lastErr = null;
  for (var i = 0; i < keys.length; i++) {
    var res = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=' +
        encodeURIComponent(keys[i]),
      { muteHttpExceptions: true }
    );
    var code = res.getResponseCode();
    if (code === 200) {
      var data = JSON.parse(res.getContentText());
      var models = (data.models || []).map(function (m) {
        return { name: m.name, methods: m.supportedGenerationMethods || [], displayName: m.displayName || '' };
      });
      writeModelCache_(models);
      return { ts: Date.now(), models: models };
    }
    lastErr = new Error('models.list HTTP ' + code + ' on key #' + (i + 1));
    if (code === 429 || code === 403 || code === 503) continue;
  }
  throw lastErr || new Error('Model discovery failed');
}

function geminiGenerate_(prompt, opts) {
  opts = opts || {};
  var cache = discoverModels_(false);
  var model = opts.model || pickNewestTextModel_(cache.models);
  if (!model) throw new Error('No Gemini text model discovered');
  var keys = getGeminiKeys_();
  if (!keys.length) throw new Error('No GEMINI_API_KEY* configured');
  var lastErr = null;

  outer:
  for (var round = 0; round < 2; round++) {
    for (var i = 0; i < keys.length; i++) {
      var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
        model + ':generateContent?key=' + encodeURIComponent(keys[i]);
      var config = {
        temperature: opts.temperature === undefined ? 0.85 : opts.temperature,
        maxOutputTokens: opts.maxOutputTokens || 4096
      };
      if (opts.responseMimeType) config.responseMimeType = opts.responseMimeType;
      var body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: config };
      var res = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(body),
        muteHttpExceptions: true
      });
      var code = res.getResponseCode();
      if (code === 200) {
        var data = JSON.parse(res.getContentText());
        var candidate = (data.candidates || [])[0] || {};
        var parts = (candidate.content || {}).parts || [];
        var text = parts.map(function (p) { return p.text || ''; }).join('');
        if (text) return text;
        lastErr = new Error('Gemini returned empty candidate');
        continue;
      }
      if (code === 404) {
        lastErr = new Error('Gemini model ' + model + ' is deprecated (404)');
        cache = discoverModels_(true);
        model = pickNewestTextModel_(cache.models);
        if (!model) throw lastErr;
        continue outer;
      }
      if (code === 429 || code === 403 || code === 503) {
        lastErr = new Error('Gemini HTTP ' + code + ' on key #' + (i + 1) + ' (rotating)');
        continue;
      }
      lastErr = new Error('Gemini HTTP ' + code + ': ' + res.getContentText().slice(0, 300));
    }
  }
  throw lastErr || new Error('Gemini generation failed');
}

function geminiImageBase64_(prompt) {
  var cache = discoverModels_(false);
  var keys = getGeminiKeys_();
  var imagen = pickBestImagenModel_(cache.models);
  var native = pickBestNativeImageModel_(cache.models);

  for (var round = 0; round < 2; round++) {
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (imagen) {
        var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
          imagen + ':predict?key=' + encodeURIComponent(key);
        var body = {
          instances: [{ prompt: prompt }],
          parameters: { sampleCount: 1, aspectRatio: '16:9' }
        };
        var res = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          payload: JSON.stringify(body),
          muteHttpExceptions: true
        });
        var code = res.getResponseCode();
        if (code === 200) {
          var data = JSON.parse(res.getContentText());
          var pred = (data.predictions || [])[0] || {};
          if (pred.bytesBase64Encoded) return pred.bytesBase64Encoded;
        } else if (code === 404) {
          cache = discoverModels_(true);
          imagen = pickBestImagenModel_(cache.models);
          native = pickBestNativeImageModel_(cache.models);
          break;
        } else if (code !== 429 && code !== 403 && code !== 503) {
          Logger.log('Imagen HTTP ' + code + ': ' + res.getContentText().slice(0, 200));
        }
      }
      if (native) {
        var nurl = 'https://generativelanguage.googleapis.com/v1beta/models/' +
          native + ':generateContent?key=' + encodeURIComponent(key);
        var nbody = {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['IMAGE'] }
        };
        var nres = UrlFetchApp.fetch(nurl, {
          method: 'post',
          contentType: 'application/json',
          payload: JSON.stringify(nbody),
          muteHttpExceptions: true
        });
        if (nres.getResponseCode() === 200) {
          var ndata = JSON.parse(nres.getContentText());
          var nparts = (((ndata.candidates || [])[0] || {}).content || {}).parts || [];
          for (var j = 0; j < nparts.length; j++) {
            if (nparts[j].inlineData && nparts[j].inlineData.data) return nparts[j].inlineData.data;
          }
        }
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Image waterfall                                                    */
/* ------------------------------------------------------------------ */

function fetchText_(url, options) {
  options = options || {};
  options.muteHttpExceptions = true;
  options.followRedirects = true;
  try {
    var res = UrlFetchApp.fetch(url, options);
    if (res.getResponseCode() >= 400) return null;
    return res.getContentText();
  } catch (e) {
    return null;
  }
}

function decodeEntities_(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function resolveArticleUrl_(link) {
  if (!link) return null;
  if (!/news\.google\.com/i.test(link)) return link;
  var html = fetchText_(link);
  if (!html) return link;
  var patterns = [
    /data-n-au="([^"]+)"/i,
    /<link[^>]+rel="canonical"[^>]+href="([^"]+)"/i,
    /<meta[^>]+property="og:url"[^>]+content="([^"]+)"/i,
    /<a[^>]+href="(https?:\/\/(?!news\.google)[^"]+)"[^>]*>/i
  ];
  for (var i = 0; i < patterns.length; i++) {
    var m = html.match(patterns[i]);
    if (m && m[1]) return decodeEntities_(m[1]);
  }
  return link;
}

function extractOgImage_(url) {
  var html = fetchText_(url);
  if (!html) return null;
  var patterns = [
    /<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image(?::src)?)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/i,
    /<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i
  ];
  for (var i = 0; i < patterns.length; i++) {
    var m = html.match(patterns[i]);
    if (m && m[1]) return decodeEntities_(m[1]);
  }
  return null;
}

function checkImage_(url) {
  if (!url) return { ok: false };
  try {
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) return { ok: false };
    var blob = res.getBlob();
    var bytes = blob.getBytes();
    if (bytes.length > 8 * 1024 * 1024) return { ok: false, reason: 'too large' };
    var dims = parseImageDimensions_(bytes, blob.getContentType());
    if (isLogoImage_(url, dims)) return { ok: false, dims: dims, reason: 'logo/low-res' };
    return { ok: true, dims: dims };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function wikimediaImage_(query) {
  var url = 'https://commons.wikimedia.org/w/api.php?action=query&format=json' +
    '&generator=search&gsrnamespace=6&gsrlimit=10&gsrsearch=' + encodeURIComponent(query) +
    '&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1280';
  var text = fetchText_(url);
  if (!text) return null;
  try {
    var data = JSON.parse(text);
    var pages = (data.query || {}).pages || {};
    var best = null;
    Object.keys(pages).forEach(function (id) {
      var page = pages[id];
      var info = (page.imageinfo || [])[0];
      if (!info) return;
      if (/Example\.(jpg|png|jpeg)/i.test(page.title || '')) return;
      if (!/^image\/(jpeg|png|webp)/.test(info.mime || '')) return;
      if ((info.width || 0) < 600) return;
      var area = (info.width || 0) * (info.height || 0);
      var u = info.thumburl || info.url;
      if (!best || area > best.area) best = { url: u, area: area };
    });
    return best ? best.url : null;
  } catch (e) {
    return null;
  }
}

function pexelsImage_(query) {
  var key = getProp_('PEXELS_API_KEY');
  if (!key) return null;
  var text = fetchText_('https://api.pexels.com/v1/search?per_page=5&orientation=landscape&query=' +
    encodeURIComponent(query), { headers: { Authorization: key } });
  if (!text) return null;
  try {
    var data = JSON.parse(text);
    var photos = data.photos || [];
    return photos.length ? (photos[0].src.large2x || photos[0].src.large) : null;
  } catch (e) {
    return null;
  }
}

function pixabayImage_(query) {
  var key = getProp_('PIXABAY_API_KEY');
  if (!key) return null;
  var text = fetchText_('https://pixabay.com/api/?key=' + encodeURIComponent(key) +
    '&image_type=photo&orientation=horizontal&safesearch=true&per_page=5&q=' + encodeURIComponent(query));
  if (!text) return null;
  try {
    var data = JSON.parse(text);
    var hits = data.hits || [];
    return hits.length ? (hits[0].largeImageURL || hits[0].webformatURL) : null;
  } catch (e) {
    return null;
  }
}

function getOrCreateFolder_(name) {
  var it = DriveApp.getFoldersByName(name);
  return it.hasNext() ? it.next() : DriveApp.createFolder(name);
}

function saveBlobToDrive_(blob, name) {
  var folder = getOrCreateFolder_('Samachar_AI_Images');
  var file = folder.createFile(blob.setName(name));
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (e) {
    Logger.log('Drive sharing failed: ' + e.message);
  }
  return 'https://lh3.googleusercontent.com/d/' + file.getId() + '=w1200';
}

function generateAiImage_(article) {
  var prompt = '3D editorial illustration for an Indian news article. Category: ' +
    article.category + '. Headline theme: ' + article.title +
    '. Cinematic depth of field, dramatic red and gold lighting, ultra detailed, ' +
    'photorealistic 3D render, no text, 16:9 composition.';
  var b64 = geminiImageBase64_(prompt);
  if (!b64) return null;
  var name = 'samachar-ai-' + Date.now() + '.png';
  var blob = Utilities.newBlob(Utilities.base64Decode(b64), 'image/png', name);
  return saveBlobToDrive_(blob, name);
}

function slidesRequest_(method, url, payload) {
  var params = {
    method: method,
    muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  };
  if (payload) {
    params.contentType = 'application/json';
    params.payload = JSON.stringify(payload);
  }
  var res = UrlFetchApp.fetch(url, params);
  if (res.getResponseCode() >= 400) {
    throw new Error('Slides API ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  }
  return JSON.parse(res.getContentText());
}

function makeBannerImage_(headline) {
  var W = 11430000; // 1200px @ 96dpi in EMU
  var H = 6000750;  // 630px  @ 96dpi in EMU
  var pres = slidesRequest_('post', 'https://slides.googleapis.com/v1/presentations', {
    title: 'Samachar AI Banner',
    pageSize: { width: { magnitude: W, unit: 'EMU' }, height: { magnitude: H, unit: 'EMU' } }
  });
  var pid = pres.presentationId;
  try {
    var slideId = pres.slides[0].objectId;
    var requests = [
      { createShape: { objectId: 'bg', shapeType: 'RECTANGLE', elementProperties: {
        pageObjectId: slideId,
        size: { width: { magnitude: W, unit: 'EMU' }, height: { magnitude: H, unit: 'EMU' } },
        transform: { scaleX: 1, scaleY: 1, translateX: 0, translateY: 0 }
      } } },
      { updateShapeProperties: { objectId: 'bg', shapeProperties: {
        shapeBackgroundFill: { solidFill: { color: { rgbColor: { red: 0.7215686, green: 0, blue: 0 } } } },
        outline: { propertyState: 'NOT_RENDERED' }
      }, fields: 'shapeBackgroundFill.solidFill.color,outline.propertyState' } },
      { createShape: { objectId: 'headline', shapeType: 'TEXT_BOX', elementProperties: {
        pageObjectId: slideId,
        size: { width: { magnitude: W - 1600000, unit: 'EMU' }, height: { magnitude: 3200000, unit: 'EMU' } },
        transform: { scaleX: 1, scaleY: 1, translateX: 800000, translateY: 1500000 }
      } } },
      { insertText: { objectId: 'headline', text: String(headline || 'समाचार'), insertionIndex: 0 } },
      { updateTextStyle: { objectId: 'headline', style: {
        bold: true,
        fontSize: { magnitude: 54, unit: 'PT' },
        fontFamily: 'Noto Sans Devanagari',
        foregroundColor: { opaqueColor: { rgbColor: { red: 1, green: 1, blue: 1 } } }
      }, fields: 'bold,fontSize,fontFamily,foregroundColor' } },
      { updateParagraphStyle: { objectId: 'headline', style: { alignment: 'CENTER' }, fields: 'alignment' } }
    ];
    slidesRequest_('post', 'https://slides.googleapis.com/v1/presentations/' + pid + ':batchUpdate',
      { requests: requests });
    var thumb = slidesRequest_('get', 'https://slides.googleapis.com/v1/presentations/' + pid +
      '/pages/' + slideId + '/thumbnail?thumbnailProperties.mimeType=PNG&thumbnailProperties.thumbnailSize=XLARGE');
    var bytes = UrlFetchApp.fetch(thumb.contentUrl, { muteHttpExceptions: true }).getBlob();
    var name = 'samachar-banner-' + Date.now() + '.png';
    return saveBlobToDrive_(bytes.setName(name), name);
  } finally {
    try { DriveApp.getFileById(pid).setTrashed(true); } catch (e) { Logger.log('trash slides: ' + e.message); }
  }
}

function buildArticleImage_(article) {
  try {
    var resolved = resolveArticleUrl_(article.link);
    var og = extractOgImage_(resolved);
    if (og) {
      var chk = checkImage_(og);
      if (chk.ok) return { url: og, source: 'og:image' };
      Logger.log('Layer1 rejected: ' + (chk.reason || 'unknown'));
    }
  } catch (e) { Logger.log('Layer1 error: ' + e.message); }

  try {
    var words = String(article.title || '').split(/\s+/).slice(0, 6).join(' ');
    var wm = wikimediaImage_(words) || wikimediaImage_(article.category + ' India');
    if (wm) return { url: wm, source: 'wikimedia' };
  } catch (e) { Logger.log('Layer2 wikimedia error: ' + e.message); }

  try { var px = pexelsImage_(article.title); if (px) return { url: px, source: 'pexels' }; } catch (e) {}
  try { var pb = pixabayImage_(article.title); if (pb) return { url: pb, source: 'pixabay' }; } catch (e) {}

  try { var ai = generateAiImage_(article); if (ai) return { url: ai, source: 'imagen' }; } catch (e) {
    Logger.log('Layer3 image error: ' + e.message);
  }

  try { var banner = makeBannerImage_(article.title); if (banner) return { url: banner, source: 'slides' }; } catch (e) {
    Logger.log('Layer4 banner error: ' + e.message);
  }
  return { url: '', source: 'none' };
}

/* ------------------------------------------------------------------ */
/* Blogger                                                            */
/* ------------------------------------------------------------------ */

function bloggerRequest_(method, path, payload) {
  var blogId = getProp_('BLOGGER_BLOG_ID');
  if (!blogId) throw new Error('BLOGGER_BLOG_ID not set');
  var url = 'https://www.googleapis.com/blogger/v3/blogs/' + blogId + path;
  var params = {
    method: method,
    muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
  };
  if (payload) {
    params.contentType = 'application/json';
    params.payload = JSON.stringify(payload);
  }
  var res = UrlFetchApp.fetch(url, params);
  return { code: res.getResponseCode(), text: res.getContentText() };
}

function publishToBlogger_(article) {
  try {
    var res = bloggerRequest_('post', '/posts/?isDraft=false', {
      kind: 'blogger#post',
      title: article.title,
      content: article.html,
      labels: article.tags
    });
    if (res.code >= 200 && res.code < 300) {
      var data = JSON.parse(res.text);
      return { ok: true, id: data.id, url: data.url };
    }
    return { ok: false, reason: 'HTTP ' + res.code + ': ' + res.text.slice(0, 200) };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function renderArticleHtml_(article) {
  var parts = [];
  if (article.imageUrl) {
    parts.push('<div style="text-align:center"><img src="' + article.imageUrl +
      '" alt="' + escapeHtml_(article.title) + '" style="max-width:100%;height:auto;border-radius:8px" /></div>');
  }
  parts.push('<p><strong>' + escapeHtml_(article.summary || '') + '</strong></p>');
  String(article.body || '').split(/\n{2,}/).forEach(function (para) {
    if (para.trim()) parts.push('<p>' + escapeHtml_(para.trim()) + '</p>');
  });
  parts.push('<p><em>स्रोत: ' + escapeHtml_(article.source || '') + '</em></p>');
  return parts.join('\n');
}

function escapeHtml_(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ------------------------------------------------------------------ */
/* Facebook / Instagram                                               */
/* ------------------------------------------------------------------ */

function fbRequest_(path, params, method) {
  var token = getProp_('FB_PAGE_ACCESS_TOKEN');
  var url = 'https://graph.facebook.com/' + FB_GRAPH_VERSION + path;
  var body = {};
  Object.keys(params || {}).forEach(function (k) { body[k] = params[k]; });
  body.access_token = token;
  var res = UrlFetchApp.fetch(url, {
    method: method || 'post',
    payload: body,
    muteHttpExceptions: true
  });
  var text = res.getContentText();
  var json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  return { code: res.getResponseCode(), json: json };
}

function fbGet_(path, params) {
  var token = getProp_('FB_PAGE_ACCESS_TOKEN');
  var qs = Object.keys(params || {}).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  }).join('&');
  var url = 'https://graph.facebook.com/' + FB_GRAPH_VERSION + path +
    (qs ? '?' + qs + '&' : '?') + 'access_token=' + encodeURIComponent(token);
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  var text = res.getContentText();
  var json;
  try { json = JSON.parse(text); } catch (e) { json = { raw: text }; }
  return { code: res.getResponseCode(), json: json };
}

function publishFacebookPhoto_(article, imageUrl) {
  var pageId = getProp_('FB_PAGE_ID');
  var token = getProp_('FB_PAGE_ACCESS_TOKEN');
  if (!pageId || !token) return { ok: false, reason: 'FB not configured' };

  if (!imageUrl) {
    var feed = fbRequest_('/' + pageId + '/feed', {
      message: article.fbCaption + '\n\n' + article.blogUrl
    });
    if (feed.code >= 200 && feed.code < 300) {
      return { ok: true, postId: extractFbPostId_(feed.json), comment: false };
    }
    return { ok: false, reason: 'feed HTTP ' + feed.code };
  }

  var res = fbRequest_('/' + pageId + '/photos', {
    url: imageUrl,
    caption: article.fbCaption,
    published: 'true'
  });
  if (!(res.code >= 200 && res.code < 300)) {
    tgSend_('❌ FB photo API error: ' + JSON.stringify(res.json).slice(0, 300));
    return { ok: false, reason: 'HTTP ' + res.code };
  }

  var targetId = extractFbPostId_(res.json);
  if (!targetId) {
    tgSend_('⚠️ FB photo published but no post_id/id returned');
    return { ok: false, reason: 'no post id' };
  }

  var comment = fbRequest_('/' + targetId + '/comments', {
    message: buildFirstComment_(article.blogUrl)
  });
  if (comment.code >= 200 && comment.code < 300) {
    tgSend_('✅ FB first comment posted on ' + targetId + '\n' + article.blogUrl);
    return { ok: true, postId: targetId, comment: true, commentId: comment.json.id };
  }
  tgSend_('❌ FB first comment API error on ' + targetId + ': ' +
    JSON.stringify(comment.json).slice(0, 300));
  return { ok: true, postId: targetId, comment: false, reason: 'comment HTTP ' + comment.code };
}

function publishInstagram_(article) {
  var igId = getProp_('IG_USER_ID');
  var token = getProp_('FB_PAGE_ACCESS_TOKEN');
  if (!igId || !token) return { ok: false, reason: 'IG not configured' };
  if (!article.imageUrl) return { ok: false, reason: 'no public image' };

  var create = fbRequest_('/' + igId + '/media', {
    image_url: article.imageUrl,
    caption: article.igCaption || article.fbCaption
  });
  if (!(create.code >= 200 && create.code < 300)) {
    tgSend_('⚠️ IG media create failed: ' + JSON.stringify(create.json).slice(0, 200));
    return { ok: false, reason: 'create HTTP ' + create.code };
  }
  var creationId = create.json.id;
  for (var i = 0; i < 10; i++) {
    Utilities.sleep(3000);
    var status = fbGet_('/' + creationId, { fields: 'status_code' });
    if (status.json && status.json.status_code === 'FINISHED') break;
    if (status.json && status.json.status_code === 'ERROR') {
      tgSend_('⚠️ IG media processing error');
      return { ok: false, reason: 'processing error' };
    }
  }
  var pub = fbRequest_('/' + igId + '/media_publish', { creation_id: creationId });
  if (pub.code >= 200 && pub.code < 300) {
    tgSend_('✅ Instagram published');
    return { ok: true, id: pub.json.id };
  }
  tgSend_('⚠️ IG publish failed: ' + JSON.stringify(pub.json).slice(0, 200));
  return { ok: false, reason: 'publish HTTP ' + pub.code };
}

/* ------------------------------------------------------------------ */
/* X (Twitter) — OAuth 1.0a                                           */
/* ------------------------------------------------------------------ */

function rfc3986_(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

function postToX_(article) {
  var ck = getProp_('X_API_KEY') || getProp_('TWITTER_API_KEY');
  var cs = getProp_('X_API_SECRET') || getProp_('TWITTER_API_SECRET');
  var at = getProp_('X_ACCESS_TOKEN') || getProp_('TWITTER_ACCESS_TOKEN');
  var as = getProp_('X_ACCESS_SECRET') || getProp_('TWITTER_ACCESS_SECRET');
  if (!ck || !cs || !at || !as) return { ok: false, reason: 'X not configured' };

  var url = 'https://api.twitter.com/2/tweets';
  var text = (article.title + '\n' + article.blogUrl).slice(0, 270);
  var oauth = {
    oauth_consumer_key: ck,
    oauth_nonce: Utilities.getUuid().replace(/-/g, ''),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: at,
    oauth_version: '1.0'
  };
  var paramString = Object.keys(oauth).sort().map(function (k) {
    return rfc3986_(k) + '=' + rfc3986_(oauth[k]);
  }).join('&');
  var base = 'POST&' + rfc3986_(url) + '&' + rfc3986_(paramString);
  var signingKey = rfc3986_(cs) + '&' + rfc3986_(as);
  oauth.oauth_signature = Utilities.base64Encode(
    Utilities.computeHmacSha1Signature(base, signingKey)
  );
  var header = 'OAuth ' + Object.keys(oauth).sort().map(function (k) {
    return rfc3986_(k) + '="' + rfc3986_(oauth[k]) + '"';
  }).join(', ');
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: header },
    payload: JSON.stringify({ text: text }),
    muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) return { ok: true };
  return { ok: false, reason: 'HTTP ' + res.getResponseCode() };
}

/* ------------------------------------------------------------------ */
/* 3D video dispatch (GitHub Actions)                                 */
/* ------------------------------------------------------------------ */

function dispatchVideo_(article) {
  var repo = getProp_('GITHUB_REPO');
  var token = getProp_('GITHUB_TOKEN');
  var workflow = getProp_('GITHUB_WORKFLOW_FILE', 'maker.yml');
  if (!repo || !token) return { ok: false, reason: 'GitHub not configured' };
  var res = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + repo + '/actions/workflows/' + workflow + '/dispatches',
    {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      payload: JSON.stringify({
        ref: getProp_('GITHUB_REF', 'main'),
        inputs: {
          topic: article.title,
          category: article.category,
          blog_url: article.blogUrl || ''
        }
      }),
      muteHttpExceptions: true
    }
  );
  var code = res.getResponseCode();
  if (code === 204 || code === 200) return { ok: true };
  tgSend_('⚠️ Video dispatch failed HTTP ' + code + ': ' + res.getContentText().slice(0, 200));
  return { ok: false, reason: 'HTTP ' + code };
}

/* ------------------------------------------------------------------ */
/* News ingestion + article generation                                */
/* ------------------------------------------------------------------ */

function cleanFeedTitle_(title) {
  return String(title || '').replace(/\s+-\s+[^-]+$/, '').trim();
}

function fetchNewsItems_() {
  var items = [];
  Object.keys(CATEGORY_QUERIES).forEach(function (category) {
    var url = 'https://news.google.com/rss/search?q=' +
      encodeURIComponent(CATEGORY_QUERIES[category] + ' when:1d') + '&hl=hi&gl=IN&ceid=IN:hi';
    var xml = fetchText_(url);
    if (!xml) return;
    try {
      var doc = XmlService.parse(xml);
      var channel = doc.getRootElement().getChild('channel');
      var entries = channel ? channel.getChildren('item') : [];
      entries.forEach(function (it) {
        var sourceEl = it.getChild('source');
        items.push({
          title: cleanFeedTitle_(it.getChildText('title')),
          link: it.getChildText('link'),
          pubDate: it.getChildText('pubDate'),
          source: sourceEl ? sourceEl.getText() : '',
          category: category
        });
      });
    } catch (e) {
      Logger.log('RSS parse error ' + category + ': ' + e.message);
    }
  });
  var seen = {};
  var out = [];
  items.forEach(function (it) {
    var key = normalizeTitle_(it.title);
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(it);
  });
  return out;
}

function parseJsonLoose_(raw) {
  if (!raw) return null;
  var text = String(raw).replace(/```json/gi, '').replace(/```/g, '').trim();
  var start = text.indexOf('{');
  var end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch (e) { return null; }
}

function buildArticle_(item) {
  var prompt = [
    'You are a senior Hindi news editor for Samachar AI.',
    'Write a factual, engaging Hindi news article about the item below.',
    'Return STRICT JSON only, no markdown, with keys:',
    'title (Hindi headline, max 90 chars), summary (2 sentences), body (4-6 paragraphs separated by blank lines),',
    'tags (array of 4 short Hindi/English keywords), fbCaption (Hindi social caption with 2 hashtags),',
    'igCaption (Hindi caption with 4 hashtags).',
    '',
    'Category: ' + item.category,
    'Source headline: ' + item.title,
    'Source: ' + (item.source || 'unknown'),
    'Link: ' + item.link
  ].join('\n');

  var parsed = null;
  try {
    parsed = parseJsonLoose_(geminiGenerate_(prompt, {
      temperature: 0.9,
      responseMimeType: 'application/json',
      maxOutputTokens: 4096
    }));
  } catch (e) {
    Logger.log('Article generation failed: ' + e.message);
    tgSend_('⚠️ Gemini article failed, using fallback: ' + e.message);
  }

  var title = (parsed && parsed.title) || item.title;
  var summary = (parsed && parsed.summary) || ('स्रोत: ' + (item.source || 'समाचार एजेंसी'));
  var body = (parsed && parsed.body) || (item.title + '\n\n' + summary);
  var tags = parsed && Array.isArray(parsed.tags) && parsed.tags.length ? parsed.tags : [item.category];
  var fbCaption = (parsed && parsed.fbCaption) || (title + '\n\n#' + item.category + ' #SamacharAI');
  var igCaption = (parsed && parsed.igCaption) || (fbCaption + ' #News #India #HindiNews');

  return {
    title: title,
    summary: summary,
    body: body,
    tags: tags,
    fbCaption: fbCaption,
    igCaption: igCaption,
    category: item.category,
    source: item.source,
    link: item.link,
    imageUrl: '',
    blogUrl: '',
    html: ''
  };
}

/* ------------------------------------------------------------------ */
/* Telegram                                                           */
/* ------------------------------------------------------------------ */

function tgSend_(text) {
  var token = getProp_('TELEGRAM_BOT_TOKEN');
  var chat = getProp_('TELEGRAM_CHAT_ID');
  if (!token || !chat) return false;
  try {
    var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'post',
      payload: {
        chat_id: chat,
        text: String(text).slice(0, 3900),
        parse_mode: 'HTML',
        disable_web_page_preview: 'true'
      },
      muteHttpExceptions: true
    });
    return res.getResponseCode() === 200;
  } catch (e) {
    Logger.log('Telegram error: ' + e.message);
    return false;
  }
}

function tgReply_(chatId, text) {
  var token = getProp_('TELEGRAM_BOT_TOKEN');
  if (!token || !chatId) return;
  UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'post',
    payload: { chat_id: chatId, text: String(text).slice(0, 3900), disable_web_page_preview: 'true' },
    muteHttpExceptions: true
  });
}

/* ------------------------------------------------------------------ */
/* Main pipeline                                                      */
/* ------------------------------------------------------------------ */

function runNewsPipeline() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    tgSend_('⏳ Pipeline already running, skipping this tick');
    return { ok: false, reason: 'locked' };
  }
  try {
    pruneState_();
    var daily = getDailyState_();
    var blogRemaining = Math.max(0, DAILY_BLOG_LIMIT - (daily.blog || 0));
    var videoRemaining = Math.max(0, DAILY_VIDEO_LIMIT - (daily.video || 0));
    if (blogRemaining <= 0 && videoRemaining <= 0) {
      tgSend_('🛑 Daily limits reached (blog ' + DAILY_BLOG_LIMIT + ', video ' + DAILY_VIDEO_LIMIT + ')');
      return { ok: true, published: 0, videos: 0, reason: 'daily_limit' };
    }

    var items = fetchNewsItems_();
    var published = 0;
    var videos = 0;

    for (var i = 0; i < items.length && published < blogRemaining; i++) {
      var item = items[i];
      if (!shouldAutoPublish_(item.category)) continue;
      if (isSeen_(item.title)) continue;
      if (cooldownActive_(item.category)) continue;

      try {
        var article = buildArticle_(item);
        var image = buildArticleImage_(article);
        article.imageUrl = image.url;
        article.html = renderArticleHtml_(article);

        var blog = publishToBlogger_(article);
        if (!blog.ok) {
          tgSend_('❌ Blogger publish failed [' + item.category + ']: ' + blog.reason);
          markSeen_(item.title);
          continue;
        }
        article.blogUrl = blog.url;

        var fb = publishFacebookPhoto_(article, article.imageUrl);
        var ig = publishInstagram_(article);
        var x = postToX_(article);

        if (videos < videoRemaining) {
          var video = dispatchVideo_(article);
          if (video.ok) {
            videos++;
            bumpDaily_('video');
          }
        }

        markSeen_(item.title);
        bumpDaily_('blog');
        bumpDaily_('social');
        touchCooldown_(item.category);
        published++;

        tgSend_('✅ <b>' + escapeHtml_(article.title) + '</b>\n' +
          '🗂 ' + item.category + ' | 🖼 ' + image.source + '\n' +
          '📝 ' + blog.url + '\n' +
          '📘 FB: ' + (fb.ok ? (fb.comment ? 'photo + first comment' : 'photo (comment failed)') : fb.reason) + '\n' +
          '📸 IG: ' + (ig.ok ? 'published' : ig.reason) + '\n' +
          '🐦 X: ' + (x.ok ? 'posted' : x.reason));
      } catch (e) {
        Logger.log('Item failure: ' + e.message + '\n' + e.stack);
        tgSend_('⚠️ Item skipped: ' + e.message);
      }
    }

    tgSend_('📊 Pipeline complete — published ' + published + ', videos ' + videos +
      ', blog remaining ' + Math.max(0, blogRemaining - published) +
      ', video remaining ' + Math.max(0, videoRemaining - videos));
    return { ok: true, published: published, videos: videos };
  } catch (e) {
    Logger.log('Pipeline error: ' + e.message + '\n' + e.stack);
    tgSend_('🔥 Pipeline error: ' + e.message);
    throw e;
  } finally {
    lock.releaseLock();
  }
}

/* ------------------------------------------------------------------ */
/* Telegram commands + property hygiene                               */
/* ------------------------------------------------------------------ */

function handleCleanProps_() {
  var props = PropertiesService.getScriptProperties();
  var all = props.getProperties();
  var toDelete = planPropertyPrune_(Object.keys(all));
  toDelete.forEach(function (k) { props.deleteProperty(k); });
  var remaining = Object.keys(props.getProperties());
  var stateCount = remaining.filter(function (k) { return k.indexOf('STATE_') === 0; }).length;
  var msg = '🧹 cleanprops: deleted ' + toDelete.length + ', remaining ' + remaining.length +
    ' (state keys: ' + stateCount + ')';
  if (toDelete.length) msg += '\nRemoved: ' + toDelete.slice(0, 25).join(', ');
  return msg;
}

function handleClearDrafts_() {
  var props = PropertiesService.getScriptProperties();
  var deletedProps = 0;
  Object.keys(props.getProperties()).forEach(function (k) {
    if (STATE_KEYS.indexOf(k) !== -1) return;
    if (/^(DRAFT_|QUEUE_|PENDING_|TMP_|CACHE_|SEEN_|COUNT_|ARTICLE_)/i.test(k)) {
      props.deleteProperty(k);
      deletedProps++;
    }
  });

  var deletedPosts = 0;
  var note = '';
  var blogId = getProp_('BLOGGER_BLOG_ID');
  if (blogId) {
    try {
      var list = bloggerRequest_('get', '/posts?status=draft&maxResults=50', null);
      if (list.code === 200) {
        var data = JSON.parse(list.text);
        (data.items || []).forEach(function (post) {
          var del = bloggerRequest_('delete', '/posts/' + post.id, null);
          if (del.code >= 200 && del.code < 300) deletedPosts++;
        });
      } else {
        note = ' (Blogger list HTTP ' + list.code + ')';
      }
    } catch (e) {
      note = ' (' + e.message + ')';
    }
  } else {
    note = ' (BLOGGER_BLOG_ID not set)';
  }
  return '🧹 cleardrafts: removed ' + deletedProps + ' stale props, ' + deletedPosts + ' Blogger drafts' + note;
}

function statusReport_() {
  var daily = getDailyState_();
  var props = PropertiesService.getScriptProperties().getProperties();
  var stateCount = Object.keys(props).filter(function (k) { return k.indexOf('STATE_') === 0; }).length;
  var model = 'unknown';
  try {
    var cache = readModelCache_();
    if (cache) model = pickNewestTextModel_(cache.models) || 'unknown';
  } catch (e) {}
  return [
    '📊 Samachar AI status',
    '📅 ' + daily.date + ' — blog ' + (daily.blog || 0) + '/' + DAILY_BLOG_LIMIT +
      ', video ' + (daily.video || 0) + '/' + DAILY_VIDEO_LIMIT,
    '🗂 properties: ' + Object.keys(props).length + ' total, ' + stateCount + ' state',
    '🧠 model: ' + model,
    '🔑 gemini keys: ' + getGeminiKeys_().length,
    '👀 seen titles: ' + getSeenTitles_().length + '/' + SEEN_TITLES_MAX,
    '🌐 ' + getWebAppUrl_()
  ].join('\n');
}

function handleTelegramUpdate_(update) {
  var message = update.message || update.edited_message || null;
  if (!message || !message.text) return 'ignored';
  var chatId = String((message.chat || {}).id || '');
  var expected = getProp_('TELEGRAM_CHAT_ID');
  if (expected && chatId !== String(expected)) {
    Logger.log('Ignoring Telegram command from unauthorized chat ' + chatId);
    return 'unauthorized';
  }
  var text = String(message.text).trim();
  var command = text.split(/\s+/)[0].toLowerCase().replace(/@.*$/, '');
  var reply;

  switch (command) {
    case '/start':
    case '/help':
      reply = '🤖 Samachar AI commands:\n' +
        '/status — pipeline status\n' +
        '/publish — run pipeline now\n' +
        '/cleanprops — prune junk Script Properties\n' +
        '/cleardrafts — remove stale drafts/queue props\n' +
        '/selfcheck — validate configuration';
      break;
    case '/status':
      reply = statusReport_();
      break;
    case '/cleanprops':
      reply = handleCleanProps_();
      break;
    case '/cleardrafts':
      reply = handleClearDrafts_();
      break;
    case '/selfcheck':
      reply = JSON.stringify(runSelfCheck(), null, 2);
      break;
    case '/publish':
      tgReply_(chatId, '🚀 Pipeline started…');
      var result = runNewsPipeline();
      reply = '✅ Done: published ' + (result.published || 0) + ', videos ' + (result.videos || 0);
      break;
    default:
      reply = 'Unknown command. Try /help';
  }
  tgReply_(chatId, reply);
  return 'handled:' + command;
}

/* ------------------------------------------------------------------ */
/* Web app entry points                                               */
/* ------------------------------------------------------------------ */

function doGet(e) {
  var payload = {
    ok: true,
    service: 'Samachar AI',
    time: new Date().toISOString(),
    webAppUrl: getWebAppUrl_(),
    daily: getDailyState_(),
    seenTitles: getSeenTitles_().length,
    stateKeys: Object.keys(PropertiesService.getScriptProperties().getProperties())
      .filter(function (k) { return k.indexOf('STATE_') === 0; })
  };
  return ContentService.createTextOutput(JSON.stringify(payload, null, 2))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { body = {}; }

  if (body.message || body.edited_message) {
    var outcome = handleTelegramUpdate_(body);
    return ContentService.createTextOutput(JSON.stringify({ ok: true, outcome: outcome }))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var action = (e && e.parameter && e.parameter.action) || body.action || '';
  var secret = getProp_('WEBHOOK_SECRET');
  var provided = (e && e.parameter && e.parameter.secret) || body.secret || '';
  if (secret && provided !== secret) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: 'unauthorized' }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  if (action === 'publish') {
    var result = runNewsPipeline();
    return ContentService.createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  }
  if (action === 'cleanprops') {
    return ContentService.createTextOutput(JSON.stringify({ ok: true, message: handleCleanProps_() }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  return ContentService.createTextOutput(JSON.stringify({ ok: true, message: 'Samachar AI webhook ready' }))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ------------------------------------------------------------------ */
/* Self-check + setup                                                 */
/* ------------------------------------------------------------------ */

function runSelfCheck() {
  var checks = [];
  function check(name, fn) {
    try {
      var result = fn();
      checks.push({ name: name, ok: result.ok !== false, detail: result.detail === undefined ? result : result.detail });
    } catch (e) {
      checks.push({ name: name, ok: false, detail: e.message });
    }
  }

  check('web_app_url_locked', function () {
    var url = getWebAppUrl_();
    return { ok: url === DEPLOYED_WEB_APP_URL, detail: url };
  });
  check('state_keys_at_most_three', function () {
    var keys = Object.keys(PropertiesService.getScriptProperties().getProperties())
      .filter(function (k) { return k.indexOf('STATE_') === 0; });
    return { ok: keys.length <= 3, detail: keys };
  });
  check('seen_titles_capped', function () {
    var seen = getSeenTitles_();
    return { ok: seen.length <= SEEN_TITLES_MAX, detail: seen.length };
  });
  check('state_json_valid', function () {
    var props = PropertiesService.getScriptProperties();
    var bad = [];
    STATE_KEYS.forEach(function (k) {
      var raw = props.getProperty(k);
      if (raw === null) return;
      try { JSON.parse(raw); } catch (e) { bad.push(k); }
    });
    return { ok: bad.length === 0, detail: bad };
  });
  check('all_categories_auto_publish', function () {
    var blocked = ALL_CATEGORIES.filter(function (c) { return !shouldAutoPublish_(c); });
    return { ok: blocked.length === 0, detail: blocked };
  });
  check('gemini_keys_present', function () {
    var keys = getGeminiKeys_();
    return { ok: keys.length >= 1, detail: keys.length };
  });
  check('property_budget', function () {
    var all = Object.keys(PropertiesService.getScriptProperties().getProperties());
    var prune = planPropertyPrune_(all);
    return { ok: all.length <= 30, detail: { total: all.length, pruneable: prune.length } };
  });
  check('fb_first_comment_contract', function () {
    var postId = extractFbPostId_({ id: '1', post_id: '2_3' });
    var comment = buildFirstComment_('https://example.com/post');
    return { ok: postId === '2_3' && comment.indexOf('पूरी खबर पढ़ें 👇') === 0, detail: { postId: postId } };
  });
  check('model_discovery', function () {
    var models = [
      { name: 'models/gemini-2.0-flash' },
      { name: 'models/gemini-2.5-flash-preview-05-20' },
      { name: 'models/gemini-1.5-pro' },
      { name: 'models/imagen-3.0-generate-002' }
    ];
    var text = pickNewestTextModel_(models);
    var imagen = pickBestImagenModel_(models);
    return { ok: !!text && !!imagen, detail: { text: text, imagen: imagen } };
  });
  check('image_dimension_parser', function () {
    var png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      0, 0, 0x04, 0xb0, 0, 0, 0x02, 0x1c];
    var dims = parseImageDimensions_(png, 'image/png');
    return { ok: !!dims && dims.width === 1200 && dims.height === 540, detail: dims };
  });
  check('logo_blocker', function () {
    return {
      ok: isLogoImage_('https://x/logo.png', { width: 1200, height: 600 }) === true &&
          isLogoImage_('https://x/photo.jpg', { width: 1200, height: 600 }) === false &&
          isLogoImage_('https://x/photo.jpg', { width: 300, height: 200 }) === true,
      detail: 'ok'
    };
  });

  var report = {
    ok: checks.every(function (c) { return c.ok; }),
    generatedAt: new Date().toISOString(),
    checks: checks
  };
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

function installTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runNewsPipeline') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runNewsPipeline').timeBased().everyMinutes(15).create();
}

function setup() {
  setProp_('WEB_APP_URL', getProp_('WEB_APP_URL', DEPLOYED_WEB_APP_URL));
  STATE_KEYS.forEach(function (k) {
    if (PropertiesService.getScriptProperties().getProperty(k) === null) {
      stateWrite_(k, k === 'STATE_SEEN_TITLES' ? [] : {});
    }
  });
  installTriggers_();
  var url = getWebAppUrl_();
  try { url = ScriptApp.getService().getUrl() || url; } catch (e) {}
  return { ok: true, webAppUrl: url, selfCheck: runSelfCheck() };
}

function setTelegramWebhook() {
  var token = getProp_('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN not set');
  var url = getProp_('WEB_APP_URL', DEPLOYED_WEB_APP_URL);
  try { url = ScriptApp.getService().getUrl() || url; } catch (e) {}
  var res = UrlFetchApp.fetch('https://api.telegram.org/bot' + token +
    '/setWebhook?url=' + encodeURIComponent(url), { muteHttpExceptions: true });
  return res.getContentText();
}
