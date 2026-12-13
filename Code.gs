/**
 * Samachar Of Times — Bikaner, Rajasthan
 * Google Apps Script automation: Telegram CEO console → Gemini drafting →
 * Blogger + Meta + X publishing → GitHub Actions YouTube Shorts factory.
 *
 * Required Script Properties (Project Settings → Script Properties):
 *   TELEGRAM_TOKEN, ADMIN_CHAT_ID, GEMINI_API_KEY, BLOG_ID,
 *   FB_PAGE_ID, IG_USER_ID, META_ACCESS_TOKEN,
 *   X_CLIENT_ID, X_CLIENT_SECRET, X_REFRESH_TOKEN,
 *   GITHUB_TOKEN, GITHUB_REPO, WEB_APP_EXEC_URL (optional; defaults to the
 *   built-in /exec web app URL)
 *
 * Optional Script Properties:
 *   GEMINI_API_KEY_1, GEMINI_API_KEY_2... and GEMINI_KEY, GEMINI_KEY_1...
 *   (every matching key rotates on 429/403/503),
 *   BLOG_URL, BLOGGER_ACCESS_TOKEN, GOOGLE_ACCESS_TOKEN,
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN,
 *   PIXABAY_API_KEY, PEXELS_API_KEY, TELEGRAM_WEBHOOK_SECRET
 *
 * Gemini text, Imagen and Gemini image models are auto-discovered from the
 * live /v1beta/models catalog and cached for 24 hours. No model version is
 * hardcoded; deprecated models are refreshed automatically on HTTP 404.
 *
 * Required OAuth scopes when using ScriptApp.getOAuthToken() for Blogger:
 *   https://www.googleapis.com/auth/blogger
 *   https://www.googleapis.com/auth/script.external_request
 *   https://www.googleapis.com/auth/script.scriptapp
 *
 * Deploy the web app with access "Anyone" and execute as "Me". The built-in
 * /exec URL is used automatically; send /setup <custom_url> to override it.
 * Never use ScriptApp.getService().getUrl() because it can return a /dev URL
 * that Telegram cannot call.
 */

var VERSION = '2026.12.10-autopilot-3d';

var DEFAULT_ADMIN_CHAT_ID = '688027594';
var DEFAULT_BLOG_URL = 'https://samacharoftimes.blogspot.com';
var DEFAULT_GITHUB_REPO = 'samacharoftimes/samachar-video-factory';
var DEFAULT_WEB_APP_EXEC_URL = 'https://script.google.com/macros/s/AKfycbwTEnryhqqg_jm00AAO10KGvedAz71-v7G50On88cuyNsaps27RRXFMfRf5GoA82Mbd/exec';
var ENABLE_INSTAGRAM_PHOTO_POSTS = false; // Reels are published by GitHub Actions.
var IMAGE_DRIVE_FOLDER_NAME = 'Samachar_AI_Images';
var STATE_SEEN_TITLES_KEY = 'STATE_SEEN_TITLES';
var STATE_DAILY_COUNTS_KEY = 'STATE_DAILY_COUNTS';
var STATE_COOLDOWNS_KEY = 'STATE_COOLDOWNS';
var SEEN_TITLES_LIMIT = 40;
var USED_IMAGE_LIMIT = 60;
var DRAFT_LIMIT = 6;
var DRAFT_CACHE_SECONDS = 21600;
var MODEL_CACHE_MS = 24 * 60 * 60 * 1000;
var DAILY_VIDEO_LIMIT = 8;
var DAILY_BLOG_CAP = 20;
var DAILY_BLOG_LIMIT = DAILY_BLOG_CAP;
var VIDEO_CATEGORY_RE = /india|world|tech|technology|entertainment|sport|cricket|business|financ|politics|astrolog|bollywood/i;
var USER_AGENT = 'SamacharOfTimesBot/1.0 (+https://samacharoftimes.blogspot.com)';
var MIN_IMAGE_DIMENSION = 400;
var PLACEHOLDER_IMAGE_RE = /(?:(?:example|test)\.(?:jpe?g|png|gif)|placeholder|dummy|test[-_]?(?:image|photo)|favicon|sprite|1x1|spacer|pixel\.gif|no[-_]?image|default[-_]?image)/i;
var GENERIC_GOOGLE_IMAGE_RE = /(?:gstatic\.com|google\.com\/images|googlelogo|news\.google\.com\/.*(?:logo|icon))/i;
var WIKIMEDIA_FALLBACK_IMAGE = 'https://upload.wikimedia.org/wikipedia/commons/4/45/India_Gate.jpg';
var LAST_IMAGE_INFO_ = { layer: '', url: '', errors: [] };

var RSS_FEEDS = [
  {
    key: 'india',
    name: 'India',
    url: 'https://news.google.com/rss/search?q=India+when:1d&hl=en-IN&gl=IN&ceid=IN:en'
  },
  {
    key: 'world',
    name: 'World',
    url: 'https://news.google.com/rss/search?q=World+News+when:1d&hl=en-IN&gl=IN&ceid=IN:en'
  },
  {
    key: 'tech',
    name: 'Tech',
    url: 'https://news.google.com/rss/search?q=Technology+India+when:1d&hl=en-IN&gl=IN&ceid=IN:en'
  },
  {
    key: 'business',
    name: 'Business',
    url: 'https://news.google.com/rss/search?q=Business+India+when:1d&hl=en-IN&gl=IN&ceid=IN:en'
  },
  {
    key: 'entertainment',
    name: 'Entertainment',
    url: 'https://news.google.com/rss/search?q=Bollywood+OR+Entertainment+when:1d&hl=en-IN&gl=IN&ceid=IN:en'
  },
  {
    key: 'sports',
    name: 'Sports',
    url: 'https://news.google.com/rss/search?q=Sports+India+OR+Cricket+when:1d&hl=en-IN&gl=IN&ceid=IN:en'
  }
];

var HELP_TEXT = [
  '<b>Samachar Of Times — CEO Console</b>',
  'Bikaner, Rajasthan · News → Blog → Social → YouTube Shorts',
  '',
  '<b>Commands</b>',
  '/scout — scan India, World, Tech, Business, Entertainment &amp; Sports RSS now',
  '/write &lt;topic&gt; — write and route a story',
  '/drafts — show legacy pending approvals',
  '/cleardrafts — remove every cached draft and draft index entry',
  '/cleanprops — prune legacy Script Properties and keep config + 3 state keys',
  '/status — configuration and trigger health',
  '/setup [custom /exec URL] — install 15-minute auto-scout and Telegram webhook',
  '/clear — reset assistant memory',
  '/id — show this chat id',
  '',
  '🎙 Send a voice note to dictate a story.',
  '💬 Any other message chats with your CEO assistant.',
  '',
  '100% auto-pilot: every news category publishes immediately, up to 20 blog/social posts and 8 video dispatches per day. Dynamic state is stored only in STATE_SEEN_TITLES, STATE_DAILY_COUNTS, and STATE_COOLDOWNS.'
].join('\n');

var __SOT_CONFIG = null;

// ===========================================================================
// Configuration
// ===========================================================================
function getProps_() {
  return PropertiesService.getScriptProperties();
}

function readProp_(name, fallback) {
  try {
    var value = getProps_().getProperty(name);
    if (value === null || value === undefined) return fallback;
    value = String(value).trim();
    return value === '' ? fallback : value;
  } catch (err) {
    return fallback;
  }
}

// ---------------------------------------------------------------------------
// Consolidated dynamic state: exactly three JSON Script Properties.
// ---------------------------------------------------------------------------
function readState_(key, fallback) {
  try {
    var raw = getProps_().getProperty(key);
    if (!raw) return fallback;
    var parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    return fallback;
  }
}

function writeState_(key, value) {
  try {
    getProps_().setProperty(key, JSON.stringify(value));
    return true;
  } catch (err) {
    notifyStep(getConfig().ADMIN_CHAT_ID, 'State write (' + key + ')', err);
    return false;
  }
}

function getSeenTitlesState_() {
  var list = readState_(STATE_SEEN_TITLES_KEY, []);
  if (!Array.isArray(list)) list = [];
  return list.filter(function (title) {
    return typeof title === 'string' && title;
  }).map(function (title) {
    return String(title).slice(0, 180);
  }).slice(0, SEEN_TITLES_LIMIT);
}

function getDailyCountsState_() {
  var today = getIstDateKey_();
  var state = readState_(STATE_DAILY_COUNTS_KEY, {});
  if (!state || typeof state !== 'object') state = {};
  if (String(state.date || '') !== today) {
    state = { date: today, blog: 0, video: 0, updatedAt: Date.now() };
    writeState_(STATE_DAILY_COUNTS_KEY, state);
  }
  state.blog = Math.max(0, parseInt(state.blog || '0', 10) || 0);
  state.video = Math.max(0, parseInt(state.video || '0', 10) || 0);
  return state;
}

function saveDailyCountsState_(state) {
  state = state || {};
  state.updatedAt = Date.now();
  writeState_(STATE_DAILY_COUNTS_KEY, state);
  return state;
}

function getCooldownsState_() {
  var state = readState_(STATE_COOLDOWNS_KEY, {});
  if (!state || typeof state !== 'object') state = {};
  if (!Array.isArray(state.usedImages)) state.usedImages = [];
  if (!Array.isArray(state.drafts)) state.drafts = [];
  if (!state.modelCache || typeof state.modelCache !== 'object') state.modelCache = {};
  return state;
}

function saveCooldownsState_(state) {
  state = state || {};
  state.updatedAt = Date.now();
  writeState_(STATE_COOLDOWNS_KEY, state);
  return state;
}

function updateCooldownsState_(mutator) {
  var state = getCooldownsState_();
  if (typeof mutator === 'function') mutator(state);
  saveCooldownsState_(state);
  return state;
}

function getCooldown_(name, fallback) {
  var state = getCooldownsState_();
  var value = state[name];
  return value === undefined || value === null ? fallback : value;
}

function setCooldown_(name, value) {
  updateCooldownsState_(function (state) { state[name] = value; });
  return value;
}

function isConfigPropertyKey_(key) {
  return /^(?:GEMINI_|FB_|IG_|X_|TWITTER_|BLOGGER_|BLOG_|TELEGRAM_|TG_|GITHUB_|WEB_APP_|WEBHOOK_|GOOGLE_|STATE_|ADMIN_|META_|PIXABAY_|PEXELS_|YT_)/i.test(String(key || ''));
}

function isLegacyDynamicPropertyKey_(key) {
  return /^GEMINI_(?:TEXT|IMAGE|VIDEO)_MODELS_[A-Z0-9]+_(?:JSON|TS)$/i.test(String(key || ''));
}

function migrateLegacyState_(props) {
  try {
    var seen = readState_(STATE_SEEN_TITLES_KEY, []);
    if (!Array.isArray(seen) || !seen.length) {
      var oldSeen = props.getProperty('SCOUT_HISTORY_LIST');
      if (oldSeen) {
        var parsedSeen = JSON.parse(oldSeen);
        if (Array.isArray(parsedSeen) && parsedSeen.length) {
          writeState_(STATE_SEEN_TITLES_KEY, parsedSeen.slice(0, SEEN_TITLES_LIMIT).map(function (t) {
            return String(t).slice(0, 180);
          }));
        }
      }
    }
  } catch (err) {}

  try {
    var daily = readState_(STATE_DAILY_COUNTS_KEY, {});
    if (!daily || !daily.date) {
      var date = props.getProperty('DAILY_BLOG_DATE') || props.getProperty('DAILY_VIDEO_DATE') || getIstDateKey_();
      var blog = parseInt(props.getProperty('DAILY_BLOG_COUNT') || '0', 10) || 0;
      var video = parseInt(props.getProperty('DAILY_VIDEO_COUNT') || '0', 10) || 0;
      if (blog || video) {
        writeState_(STATE_DAILY_COUNTS_KEY, { date: date, blog: blog, video: video, updatedAt: Date.now() });
      }
    }
  } catch (err2) {}

  try {
    var cooldowns = getCooldownsState_();
    if (!cooldowns.usedImages.length) {
      var oldImages = props.getProperty('USED_IMAGE_URLS');
      if (oldImages) {
        var parsedImages = JSON.parse(oldImages);
        if (Array.isArray(parsedImages)) cooldowns.usedImages = parsedImages.slice(-USED_IMAGE_LIMIT);
      }
    }
    if (!cooldowns.feedCursor) {
      cooldowns.feedCursor = parseInt(props.getProperty('SCOUT_FEED_CURSOR') || '0', 10) || 0;
    }
    if (!cooldowns.imageFolderId) {
      cooldowns.imageFolderId = props.getProperty('IMAGE_DRIVE_FOLDER_ID') || '';
    }
    if (!cooldowns.lastAutoBlogAt) {
      cooldowns.lastAutoBlogAt = parseInt(props.getProperty('LAST_AUTO_BLOG_TS') || '0', 10) || 0;
    }
    if (!cooldowns.autoScoutIntervalMinutes) {
      cooldowns.autoScoutIntervalMinutes = parseInt(props.getProperty('AUTO_SCOUT_INTERVAL_MINUTES') || '0', 10) || 0;
    }
    saveCooldownsState_(cooldowns);
  } catch (err3) {}
}

function cleanProperties_() {
  var props = getProps_();
  migrateLegacyState_(props);
  var all = {};
  try { all = props.getProperties() || {}; } catch (err) {}
  var removed = [];
  var keys = Object.keys(all);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (isLegacyDynamicPropertyKey_(key)
        || (/^STATE_/i.test(key) && [STATE_SEEN_TITLES_KEY, STATE_DAILY_COUNTS_KEY, STATE_COOLDOWNS_KEY].indexOf(key) === -1)) {
      try {
        props.deleteProperty(key);
        removed.push(key);
      } catch (legacyErr) {}
      continue;
    }
    if (isConfigPropertyKey_(key)) continue;
    try {
      props.deleteProperty(key);
      removed.push(key);
    } catch (deleteErr) {}
  }
  return removed;
}

function getPropertyCount_() {
  try {
    return Object.keys(getProps_().getProperties() || {}).length;
  } catch (err) {
    return -1;
  }
}

function sanitizeWebAppExecUrl_(value) {
  var url = String(value || '').trim();
  if (!url) return '';
  if (/YOUR_|PLACEHOLDER|example\.com|changeme|todo/i.test(url)) return '';
  var match = url.match(/^https:\/\/script\.google\.com\/macros\/s\/([A-Za-z0-9_-]+)\/(?:exec|dev)(?:\?.*)?$/i);
  if (!match) return '';
  return 'https://script.google.com/macros/s/' + match[1] + '/exec';
}

function ensureWebAppExecUrl_(override) {
  var candidate = sanitizeWebAppExecUrl_(override);
  var stored = '';
  try {
    stored = sanitizeWebAppExecUrl_(getProps_().getProperty('WEB_APP_EXEC_URL'));
  } catch (err) {}
  var url = candidate || stored || DEFAULT_WEB_APP_EXEC_URL;
  if (stored !== url) {
    try {
      getProps_().setProperty('WEB_APP_EXEC_URL', url);
    } catch (err2) {}
  }
  return url;
}

function getConfig() {
  if (__SOT_CONFIG) return __SOT_CONFIG;
  __SOT_CONFIG = {
    TELEGRAM_TOKEN: readProp_('TELEGRAM_TOKEN', readProp_('TG_TOKEN', '')),
    ADMIN_CHAT_ID: readProp_('ADMIN_CHAT_ID', readProp_('TELEGRAM_CHAT_ID', DEFAULT_ADMIN_CHAT_ID)),
    GEMINI_API_KEY: readProp_('GEMINI_API_KEY', readProp_('GEMINI_KEY', readProp_('GEMINI_API_KEY_1', ''))),
    BLOG_ID: readProp_('BLOG_ID', readProp_('BLOGGER_BLOG_ID', '')),
    BLOG_URL: readProp_('BLOG_URL', DEFAULT_BLOG_URL),
    FB_PAGE_ID: readProp_('FB_PAGE_ID', ''),
    FB_PAGE_ACCESS_TOKEN: readProp_('FB_PAGE_ACCESS_TOKEN', readProp_('META_ACCESS_TOKEN', '')),
    IG_USER_ID: readProp_('IG_USER_ID', ''),
    META_ACCESS_TOKEN: readProp_('META_ACCESS_TOKEN', ''),
    X_CLIENT_ID: readProp_('X_CLIENT_ID', ''),
    X_CLIENT_SECRET: readProp_('X_CLIENT_SECRET', ''),
    X_REFRESH_TOKEN: readProp_('X_REFRESH_TOKEN', ''),
    GITHUB_TOKEN: readProp_('GITHUB_TOKEN', ''),
    GITHUB_REPO: readProp_('GITHUB_REPO', DEFAULT_GITHUB_REPO),
    WEB_APP_EXEC_URL: ensureWebAppExecUrl_(readProp_('WEB_APP_URL', '')),
    BLOGGER_ACCESS_TOKEN: readProp_('BLOGGER_ACCESS_TOKEN', ''),
    GOOGLE_ACCESS_TOKEN: readProp_('GOOGLE_ACCESS_TOKEN', ''),
    GOOGLE_CLIENT_ID: readProp_('GOOGLE_CLIENT_ID', ''),
    GOOGLE_CLIENT_SECRET: readProp_('GOOGLE_CLIENT_SECRET', ''),
    GOOGLE_REFRESH_TOKEN: readProp_('GOOGLE_REFRESH_TOKEN', ''),
    PIXABAY_API_KEY: readProp_('PIXABAY_API_KEY', ''),
    PEXELS_API_KEY: readProp_('PEXELS_API_KEY', ''),
    TELEGRAM_WEBHOOK_SECRET: readProp_('TELEGRAM_WEBHOOK_SECRET', '')
  };
  return __SOT_CONFIG;
}

function resetConfigCache_() {
  __SOT_CONFIG = null;
}

function isAuthorized(chatId) {
  var admin = getConfig().ADMIN_CHAT_ID;
  if (!admin) return true;
  return String(chatId) === String(admin);
}

// ===========================================================================
// Generic helpers
// ===========================================================================
function errmsg(err) {
  if (!err) return 'Unknown error';
  if (err.message) return String(err.message);
  return String(err);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return {};
  }
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripTags(html) {
  var text = String(html || '');
  text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = text.replace(/&nbsp;/gi, ' ');
  text = text.replace(/&amp;/gi, '&');
  text = text.replace(/&lt;/gi, '<');
  text = text.replace(/&gt;/gi, '>');
  text = text.replace(/&quot;/gi, '"');
  text = text.replace(/&#39;/gi, "'");
  text = text.replace(/[ \t]+/g, ' ');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function uniqueStrings(values) {
  var seen = {};
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var value = String(values[i] === null || values[i] === undefined ? '' : values[i]).trim();
    if (!value || seen[value]) continue;
    seen[value] = true;
    out.push(value);
  }
  return out;
}

function jsonOut(payload) {
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

// ===========================================================================
// Telegram transport
// ===========================================================================
function tgApi(method, payload) {
  var config = getConfig();
  if (!config.TELEGRAM_TOKEN) {
    return { ok: false, code: 0, body: 'TELEGRAM_TOKEN is missing', data: {} };
  }
  var url = 'https://api.telegram.org/bot' + config.TELEGRAM_TOKEN + '/' + method;
  try {
    var response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload || {}),
      muteHttpExceptions: true
    });
    var code = response.getResponseCode();
    var body = response.getContentText();
    var data = safeJson(body);
    var ok = code === 200 && data.ok !== false;
    return { ok: ok, code: code, body: body, data: data };
  } catch (err) {
    return { ok: false, code: 0, body: errmsg(err), data: {} };
  }
}

function sendTelegram(chatId, text, replyMarkup, disablePreview) {
  var config = getConfig();
  if (!config.TELEGRAM_TOKEN) return { ok: false, code: 0, body: 'TELEGRAM_TOKEN is missing' };
  if (!chatId) chatId = config.ADMIN_CHAT_ID;

  var message = String(text === null || text === undefined ? '' : text);
  if (message.length > 3900) message = message.slice(0, 3900) + '\n…';

  var payload = {
    chat_id: String(chatId),
    text: message,
    parse_mode: 'HTML',
    disable_web_page_preview: disablePreview !== false
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;

  var result = tgApi('sendMessage', payload);

  // If Telegram rejects our HTML, retry as plain text so the CEO still gets it.
  if (!result.ok && result.code === 400) {
    delete payload.parse_mode;
    payload.text = stripTags(message).slice(0, 3900);
    result = tgApi('sendMessage', payload);
  }
  return result;
}

function answerCallback(callbackId, text, showAlert) {
  if (!callbackId) return;
  tgApi('answerCallbackQuery', {
    callback_query_id: callbackId,
    text: String(text || '').slice(0, 190),
    show_alert: !!showAlert
  });
}

function notifyStep(chatId, label, err) {
  var detail = errmsg(err);
  var stack = err && err.stack ? String(err.stack).slice(0, 900) : '';
  var text = '🚨 <b>' + escapeHtml(label) + ' failed</b>\n'
    + '<code>' + escapeHtml(detail.slice(0, 1200)) + '</code>';
  if (stack) text += '\n<pre>' + escapeHtml(stack) + '</pre>';
  sendTelegram(chatId || getConfig().ADMIN_CHAT_ID, text);
}

function isDuplicateUpdate_(updateId) {
  try {
    var cache = CacheService.getScriptCache();
    var key = 'UPD_' + updateId;
    if (cache.get(key)) return true;
    cache.put(key, '1', 600);
    return false;
  } catch (err) {
    return false;
  }
}


// ===========================================================================
// Webhook entry points
// ===========================================================================
function doPost(e) {
  var started = new Date().getTime();
  try {
    var raw = e && e.postData && e.postData.contents ? e.postData.contents : '';
    var update = {};
    if (raw) update = safeJson(raw);

    if (!verifyWebhookSecret_(e)) {
      return jsonOut({ ok: false, error: 'unauthorized' });
    }

    if (update.update_id !== undefined && update.update_id !== null) {
      if (isDuplicateUpdate_(update.update_id)) {
        return jsonOut({ ok: true, duplicate: true });
      }
    }

    if (update.callback_query) {
      handleCallbackQuery(update.callback_query);
    } else if (update.message) {
      handleMessage(update.message);
    }
  } catch (err) {
    try {
      notifyStep(getConfig().ADMIN_CHAT_ID, 'Fatal doPost error', err);
    } catch (ignored) {}
  }
  return jsonOut({ ok: true, ms: new Date().getTime() - started, version: VERSION });
}

function doGet(e) {
  ensureWebAppExecUrl_();
  var config = getConfig();
  var pending = 0;
  try {
    pending = getDraftIndex().length;
  } catch (err) {}
  return jsonOut({
    ok: true,
    service: 'Samachar Of Times — Code.gs',
    version: VERSION,
    time: new Date().toISOString(),
    config: {
      telegram: !!config.TELEGRAM_TOKEN,
      gemini: getGeminiApiKeys_().length > 0,
      blogger: !!config.BLOG_ID,
      meta: !!(config.META_ACCESS_TOKEN && (config.FB_PAGE_ID || config.IG_USER_ID)),
      x: !!(config.X_CLIENT_ID && config.X_REFRESH_TOKEN),
      github: !!(config.GITHUB_TOKEN && config.GITHUB_REPO),
      webhookUrl: !!config.WEB_APP_EXEC_URL
    },
    pendingDrafts: pending
  });
}

function verifyWebhookSecret_(e) {
  var secret = getConfig().TELEGRAM_WEBHOOK_SECRET;
  if (!secret) return true;
  var headers = (e && e.headers) || {};
  var provided = headers['X-Telegram-Bot-Api-Secret-Token']
    || headers['x-telegram-bot-api-secret-token']
    || headers['X-Telegram-Bot-API-Secret-Token']
    || '';
  return String(provided) === String(secret);
}

// ===========================================================================
// Telegram update handling
// ===========================================================================
function handleCallbackQuery(cb) {
  var chatId = cb && cb.message && cb.message.chat
    ? String(cb.message.chat.id)
    : getConfig().ADMIN_CHAT_ID;
  var data = String((cb && cb.data) || '');
  var authorized = isAuthorized(chatId);

  // Answer FIRST so Telegram never leaves the spinner running.
  var quick = '⏳ Working…';
  if (data.indexOf('OK_') === 0) quick = '⏳ Publishing now…';
  else if (data.indexOf('NO_') === 0) quick = '🗑 Rejected';
  answerCallback(cb && cb.id, authorized ? quick : '⛔ Unauthorized', !authorized);

  if (!authorized) return;

  try {
    if (data.indexOf('OK_') === 0 || data.indexOf('NO_') === 0) {
      handleApproval(cb);
    } else {
      sendTelegram(chatId, '❓ Unknown action: <code>' + escapeHtml(data) + '</code>');
    }
  } catch (err) {
    notifyStep(chatId, 'Approval handler', err);
  }
}

function handleApproval(cb) {
  var chatId = cb && cb.message && cb.message.chat
    ? String(cb.message.chat.id)
    : getConfig().ADMIN_CHAT_ID;
  var messageId = cb && cb.message ? cb.message.message_id : null;
  var data = String((cb && cb.data) || '');
  var approve = data.indexOf('OK_') === 0;
  var key = data.replace(/^(OK_|NO_)/, '');

  // Remove the buttons immediately so the CEO cannot double-tap.
  if (messageId) {
    try {
      tgApi('editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] }
      });
    } catch (ignored) {}
  }

  if (!approve) {
    deleteDraft(key);
    sendTelegram(chatId, '🗑 <b>Rejected</b>\n<code>' + escapeHtml(key) + '</code>');
    return;
  }

  var article = loadDraft(key);
  if (!article) {
    sendTelegram(
      chatId,
      '⚠️ <b>Draft not found or expired</b>\n<code>' + escapeHtml(key) + '</code>\n'
        + 'It may already be published, rejected, or rotated out (only the last 6 drafts are kept).'
    );
    return;
  }

  sendTelegram(chatId, '🚀 <b>Publishing</b>\n' + escapeHtml(article.title));

  var report = publishUnifiedPost(chatId, article, false);
  if (report && report.blogUrl) {
    deleteDraft(key);
  } else {
    sendTelegram(chatId, '↩️ <b>Draft kept</b> — the blog publish did not succeed. Use /drafts to retry.');
  }
}

function handleMessage(message) {
  if (!message || !message.chat) return;
  if (message.from && message.from.is_bot) return;

  var chatId = String(message.chat.id);
  if (!isAuthorized(chatId)) {
    sendTelegram(chatId, '⛔ This console is private to Samachar Of Times.\nYour chat id: <code>'
      + escapeHtml(chatId) + '</code>');
    return;
  }

  var text = String(message.text || message.caption || '').trim();
  var voice = message.voice || message.audio || message.video_note;

  if (voice && !text) {
    var mimeType = message.video_note ? 'video/mp4' : 'audio/ogg';
    handleVoice(chatId, voice.file_id, mimeType);
    return;
  }
  if (!text) {
    sendTelegram(chatId, 'Send /help to see what I can do.');
    return;
  }
  handleText(chatId, text);
}

function handleText(chatId, text) {
  var commandMatch = String(text).match(/^\/([a-z_]+)(?:@\w+)?/i);
  var command = commandMatch ? commandMatch[1].toLowerCase() : '';

  if (!command && String(text).toLowerCase() === 'help') command = 'help';

  if (command === 'start' || command === 'help') {
    sendTelegram(chatId, HELP_TEXT);
    if (command === 'start') {
      // Auto-install the 15-minute scout on first contact; no-op if present.
      try { ensureAutoScoutTrigger(); } catch (err) {}
    }
    return;
  }
  if (command === 'id') {
    sendTelegram(chatId, 'Chat id: <code>' + escapeHtml(chatId) + '</code>');
    return;
  }
  if (command === 'scout') {
    runNewsScout(true);
    return;
  }
  if (command === 'write') {
    var topic = String(text).replace(/^\/write(?:@\w+)?/i, '').trim();
    if (!topic) {
      sendTelegram(chatId, 'Usage: <code>/write Bikaner camel fair traffic plan</code>');
      return;
    }
    generateDraft(chatId, topic);
    return;
  }
  if (command === 'status') {
    sendTelegram(chatId, getStatusReport());
    return;
  }
  if (command === 'setup') {
    var customSetupUrl = String(text).replace(/^\/setup(?:@\w+)?/i, '').trim();
    handleSetup(chatId, customSetupUrl);
    return;
  }
  if (command === 'drafts') {
    listDrafts(chatId);
    return;
  }
  if (command === 'cleardrafts') {
    var removedDrafts = clearDrafts_();
    sendTelegram(chatId, '🧹 Cleared ' + removedDrafts + ' cached draft(s). State key count: '
      + getPropertyCount_());
    return;
  }
  if (command === 'cleanprops') {
    var removedProps = cleanProperties_();
    sendTelegram(chatId, '🧹 <b>Script Properties cleaned</b>\n'
      + 'Removed: ' + removedProps.length + '\n'
      + 'Remaining: ' + getPropertyCount_() + ' / 30\n'
      + (removedProps.length ? '<code>' + escapeHtml(removedProps.slice(0, 20).join(', ')) + '</code>' : 'No legacy keys found.'));
    return;
  }
  if (command === 'clear') {
    clearChatHistory(chatId);
    sendTelegram(chatId, '🧹 Assistant memory cleared.');
    return;
  }
  if (command === 'webhook') {
    var config = getConfig();
    sendTelegram(chatId, 'Webhook URL: ' + (config.WEB_APP_EXEC_URL ? '✅ set' : '❌ not set'));
    return;
  }
  if (command) {
    sendTelegram(chatId, 'Unknown command. Send /help.');
    return;
  }

  ceoAssistant(chatId, text);
}

function handleVoice(chatId, fileId, mimeType) {
  sendTelegram(chatId, '🎙 <i>Transcribing…</i>');
  var transcript = '';
  try {
    transcript = transcribeTelegramVoice(fileId, mimeType);
  } catch (err) {
    notifyStep(chatId, 'Voice transcription', err);
    return;
  }

  transcript = String(transcript || '').trim();
  if (!transcript) {
    sendTelegram(chatId, '⚠️ Could not hear any speech. Please resend the voice note.');
    return;
  }

  sendTelegram(chatId, '🎙 <b>Transcript</b>\n' + escapeHtml(transcript));

  if (transcript.charAt(0) === '/') {
    handleText(chatId, transcript);
    return;
  }
  if (transcript.length >= 12 && transcript.indexOf('?') === -1) {
    generateDraft(chatId, transcript);
  } else {
    ceoAssistant(chatId, transcript);
  }
}

// ===========================================================================
// CEO assistant memory
// ===========================================================================
function getChatHistory(chatId) {
  try {
    var raw = CacheService.getScriptCache().get('CHAT_' + chatId);
    var parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function pushChatHistory(chatId, role, text) {
  try {
    var history = getChatHistory(chatId);
    history.push({ role: role, text: String(text).slice(0, 1500) });
    if (history.length > 12) history = history.slice(history.length - 12);
    CacheService.getScriptCache().put('CHAT_' + chatId, JSON.stringify(history), 3600);
  } catch (err) {}
}

function clearChatHistory(chatId) {
  try {
    CacheService.getScriptCache().remove('CHAT_' + chatId);
  } catch (err) {}
}

function ceoAssistant(chatId, text) {
  var history = getChatHistory(chatId);
  var prompt = '';
  for (var i = 0; i < history.length; i++) {
    prompt += (history[i].role === 'user' ? 'CEO: ' : 'Assistant: ') + history[i].text + '\n';
  }
  prompt += 'CEO: ' + text + '\nAssistant:';

  var system = 'You are the CEO assistant for Samachar Of Times, a Hindi-first digital newsroom '
    + 'in Bikaner, Rajasthan, India. Help with editorial decisions, story angles, SEO, social media, '
    + 'YouTube Shorts and newsroom operations. Be concise (max 180 words), practical and specific. '
    + 'Reply in the same language the CEO uses (Hindi or English). Never invent facts about live '
    + 'events; ask for details when needed.';

  try {
    var reply = callSmartGemini(prompt, {
      json: false,
      system: system,
      temperature: 0.6,
      maxTokens: 4096
    });
    reply = String(reply || '').trim().slice(0, 3500);
    sendTelegram(chatId, escapeHtml(reply));
    pushChatHistory(chatId, 'user', text);
    pushChatHistory(chatId, 'assistant', reply);
  } catch (err) {
    notifyStep(chatId, 'CEO assistant', err);
  }
}


// ===========================================================================
// Gemini
// ===========================================================================
function getGeminiApiKeys_() {
  var props = getProps_();
  var all = {};
  try {
    all = props.getProperties() || {};
  } catch (err) {}

  var keys = [];
  var seen = {};
  function add(value) {
    value = String(value || '').trim();
    if (!value || seen[value]) return;
    seen[value] = true;
    keys.push(value);
  }

  var names = Object.keys(all).sort();
  for (var i = 0; i < names.length; i++) {
    if (!/^GEMINI_(?:API_)?KEY/i.test(names[i])) continue;
    add(all[names[i]]);
  }
  try { add(getConfig().GEMINI_API_KEY); } catch (err) {}
  return keys;
}

function readModelCache_(kind) {
  try {
    var state = getCooldownsState_();
    var cache = state.modelCache || {};
    var entry = cache[kind];
    if (!entry || !entry.ts || !Array.isArray(entry.list) || !entry.list.length) return null;
    if (Date.now() - Number(entry.ts) > MODEL_CACHE_MS) return null;
    return entry.list;
  } catch (err) {
    return null;
  }
}

function writeModelCache_(kind, list) {
  if (!list || !list.length) return;
  try {
    updateCooldownsState_(function (state) {
      state.modelCache = state.modelCache || {};
      state.modelCache[kind] = {
        ts: Date.now(),
        list: list.slice(0, /IMAGE/i.test(kind) ? 12 : 25)
      };
    });
  } catch (err) {}
}

function fetchGeminiModelCatalog_(keys) {
  var lastError = '';
  for (var i = 0; i < keys.length; i++) {
    try {
      var models = [];
      var pageToken = '';
      do {
        var url = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200'
          + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
        var response = UrlFetchApp.fetch(url, {
          headers: { 'x-goog-api-key': keys[i] },
          muteHttpExceptions: true
        });
        var code = response.getResponseCode();
        if (code !== 200) {
          lastError = 'HTTP ' + code;
          models = [];
          break;
        }
        var data = safeJson(response.getContentText());
        models = models.concat(data.models || []);
        pageToken = data.nextPageToken || '';
      } while (pageToken);
      if (models.length) return models;
    } catch (err) {
      lastError = errmsg(err);
    }
  }
  throw new Error('Gemini model discovery failed: ' + lastError);
}

function geminiTextModelStable_(name) {
  return !/preview|exp|experimental/i.test(String(name || ''));
}

function geminiTextModelRank_(name) {
  var lower = String(name || '').toLowerCase();
  var match = lower.match(/gemini-(\d+)(?:\.(\d+))?/);
  var score = match
    ? parseInt(match[1], 10) * 1000 + parseInt(match[2] || '0', 10) * 10
    : 0;
  if (/flash-latest/i.test(lower)) score += 500;
  if (/lite/i.test(lower)) score -= 100;
  if (/thinking/i.test(lower)) score -= 50;
  return score;
}

function getActiveGeminiModels_(keys, forceRefresh) {
  var cacheKind = 'GEMINI_TEXT_MODELS_V3';
  if (!forceRefresh) {
    var cached = readModelCache_(cacheKind);
    if (cached) {
      var stableCached = cached.filter(geminiTextModelStable_);
      return stableCached.length ? stableCached : cached;
    }
  }

  var discovered = [];
  try {
    var catalog = fetchGeminiModelCatalog_(keys);
    for (var i = 0; i < catalog.length; i++) {
      var name = String(catalog[i].name || '').replace(/^models\//, '');
      var methods = catalog[i].supportedGenerationMethods || [];
      if (!/^gemini-/i.test(name) || !/flash/i.test(name)) continue;
      if (methods.indexOf('generateContent') === -1) continue;
      if (/image|audio|tts|embedding|vision|robotics|computer-use/i.test(name)) continue;
      if (discovered.indexOf(name) === -1) discovered.push(name);
    }
  } catch (err) {}

  var stableModels = discovered.filter(geminiTextModelStable_);
  if (stableModels.length) discovered = stableModels;

  discovered.sort(function (a, b) {
    var stableA = geminiTextModelStable_(a);
    var stableB = geminiTextModelStable_(b);
    if (stableA !== stableB) return stableA ? -1 : 1;
    return geminiTextModelRank_(b) - geminiTextModelRank_(a);
  });

  if (!discovered.length) {
    discovered = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  } else {
    writeModelCache_(cacheKind, discovered);
  }
  return discovered;
}

function extractGeminiText_(body) {
  var data = safeJson(body);
  var candidate = data.candidates && data.candidates[0];
  if (!candidate) {
    var blockReason = data.promptFeedback && data.promptFeedback.blockReason
      ? data.promptFeedback.blockReason
      : 'no candidates returned';
    throw new Error(blockReason);
  }
  var parts = (candidate.content && candidate.content.parts) || [];
  var output = '';
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] && parts[i].text && !parts[i].thought) output += parts[i].text;
  }
  if (!output && parts[0] && parts[0].text) output = parts[0].text;
  return String(output || '').trim();
}

function callGeminiWithRotation_(payload, opts) {
  opts = opts || {};
  var keys = getGeminiApiKeys_();
  if (!keys.length) {
    throw new Error('GEMINI_API_KEY (or GEMINI_API_KEY_1, GEMINI_API_KEY_2...) is missing.');
  }

  var models = [];
  if (opts.model) models.push(String(opts.model));
  var discoveredModels = getActiveGeminiModels_(keys, false);
  for (var dm = 0; dm < discoveredModels.length; dm++) {
    if (models.indexOf(discoveredModels[dm]) === -1) models.push(discoveredModels[dm]);
  }
  var lastError = '';
  var refreshed = false;

  for (var mi = 0; mi < models.length; mi++) {
    var model = models[mi];
    for (var ki = 0; ki < keys.length; ki++) {
      var key = keys[(ki + mi) % keys.length];
      try {
        var response = UrlFetchApp.fetch(
          'https://generativelanguage.googleapis.com/v1beta/models/'
            + encodeURIComponent(model) + ':generateContent',
          {
            method: 'post',
            contentType: 'application/json',
            headers: { 'x-goog-api-key': key },
            payload: JSON.stringify(payload),
            muteHttpExceptions: true
          }
        );
        var code = response.getResponseCode();
        var body = response.getContentText();

        if (code === 200) {
          try {
            var text = extractGeminiText_(body);
            if (text) return text;
            lastError = model + ' returned empty text';
          } catch (parseErr) {
            lastError = model + ': ' + errmsg(parseErr);
          }
          break;
        }

        lastError = model + ' (' + code + '): ' + String(body || '').slice(0, 180);
        if (code === 404) {
          if (!refreshed) {
            refreshed = true;
            models = getActiveGeminiModels_(keys, true);
            mi = -1;
          }
          break;
        }
        if (code === 429 || code === 503 || code === 403) continue;
        break;
      } catch (err) {
        lastError = model + ' Exception: ' + errmsg(err);
      }
    }
  }

  throw new Error('All Gemini text models/keys failed. Last: ' + lastError);
}

function callSmartGemini(promptText, opts) {
  opts = opts || {};
  var isJsonRequest = opts.json === undefined
    ? String(promptText).indexOf('JSON') !== -1
    : !!opts.json;

  var generationConfig = {
    maxOutputTokens: opts.maxTokens || 8192,
    temperature: opts.temperature === undefined ? 0.7 : opts.temperature
  };
  if (isJsonRequest) generationConfig.responseMimeType = 'application/json';

  var payload = {
    contents: [{ role: 'user', parts: [{ text: String(promptText || '') }] }],
    generationConfig: generationConfig
  };
  if (opts.system) {
    payload.systemInstruction = { parts: [{ text: String(opts.system) }] };
  }

  return callGeminiWithRotation_(payload, opts);
}

// ================= TELEGRAM VOICE TO TEXT (MULTI-KEY AUTO-DISCOVERY) =================
function transcribeTelegramVoice(fileId, mimeType) {
  try {
    var props = getProps_();
    var tgToken = (props.getProperty('TELEGRAM_TOKEN') || props.getProperty('TG_TOKEN') || '').trim();
    if (!tgToken || !getGeminiApiKeys_().length) return '';

    var fileInfoRes = UrlFetchApp.fetch(
      'https://api.telegram.org/bot' + tgToken + '/getFile?file_id=' + fileId,
      { muteHttpExceptions: true }
    );
    var fileData = JSON.parse(fileInfoRes.getContentText());
    if (!fileData.ok) return '';

    var fileUrl = 'https://api.telegram.org/file/bot' + tgToken + '/' + fileData.result.file_path;
    var audioBlob = UrlFetchApp.fetch(fileUrl).getBlob();
    var base64Audio = Utilities.base64Encode(audioBlob.getBytes());

    var payload = {
      contents: [{
        parts: [
          { text: 'Transcribe this Hindi/Hinglish/English voice message accurately into text. Return ONLY the spoken words, nothing else.' },
          { inlineData: { mimeType: mimeType || 'audio/ogg', data: base64Audio } }
        ]
      }]
    };
    return callGeminiWithRotation_(payload, { model: 'gemini-2.5-flash' });
  } catch (err) {}
  return '';
}

function imageModelScore_(item) {
  var name = String(item && item.name || '').toLowerCase();
  var match = name.match(/(\d+)(?:\.(\d+))?/);
  var score = match
    ? parseInt(match[1], 10) * 1000 + parseInt(match[2] || '0', 10) * 10
    : 0;
  if (item.method === 'predict') score += 1000;
  if (/image/i.test(name)) score += 200;
  if (/preview|exp|experimental/i.test(name)) score -= 300;
  return score;
}

function imageModelStable_(item) {
  return !/preview|exp|experimental/i.test(String(item && item.name || ''));
}

function getActiveImageModels_(keys, forceRefresh) {
  var cacheKind = 'GEMINI_IMAGE_MODELS_V4';
  if (!forceRefresh) {
    var cached = readModelCache_(cacheKind);
    if (cached) return cached;
  }

  var imageCandidates = [];
  var genericCandidates = [];
  try {
    var catalog = fetchGeminiModelCatalog_(keys);
    for (var i = 0; i < catalog.length; i++) {
      var name = String(catalog[i].name || '').replace(/^models\//, '');
      var methods = catalog[i].supportedGenerationMethods || [];
      var outputs = catalog[i].outputModalities || catalog[i].output_modalities || [];
      var declaresImage = false;
      for (var o = 0; o < outputs.length; o++) {
        if (String(outputs[o]).toUpperCase() === 'IMAGE') declaresImage = true;
      }
      if (/^imagen/i.test(name) && methods.indexOf('predict') !== -1) {
        imageCandidates.push({ name: name, method: 'predict' });
      } else if (/^gemini/i.test(name) && methods.indexOf('generateContent') !== -1) {
        if (/image/i.test(name) || declaresImage) {
          imageCandidates.push({ name: name, method: 'generateContent' });
        } else if (!/embedding|vision|tts|audio|robotics|computer-use|learnlm/i.test(name)) {
          genericCandidates.push({ name: name, method: 'generateContent' });
        }
      }
    }
  } catch (err) {}

  function sortModels(list) {
    list.sort(function (a, b) {
      var stableA = imageModelStable_(a);
      var stableB = imageModelStable_(b);
      if (stableA !== stableB) return stableA ? -1 : 1;
      return imageModelScore_(b) - imageModelScore_(a);
    });
    return list;
  }
  sortModels(imageCandidates);
  sortModels(genericCandidates);

  var discovered = imageCandidates.slice();
  var seen = {};
  for (var d = 0; d < discovered.length; d++) seen[discovered[d].name] = true;
  for (var g = 0; g < genericCandidates.length && g < 6; g++) {
    if (!seen[genericCandidates[g].name]) {
      discovered.push(genericCandidates[g]);
      seen[genericCandidates[g].name] = true;
    }
  }

  if (discovered.length) writeModelCache_(cacheKind, discovered);
  return discovered;
}

function buildEditorialImagePrompt_(article) {
  var english = [article.videoKeyword, article.title, article.category, article.social]
    .join(' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 700);
  if (!english) english = 'India news';

  return 'Create a clean, professional editorial news illustration for a Hindi news article. '
    + 'Story context: ' + english + '. '
    + 'Use symbolic, anonymous, realistic editorial imagery. '
    + 'Do NOT depict any real politician, celebrity, public figure, or recognizable face. '
    + 'Do NOT create fake portraits or likenesses. '
    + 'No text, no letters, no captions, no logos, no watermarks, no UI elements. '
    + 'High-resolution cinematic 3D editorial style with depth, soft studio lighting and a subtle '
    + 'isometric-tech feel, 16:9 composition, suitable for a news blog.';
}

function geminiHttpError_(label, code, text) {
  var error = new Error(label + ' HTTP ' + code + ': ' + String(text || '').slice(0, 300));
  error.code = code;
  return error;
}

function callImageModel_(model, key, prompt) {
  if (model.method === 'predict') {
    return callImagenPredict_(model.name, key, prompt);
  }
  return callGeminiImageGenerate_(model.name, key, prompt);
}

function callImagenPredict_(modelName, key, prompt) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + encodeURIComponent(modelName) + ':predict';
  var payload = {
    instances: [{ prompt: prompt }],
    parameters: { sampleCount: 1, aspectRatio: '16:9' }
  };
  var response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': key },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  var text = response.getContentText();

  if (code === 400 && /aspect|parameter|unsupported/i.test(text)) {
    payload.parameters = { sampleCount: 1 };
    response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    code = response.getResponseCode();
    text = response.getContentText();
  }

  if (code !== 200) throw geminiHttpError_(modelName, code, text);
  var data = safeJson(text);
  var prediction = data.predictions && data.predictions[0];
  if (!prediction) throw new Error(modelName + ' returned no image prediction.');
  var encoded = prediction.bytesBase64Encoded || prediction.image || '';
  if (encoded && typeof encoded !== 'string') encoded = encoded.data || '';
  if (!encoded) throw new Error(modelName + ' returned no image bytes.');
  return { data: encoded, mimeType: prediction.mimeType || 'image/png' };
}

function callGeminiImageGenerate_(modelName, key, prompt) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + encodeURIComponent(modelName) + ':generateContent';
  function request(modalities) {
    return UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': key },
      payload: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: modalities }
      }),
      muteHttpExceptions: true
    });
  }

  var response = request(['IMAGE']);
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code === 400 && /response.?modal|image|modality/i.test(text)) {
    response = request(['TEXT', 'IMAGE']);
    code = response.getResponseCode();
    text = response.getContentText();
  }
  if (code !== 200) throw geminiHttpError_(modelName, code, text);

  var data = safeJson(text);
  var candidate = data.candidates && data.candidates[0];
  var parts = (candidate && candidate.content && candidate.content.parts) || [];
  for (var i = 0; i < parts.length; i++) {
    var inline = parts[i].inlineData || parts[i].inline_data;
    if (!inline || !inline.data) continue;
    return {
      data: inline.data,
      mimeType: inline.mimeType || inline.mime_type || 'image/png'
    };
  }
  throw new Error(modelName + ' returned no inline image.');
}

function layer3ImagenVisual_(article) {
  var keys = getGeminiApiKeys_();
  if (!keys.length) throw new Error('No Gemini API key for image generation.');
  var models = getActiveImageModels_(keys, false);
  if (!models.length) throw new Error('No auto-discovered Imagen/Gemini image model available.');

  var prompt = buildEditorialImagePrompt_(article);
  var lastError = '';
  var attempts = [];
  var refreshed = false;

  for (var mi = 0; mi < models.length; mi++) {
    var model = models[mi];
    for (var ki = 0; ki < keys.length; ki++) {
      var key = keys[(ki + mi) % keys.length];
      try {
        var image = callImageModel_(model, key, prompt);
        if (image && image.data) {
          var encoded = String(image.data).replace(/^data:[^;]+;base64,/i, '');
          return saveImageBlobToDrive_(
            Utilities.base64Decode(encoded),
            image.mimeType || 'image/png',
            'sot-imagen'
          );
        }
        lastError = model.name + ' returned no image.';
        attempts.push(lastError);
      } catch (err) {
        lastError = model.name + ' (' + (err.code || 'ERR') + '): ' + errmsg(err);
        attempts.push(lastError);
        if (err.code === 404) {
          if (!refreshed) {
            refreshed = true;
            models = getActiveImageModels_(keys, true);
            mi = -1;
          }
          break;
        }
        if (err.code === 429 || err.code === 503 || err.code === 403) continue;
        break;
      }
    }
  }

  throw new Error('Imagen/Gemini image generation failed: ' + lastError
    + (attempts.length > 1 ? ' | attempts: ' + attempts.slice(-4).join(' ; ') : ''));
}

// ===========================================================================
// RSS news scouting
// ===========================================================================
function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/\s+-\s+[^-]{2,60}$/, '')
    .replace(/[^a-z0-9\u0900-\u097f ]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanFeedTitle(title) {
  return String(title || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+-\s+[^-]{2,60}$/, '')
    .trim();
}

function getScoutHistory() {
  return getSeenTitlesState_();
}

function isSeenTitle(history, title) {
  var target = normalizeTitle(title);
  if (!target) return true;
  for (var i = 0; i < history.length; i++) {
    if (normalizeTitle(history[i]) === target) return true;
  }
  return false;
}

function rememberScoutTitle(title) {
  var history = getSeenTitlesState_();
  var target = normalizeTitle(title);
  for (var i = 0; i < history.length; i++) {
    if (normalizeTitle(history[i]) === target) {
      history.splice(i, 1);
      break;
    }
  }
  history.unshift(String(title).slice(0, 180));
  writeState_(STATE_SEEN_TITLES_KEY, history.slice(0, SEEN_TITLES_LIMIT));
}

function xmlChildText(element, name) {
  var child = element.getChild(name);
  return child ? child.getText() : '';
}

function fetchFeedItems(feedUrl) {
  var response = UrlFetchApp.fetch(feedUrl, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml,application/xml,text/xml,*/*' }
  });
  if (response.getResponseCode() !== 200) {
    throw new Error('RSS HTTP ' + response.getResponseCode());
  }

  var document = XmlService.parse(response.getContentText());
  var root = document.getRootElement();
  var channel = root.getChild('channel') || root;
  var nodes = channel.getChildren('item');
  if (!nodes.length) nodes = root.getChildren('entry');

  var items = [];
  for (var i = 0; i < nodes.length; i++) {
    var node = nodes[i];
    var title = cleanFeedTitle(xmlChildText(node, 'title'));
    if (!title) continue;
    var link = xmlChildText(node, 'link');
    if (!link) {
      var linkNode = node.getChild('link');
      if (linkNode && linkNode.getAttribute('href')) {
        link = linkNode.getAttribute('href').getValue();
      }
    }
    items.push({
      title: title,
      link: link,
      pubDate: xmlChildText(node, 'pubDate') || xmlChildText(node, 'updated')
    });
  }
  return items;
}

function runNewsScout(isManual) {
  var config = getConfig();
  var chatId = config.ADMIN_CHAT_ID;
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(1500);
  } catch (err) {}

  if (!locked) {
    if (isManual) sendTelegram(chatId, '⏳ A scout run is already in progress. Try again in a moment.');
    return;
  }

  var picked = null;
  var pickedFeed = null;
  try {
    var history = getScoutHistory().slice(0, 30);
    var cursor = parseInt(getCooldown_('feedCursor', 0), 10);
    if (isNaN(cursor) || cursor < 0) cursor = 0;

    // Fetch all category feeds, then pick one fresh story.
    var candidates = [];
    for (var f = 0; f < RSS_FEEDS.length; f++) {
      var feed = RSS_FEEDS[f];
      var items = [];
      try {
        items = fetchFeedItems(feed.url);
      } catch (err) {
        if (isManual) {
          sendTelegram(chatId, '⚠️ Feed <b>' + escapeHtml(feed.name) + '</b> failed: '
            + escapeHtml(errmsg(err)));
        }
        continue;
      }
      for (var i = 0; i < items.length; i++) {
        if (!isSeenTitle(history, items[i].title)) {
          candidates.push({ item: items[i], feed: feed });
        }
      }
    }

    // Rotate the winning category so every feed gets a turn.
    for (var step = 0; step < RSS_FEEDS.length && !picked; step++) {
      var index = (cursor + step) % RSS_FEEDS.length;
      for (var c = 0; c < candidates.length; c++) {
        if (candidates[c].feed.key === RSS_FEEDS[index].key) {
          picked = candidates[c].item;
          pickedFeed = candidates[c].feed;
          setCooldown_('feedCursor', (index + 1) % RSS_FEEDS.length);
          break;
        }
      }
    }
    if (!picked && candidates.length) {
      picked = candidates[0].item;
      pickedFeed = candidates[0].feed;
    }
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (err) {}
    }
  }

  if (!picked) {
    if (isManual) {
      sendTelegram(chatId, '📭 No fresh stories found right now. All top items are already covered.');
    }
    return;
  }

  // Remember before drafting so a failure never repeats the same story.
  rememberScoutTitle(picked.title);

  if (isManual) {
    sendTelegram(chatId, '🔎 <b>Scout pick</b> [' + escapeHtml(pickedFeed.name) + ']\n'
      + escapeHtml(picked.title) + '\n\n✍️ Drafting now…');
  }

  generateDraft(chatId, '[' + pickedFeed.name + '] ' + picked.title, picked.link);
}

function autoScout() {
  var config = getConfig();
  if (!config.TELEGRAM_TOKEN || !config.ADMIN_CHAT_ID) return;
  try {
    runNewsScout(false);
  } catch (err) {
    notifyStep(config.ADMIN_CHAT_ID, 'Auto-scout', err);
  }
}



// ===========================================================================
// Article generation and routing
// ===========================================================================
function buildArticlePrompt(topic) {
  return 'You are the chief editor of "Samachar Of Times", a Hindi-first digital newsroom in '
    + 'Bikaner, Rajasthan, India.\n\n'
    + 'Write a complete, accurate, publish-ready news article about: ' + topic + '\n\n'
    + 'Rules:\n'
    + '- Neutral, factual, no invented quotes, no defamation, no clickbait.\n'
    + '- Write in Hindi (Devanagari) by default. If the topic is clearly English-only, write in '
    + 'English and set language accordingly.\n'
    + '- html must be clean semantic HTML using only h2, h3, p, ul, ol, li, strong, em, br.\n'
    + '- html must contain an intro, then EXACTLY these two sections: '
    + '<h3>Key Highlights</h3> with 4-6 <li> bullets, and <h3>Quick FAQ</h3> with 3 Q&A pairs.\n'
    + '- 500 to 800 words total.\n'
    + '- social: one engaging social caption with 5 relevant hashtags.\n'
    + '- shorts: a 30-45 second Hindi voiceover script (70-90 words), spoken style, starts with a hook.\n'
    + '- videoKeyword: 2-4 English keywords suitable for an HD image search.\n'
    + '- category must be exactly one of: Politics, Business, Technology, Finance, Entertainment, '
    + 'Astrology, Sport, Cricket, Bollywood, India, World.\n\n'
    + 'Return ONLY a JSON object with these keys: title, category, language, html, social, shorts, '
    + 'videoKeyword. Do not wrap it in markdown fences.';
}

function parseJsonLoose(text) {
  if (!text) throw new Error('Gemini returned an empty response.');
  var cleaned = String(text).trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {}
  var start = cleaned.indexOf('{');
  var end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch (err2) {}
  }
  throw new Error('Gemini did not return valid JSON: ' + cleaned.slice(0, 200));
}

function deriveKeyword(title) {
  var stop = {
    the: 1, a: 1, an: 1, and: 1, or: 1, of: 1, in: 1, on: 1, for: 1, to: 1, with: 1,
    from: 1, by: 1, at: 1, is: 1, are: 1, was: 1, were: 1, be: 1, will: 1, has: 1,
    have: 1, had: 1, after: 1, before: 1, over: 1, under: 1, new: 1, says: 1, said: 1
  };
  var words = String(title || '').toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/);
  var output = [];
  for (var i = 0; i < words.length && output.length < 4; i++) {
    var word = words[i];
    if (!word || stop[word] || word.length < 3) continue;
    output.push(word);
  }
  return output.length ? output.join(' ') : 'india news';
}

function normalizeArticle(raw, topic) {
  var obj = raw && typeof raw === 'object' ? raw : {};
  var title = String(obj.title || topic || 'Samachar Of Times Update').replace(/\s+/g, ' ').trim();
  var category = String(obj.category || 'India').replace(/\s+/g, ' ').trim();
  var language = String(obj.language || 'Hindi').replace(/\s+/g, ' ').trim();

  var html = String(obj.html || '').trim();
  html = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '');

  if (!html) {
    html = '<p><strong>' + escapeHtml(title) + '</strong></p>'
      + '<p>Samachar Of Times brings you the latest verified update on this story from Bikaner, '
      + 'Rajasthan.</p>';
  }
  if (!/Key Highlights/i.test(html)) {
    html += '<h3>Key Highlights</h3><ul>'
      + '<li>' + escapeHtml(title) + '</li>'
      + '<li>Impact is being tracked for Bikaner and Rajasthan readers.</li>'
      + '<li>Samachar Of Times will update this report as verified details arrive.</li>'
      + '</ul>';
  }
  if (!/Quick FAQ/i.test(html)) {
    html += '<h3>Quick FAQ</h3>'
      + '<p><strong>Q: What is the update?</strong><br />A: ' + escapeHtml(title) + '</p>'
      + '<p><strong>Q: Who does it affect?</strong><br />A: Readers in Bikaner, Rajasthan and '
      + 'across India.</p>'
      + '<p><strong>Q: Where can I read more?</strong><br />A: On Samachar Of Times, updated by '
      + 'our Bikaner Editorial Desk.</p>';
  }

  var social = String(obj.social || '').trim();
  if (!social) {
    social = title + '\n\n#SamacharOfTimes #Bikaner #Rajasthan #BreakingNews';
  }

  var shorts = String(obj.shorts || '').trim();
  if (!shorts) {
    shorts = 'Namaskar, Samachar Of Times mein aapka swagat hai. ' + title
      + ' Is khabar ki poori jaankari ke liye hamare channel ko subscribe karein.';
  }

  var videoKeyword = String(obj.videoKeyword || '').trim();
  if (!videoKeyword) videoKeyword = deriveKeyword(title);

  return {
    title: title.slice(0, 200),
    category: category.slice(0, 60),
    language: language.slice(0, 30),
    html: html,
    social: social.slice(0, 2200),
    shorts: shorts.slice(0, 1500),
    videoKeyword: videoKeyword.slice(0, 120),
    sourceUrl: String(obj.sourceUrl || '').trim().slice(0, 2000),
    createdAt: new Date().toISOString()
  };
}

function generateDraft(chatId, topic, sourceUrl) {
  topic = String(topic || '').trim();
  if (!topic) {
    sendTelegram(chatId, 'Usage: <code>/write your topic</code>');
    return;
  }
  sourceUrl = String(sourceUrl || '').trim();
  if (!sourceUrl) {
    var urlMatch = topic.match(/https?:\/\/[^\s]+/i);
    if (urlMatch) sourceUrl = urlMatch[0];
  }

  sendTelegram(chatId, '🧠 <b>Writing:</b> ' + escapeHtml(topic) + '\nPlease wait…');

  var article;
  try {
    var raw = callSmartGemini(buildArticlePrompt(topic), {
      json: true,
      temperature: 0.75,
      maxTokens: 8192
    });
    article = normalizeArticle(parseJsonLoose(raw), topic);
    article.sourceUrl = sourceUrl;
  } catch (err) {
    notifyStep(chatId, 'Draft generation', err);
    return;
  }

  routeArticle(chatId, article);
}

function routeArticle(chatId, article) {
  if (!canAutoPublishBlogPost_()) {
    sendTelegram(chatId, '⏸ <b>Daily auto-publish cap reached</b>\n'
      + escapeHtml(String(getDailyBlogState_().count) + '/' + DAILY_BLOG_CAP)
      + ' blog/social posts today. No draft was created; the next IST day resets automatically.');
    return;
  }

  sendTelegram(chatId, '⚡ <b>Auto-publishing</b> [' + escapeHtml(article.category) + ']\n'
    + escapeHtml(article.title));
  var report = publishUnifiedPost(chatId, article, true);
  if (report && String(report.blog || '').indexOf('✅') === 0) markAutoBlogPublished_();
}

function sendDraftPreview(chatId, article, key) {
  var plain = stripTags(article.html);
  var excerpt = plain.slice(0, 700);
  var text = '📝 <b>Draft ready for approval</b>\n\n'
    + '🗂 <b>Category:</b> ' + escapeHtml(article.category) + '\n'
    + '🌐 <b>Language:</b> ' + escapeHtml(article.language) + '\n'
    + '🖼 <b>Video keyword:</b> ' + escapeHtml(article.videoKeyword) + '\n\n'
    + '<b>' + escapeHtml(article.title) + '</b>\n\n'
    + escapeHtml(excerpt) + (plain.length > 700 ? '…' : '') + '\n\n'
    + '<i>Tap ✅ to publish everywhere or ❌ to reject.</i>';

  var keyboard = {
    inline_keyboard: [[
      { text: '✅ Approve & Publish', callback_data: 'OK_' + key },
      { text: '❌ Reject', callback_data: 'NO_' + key }
    ]]
  };
  sendTelegram(chatId, text, keyboard);
}


// ===========================================================================
// Draft storage (last 6, CacheService payloads + consolidated state metadata)
// ===========================================================================
function getDraftIndex() {
  var state = getCooldownsState_();
  var drafts = Array.isArray(state.drafts) ? state.drafts : [];
  var keys = [];
  for (var i = 0; i < drafts.length; i++) {
    var entry = drafts[i];
    var key = typeof entry === 'string' ? entry : (entry && entry.key ? String(entry.key) : '');
    if (key && keys.indexOf(key) === -1) keys.push(key);
  }
  return keys;
}

function saveDraft(article) {
  var key = 'DRAFT_' + new Date().getTime() + '_' + Math.floor(Math.random() * 1000000);
  var json = JSON.stringify(article);
  try {
    CacheService.getScriptCache().put(key, json, DRAFT_CACHE_SECONDS);
  } catch (err) {
    notifyStep(getConfig().ADMIN_CHAT_ID, 'Draft cache save', err);
  }

  updateCooldownsState_(function (state) {
    state.drafts = Array.isArray(state.drafts) ? state.drafts : [];
    state.drafts = state.drafts.filter(function (entry) {
      return (typeof entry === 'string' ? entry : entry && entry.key) !== key;
    });
    state.drafts.push({
      key: key,
      title: String(article.title || '').slice(0, 180),
      category: String(article.category || '').slice(0, 60),
      createdAt: Date.now()
    });
    while (state.drafts.length > DRAFT_LIMIT) {
      var removed = state.drafts.shift();
      var removedKey = typeof removed === 'string' ? removed : removed && removed.key;
      if (removedKey) {
        try { CacheService.getScriptCache().remove(removedKey); } catch (err) {}
      }
    }
  });
  return key;
}

function loadDraft(key) {
  if (!key) return null;
  try {
    var cached = CacheService.getScriptCache().get(key);
    if (!cached) return null;
    var article = safeJson(cached);
    return article && article.title ? article : null;
  } catch (err) {
    return null;
  }
}

function deleteDraft(key) {
  if (!key) return;
  try { CacheService.getScriptCache().remove(key); } catch (err) {}
  updateCooldownsState_(function (state) {
    state.drafts = (Array.isArray(state.drafts) ? state.drafts : []).filter(function (entry) {
      var entryKey = typeof entry === 'string' ? entry : entry && entry.key;
      return entryKey !== key;
    });
  });
}

function clearDrafts_() {
  var keys = getDraftIndex();
  for (var i = 0; i < keys.length; i++) {
    try { CacheService.getScriptCache().remove(keys[i]); } catch (err) {}
  }
  var props = getProps_();
  var all = {};
  try { all = props.getProperties() || {}; } catch (err) {}
  var legacy = Object.keys(all);
  for (var j = 0; j < legacy.length; j++) {
    if (/^DRAFT_/i.test(legacy[j])) {
      try { props.deleteProperty(legacy[j]); } catch (deleteErr) {}
    }
  }
  updateCooldownsState_(function (state) { state.drafts = []; });
  return keys.length;
}

function listDrafts(chatId) {
  var index = getDraftIndex();
  if (!index.length) {
    sendTelegram(chatId, '📭 No drafts waiting for approval.');
    return;
  }

  var lines = ['📝 <b>Pending drafts</b> (latest first)', ''];
  var rows = [];
  for (var i = index.length - 1; i >= 0; i--) {
    var key = index[i];
    var article = loadDraft(key);
    if (!article) {
      deleteDraft(key);
      continue;
    }
    lines.push('• <b>' + escapeHtml(article.title) + '</b>\n  '
      + escapeHtml(article.category) + ' · <code>' + escapeHtml(key) + '</code>');
    rows.push([
      { text: '✅ ' + String(article.title).slice(0, 30), callback_data: 'OK_' + key },
      { text: '❌', callback_data: 'NO_' + key }
    ]);
  }

  if (!rows.length) {
    sendTelegram(chatId, '📭 No readable drafts left. They may have expired.');
    return;
  }
  sendTelegram(chatId, lines.join('\n'), { inline_keyboard: rows });
}


// ===========================================================================
// Publishing pipeline
// ===========================================================================
function getUsedImageUrls_() {
  var state = getCooldownsState_();
  return (Array.isArray(state.usedImages) ? state.usedImages : []).filter(function (value) {
    return typeof value === 'string' && value;
  });
}

// Store 24-char SHA-256 prefixes, not full URLs, to stay under the 9 KB property value limit.
function imageUrlFingerprint_(url) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(url || ''),
    Utilities.Charset.UTF_8
  );
  var hex = '';
  for (var i = 0; i < digest.length; i++) {
    var value = (digest[i] + 256) % 256;
    hex += (value < 16 ? '0' : '') + value.toString(16);
  }
  return hex.slice(0, 24);
}

function rememberUsedImage_(url) {
  var value = String(url || '').trim();
  if (!value) return;
  try {
    var fingerprint = imageUrlFingerprint_(value);
    updateCooldownsState_(function (state) {
      state.usedImages = Array.isArray(state.usedImages) ? state.usedImages : [];
      if (state.usedImages.indexOf(fingerprint) === -1) state.usedImages.push(fingerprint);
      if (state.usedImages.length > USED_IMAGE_LIMIT) {
        state.usedImages = state.usedImages.slice(state.usedImages.length - USED_IMAGE_LIMIT);
      }
    });
  } catch (err) {}
}

function isBlockedImageUrl_(url) {
  var value = String(url || '').trim();
  if (!value) return true;
  if (/nth\.png/i.test(value)) return true;
  var list = getUsedImageUrls_();
  if (list.indexOf(value) !== -1) return true;
  return list.indexOf(imageUrlFingerprint_(value)) !== -1;
}

function getIstDateKey_() {
  return Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd');
}

function getDailyVideoState_() {
  var state = getDailyCountsState_();
  return { date: state.date, count: state.video, limit: DAILY_VIDEO_LIMIT };
}

function incrementDailyVideoCount_() {
  var state = getDailyCountsState_();
  state.video = Math.max(0, parseInt(state.video || '0', 10) || 0) + 1;
  saveDailyCountsState_(state);
  return state.video;
}

function getDailyBlogState_() {
  var state = getDailyCountsState_();
  return { date: state.date, count: state.blog, limit: DAILY_BLOG_CAP };
}

function canAutoPublishBlogPost_() {
  return getDailyBlogState_().count < DAILY_BLOG_CAP;
}

function markAutoBlogPublished_() {
  var state = getDailyCountsState_();
  state.blog = Math.max(0, parseInt(state.blog || '0', 10) || 0) + 1;
  saveDailyCountsState_(state);
  setCooldown_('lastAutoBlogAt', Date.now());
}

function isVideoCategory_(category) {
  return VIDEO_CATEGORY_RE.test(String(category || ''));
}

function getImageFolder_() {
  var cooldowns = getCooldownsState_();
  var folderId = cooldowns.imageFolderId || '';
  if (folderId) {
    try {
      var existing = DriveApp.getFolderById(folderId);
      if (existing.getName() === IMAGE_DRIVE_FOLDER_NAME) return existing;
    } catch (err) {}
  }
  var folders = DriveApp.getFoldersByName(IMAGE_DRIVE_FOLDER_NAME);
  var folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(IMAGE_DRIVE_FOLDER_NAME);
  updateCooldownsState_(function (state) { state.imageFolderId = folder.getId(); });
  return folder;
}

function publicDriveImageUrl_(fileId) {
  var id = String(fileId || '').trim();
  if (!id) return '';
  return 'https://lh3.googleusercontent.com/d/' + encodeURIComponent(id);
}

function extractDriveFileId_(url) {
  var value = String(url || '');
  var match = value.match(/[?&]id=([A-Za-z0-9_-]+)/)
    || value.match(/\/d\/([A-Za-z0-9_-]+)/)
    || value.match(/lh3\.googleusercontent\.com\/d\/([A-Za-z0-9_-]+)/);
  return match ? match[1] : '';
}

function ensurePublicImageUrl_(url, prefix) {
  var value = String(url || '').trim();
  if (!value) return '';
  var driveId = extractDriveFileId_(value);
  if (driveId) return publicDriveImageUrl_(driveId);
  if (/^https?:\/\//i.test(value)) {
    try {
      var copied = copyImageToDrive_(value, prefix || 'sot-image');
      if (copied) return copied;
    } catch (err) {
      Logger.log('Drive image copy failed: ' + errmsg(err));
    }
  }
  return value;
}

function saveImageBlobToDrive_(bytes, mimeType, prefix) {
  var mime = mimeType || 'image/png';
  var extension = /jpe?g/i.test(mime) ? '.jpg' : '.png';
  var blob = Utilities.newBlob(bytes, mime, prefix + '-' + Date.now() + extension);
  var file = getImageFolder_().createFile(blob);
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (shareErr) {
    throw new Error('Drive sharing failed for ' + file.getId() + ': ' + errmsg(shareErr));
  }
  return publicDriveImageUrl_(file.getId());
}

function copyImageToDrive_(sourceUrl, prefix) {
  var response = UrlFetchApp.fetch(sourceUrl, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': USER_AGENT }
  });
  if (response.getResponseCode() !== 200) return '';
  var sourceBlob = response.getBlob();
  var contentType = String(sourceBlob.getContentType() || '');
  if (contentType && contentType.indexOf('image/') !== 0) return '';
  var blob = sourceBlob.setName(prefix + '-' + Date.now() + '.jpg');
  var file = getImageFolder_().createFile(blob);
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (shareErr) {
    throw new Error('Drive sharing failed for ' + file.getId() + ': ' + errmsg(shareErr));
  }
  return publicDriveImageUrl_(file.getId());
}

function getArticleImage_(article) {
  var errors = [];
  LAST_IMAGE_INFO_ = { layer: '', url: '', errors: errors };

  try {
    var direct = layer1PublisherImage_(article);
    if (direct && !isBlockedImageUrl_(direct)) {
      var publicDirect = ensurePublicImageUrl_(direct, 'sot-publisher');
      rememberUsedImage_(publicDirect);
      LAST_IMAGE_INFO_.layer = 'Layer 1 — publisher HD photo';
      LAST_IMAGE_INFO_.url = publicDirect;
      return publicDirect;
    }
  } catch (err) {
    errors.push('Layer 1: ' + errmsg(err));
  }

  try {
    var topical = layer2TopicalPhoto_(article);
    if (topical && !isBlockedImageUrl_(topical)) {
      var publicTopical = ensurePublicImageUrl_(topical, 'sot-stock');
      rememberUsedImage_(publicTopical);
      LAST_IMAGE_INFO_.layer = 'Layer 2 — topical stock photo';
      LAST_IMAGE_INFO_.url = publicTopical;
      return publicTopical;
    }
  } catch (err2) {
    errors.push('Layer 2: ' + errmsg(err2));
  }

  try {
    var aiVisual = layer3ImagenVisual_(article);
    if (aiVisual && !isBlockedImageUrl_(aiVisual)) {
      rememberUsedImage_(aiVisual);
      LAST_IMAGE_INFO_.layer = 'Layer 3 — auto-discovered Google AI visual';
      LAST_IMAGE_INFO_.url = aiVisual;
      return aiVisual;
    }
  } catch (err3) {
    errors.push('Layer 3: ' + errmsg(err3));
  }

  try {
    var banner = layer4BreakingBanner_(article);
    if (banner && !isBlockedImageUrl_(banner)) {
      rememberUsedImage_(banner);
      LAST_IMAGE_INFO_.layer = 'Layer 4 — Slides banner / Wikimedia fallback';
      LAST_IMAGE_INFO_.url = banner;
      return banner;
    }
  } catch (err4) {
    errors.push('Layer 4: ' + errmsg(err4));
  }

  LAST_IMAGE_INFO_.layer = 'failed';
  throw new Error('No valid article image. ' + errors.join(' | '));
}

function layer1PublisherImage_(article) {
  var sourceUrl = String(article.sourceUrl || article.url || '').trim();
  if (!sourceUrl) return '';

  var page = fetchPublisherPage_(sourceUrl);
  var candidates = extractMetaImageCandidates_(page.html);
  for (var i = 0; i < candidates.length; i++) {
    var candidate = resolveImageUrl_(page.finalUrl || sourceUrl, candidates[i]);
    var valid = validateImageCandidate_(candidate);
    if (valid) return valid;
  }
  return '';
}

function fetchPublisherPage_(sourceUrl) {
  var url = normalizeImageUrl_(sourceUrl);
  var response = UrlFetchApp.fetch(url, {
    followRedirects: true,
    muteHttpExceptions: true,
    headers: { 'User-Agent': USER_AGENT }
  });
  var code = response.getResponseCode();
  if (code < 200 || code >= 400) {
    throw new Error('Publisher page HTTP ' + code);
  }
  var html = String(response.getContentText() || '');
  var finalUrl = extractFinalPublisherUrl_(html, url);

  if (finalUrl && finalUrl !== url) {
    try {
      var publisherResponse = UrlFetchApp.fetch(finalUrl, {
        followRedirects: true,
        muteHttpExceptions: true,
        headers: { 'User-Agent': USER_AGENT }
      });
      var publisherCode = publisherResponse.getResponseCode();
      if (publisherCode >= 200 && publisherCode < 400) {
        var publisherHtml = String(publisherResponse.getContentText() || '');
        return {
          html: publisherHtml,
          finalUrl: finalUrl
        };
      }
    } catch (err) {}
  }

  return {
    html: html,
    finalUrl: finalUrl
  };
}

function extractFinalPublisherUrl_(html, fallbackUrl) {
  var text = String(html || '');
  var patterns = [
    /data-n-au=["']([^"']+)["']/gi,
    /data-href=["']([^"']+)["']/gi,
    /<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/gi,
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/gi,
    /href=["'](https?:\/\/[^"']+)["']/gi,
    /window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/gi,
    /URL=(https?%3A%2F%2F[^&"']+)/gi
  ];
  for (var p = 0; p < patterns.length; p++) {
    var match;
    patterns[p].lastIndex = 0;
    while ((match = patterns[p].exec(text)) !== null) {
      var candidate = normalizeImageUrl_(match[1]);
      try { candidate = decodeURIComponent(candidate); } catch (err) {}
      if (isPublisherUrl_(candidate)) return candidate;
    }
  }
  return fallbackUrl;
}

function isPublisherUrl_(url) {
  var value = String(url || '').trim();
  if (!/^https?:\/\//i.test(value)) return false;
  if (/(?:news\.google\.com|google\.com\/rss|gstatic\.com)/i.test(value)) return false;
  if (/\.(?:css|js|png|jpe?g|gif|svg|webp|ico)(?:\?|$)/i.test(value)) return false;
  return true;
}

function extractMetaImageCandidates_(html) {
  var text = String(html || '');
  var out = [];
  var seen = {};

  function add(value) {
    var normalized = normalizeImageUrl_(value);
    if (!normalized || seen[normalized]) return;
    seen[normalized] = true;
    out.push(normalized);
  }

  var metaTags = text.match(/<meta\b[^>]*>/gi) || [];
  for (var i = 0; i < metaTags.length; i++) {
    var key = String(getHtmlAttr_(metaTags[i], 'property') || getHtmlAttr_(metaTags[i], 'name') || '')
      .toLowerCase();
    if (!/^(?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)$/.test(key)) continue;
    add(getHtmlAttr_(metaTags[i], 'content'));
  }

  var linkTags = text.match(/<link\b[^>]*>/gi) || [];
  for (var j = 0; j < linkTags.length; j++) {
    var rel = String(getHtmlAttr_(linkTags[j], 'rel') || '').toLowerCase();
    if (rel !== 'image_src') continue;
    add(getHtmlAttr_(linkTags[j], 'href'));
  }

  var jsonMatches = text.match(/"image"\s*:\s*(?:"(?:[^"\\]|\\.)*"|\[[^\]]*\])/gi) || [];
  for (var k = 0; k < jsonMatches.length; k++) {
    var urlMatches = jsonMatches[k].match(/https?:\/\/[^"\\\s]+/gi) || [];
    for (var m = 0; m < urlMatches.length; m++) add(urlMatches[m]);
  }

  return out;
}

function getHtmlAttr_(tag, name) {
  var escaped = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  var regex = new RegExp('(?:^|\\s)' + escaped + '\\s*=\\s*(["\'])([\\s\\S]*?)\\1', 'i');
  var match = String(tag || '').match(regex);
  return match ? decodeHtmlText_(match[2]) : '';
}

function decodeHtmlText_(value) {
  return String(value || '')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function normalizeImageUrl_(value) {
  var url = decodeHtmlText_(String(value || '').trim()).replace(/\\\//g, '/');
  if (/^\/\//.test(url)) url = 'https:' + url;
  return url;
}

function resolveImageUrl_(baseUrl, candidate) {
  var url = normalizeImageUrl_(candidate);
  if (/^https?:\/\//i.test(url)) return url;
  var base = String(baseUrl || '').replace(/[?#].*$/, '');
  var origin = (base.match(/^(https?:\/\/[^\/]+)/i) || [])[1] || '';
  if (/^\/\//.test(url)) return 'https:' + url;
  if (/^\//.test(url)) return origin + url;
  var path = base.replace(/^https?:\/\/[^\/]+/i, '');
  var directory = (!path || path === '/') ? origin + '/' : origin + path.replace(/\/[^\/]*$/, '/');
  return directory ? directory + url.replace(/^\.\//, '') : url;
}

function isPlaceholderImage_(url) {
  var value = String(url || '');
  if (!value) return true;
  if (PLACEHOLDER_IMAGE_RE.test(value)) return true;
  if (GENERIC_GOOGLE_IMAGE_RE.test(value)) return true;
  if (/^https?:\/\/example\./i.test(value)) return true;
  return false;
}

function validateImageCandidate_(url, width, height) {
  var value = normalizeImageUrl_(url);
  if (!/^https?:\/\//i.test(value)) return '';
  if (isPlaceholderImage_(value)) return '';
  if (isBlockedImageUrl_(value)) return '';
  if (width && height && (width < MIN_IMAGE_DIMENSION || height < MIN_IMAGE_DIMENSION)) return '';
  if (!width || !height) {
    var dims = fetchImageDimensions_(value);
    if (dims && (dims.width < MIN_IMAGE_DIMENSION || dims.height < MIN_IMAGE_DIMENSION)) return '';
  }
  return value;
}

function fetchImageDimensions_(url) {
  try {
    var response = UrlFetchApp.fetch(url, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': USER_AGENT }
    });
    if (response.getResponseCode() !== 200) return null;
    return readImageDimensions_(response.getBlob().getBytes());
  } catch (err) {
    return null;
  }
}

function readImageDimensions_(bytes) {
  if (!bytes || bytes.length < 10) return null;
  function byteAt(index) { return (bytes[index] + 256) % 256; }

  if (byteAt(0) === 0x89 && byteAt(1) === 0x50 && byteAt(2) === 0x4E && byteAt(3) === 0x47) {
    return {
      width: byteAt(16) * 16777216 + byteAt(17) * 65536 + byteAt(18) * 256 + byteAt(19),
      height: byteAt(20) * 16777216 + byteAt(21) * 65536 + byteAt(22) * 256 + byteAt(23)
    };
  }

  if (byteAt(0) === 0x47 && byteAt(1) === 0x49 && byteAt(2) === 0x46) {
    return {
      width: byteAt(6) + byteAt(7) * 256,
      height: byteAt(8) + byteAt(9) * 256
    };
  }

  if (byteAt(0) === 0xFF && byteAt(1) === 0xD8) {
    var i = 2;
    while (i < bytes.length - 9) {
      if (byteAt(i) !== 0xFF) { i++; continue; }
      var marker = byteAt(i + 1);
      if (marker >= 0xC0 && marker <= 0xCF
          && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
        return {
          height: byteAt(i + 5) * 256 + byteAt(i + 6),
          width: byteAt(i + 7) * 256 + byteAt(i + 8)
        };
      }
      var length = byteAt(i + 2) * 256 + byteAt(i + 3);
      if (length < 2) break;
      i += 2 + length;
    }
  }

  return null;
}

function buildEnglishImageKeywords_(article) {
  var stop = {
    the: 1, and: 1, for: 1, with: 1, from: 1, this: 1, that: 1, news: 1,
    after: 1, before: 1, over: 1, under: 1, into: 1, about: 1, will: 1,
    says: 1, said: 1, today: 1, latest: 1, breaking: 1
  };
  var text = [article.videoKeyword, article.title, article.category].join(' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .toLowerCase();
  var parts = text.split(/\s+/);
  var words = [];
  var seen = {};
  for (var i = 0; i < parts.length; i++) {
    var word = parts[i];
    if (word.length < 3 || stop[word] || seen[word]) continue;
    seen[word] = true;
    words.push(word);
    if (words.length >= 8) break;
  }
  if (!words.length) return 'India news';
  return words.join(' ');
}

function layer2TopicalPhoto_(article) {
  var keyword = buildEnglishImageKeywords_(article);
  var providers = [
    function () { return searchWikimediaPhoto_(keyword); },
    function () { return searchPixabayPhoto_(keyword); },
    function () { return searchPexelsPhoto_(keyword); }
  ];
  for (var i = 0; i < providers.length; i++) {
    try {
      var found = providers[i]();
      if (found) return found;
    } catch (err) {}
  }
  return '';
}

function searchWikimediaPhoto_(keyword) {
  var queries = [keyword, keyword + ' India'];
  for (var q = 0; q < queries.length; q++) {
    var api = 'https://commons.wikimedia.org/w/api.php?action=query&format=json'
      + '&generator=search&gsrnamespace=6&gsrlimit=10'
      + '&gsrsearch=' + encodeURIComponent('filetype:bitmap ' + queries[q])
      + '&prop=imageinfo&iiprop=url%7Csize&iiurlwidth=1600';
    var response = UrlFetchApp.fetch(api, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': USER_AGENT }
    });
    if (response.getResponseCode() !== 200) continue;
    var data = safeJson(response.getContentText());
    var pages = data.query && data.query.pages ? data.query.pages : {};
    var keys = Object.keys(pages);
    for (var i = 0; i < keys.length; i++) {
      var info = pages[keys[i]].imageinfo && pages[keys[i]].imageinfo[0];
      if (!info) continue;
      var url = info.thumburl || info.url || '';
      var width = Number(info.width) || 0;
      var height = Number(info.height) || 0;
      var valid = validateImageCandidate_(url, width, height);
      if (valid) return valid;
    }
  }
  return '';
}

function searchPixabayPhoto_(keyword) {
  var key = readProp_('PIXABAY_API_KEY', '');
  if (!key) return '';
  var api = 'https://pixabay.com/api/?key=' + encodeURIComponent(key)
    + '&q=' + encodeURIComponent(keyword)
    + '&image_type=photo&orientation=horizontal&per_page=10&safesearch=true';
  var response = UrlFetchApp.fetch(api, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': USER_AGENT }
  });
  if (response.getResponseCode() !== 200) return '';
  var data = safeJson(response.getContentText());
  var hits = data.hits || [];
  for (var i = 0; i < hits.length; i++) {
    var hit = hits[i];
    var valid = validateImageCandidate_(
      hit.largeImageURL || hit.webformatURL || '',
      Number(hit.imageWidth) || 0,
      Number(hit.imageHeight) || 0
    );
    if (valid) return valid;
  }
  return '';
}

function searchPexelsPhoto_(keyword) {
  var key = readProp_('PEXELS_API_KEY', '');
  if (!key) return '';
  var api = 'https://api.pexels.com/v1/search?query=' + encodeURIComponent(keyword)
    + '&per_page=10&orientation=landscape';
  var response = UrlFetchApp.fetch(api, {
    muteHttpExceptions: true,
    headers: { 'User-Agent': USER_AGENT, Authorization: key }
  });
  if (response.getResponseCode() !== 200) return '';
  var data = safeJson(response.getContentText());
  var photos = data.photos || [];
  for (var i = 0; i < photos.length; i++) {
    var photo = photos[i];
    var src = photo.src || {};
    var valid = validateImageCandidate_(
      src.large2x || src.original || src.large || '',
      Number(photo.width) || 0,
      Number(photo.height) || 0
    );
    if (valid) return valid;
  }
  return '';
}

function getRealHDNewsImage(keyword, article) {
  if (article && (article.title || article.sourceUrl)) {
    try {
      var layered = getArticleImage_(article);
      if (layered) return layered;
    } catch (layeredErr) {}
  }

  var stub = { videoKeyword: keyword, title: keyword, category: 'India' };
  try {
    var wiki = searchWikimediaPhoto_(buildEnglishImageKeywords_(stub));
    if (wiki) {
      var publicWiki = ensurePublicImageUrl_(wiki, 'sot-real-hd');
      LAST_IMAGE_INFO_.layer = 'Layer 2 — Wikimedia HD fallback';
      LAST_IMAGE_INFO_.url = publicWiki;
      return publicWiki;
    }
  } catch (err) {}
  try {
    var topical = layer2TopicalPhoto_(stub);
    if (topical) {
      var publicTopical = ensurePublicImageUrl_(topical, 'sot-real-hd');
      LAST_IMAGE_INFO_.layer = 'Layer 2 — stock HD fallback';
      LAST_IMAGE_INFO_.url = publicTopical;
      return publicTopical;
    }
  } catch (err2) {}
  LAST_IMAGE_INFO_.layer = 'Layer 4 — guaranteed Wikimedia fallback';
  LAST_IMAGE_INFO_.url = WIKIMEDIA_FALLBACK_IMAGE;
  return WIKIMEDIA_FALLBACK_IMAGE;
}

function hexToRgb_(hex) {
  var clean = String(hex || '').replace('#', '');
  return {
    r: parseInt(clean.substr(0, 2), 16),
    g: parseInt(clean.substr(2, 2), 16),
    b: parseInt(clean.substr(4, 2), 16)
  };
}

function mixHex_(from, to, ratio) {
  var t = Math.max(0, Math.min(1, Number(ratio) || 0));
  var a = hexToRgb_(from);
  var b = hexToRgb_(to);
  function channel(x, y) {
    var value = Math.round(x + (y - x) * t);
    var text = value.toString(16);
    return text.length === 1 ? '0' + text : text;
  }
  return '#' + channel(a.r, b.r) + channel(a.g, b.g) + channel(a.b, b.b);
}

function stylePosterText_(textRange, size, color, fontFamily) {
  textRange.getTextStyle()
    .setFontFamily(fontFamily || 'Noto Sans Devanagari')
    .setFontSize(size)
    .setBold(true)
    .setForegroundColor(color);
  var paragraphs = textRange.getParagraphs();
  for (var i = 0; i < paragraphs.length; i++) {
    var paragraphRange = paragraphs[i].getRange();
    if (paragraphRange) {
      paragraphRange.getParagraphStyle().setParagraphAlignment(SlidesApp.ParagraphAlignment.CENTER);
    }
  }
}

function setSlidesPageSize_(presentationId, widthPt, heightPt) {
  var width = Number(widthPt) || 810;
  var height = Number(heightPt) || width;
  var body = {
    requests: [{
      updatePageSize: {
        pageSize: {
          width: { magnitude: width, unit: 'PT' },
          height: { magnitude: height, unit: 'PT' }
        }
      }
    }]
  };

  if (typeof Slides !== 'undefined' && Slides.Presentations && Slides.Presentations.batchUpdate) {
    Slides.Presentations.batchUpdate(body, presentationId);
    return true;
  }

  var response = UrlFetchApp.fetch(
    'https://slides.googleapis.com/v1/presentations/' + encodeURIComponent(presentationId) + ':batchUpdate',
    {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    }
  );
  if (response.getResponseCode() !== 200) {
    throw new Error('Slides page size HTTP ' + response.getResponseCode() + ': '
      + String(response.getContentText() || '').slice(0, 200));
  }
  return true;
}

function buildSlidesPoster_(article) {
  var title = String(article.title || 'बड़ी ख़बर').replace(/\s+/g, ' ').trim();
  if (!title) title = 'बड़ी ख़बर';
  var presentation = SlidesApp.create('SOT Poster ' + Date.now());
  var presentationId = presentation.getId();
  try {
    try {
      setSlidesPageSize_(presentationId, 810);
    } catch (restErr) {
      Logger.log('Slides REST page size unavailable: ' + errmsg(restErr));
      try {
        if (typeof Slides !== 'undefined' && Slides.Presentations && Slides.Presentations.batchUpdate) {
          Slides.Presentations.batchUpdate({
            requests: [{
              updatePageSize: {
                pageSize: {
                  width: { magnitude: 810, unit: 'PT' },
                  height: { magnitude: 810, unit: 'PT' }
                }
              }
            }]
          }, presentationId);
        }
      } catch (sizeErr) {
        Logger.log('Slides square page size unavailable: ' + errmsg(sizeErr));
      }
    }
    presentation = SlidesApp.openById(presentationId);

    var slide = presentation.getSlides()[0];
    var pageWidth = Number(presentation.getPageWidth()) || 720;
    var pageHeight = Number(presentation.getPageHeight()) || 405;
    if (Math.abs(pageWidth - pageHeight) > 2) {
      throw new Error('Slides page is not square; enable Advanced Slides API for 1080x1080 posters.');
    }

    var bands = 18;
    var bandHeight = Math.ceil(pageHeight / bands);
    for (var i = 0; i < bands; i++) {
      var band = slide.insertShape(
        SlidesApp.ShapeType.RECTANGLE,
        0,
        i * bandHeight,
        pageWidth,
        bandHeight + 1
      );
      band.getFill().setSolidFill(mixHex_('#B00020', '#5A0010', i / (bands - 1)));
      band.getBorder().setTransparent();
    }

    var margin = pageWidth * 0.07;
    var contentWidth = pageWidth - (margin * 2);
    var brand = slide.insertShape(
      SlidesApp.ShapeType.ROUND_RECTANGLE,
      margin,
      pageHeight * 0.04,
      contentWidth,
      pageHeight * 0.10
    );
    brand.getFill().setSolidFill('#FFD700');
    brand.getBorder().setTransparent();
    brand.getText().setText('Samachar Of Times');
    stylePosterText_(brand.getText(), Math.max(18, Math.round(pageWidth * 0.037)), '#4a0000', 'Arial');

    var badgeWidth = pageWidth * 0.40;
    var badgeHeight = pageHeight * 0.12;
    var badge = slide.insertShape(
      SlidesApp.ShapeType.ROUND_RECTANGLE,
      (pageWidth - badgeWidth) / 2,
      pageHeight * 0.17,
      badgeWidth,
      badgeHeight
    );
    badge.getFill().setSolidFill('#FFD700');
    badge.getBorder().setTransparent();
    badge.getText().setText('बड़ी ख़बर');
    stylePosterText_(badge.getText(), Math.max(24, Math.round(pageWidth * 0.06)), '#4a0000');

    var headlineScale = title.length > 85 ? 0.040 : (title.length > 55 ? 0.047 : 0.057);
    var headline = slide.insertTextBox(
      title,
      margin,
      pageHeight * 0.34,
      contentWidth,
      pageHeight * 0.55
    );
    stylePosterText_(headline.getText(), Math.max(18, Math.round(pageWidth * headlineScale)), '#FFFFFF');

    var footer = slide.insertTextBox(
      'Bikaner • Rajasthan • India',
      margin,
      pageHeight * 0.92,
      contentWidth,
      pageHeight * 0.05
    );
    stylePosterText_(footer.getText(), Math.max(12, Math.round(pageWidth * 0.025)), '#FFD700');

    var thumbnail = slide.getThumbnail().getAs('image/png');
    presentation.saveAndClose();
    var file = getImageFolder_().createFile(
      thumbnail.setName('sot-breaking-poster-' + Date.now() + '.png')
    );
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return publicDriveImageUrl_(file.getId());
  } finally {
    try {
      DriveApp.getFileById(presentation.getId()).setTrashed(true);
    } catch (trashErr) {}
  }
}

function buildBreakingNewsPoster_(article, fallbackImageUrl) {
  try {
    return buildSlidesPoster_(article);
  } catch (err) {
    Logger.log('Slides poster fallback: ' + errmsg(err));
    return fallbackImageUrl;
  }
}

function layer4BreakingBanner_(article) {
  try {
    return buildSlidesBreakingBanner_(article);
  } catch (err) {
    Logger.log('1200x630 banner unavailable, trying square poster: ' + errmsg(err));
    try {
      return buildSlidesPoster_(article);
    } catch (posterErr) {
      Logger.log('Slides poster unavailable, using guaranteed Wikimedia fallback: ' + errmsg(posterErr));
      try {
        return ensurePublicImageUrl_(WIKIMEDIA_FALLBACK_IMAGE, 'sot-fallback');
      } catch (fallbackErr) {
        return WIKIMEDIA_FALLBACK_IMAGE;
      }
    }
  }
}

function buildSlidesBreakingBanner_(article) {
  if (typeof Slides === 'undefined' || !Slides.Presentations || !Slides.Presentations.batchUpdate) {
    throw new Error('Google Slides advanced service (Slides.Presentations) is not enabled.');
  }

  var title = String(article.title || 'बड़ी ख़बर').replace(/\s+/g, ' ').trim();
  if (!title) title = 'बड़ी ख़बर';

  var presentation = SlidesApp.create('SOT Breaking Banner ' + Date.now());
  var presentationId = presentation.getId();
  try {
    setSlidesPageSize_(presentationId, 900, 472.5);
    presentation = SlidesApp.openById(presentationId);

    var slide = presentation.getSlides()[0];
    var pageWidth = Number(presentation.getPageWidth()) || 900;
    var pageHeight = Number(presentation.getPageHeight()) || 472.5;

    var background = slide.insertShape(
      SlidesApp.ShapeType.RECTANGLE, 0, 0, pageWidth, pageHeight
    );
    background.getFill().setSolidFill('#B80000');
    background.getBorder().setTransparent();

    var badge = slide.insertShape(
      SlidesApp.ShapeType.ROUND_RECTANGLE,
      pageWidth * 0.04,
      pageHeight * 0.06,
      pageWidth * 0.92,
      pageHeight * 0.16
    );
    badge.getFill().setSolidFill('#FFD700');
    badge.getBorder().setTransparent();
    badge.getText().setText('BREAKING NEWS | SAMACHAR OF TIMES');
    stylePosterText_(badge.getText(), Math.max(12, Math.round(pageWidth * 0.023)), '#7A0000');

    var headlineSize = pageWidth * 0.072;
    if (title.length > 45) headlineSize = pageWidth * 0.060;
    if (title.length > 75) headlineSize = pageWidth * 0.050;
    if (title.length > 110) headlineSize = pageWidth * 0.042;
    var headline = slide.insertTextBox(
      title,
      pageWidth * 0.06,
      pageHeight * 0.28,
      pageWidth * 0.88,
      pageHeight * 0.56
    );
    stylePosterText_(headline.getText(), Math.max(14, Math.round(headlineSize)), '#FFFFFF');

    var accent = slide.insertShape(
      SlidesApp.ShapeType.RECTANGLE,
      pageWidth * 0.06,
      pageHeight * 0.90,
      pageWidth * 0.88,
      Math.max(3, pageHeight * 0.012)
    );
    accent.getFill().setSolidFill('#FFD700');
    accent.getBorder().setTransparent();

    var thumbnail = slide.getThumbnail();
    try {
      thumbnail.setWidth(1200);
      thumbnail.setHeight(630);
    } catch (thumbErr) {}
    var image = thumbnail.getAs('image/png');
    presentation.saveAndClose();

    var file = getImageFolder_().createFile(
      image.setName('sot-breaking-banner-' + Date.now() + '.png')
    );
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return publicDriveImageUrl_(file.getId());
  } finally {
    try {
      DriveApp.getFileById(presentationId).setTrashed(true);
    } catch (trashErr) {}
  }
}

function getGoogleAccessToken() {
  var config = getConfig();

  // Prefer a refresh token: it always yields a fresh access token.
  if (config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET && config.GOOGLE_REFRESH_TOKEN) {
    var response = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
      method: 'post',
      payload: {
        client_id: config.GOOGLE_CLIENT_ID,
        client_secret: config.GOOGLE_CLIENT_SECRET,
        refresh_token: config.GOOGLE_REFRESH_TOKEN,
        grant_type: 'refresh_token'
      },
      muteHttpExceptions: true
    });
    var data = safeJson(response.getContentText());
    if (response.getResponseCode() === 200 && data.access_token) return data.access_token;
    throw new Error('Google token refresh HTTP ' + response.getResponseCode()
      + ' — ' + response.getContentText().slice(0, 300));
  }

  if (config.BLOGGER_ACCESS_TOKEN) return config.BLOGGER_ACCESS_TOKEN;
  if (config.GOOGLE_ACCESS_TOKEN) return config.GOOGLE_ACCESS_TOKEN;

  try {
    var scriptToken = ScriptApp.getOAuthToken();
    if (scriptToken) return scriptToken;
  } catch (err) {}
  return '';
}

function resolveBlogId(token) {
  var config = getConfig();
  var raw = String(config.BLOG_ID || '').trim();
  if (!raw) throw new Error('BLOG_ID is not set in Script Properties.');
  if (/^\d+$/.test(raw)) return raw;

  var url = raw.indexOf('http') === 0 ? raw : 'https://' + raw.replace(/^\/+/, '');
  var response = UrlFetchApp.fetch(
    'https://www.googleapis.com/blogger/v3/blogs/byurl?url=' + encodeURIComponent(url),
    {
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    }
  );
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code !== 200) {
    throw new Error('Blogger byurl HTTP ' + code + ' — ' + text.slice(0, 400));
  }
  var data = safeJson(text);
  if (!data.id) throw new Error('Blogger byurl returned no id. Body: ' + text.slice(0, 300));
  try {
    getProps_().setProperty('BLOG_ID', String(data.id));
    resetConfigCache_();
  } catch (err) {}
  return String(data.id);
}

function buildLabels(article) {
  var raw = [article.category, 'Samachar Of Times', 'Bikaner', 'Rajasthan', article.language];
  var seen = {};
  var labels = [];
  for (var i = 0; i < raw.length; i++) {
    var value = String(raw[i] || '').trim();
    if (!value) continue;
    var lower = value.toLowerCase();
    if (seen[lower]) continue;
    seen[lower] = true;
    labels.push(value.slice(0, 200));
  }
  return labels.slice(0, 20);
}

function buildEditorialFooter() {
  var ist = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'dd MMM yyyy, hh:mm a');
  return '<hr />'
    + '<p><strong>Bikaner Editorial Desk</strong><br />'
    + 'Samachar Of Times · Bikaner, Rajasthan, India<br />'
    + 'Published: ' + escapeHtml(ist) + ' IST</p>'
    + '<p><em>Reported and reviewed by the Bikaner Editorial Desk. Follow Samachar Of Times for '
    + 'verified local, national and entertainment updates.</em></p>';
}

function buildBloggerContent(article, imageUrl) {
  var config = getConfig();
  var blogHome = config.BLOG_URL || DEFAULT_BLOG_URL;
  var published = new Date().toISOString();
  var languageCode = /hindi/i.test(article.language) ? 'hi-IN' : 'en-IN';

  var schema = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    headline: article.title,
    description: stripTags(article.html).slice(0, 200),
    image: imageUrl ? [imageUrl] : [],
    datePublished: published,
    dateModified: published,
    articleSection: article.category,
    inLanguage: languageCode,
    author: { '@type': 'Organization', name: 'Samachar Of Times', url: blogHome },
    publisher: {
      '@type': 'Organization',
      name: 'Samachar Of Times',
      logo: { '@type': 'ImageObject', url: blogHome + '/favicon.ico' }
    },
    mainEntityOfPage: { '@type': 'WebPage', '@id': blogHome }
  };

  var schemaJson = JSON.stringify(schema).replace(/<\//g, '<\\/');
  var parts = [];
  parts.push('<script type="application/ld+json">' + schemaJson + '</script>');

  if (imageUrl && article.html.indexOf(imageUrl) === -1) {
    parts.push('<figure><img src="' + escapeHtml(imageUrl) + '" alt="'
      + escapeHtml(article.title) + '" style="width:100%;height:auto;border-radius:12px" /></figure>');
  }
  parts.push('<div class="sot-article">' + article.html + '</div>');
  parts.push(buildEditorialFooter());
  return parts.join('\n');
}

function publishToBlogger(article, imageUrl) {
  var config = getConfig();
  if (!config.BLOG_ID) throw new Error('BLOG_ID is not set in Script Properties.');

  var token = getGoogleAccessToken();
  if (!token) {
    throw new Error('No Google OAuth token. Set BLOGGER_ACCESS_TOKEN, or GOOGLE_CLIENT_ID + '
      + 'GOOGLE_CLIENT_SECRET + GOOGLE_REFRESH_TOKEN, or add the Blogger scope to the script.');
  }

  var blogId = resolveBlogId(token);
  var body = {
    kind: 'blogger#post',
    title: article.title,
    content: buildBloggerContent(article, imageUrl),
    labels: buildLabels(article)
  };

  var response = UrlFetchApp.fetch(
    'https://www.googleapis.com/blogger/v3/blogs/' + encodeURIComponent(blogId) + '/posts/',
    {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify(body),
      muteHttpExceptions: true
    }
  );

  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code !== 200 && code !== 201) {
    throw new Error('HTTP ' + code + ' — ' + String(text || '').slice(0, 800));
  }

  var data = safeJson(text);
  if (!data.url) {
    throw new Error('Blogger returned HTTP ' + code + ' but no post URL. Body: '
      + String(text || '').slice(0, 400));
  }
  return { id: data.id || '', url: data.url, status: data.status || 'LIVE' };
}


function graphPost(path, payload) {
  var response = UrlFetchApp.fetch('https://graph.facebook.com/v21.0/' + path, {
    method: 'post',
    payload: payload,
    muteHttpExceptions: true
  });
  var code = response.getResponseCode();
  var text = response.getContentText();
  var data = safeJson(text);
  if (code < 200 || code >= 300 || (data.error && data.error.message)) {
    var message = data.error && data.error.message ? data.error.message : text.slice(0, 400);
    throw new Error('HTTP ' + code + ' — ' + message);
  }
  return data;
}

function buildSocialCaption(article, blogUrl, includeUrl) {
  var url = blogUrl || getConfig().BLOG_URL || DEFAULT_BLOG_URL;
  var caption = String(article.social || article.title || '').trim();
  if (includeUrl === false) {
    caption = caption.replace(/https?:\/\/\S+/gi, '').replace(/[ \t]+\n/g, '\n').trim();
    if (!caption) caption = String(article.title || '').trim();
    caption += '\n\nपूरी खबर पहले कमेंट में 👇';
  } else if (url && caption.indexOf(url) === -1) {
    caption += '\n\n' + url;
  }
  return caption.slice(0, 2200);
}

function publishToMeta(article, imageUrl, blogUrl, posterUrl, chatId) {
  var config = getConfig();
  var token = config.FB_PAGE_ACCESS_TOKEN || config.META_ACCESS_TOKEN;
  if (!token || (!config.FB_PAGE_ID && !config.IG_USER_ID)) {
    return 'skipped (Meta not configured)';
  }
  var adminChatId = chatId || config.ADMIN_CHAT_ID;

  var results = [];

  if (config.FB_PAGE_ID) {
    try {
      var fbPayload = {
        url: posterUrl || imageUrl,
        caption: buildSocialCaption(article, blogUrl, false),
        access_token: token
      };
      var postData = graphPost(encodeURIComponent(config.FB_PAGE_ID) + '/photos', fbPayload);
      var realPostId = String(postData.post_id || postData.id || '').trim();
      results.push('✅ Facebook poster');

      if (blogUrl && realPostId) {
        try {
          var commentData = graphPost(encodeURIComponent(realPostId) + '/comments', {
            message: 'पूरी खबर पढ़ें 👇\n' + blogUrl,
            access_token: token
          });
          results[results.length - 1] = '✅ Facebook poster + link in first comment';
          sendTelegram(adminChatId, '✅ <b>Facebook first comment posted</b>\n'
            + 'Post: <code>' + escapeHtml(realPostId) + '</code>\n'
            + 'Comment: <code>' + escapeHtml(commentData.id || 'ok') + '</code>\n'
            + 'Link: ' + escapeHtml(blogUrl));
        } catch (commentErr) {
          results[results.length - 1] = '⚠️ Facebook poster; first comment failed: ' + errmsg(commentErr);
          notifyStep(adminChatId, 'Facebook first comment (' + realPostId + ')', commentErr);
          sendTelegram(adminChatId, '❌ <b>Facebook first comment API error</b>\n'
            + 'Post: <code>' + escapeHtml(realPostId) + '</code>\n'
            + '<code>' + escapeHtml(errmsg(commentErr)) + '</code>');
        }
      } else if (blogUrl) {
        results[results.length - 1] = '⚠️ Facebook poster; no post id for first comment';
        try {
          sendTelegram(adminChatId, '⚠️ <b>Facebook first comment skipped</b>\n'
            + 'Photo published, but the Graph API response had no <code>post_id</code> or <code>id</code>.');
        } catch (notifyErr) {}
      }
    } catch (err) {
      results.push('❌ Facebook: ' + errmsg(err));
      notifyStep(adminChatId, 'Facebook photo post', err);
    }
  }

  if (config.IG_USER_ID) {
    if (!ENABLE_INSTAGRAM_PHOTO_POSTS) {
      results.push('⏸ Instagram photos disabled (Reels via GitHub Actions)');
    } else {
      try {
        if (!imageUrl) throw new Error('image URL is required for Instagram');
        var container = graphPost(encodeURIComponent(config.IG_USER_ID) + '/media', {
          image_url: imageUrl,
          caption: buildSocialCaption(article, blogUrl, true),
          access_token: token
        });
        if (!container.id) throw new Error('Instagram returned no creation id');
        graphPost(encodeURIComponent(config.IG_USER_ID) + '/media_publish', {
          creation_id: container.id,
          access_token: token
        });
        results.push('✅ Instagram');
      } catch (err) {
        results.push('❌ Instagram: ' + errmsg(err));
        notifyStep(adminChatId, 'Instagram photo post', err);
      }
    }
  }

  return results.join(' · ') || 'skipped (Meta not configured)';
}

function refreshXToken() {
  var config = getConfig();
  if (!config.X_CLIENT_ID || !config.X_REFRESH_TOKEN) {
    throw new Error('X_CLIENT_ID or X_REFRESH_TOKEN is missing.');
  }

  var body = 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(config.X_REFRESH_TOKEN);
  var attempts = [];

  // Attempt 1: HTTP Basic auth (confidential client).
  try {
    var basic = Utilities.base64Encode(config.X_CLIENT_ID + ':' + (config.X_CLIENT_SECRET || ''));
    var first = UrlFetchApp.fetch('https://api.twitter.com/2/oauth2/token', {
      method: 'post',
      contentType: 'application/x-www-form-urlencoded',
      headers: { Authorization: 'Basic ' + basic },
      payload: body,
      muteHttpExceptions: true
    });
    var firstData = safeJson(first.getContentText());
    if (first.getResponseCode() === 200 && firstData.access_token) {
      return persistXToken(firstData);
    }
    attempts.push('Basic HTTP ' + first.getResponseCode() + ': '
      + (firstData.error_description || firstData.error || first.getContentText().slice(0, 200)));
  } catch (err) {
    attempts.push('Basic error: ' + errmsg(err));
  }

  // Attempt 2: client_id in the body (public client fallback).
  try {
    var second = UrlFetchApp.fetch('https://api.twitter.com/2/oauth2/token', {
      method: 'post',
      contentType: 'application/x-www-form-urlencoded',
      payload: body + '&client_id=' + encodeURIComponent(config.X_CLIENT_ID),
      muteHttpExceptions: true
    });
    var secondData = safeJson(second.getContentText());
    if (second.getResponseCode() === 200 && secondData.access_token) {
      return persistXToken(secondData);
    }
    attempts.push('Body HTTP ' + second.getResponseCode() + ': '
      + (secondData.error_description || secondData.error || second.getContentText().slice(0, 200)));
  } catch (err) {
    attempts.push('Body error: ' + errmsg(err));
  }

  throw new Error('X token refresh failed → ' + attempts.join(' | '));
}

function persistXToken(data) {
  if (data.refresh_token) {
    try {
      getProps_().setProperty('X_REFRESH_TOKEN', data.refresh_token);
      resetConfigCache_();
    } catch (err) {}
  }
  return data.access_token;
}

function buildTweetText(article, blogUrl) {
  var url = blogUrl || getConfig().BLOG_URL || '';
  var suffix = url ? '\n' + url : '';
  var tags = ' #SamacharOfTimes #Bikaner';
  var title = String(article.title || '').trim();

  if ((title + suffix + tags).length <= 280) return title + suffix + tags;
  if ((title + suffix).length <= 280) return title + suffix;

  var room = 280 - suffix.length - 1;
  if (room < 20) return (title + suffix).slice(0, 280);
  return title.slice(0, room).replace(/\s+\S*$/, '') + '…' + suffix;
}

function publishToX(article, blogUrl) {
  var config = getConfig();
  if (!config.X_CLIENT_ID || !config.X_REFRESH_TOKEN) {
    return 'skipped (X not configured)';
  }

  var accessToken = refreshXToken();
  var response = UrlFetchApp.fetch('https://api.twitter.com/2/tweets', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + accessToken },
    payload: JSON.stringify({ text: buildTweetText(article, blogUrl) }),
    muteHttpExceptions: true
  });

  var code = response.getResponseCode();
  var body = response.getContentText();
  if (code !== 200 && code !== 201) {
    throw new Error('HTTP ' + code + ' — ' + String(body || '').slice(0, 500));
  }

  var tweetId = safeJson(body).data && safeJson(body).data.id;
  if (!blogUrl || !tweetId) return '✅ Posted';

  var reply = UrlFetchApp.fetch('https://api.twitter.com/2/tweets', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + accessToken },
    payload: JSON.stringify({
      text: blogUrl,
      reply: { in_reply_to_tweet_id: String(tweetId) }
    }),
    muteHttpExceptions: true
  });
  var replyCode = reply.getResponseCode();
  if (replyCode === 200 || replyCode === 201) return '✅ Posted + link reply';
  return '⚠️ Posted; link reply HTTP ' + replyCode + ': '
    + String(reply.getContentText() || '').slice(0, 200);
}

function dispatchGitHubShort(article, imageUrl, blogUrl) {
  var config = getConfig();
  if (!config.GITHUB_TOKEN || !config.GITHUB_REPO) {
    throw new Error('GITHUB_TOKEN or GITHUB_REPO is missing.');
  }
  var repo = String(config.GITHUB_REPO || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  if (!repo) throw new Error('GITHUB_REPO is not a valid owner/repo value.');

  var category = String(article.category || 'BREAKING NEWS').toUpperCase();
  if (!isVideoCategory_(category)) {
    return '⏸ video skipped (category is not in the standard news set)';
  }

  var daily = getDailyVideoState_();
  if (daily.count >= daily.limit) {
    return '⏸ video skipped (daily cap ' + daily.limit + '/' + daily.limit + ' reached for ' + daily.date + ')';
  }

  var headline = String(article.title || article.headline || '').replace(/\s+/g, ' ').trim();
  var scriptText = String(article.shorts || article.script || article.social || headline).trim();
  var imageUrls = imageUrl || article.image_url || article.image || '';
  var blog = blogUrl || config.BLOG_URL || DEFAULT_BLOG_URL;

  var payload = {
    event_type: 'make_news_short',
    client_payload: {
      headline: headline,
      title: headline,
      script: scriptText,
      script_text: scriptText,
      image_url: imageUrls,
      image_urls: imageUrls,
      category: category,
      publish_ig_reel: 'true',
      blog_url: blog
    }
  };

  var response = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + repo + '/dispatches',
    {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + config.GITHUB_TOKEN,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    }
  );

  var code = response.getResponseCode();
  if (code !== 204 && code !== 200 && code !== 201) {
    throw new Error('HTTP ' + code + ' — ' + response.getContentText().slice(0, 500));
  }
  var count = incrementDailyVideoCount_();
  return '🚀 make_news_short dispatch sent (' + count + '/' + daily.limit + ' today)';
}


function buildPublishSummary(article, report, isAuto) {
  var lines = [];
  lines.push(isAuto
    ? '⚡ <b>Auto-published — Samachar Of Times</b>'
    : '✅ <b>Publish run complete — Samachar Of Times</b>');
  lines.push('');
  lines.push('📰 <b>' + escapeHtml(article.title) + '</b>');
  lines.push('🗂 ' + escapeHtml(article.category) + ' · 🌐 ' + escapeHtml(article.language));
  lines.push('');

  if (report.blogUrl) {
    lines.push('🔗 <b>Blog:</b> <a href="' + escapeHtml(report.blogUrl) + '">Read the live post</a>');
  } else {
    lines.push('🔗 <b>Blog:</b> ' + escapeHtml(report.blog));
  }
  if (report.poster) {
    lines.push('🖼 <b>Poster:</b> <a href="' + escapeHtml(report.poster) + '">Facebook graphic</a>');
  }
  if (report.imageLayer) {
    lines.push('🧩 <b>Image layer:</b> ' + escapeHtml(report.imageLayer));
  }
  if (report.imageErrors && report.imageErrors.length) {
    lines.push('🧪 <b>Image attempts:</b> ' + escapeHtml(report.imageErrors.slice(-3).join(' | ')));
  }
  lines.push('📘 <b>Meta:</b> ' + escapeHtml(report.meta));
  lines.push('🐦 <b>X:</b> ' + escapeHtml(report.x));
  lines.push('🎬 <b>YouTube Shorts:</b> ' + escapeHtml(report.yt));

  if (report.errors && report.errors.length) {
    lines.push('');
    lines.push('⚠️ <b>Issues to review</b>');
    for (var i = 0; i < report.errors.length && i < 6; i++) {
      lines.push('• ' + escapeHtml(report.errors[i]));
    }
  }
  return lines.join('\n');
}

function publishUnifiedPost(chatId, article, isAuto) {
  var report = {
    image: '',
    imageLayer: '',
    imageErrors: [],
    poster: '',
    blog: '❌ Not published',
    blogUrl: '',
    meta: 'skipped',
    x: 'skipped',
    yt: 'skipped',
    errors: []
  };
  chatId = chatId || getConfig().ADMIN_CHAT_ID;

  // Step 1 — Strict 4-layer image waterfall:
  // publisher og:image → Wikimedia/Pexels/Pixabay → Imagen/Gemini → 1200x630 Slides banner.
  var imageUrl = '';
  try {
    var realHd = getRealHDNewsImage(article.videoKeyword, article);
    if (realHd && !isBlockedImageUrl_(realHd)) {
      imageUrl = realHd;
      report.image = imageUrl;
      report.imageLayer = LAST_IMAGE_INFO_.layer || 'Layer 1–4 — HD image';
      report.imageErrors = LAST_IMAGE_INFO_.errors.slice();
    }
  } catch (realHdErr) {
    report.imageErrors.push('Real HD search: ' + errmsg(realHdErr));
  }

  if (!imageUrl) {
    try {
      imageUrl = getArticleImage_(article);
      report.image = imageUrl;
      report.imageLayer = LAST_IMAGE_INFO_.layer;
      report.imageErrors = LAST_IMAGE_INFO_.errors.slice();
    } catch (err) {
      report.image = '';
      report.imageLayer = LAST_IMAGE_INFO_.layer || 'failed';
      report.imageErrors = LAST_IMAGE_INFO_.errors.slice();
      report.errors.push('Image: ' + errmsg(err));
      notifyStep(chatId, 'Step 1 — Image waterfall', err);
      try {
        imageUrl = ensurePublicImageUrl_(WIKIMEDIA_FALLBACK_IMAGE, 'sot-fallback');
        report.image = imageUrl;
        report.imageLayer = 'Layer 4 — guaranteed Wikimedia fallback';
      } catch (fallbackErr) {
        imageUrl = WIKIMEDIA_FALLBACK_IMAGE;
        report.image = imageUrl;
        report.imageLayer = 'Layer 4 — guaranteed Wikimedia fallback (remote)';
      }
    }
  }

  // Step 2 — Blogger. Fatal for the blog URL, but never stops later steps.
  try {
    var post = publishToBlogger(article, imageUrl);
    report.blog = '✅ Live';
    report.blogUrl = post.url || '';
  } catch (err) {
    report.blog = '❌ ' + errmsg(err);
    report.errors.push('Blogger: ' + errmsg(err));
    notifyStep(chatId, 'Step 2 — Blogger publish', err);
  }

  // Step 2b — Red-and-gold Facebook breaking-news poster.
  var posterUrl = '';
  try {
    posterUrl = buildBreakingNewsPoster_(article, imageUrl);
    report.poster = posterUrl;
  } catch (err) {
    posterUrl = imageUrl;
    report.poster = posterUrl;
    report.errors.push('Poster: ' + errmsg(err));
    notifyStep(chatId, 'Step 2b — Facebook poster', err);
  }

  // Step 3 — Meta, isolated.
  try {
    report.meta = publishToMeta(article, imageUrl, report.blogUrl, posterUrl, chatId);
  } catch (err) {
    report.meta = '❌ ' + errmsg(err);
    report.errors.push('Meta: ' + errmsg(err));
    notifyStep(chatId, 'Step 3 — Meta publish', err);
  }

  // Step 4 — X, isolated.
  try {
    report.x = publishToX(article, report.blogUrl);
  } catch (err) {
    report.x = '❌ ' + errmsg(err);
    report.errors.push('X: ' + errmsg(err));
    notifyStep(chatId, 'Step 4 — X publish', err);
  }

  // Step 5 — GitHub Actions → video, gated by category + daily cap.
  try {
    report.yt = dispatchGitHubShort(article, imageUrl, report.blogUrl);
  } catch (err) {
    report.yt = '❌ ' + errmsg(err);
    report.errors.push('GitHub/YouTube: ' + errmsg(err));
    notifyStep(chatId, 'Step 5 — GitHub Actions dispatch', err);
  }

  // Step 6 — Clean summary.
  sendTelegram(chatId, buildPublishSummary(article, report, isAuto), null, false);
  return report;
}


// ===========================================================================
// Status, setup and triggers
// ===========================================================================
function getStatusReport() {
  var config = getConfig();
  var triggerCount = 0;
  try {
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === 'autoScout') triggerCount++;
    }
  } catch (err) {}

  var pending = 0;
  try {
    pending = getDraftIndex().length;
  } catch (err) {}

  var videoState = getDailyVideoState_();
  var blogState = getDailyBlogState_();

  function flag(value) {
    return value ? '✅' : '❌';
  }

  var bloggerAuth = config.BLOGGER_ACCESS_TOKEN
    ? '✅ access token'
    : (config.GOOGLE_REFRESH_TOKEN ? '✅ refresh token' : '⚠️ Script OAuth');

  return [
    '<b>Samachar Of Times — System Status</b>',
    'Version: <code>' + escapeHtml(VERSION) + '</code>',
    '',
    'Telegram: ' + flag(config.TELEGRAM_TOKEN),
    'Admin chat: <code>' + escapeHtml(config.ADMIN_CHAT_ID) + '</code>',
    'Gemini: ' + (getGeminiApiKeys_().length
      ? '✅ ' + getGeminiApiKeys_().length + ' key(s)'
      : '❌ missing'),
    'Blogger: ' + flag(config.BLOG_ID) + (config.BLOG_ID ? '' : ' (BLOG_ID missing)'),
    'Blogger auth: ' + bloggerAuth,
    'Meta: ' + flag((config.FB_PAGE_ACCESS_TOKEN || config.META_ACCESS_TOKEN)
      && (config.FB_PAGE_ID || config.IG_USER_ID)),
    'X: ' + flag(config.X_CLIENT_ID && config.X_REFRESH_TOKEN),
    'GitHub: ' + flag(config.GITHUB_TOKEN && config.GITHUB_REPO),
    'Webhook URL: ' + flag(config.WEB_APP_EXEC_URL),
    'Auto-scout trigger: ' + (triggerCount ? '✅ ' + triggerCount + ' active (15 min)' : '❌ run /setup'),
    'Auto blogs today: ' + blogState.count + '/' + blogState.limit + ' (' + blogState.date + ' IST)',
    'Videos today: ' + videoState.count + '/' + videoState.limit + ' (' + videoState.date + ' IST)',
    'Pending drafts: ' + pending,
    'Script Properties: ' + getPropertyCount_() + ' / 30',
    'State keys: STATE_SEEN_TITLES, STATE_DAILY_COUNTS, STATE_COOLDOWNS'
  ].join('\n');
}

function ensureAutoScoutTrigger(force) {
  try {
    var triggers = ScriptApp.getProjectTriggers();
    var existing = [];
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === 'autoScout') existing.push(triggers[i]);
    }
    var storedInterval = Number(getCooldown_('autoScoutIntervalMinutes', 0)) || 0;
    if (existing.length && !force && storedInterval === 15) return 'already installed';
    for (var j = 0; j < existing.length; j++) {
      ScriptApp.deleteTrigger(existing[j]);
    }
    ScriptApp.newTrigger('autoScout').timeBased().everyMinutes(15).create();
    setCooldown_('autoScoutIntervalMinutes', 15);
    return existing.length ? 'updated (every 15 minutes)' : 'installed (every 15 minutes)';
  } catch (err) {
    return 'failed: ' + errmsg(err);
  }
}

function setupAutoScout() {
  var result = ensureAutoScoutTrigger(true);
  try {
    sendTelegram(getConfig().ADMIN_CHAT_ID, '⚙️ Auto-scout: ' + escapeHtml(result));
  } catch (err) {}
  return result;
}

function setTelegramWebhook() {
  var url = ensureWebAppExecUrl_();
  var config = getConfig();
  var payload = {
    url: url,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true
  };
  if (config.TELEGRAM_WEBHOOK_SECRET) {
    payload.secret_token = config.TELEGRAM_WEBHOOK_SECRET;
  }
  return tgApi('setWebhook', payload);
}

function setupWebhook(customUrl) {
  ensureWebAppExecUrl_(customUrl);
  resetConfigCache_();
  return setTelegramWebhook();
}

function handleSetup(chatId, customUrl) {
  var lines = [];
  lines.push('Auto-scout: ' + ensureAutoScoutTrigger(true));

  try {
    var result = setupWebhook(customUrl);
    lines.push('Webhook: ' + (result.ok ? '✅ set' : '⚠️ ' + String(result.body).slice(0, 300)));
  } catch (err) {
    lines.push('Webhook: ❌ ' + errmsg(err));
  }
  lines.push('URL: ' + ensureWebAppExecUrl_());

  sendTelegram(chatId, '⚙️ <b>Setup</b>\n' + escapeHtml(lines.join('\n')));
}

function installAll() {
  var lines = [];
  lines.push('Auto-scout: ' + ensureAutoScoutTrigger(true));
  try {
    var result = setupWebhook();
    lines.push('Webhook: ' + (result.ok ? 'set' : 'failed: ' + String(result.body).slice(0, 300)));
  } catch (err) {
    lines.push('Webhook: ' + errmsg(err));
  }
  lines.push('URL: ' + ensureWebAppExecUrl_());

  var summary = lines.join('\n');
  try {
    sendTelegram(getConfig().ADMIN_CHAT_ID, '⚙️ <b>Install</b>\n' + escapeHtml(summary));
  } catch (err) {}
  return summary;
}

// ===========================================================================
// Diagnostics (safe: never prints secret values)
// ===========================================================================
function runSelfCheck() {
  var config = getConfig();
  var checks = [];
  checks.push('Version: ' + VERSION);
  checks.push('TELEGRAM_TOKEN: ' + (config.TELEGRAM_TOKEN ? 'set' : 'MISSING'));
  checks.push('ADMIN_CHAT_ID: ' + config.ADMIN_CHAT_ID);
  checks.push('GEMINI_API_KEY: ' + (getGeminiApiKeys_().length
    ? getGeminiApiKeys_().length + ' key(s) set'
    : 'MISSING'));
  checks.push('BLOG_ID: ' + (config.BLOG_ID ? 'set' : 'MISSING'));
  checks.push('META_ACCESS_TOKEN: ' + (config.META_ACCESS_TOKEN ? 'set' : 'missing'));
  checks.push('X_REFRESH_TOKEN: ' + (config.X_REFRESH_TOKEN ? 'set' : 'missing'));
  checks.push('GITHUB_REPO: ' + config.GITHUB_REPO);
  checks.push('WEB_APP_EXEC_URL: ' + (config.WEB_APP_EXEC_URL ? 'set' : 'MISSING'));
  checks.push('Drafts: ' + getDraftIndex().length);
  checks.push('Script Properties: ' + getPropertyCount_() + ' / 30');
  checks.push('Seen titles: ' + getSeenTitlesState_().length + ' / ' + SEEN_TITLES_LIMIT);
  checks.push('Daily counts: ' + JSON.stringify(getDailyCountsState_()));
  var output = checks.join('\n');
  Logger.log(output);
  return output;
}




function finalOneClickLaunch() {
  var props = PropertiesService.getScriptProperties();

  var chatId = props.getProperty("ADMIN_CHAT_ID");
  var tgToken = props.getProperty("TELEGRAM_TOKEN");
  var missing = [];
  if (!tgToken) missing.push('TELEGRAM_TOKEN');
  if (!chatId) missing.push('ADMIN_CHAT_ID');
  if (!props.getProperty('BLOG_ID')) missing.push('BLOG_ID');
  if (!getGeminiApiKeys_().length) missing.push('GEMINI_API_KEY');
  if (missing.length) {
    throw new Error('Set Script Properties first: ' + missing.join(', '));
  }

  // 2. Prune legacy dynamic keys; keep config + the three STATE_* keys.
  cleanProperties_();

  // 3. Send instant start alert to Telegram
  UrlFetchApp.fetch("https://api.telegram" + ".org/bot" + tgToken + "/sendMessage", {
    method: "post",
    contentType: "application/json",
    muteHttpExceptions: true,
    payload: JSON.stringify({
      chat_id: chatId,
      text: "🚀 Keys Saved! Ab Blogger, Meta, X aur YouTube Short par live test bhej raha hoon..."
    })
  });

  // 4. Run live unified publish
  var testArticle = {
    title: "Samachar Of Times AI Newsroom Live: Bikaner se 24x7 Digital News Kranti",
    category: "Entertainment",
    language: "Hinglish",
    html: "<div style='background:#f4f6f9;padding:12px;border-left:4px solid #d32f2f;margin-bottom:15px;'><b>⚡ Key Highlights:</b><ul><li>Samachar Of Times ka autonomous AI news engine ab 24x7 live ho chuka hai.</li><li>Har 15 minute mein desh aur duniya ki badi khabrein seedha aapke mobile par.</li></ul></div><p>Namaskar! Samachar Of Times (Bikaner, Rajasthan) ab poori tarah automated digital newsroom ke roop mein live ho gaya hai.</p><h3>Quick FAQ</h3><p><b>Q1: Samachar Of Times par kis tarah ki news milti hai?</b><br>A1: Yahan Technology, Business, Entertainment, Cricket, Astrology aur National news sabse pehle milti hai.</p>",
    social: "🚀 Samachar Of Times AI Newsroom ab 24x7 LIVE hai! Desh aur Rajasthan ki har badi khabar sabse pehle. #SamacharOfTimes #Bikaner #BreakingNews",
    shorts: "Namaskar! Samachar Of Times mein aapka swagat hai. Bikaner se badi khabar aa rahi hai jahan hamara digital newsroom ab 24 ghante live ho chuka hai.",
    videoKeyword: "news studio"
  };

  publishUnifiedPost(chatId, testArticle, true);
}
