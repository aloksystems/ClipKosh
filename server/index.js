/**
 * ClipKosh — backend proxy.
 *
 * A tiny Express server that:
 *  1. Serves the frontend (static files from /public).
 *  2. POST /api/resolve — detects the source platform, extracts the direct
 *     video URL, and returns it as JSON.
 *  3. GET  /api/download?url=... — proxies/streams the video to the browser
 *     as an attachment download.
 *
 * Platforms:
 *  - Instagram: headless Chromium render (Puppeteer) + static og:video scrape.
 *  - Facebook:  static og:video / JSON "playable_url" scrape + browser fallback.
 *  - YouTube:   yt-dlp binary (best quality mp4); requires the tool installed.
 *
 * Run:  npm install && npm start  (inside /server)
 */

const express = require("express");
const path = require("path");
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const crypto = require("crypto");
const net = require("net");
const dns = require("dns").promises;
const { execFile, spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;

// Frontend lives in <project>/public; only that folder is exposed publicly.
const publicDir = path.join(__dirname, "..", "public");
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const YTDLP = process.env.YTDLP_PATH || "yt-dlp";
let FFMPEG_BIN = process.env.FFMPEG_PATH || null;

/*
 * YouTube anti-bot handling.
 *  - PO/POT token: modern youtube web/tv clients often demand a PO token. Provide
 *    one as "visitor_data:po_token" in YOUTUBE_PO_TOKEN (or base64 in
 *    YOUTUBE_PO_TOKEN_B64). When set, we pin player_client=web and inject the token.
 *  - Otherwise, on a bot-check we retry with less bot-strict player clients in
 *    turn: default → tv_embedded → android.
 */
let YT_PO_TOKEN = null;
{
  const raw = process.env.YOUTUBE_PO_TOKEN;
  if (raw && raw.includes(":")) YT_PO_TOKEN = raw.trim();
  else if (process.env.YOUTUBE_PO_TOKEN_B64) {
    try {
      const s = Buffer.from(process.env.YOUTUBE_PO_TOKEN_B64, "base64").toString("utf8");
      if (s.includes(":")) YT_PO_TOKEN = s.trim();
    } catch (_) { /* ignore malformed base64 */ }
  }
}

/*
 * bgutil PO Token provider (generation-script mode).
 * Installed by render-build.sh into $HOME/bgutil-ytdlp-pot-provider/server.
 * When present, the bgutil plugin will invoke that script to mint PO tokens,
 * which is the modern way to satisfy YouTube's bot/PO checks.
 */
const YT_BGUTIL_HOME =
  process.env.YT_BGUTIL_HOME ||
  path.join(os.homedir(), "bgutil-ytdlp-pot-provider", "server") ||
  null;

// Player-client fallback chain (empty string = default web).
// mweb is the client the bgutil PO token provider is designed to pair with.
const YT_CLIENTS = ["", "mweb", "tv_embedded", "android"];

/*
 * Optional tunables (all env-gated, sensible defaults when unset):
 *  - YT_IMPERSONATE:  e.g. "chrome" — pass --impersonate to yt-dlp (helps a
 *    lot against YouTube's bot check, but needs the curl_cffi package).
 *  - YT_RETRY_DELAY_MS: pause between player-client fallback attempts.
 *  - RESOLVE_CACHE_TTL_MS: how long a resolved YouTube result is reused.
 *  - YT_MAX_CONCURRENCY: max simultaneous yt-dlp/ffmpeg child processes.
 */
const YT_IMPERSONATE = process.env.YT_IMPERSONATE || "";
const YT_RETRY_DELAY_MS = Number(process.env.YT_RETRY_DELAY_MS) || 1000;
const RESOLVE_CACHE_TTL_MS =
  Number(process.env.RESOLVE_CACHE_TTL_MS) || 30 * 60 * 1000;

// Short-lived cache for HEAD sizes so repeat lookups don't re-hit the CDN.
const headLengthCache = new Map();
const resolveCache = new Map();
function cacheGet(key) {
  const hit = resolveCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.value;
  if (hit) resolveCache.delete(key);
  return undefined;
}
function cacheSet(key, value) {
  const now = Date.now();
  // Keep the map bounded: drop expired entries first, then hard-reset if huge.
  if (resolveCache.size > 2000) {
    for (const [k, v] of resolveCache) if (v.exp < now) resolveCache.delete(k);
    if (resolveCache.size > 2000) resolveCache.clear();
  }
  resolveCache.set(key, { value, exp: now + RESOLVE_CACHE_TTL_MS });
}

/* A tiny semaphore so heavy external jobs (yt-dlp/ffmpeg) never spawn more than
 * `max` at once — this is what keeps the server stable under bursts of requests. */
function makeLimiter(max) {
  let active = 0;
  const queue = [];
  function next() {
    if (active >= max || !queue.length) return;
    active++;
    const job = queue.shift();
    job().finally(() => {
      active--;
      next();
    });
  }
  return function run(fn) {
    return new Promise((resolve, reject) => {
      queue.push(() => Promise.resolve().then(fn).then(resolve, reject));
      next();
    });
  };
}
const ytOpLimiter = makeLimiter(Number(process.env.YT_MAX_CONCURRENCY) || 2);

function ytPotArgs() {
  if (YT_BGUTIL_HOME && fs.existsSync(path.join(YT_BGUTIL_HOME, "build", "main.js"))) {
    return [
      "--extractor-args",
      "youtubepot-bgutilscript:server_home=" + YT_BGUTIL_HOME,
    ];
  }
  return [];
}

function ytAttemptArgs(clientIdx) {
  if (YT_PO_TOKEN) {
    return ["--extractor-args", "youtube:po_token=" + YT_PO_TOKEN];
  }
  const args = [];
  if (YT_IMPERSONATE_ACTIVE) {
    args.push("--impersonate", YT_IMPERSONATE_ACTIVE);
  }
  const client = YT_CLIENTS[clientIdx] || "";
  if (client) args.push("--extractor-args", "youtube:player_client=" + client);
  return args.concat(ytPotArgs());
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Puppeteer must find the Chrome installed during build. Render's build
// installs Chrome into the in-app cache (via render-build.sh) so it survives
// into the runtime image; point at that when it exists. Locally we let
// Puppeteer use its default cache instead of forcing a missing folder.
if (!process.env.PUPPETEER_CACHE_DIR) {
  const projCache = path.join(__dirname, "..", ".cache", "puppeteer");
  if (fs.existsSync(projCache)) {
    process.env.PUPPETEER_CACHE_DIR = projCache;
  }
}

/** Is the yt-dlp binary usable on this server? (memoized after first check) */
let ytdlpReadyPromise = null;
function hasYtDlp() {
  if (!ytdlpReadyPromise) {
    ytdlpReadyPromise = new Promise((resolve) => {
      execFile(YTDLP, ["--version"], { timeout: 15000 }, (err, stdout) => {
        resolve(!err && /^20\d\d\./.test(String(stdout || "").trim()));
      });
    });
  }
  return ytdlpReadyPromise;
}

// Behind a reverse proxy (Render) set TRUST_PROXY=1 so req.ip and the rate
// limiter see the real client IP rather than the proxy's.
app.set("trust proxy", process.env.TRUST_PROXY === "1");

app.use(express.json({ limit: "256kb" }));
app.disable("x-powered-by");
app.use(express.static(publicDir));

/* ---------------- security hardening ---------------- */

// Basic hardening headers. We intentionally do NOT enable permissive CORS:
// the API and frontend share an origin, so no cross-origin access is needed.
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

/** Max bytes we will proxy from a remote media CDN (cap resource exhaustion). */
const MAX_MEDIA_BYTES = Number(process.env.MEDIA_MAX_BYTES) || 1024 * 1024 * 512;

/** Hosts we allow the server to fetch media from (SSRF allowlist). */
function isAllowedFetchHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return (
    h === "instagram.com" || h.endsWith(".instagram.com") ||
    h === "instagr.am" || h.endsWith(".instagr.am") ||
    h === "facebook.com" || h.endsWith(".facebook.com") ||
    h === "fb.watch" || h === "m.facebook.com" ||
    h === "fbcdn.net" || h.endsWith(".fbcdn.net") ||
    h === "cdninstagram.com" || h.endsWith(".cdninstagram.com") ||
    h === "youtube.com" || h.endsWith(".youtube.com") ||
    h === "youtu.be" ||
    h === "googlevideo.com" || h.endsWith(".googlevideo.com") ||
    h === "ytimg.com" || h.endsWith(".ytimg.com") ||
    h === "ggpht.com" || h.endsWith(".ggpht.com")
  );
}

/** Is an IP a private/loopback/link-local/unspecified address? */
function isPrivateIP(ip) {
  if (String(ip).includes(":")) {
    if (ip === "::1") return true; // loopback
    if (/^f[cd]/i.test(ip)) return true; // fc00::/7
    if (/^fe80/i.test(ip)) return true; // link-local
    return false;
  }
  const p = String(ip).split(".").map(Number);
  if (p.length !== 4) return true;
  const [a, b] = p;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

// Memoized DNS host→public check (SSRF guard; avoids per-request lookups).
const hostCheckCache = new Map();
async function hostIsPublic(hostname) {
  if (hostCheckCache.has(hostname)) return hostCheckCache.get(hostname);
  let pub = false;
  try {
    const addrs = await dns.lookup(hostname, { all: true });
    pub = addrs.length > 0 && addrs.every((a) => !isPrivateIP(a.address));
  } catch (e) {
    pub = false;
  }
  hostCheckCache.set(hostname, pub);
  return pub;
}

/**
 * Validate a media URL before the server fetches it (SSRF protection):
 * it must be http(s), on an allowed CDN host, and resolve to public IPs.
 * Throws with a safe message otherwise.
 */
async function assertSafeMediaUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch (e) {
    throw new Error("Invalid media URL.");
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error("Only http(s) media URLs are allowed.");
  if (!isAllowedFetchHost(u.hostname)) throw new Error("Media host is not allowed.");
  const pub = await hostIsPublic(u.hostname);
  if (!pub) throw new Error("Media host resolves to a private/internal address.");
  return u.toString();
}

/** Simple sliding-window rate limiter scoped to an IP. */
function makeRateLimiter(limit, windowMs) {
  const hits = new Map();
  return function check(ip) {
    const now = Date.now();
    let rec = hits.get(ip);
    if (!rec || now - rec.t > windowMs) {
      rec = { t: now, n: 0 };
      hits.set(ip, rec);
    }
    rec.n++;
    if (hits.size > 5000) {
      for (const [k, v] of hits) if (now - v.t > windowMs * 2) hits.delete(k);
    }
    return rec.n <= limit;
  };
}
const resolveLimiter = makeRateLimiter(30, 60000);
const downloadLimiter = makeRateLimiter(90, 60000);

/* ---------------- media extraction ---------------- */

/**
 * Pull all http(s) URLs from a JSON video_versions block.
 * Strict: returns [] unless a real video_versions array is present, so the
 * caller never mistakes an unrelated embedded asset for the video.
 */
function parseVideoUrlsFromHtml(html) {
  const urlSet = new Set();
  const blockMatch = html.match(/"video_versions":\s*\[([^]*?)\]/);
  if (!blockMatch) return [];
  const re = /"url":"([^"]+)"/g;
  let m;
  while ((m = re.exec(blockMatch[1]))) {
    const u = m[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
    if (/^https?:\/\//.test(u) && !urlSet.has(u)) urlSet.add(u);
  }
  return [...urlSet];
}

/** Highest-resolution URL from a video_versions block (or first if no heights). */
function pickBestVideo(html) {
  const blockMatch = html.match(/"video_versions":\s*\[([^]*?)\]/);
  if (!blockMatch) return null;
  const re = /"height":\s*(\d+),[^]*?"url":"([^"]+)"/g;
  let m, best = null, bestH = -1;
  while ((m = re.exec(blockMatch[1]))) {
    const h = +m[1];
    const u = m[2].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
    if (/^https?:\/\//.test(u) && h > bestH) {
      best = u;
      bestH = h;
    }
  }
  if (best) return best;
  const first = parseVideoUrlsFromHtml(html);
  return first.length ? first[0] : null;
}

/** Static scrape: og:video / og:video:secure_url / video_url. */
function parseStatic(html) {
  const ogVideo = html.match(/property="og:video"\s+content="([^"]+)"/);
  if (ogVideo) return ogVideo[1];
  const ogSecure = html.match(/property="og:video:secure_url"\s+content="([^"]+)"/);
  if (ogSecure) return ogSecure[1];
  const videoUrl = html.match(/"video_url"\s*:\s*"([^"]+)"/);
  if (videoUrl) {
    return videoUrl[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
  }
  return null;
}

/** Extract the thumbnail (display_url / og:image) from a page. */
function parseThumb(html) {
  const re = /"display_url":"([^"]+)"/;
  const m = html.match(re);
  if (m) {
    const u = m[1].replace(/\\u0026/g, "&").replace(/\\\//g, "/");
    if (/^https?:\/\//.test(u)) return u;
  }
  const og = html.match(/property="og:image"\s+content="([^"]+)"/);
  return og ? og[1] : null;
}

/* ---------------- platform helpers ---------------- */

/** Base CDN referers per platform (hosts hotlink by origin). */
const PLATFORM_REFERER = {
  instagram: "https://www.instagram.com/",
  facebook: "https://www.facebook.com/",
  youtube: "https://www.youtube.com/",
};

/** Pick the CDN referer that matches a media URL's origin. */
function refererForUrl(url, ref) {
  const platform = String(ref || "").toLowerCase();
  if (PLATFORM_REFERER[platform]) return PLATFORM_REFERER[platform];
  try {
    const h = new URL(url).hostname.toLowerCase();
    if (/instagram\.com|c\.instagram\.com|cdninstagram\.com/.test(h)) {
      return PLATFORM_REFERER.instagram;
    }
    if (/facebook\.com|fb\.watch|fbcdn\.net/.test(h)) {
      return PLATFORM_REFERER.facebook;
    }
    if (/youtube\.com|youtu\.be|googlevideo\.com|ggpht\.com/.test(h)) {
      return PLATFORM_REFERER.youtube;
    }
  } catch (e) { /* ignore */ }
  return PLATFORM_REFERER.instagram;
}

/**
 * Normalize an incoming share URL into a canonical, fetchable form:
 *  - trims whitespace + common copy-paste decorations (quotes/brackets)
 *  - guarantees an http(s) scheme
 *  - folds well-known mobile/short aliases onto their primary host
 * Returns the canonical URL string, or null when it isn't a usable URL.
 */
function normalizeUrl(rawUrl) {
  let s = String(rawUrl || "").trim();
  if (!s) return null;
  s = s.replace(/^["'(<]+|["')>]+$/g, "");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const alias = {
    "instagram.com": "instagram.com",
    "instagr.am": "instagram.com",
    "m.instagram.com": "instagram.com",
    "facebook.com": "facebook.com",
    "m.facebook.com": "facebook.com",
    "mbasic.facebook.com": "facebook.com",
    "fb.watch": "fb.watch",
    "youtube.com": "youtube.com",
    "m.youtube.com": "youtube.com",
    "youtu.be": "youtu.be",
  };
  const canonical = alias[host];
  if (!canonical) return null;
  // Keep alias hosts exactly as they are (they're meaningful for parsing).
  if (canonical !== "youtu.be" && canonical !== "fb.watch") {
    u.hostname = "www." + canonical;
  } else {
    u.hostname = canonical;
  }
  // Drop tracking noise that never helps extraction but can confuse scrapers.
  if (canonical === "instagram.com") {
    for (const k of ["igshid", "utm_source", "utm_medium", "utm_campaign"]) {
      u.searchParams.delete(k);
    }
  }
  return u.toString();
}

/** Which source does this URL belong to? Returns null if unsupported. */
function detectPlatform(rawUrl) {
  const norm = normalizeUrl(rawUrl);
  if (!norm) return null;
  const h = new URL(norm).hostname.toLowerCase();
  if (/instagram\.com$/.test(h)) return "instagram";
  if (/facebook\.com$/.test(h) || /fb\.watch$/.test(h)) return "facebook";
  if (/youtube\.com$/.test(h) || /youtu\.be$/.test(h)) return "youtube";
  return null;
}

/** A short stable id for a post/video, for caching and message contexts. */
function shortcodeOf(platform, url) {
  try {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
    if (platform === "instagram") {
      const m = p.match(/(?:reel|reels|p|tv|stories)\/([\w-]+)/);
      return (m && m[1]) || p.split("/")[0] || null;
    }
    if (platform === "facebook") {
      const m = p.match(/\/(\d+)(?:\/|$)/);
      return (m && m[1]) || u.searchParams.get("v") || null;
    }
    if (platform === "youtube") return ytId(url);
  } catch (e) { /* ignore */ }
  return null;
}

/**
 * fetch wrapper with exponential backoff + per-attempt timeout.
 * Retries only on the listed transient/rate-limit statuses; returns the
 * final Response (ok or not) after exhausting attempts, and throws only on a
 * hard abort/network failure that outlives retries.
 */
async function fetchWithRetry(url, options, cfg) {
  cfg = cfg || {};
  const attempts = cfg.attempts || 3;
  const baseDelay = cfg.backoffMs || 400;
  const maxDelay = cfg.maxBackoffMs || 2000;
  const timeoutMs = cfg.timeoutMs || 20000;
  const retryOnStatus = cfg.retryOnStatus || new Set([429, 500, 502, 503, 504]);
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok || !retryOnStatus.has(res.status)) return res;
      // Transient/rate-limit → backoff and retry.
    } catch (e) {
      clearTimeout(timer);
      if (e && e.name === "AbortError") throw e; // timeout is a hard stop
      lastErr = e;
    }
    if (i < attempts - 1) {
      await sleep(Math.min(maxDelay, baseDelay * Math.pow(2, i)));
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

/** Load a Netscape-format cookies file from env (file path or inline/base64). */
function loadCookiesFile(b64Env, fileEnv, tag) {
  const b64 = process.env[b64Env];
  if (b64) {
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const p = path.join(os.tmpdir(), "clipkosh-" + tag + "-cookies.txt");
      fs.writeFileSync(p, decoded);
      return p;
    } catch (e) {
      return null;
    }
  }
  const raw = process.env[fileEnv];
  if (!raw) return null;
  if (fs.existsSync(raw)) return raw;
  if (/^# Netscape/i.test(raw.trim())) {
    const p = path.join(os.tmpdir(), "clipkosh-" + tag + "-cookies.txt");
    try {
      fs.writeFileSync(p, raw);
      return p;
    } catch (e) {
      return null;
    }
  }
  return raw;
}
const FB_COOKIES_FILE = loadCookiesFile("FACEBOOK_COOKIES_B64", "FACEBOOK_COOKIES", "fb");
const IG_COOKIES_FILE = loadCookiesFile("INSTAGRAM_COOKIES_B64", "INSTAGRAM_COOKIES", "ig");

/** Netscape cookie file → "name=value; ..." header string. */
function cookieHeader(file) {
  if (!file || !fs.existsSync(file)) return "";
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const parts = [];
    for (const line of lines) {
      if (!line || line.startsWith("#")) continue;
      const f = line.split("\t");
      // Netscape: domain flag path secure expiry name value → f[5], f[6]
      if (f.length >= 7 && f[0].trim() && f[5] && f[6] && f[4].toLowerCase() !== "true") {
        parts.push(f[5].trim() + "=" + f[6].trim());
      }
    }
    return parts.join("; ");
  } catch (e) {
    return "";
  }
}

/** Turn a Cookie header into Puppeteer cookie descriptors. */
function cookiesFromHeader(header) {
  if (!header) return [];
  return header
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf("=");
      if (i <= 0) return null;
      return { name: pair.slice(0, i).trim(), value: pair.slice(i + 1).trim(), path: "/" };
    })
    .filter(Boolean);
}

/**
 * Classify a social-platform failure into a specific, user-facing reason.
 * Returns null when nothing definitive is found (caller falls back to generic).
 */
function classifySocialError(platform, status, body) {
  const s = String(body || "").toLowerCase();
  if (status === 429 || /rate limit|too many requests|please slow down|try again later|blocked temporar/i.test(s)) {
    return { code: "RATE_LIMIT", message: "Too many requests were sent too quickly — please wait a minute and retry." };
  }
  if (status === 404) {
    return { code: "REMOVED", message: "This content has been removed or the link is misspelled." };
  }
  if (status === 401 || status === 403 || /login|log in|sign in|session|account required|take a break/i.test(s)) {
    return { code: "AUTH", message: "This content is behind a login, or a temporary rate limit is in place — try again shortly." };
  }
  if (/private|is private|not available.*login|login to view|sign up to see|only available to members/i.test(s)) {
    return { code: "PRIVATE", message: "This content is private, so it can't be downloaded without the owner's access." };
  }
  if (/page isn't available|page is not available|couldn't find|content not found|has been removed|sorry, this page|post unavailable|unavailable|not found/i.test(s)) {
    return { code: "REMOVED", message: "This content has been removed, or the link is broken." };
  }
  return null;
}


/** Extract an 11-char YouTube video id from a URL. */
function ytId(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.toLowerCase() === "youtu.be") {
      return u.pathname.replace(/^\//, "").split("/")[0] || null;
    }
    const v = u.searchParams.get("v");
    if (v) return v;
    const m = u.pathname.match(/^\/embed\/([\w-]{11})/);
    if (m) return m[1];
    const m2 = u.pathname.match(/^\/shorts\/([\w-]{11})/);
    if (m2) return m2[1];
  } catch (e) { /* ignore */ }
  return null;
}

/**
 * A direct media URL looks like a normal http(s) file, not an HLS/DASH
 * manifest. Facebook hands out m3u8/mpd manifests for live/adaptive streams,
 * which we can't proxy as a single downloadable file — skip those.
 */
function isDownloadableMediaUrl(u) {
  if (!/^https?:\/\//.test(u)) return false;
  if (/\.m3u8(\?|$)/i.test(u) || /\.mpd(\?|$)/i.test(u)) return false;
  return true;
}

/** Unescape a Facebook HTML/JSON-embedded media URL. */
function fixMediaUrl(raw) {
  if (!raw) return null;
  return raw
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) =>
      String.fromCharCode(parseInt(h, 16))
    )
    .replace(/\\\//g, "/")
    .replace(/\\u0026/g, "&");
}

/** Pull a Facebook video URL from an HTML/JSON blob (prefers HD, direct). */
function parseFacebookVideo(html) {
  const patterns = [
    /"playable_url_quality_hd":"([^"]+)"/,
    /"playable_url":"([^"]+)"/,
    /"browser_native_hd_url":"([^"]+)"/,
    /"browser_native_sd_url":"([^"]+)"/,
    /"hd_src_no_ratelimit":"([^"]+)"/,
    /"sd_src_no_ratelimit":"([^"]+)"/,
    /"hd_src":"([^"]+)"/,
    /"sd_src":"([^"]+)"/,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) {
      const u = fixMediaUrl(m[1]);
      if (isDownloadableMediaUrl(u)) return u;
    }
  }
  const staticUrl = parseStatic(html);
  if (isDownloadableMediaUrl(fixMediaUrl(staticUrl))) return fixMediaUrl(staticUrl);
  return null;
}

/**
 * Resolve where yt-dlp should read cookies from. Supports:
 *   - YOUTUBE_COOKIES / COOKIES_FILE   → a file path on the server
 *   - YOUTUBE_COOKIES_B64              → base64 of the full Netscape cookie file
 *     (easiest: paste into a single-line Render env variable)
 * Returns null when no cookies are configured.
 */
function resolveCookieFile() {
  const b64 = process.env.YOUTUBE_COOKIES_B64;
  if (b64) {
    console.log("[yt] YOUTUBE_COOKIES_B64 length:", b64.length);
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const p = path.join(os.tmpdir(), "clipkosh-cookies-" + process.pid + ".txt");
      fs.writeFileSync(p, decoded);
      return p;
    } catch (e) {
      return null;
    }
  }

  const raw = process.env.YOUTUBE_COOKIES || process.env.COOKIES_FILE || null;
  if (!raw) return null;
  // Already a real file on disk — use it directly.
  if (fs.existsSync(raw)) return raw;
  // Inline Netscape cookie content → write it to a temp file.
  if (/^# Netscape/i.test(raw.trim()) || /\tyoutube\.com\t/.test(raw)) {
    const p = path.join(os.tmpdir(), "clipkosh-cookies-" + process.pid + ".txt");
    try {
      fs.writeFileSync(p, raw);
      return p;
    } catch (e) {
      return null;
    }
  }
  return raw;
}

const YT_COOKIES_FILE = resolveCookieFile();

// Prefer a combined (video+audio) direct-https MP4 so the download has sound and
// is a real file (never an m3u8 HLS manifest, which SABR accounts hand out).
const YT_VIDEO_FMT =
  "best[ext=mp4][protocol^=https][height<=1080]" +
  "/best[ext=mp4][protocol^=https]" +
  "/mp4[height<=1080][protocol^=https]" +
  "/best[ext=mp4]/mp4/best";
const YT_AUDIO_FMT =
  "bestaudio[ext=m4a][protocol^=https]/bestaudio[ext=m4a]/bestaudio";

/**
 * Run yt-dlp once with extra args (already includes --no-playlist/--no-warnings
 * /--skip-download). Returns { stdout, stderr }.
 */
function runYtDlp(extraArgs, videoUrl, opts) {
  opts = opts || {};
  const useCookies = opts.cookies !== false && YT_COOKIES_FILE;
  const args = ["--no-playlist", "--no-warnings", "--skip-download"];
  args.push(...extraArgs);
  if (useCookies) args.push("--cookies", YT_COOKIES_FILE);
  args.push(videoUrl);
  return ytOpLimiter(
    () =>
      new Promise((resolve) => {
        execFile(
          YTDLP,
          args,
          { timeout: 90000, maxBuffer: 16 * 1024 * 1024 },
          (err, stdout, stderr) => {
            resolve({
              stdout: String(stdout || ""),
              stderr: String(stderr || ""),
              err,
            });
          }
        );
      })
  );
}

/**
 * Impersonation via curl_cffi makes our yt-dlp requests look like a real
 * browser, which strongly reduces YouTube bot-checks. Auto-enabled when the
 * package is installed (render-build.sh installs it); override with
 * YT_IMPERSONATE (e.g. "chrome").
 */
let YT_IMPERSONATE_ACTIVE = process.env.YT_IMPERSONATE || "";
function initImpersonate() {
  return new Promise((resolve) => {
    if (process.env.YT_IMPERSONATE) {
      YT_IMPERSONATE_ACTIVE = process.env.YT_IMPERSONATE;
      return resolve();
    }
    const py = process.platform === "win32" ? "python" : "python3";
    execFile(py, ["-c", "import curl_cffi"], { timeout: 8000 }, (err) => {
      YT_IMPERSONATE_ACTIVE = err ? "" : "chrome";
      resolve();
    });
  });
}

/**
 * Locate an ffmpeg binary. Priority: FFMPEG_PATH env → "ffmpeg" on PATH →
 * imageio-ffmpeg (pip) binary. Called once at startup.
 */
function resolveFfmpeg() {
  if (process.env.FFMPEG_PATH) {
    FFMPEG_BIN = process.env.FFMPEG_PATH;
    return Promise.resolve();
  }
  const onPath = new Promise((resolve) => {
    execFile("ffmpeg", ["-version"], { timeout: 5000 }, (e) => resolve(!e));
  });
  return onPath.then((ok) => {
    if (ok) {
      FFMPEG_BIN = "ffmpeg";
      return;
    }
    return new Promise((resolve) => {
      execFile(
        "python",
        ["-c", "import imageio_ffmpeg as i; print(i.get_ffmpeg_exe())"],
        { timeout: 10000 },
        (err, stdout) => {
          FFMPEG_BIN = !err && String(stdout).trim() ? String(stdout).trim() : "ffmpeg";
          resolve();
        }
      );
    });
  });
}

/** Fetch the full YouTube info JSON (one JS solve, faster than two runs). */
async function getYtInfo(videoUrl) {
  if (YT_PO_TOKEN) {
    const r = await runYtDlp(
      ["--js-runtime", "node", ...ytAttemptArgs(0), "--print-json"],
      videoUrl,
      { cookies: true }
    );
    if (classifyYtError(r.stderr).code !== "BOT") {
      if (r.err) return null;
      try {
        return JSON.parse(r.stdout.trim());
      } catch (e) {
        return null;
      }
    }
    return null;
  }
  // Attempts: web+cookies → web w/o cookies → tv_embedded → android.
  const attrs = [
    { client: 0, cookies: true },
    { client: 0, cookies: false },
    { client: 1, cookies: false },
    { client: 2, cookies: false },
  ];
  // No cookies configured → skip the redundant first attempt.
  const attempts = YT_COOKIES_FILE ? attrs : attrs.slice(1);
  for (const a of attempts) {
    const r = await runYtDlp(
      ["--js-runtime", "node", ...ytAttemptArgs(a.client), "--print-json"],
      videoUrl,
      { cookies: a.cookies }
    );
    if (classifyYtError(r.stderr).code !== "BOT") {
      if (r.err) return null;
      try {
        return JSON.parse(r.stdout.trim());
      } catch (e) {
        return null;
      }
    }
    // Transient bot-check — pause briefly before trying the next config.
    await sleep(YT_RETRY_DELAY_MS);
  }
  return null;
}

/** Only direct media URLs (never m3u8 HLS manifests) are downloadable. */
function isDirectFormat(f) {
  return (
    f &&
    /^https?:\/\//.test(f.url || "") &&
    !/\.m3u8(\?|$)/i.test(f.url) &&
    f.protocol !== "m3u8_native"
  );
}

/**
 * Build the selectable video/audio quality lists from yt-dlp's JSON.
 * Progressive formats combine audio+video; DASH video-only formats need an
 * ffmpeg merge with the best audio (handled by /api/download?merge=1).
 */
function buildFormats(info) {
  const fmts = (info && info.formats) || [];
  const video = [];
  const audio = [];
  const seenV = new Set();
  const seenA = new Set();

  for (const f of fmts) {
    if (!isDirectFormat(f)) continue;
    const hasV = f.vcodec && f.vcodec !== "none";
    const hasA = f.acodec && f.acodec !== "none";
    if (!hasV && !hasA) continue;

    if (hasV) {
      const h = f.height || f.width || 0;
      const key = "v" + (h || f.format_id);
      if (!seenV.has(key)) {
        seenV.add(key);
        video.push({
          id: String(f.format_id),
          label: h ? h + "p" : "video",
          height: h || null,
          ext: f.ext || "mp4",
          hasAudio: hasA,
          url: f.url,
        });
      }
    }

    if (hasA && !hasV) {
      if (!seenA.has(String(f.format_id))) {
        seenA.add(String(f.format_id));
        const abr = Math.round(Number(f.abr) || 0);
        audio.push({
          id: String(f.format_id),
          label: abr ? abr + " kbps" : "audio",
          abr,
          ext: f.ext || "m4a",
          url: f.url,
        });
      }
    }
  }

  video.sort((a, b) => (b.height || 0) - (a.height || 0));
  audio.sort((a, b) => (a.abr || 0) - (b.abr || 0));

  const defVideo =
    video.find((v) => v.hasAudio && v.height <= 1080) ||
    video.find((v) => v.ext === "mp4" && v.height <= 1080) ||
    video.find((v) => v.ext === "mp4") ||
    video[0] ||
    null;
  const defAudio = [...audio].sort((a, b) => (b.abr || 0) - (a.abr || 0))[0] || null;

  return {
    video,
    audio,
    defVideo,
    defAudio,
    defVideoId: defVideo ? defVideo.id : null,
    defAudioId: defAudio ? defAudio.id : null,
  };
}

/** Download a remote URL to a temp file (for ffmpeg transcode/merge). */
async function fetchToTemp(url, destPath) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": USER_AGENT,
      Referer: refererForUrl(url),
    },
    redirect: "follow",
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const handle = await fsp.open(destPath, "w");
  try {
    for await (const chunk of res.body) {
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  const st = await fsp.stat(destPath);
  if (st.size === 0) throw new Error("Empty media stream");
  return st.size;
}

function tmpPath(prefix, ext) {
  return path.join(
    os.tmpdir(),
    prefix + "-" + crypto.randomBytes(5).toString("hex") + (ext || ".tmp")
  );
}

/** Stream a local file to the HTTP response, honoring backpressure. */
async function streamFile(filePath, res) {
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(256 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buf);
      if (bytesRead === 0) break;
      const chunk = bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
      if (!res.write(chunk)) {
        await new Promise((r) => res.once("drain", r));
      }
    }
    res.end();
  } finally {
    await handle.close();
  }
}

/**
 * Download a YouTube video/audio format via yt-dlp to a local temp file.
 * yt-dlp handles the 'n' signature, throttling, cookies, and DASH merging,
 * which raw fetches of googlevideo URLs do not (they hang/timed out).
 */
function downloadYtFormat(videoUrl, fmtSpec, outPath) {
  return downloadYtFormatTry(videoUrl, fmtSpec, outPath, 0);
}

/** yt-dlp download with PO-token support and retry on bot-check. */
async function downloadYtFormatTry(videoUrl, fmtSpec, outPath, clientIdx) {
  const useCookies = clientIdx === 0 && YT_COOKIES_FILE;
  const args = [
    "--no-playlist",
    "--no-warnings",
    "--newline",
    "--js-runtime",
    "node",
    ...ytAttemptArgs(clientIdx),
  ];
  if (useCookies) args.push("--cookies", YT_COOKIES_FILE);
  if (FFMPEG_BIN) args.push("--ffmpeg-location", FFMPEG_BIN);
  args.push("-f", fmtSpec, "-o", outPath);
  if (fmtSpec.includes("+")) args.push("--merge-output-format", "mp4");
  args.push(videoUrl);

  const r = await ytOpLimiter(
    () =>
      new Promise((resolve) => {
        execFile(
          YTDLP,
          args,
          { timeout: 300000, maxBuffer: 32 * 1024 * 1024 },
          (err, stdout, stderr) => {
            resolve({
              stdout: String(stdout || ""),
              stderr: String(stderr || ""),
              err,
            });
          }
        );
      })
  );

  if (!r.err) return r;
  const reason = classifyYtError(r.stderr).code;
  if (
    (reason === "BOT" || reason === "AGE") &&
    !YT_PO_TOKEN &&
    clientIdx < YT_CLIENTS.length - 1
  ) {
    await sleep(YT_RETRY_DELAY_MS);
    return downloadYtFormatTry(videoUrl, fmtSpec, outPath, clientIdx + 1);
  }
  return r;
}

/** Merge two direct streams (DASH video-only + audio) into one MP4. */
async function serveMerged(req, res, vUrl, aUrl) {
  let vs, as;
  try {
    vs = await assertSafeMediaUrl(vUrl);
    as = await assertSafeMediaUrl(aUrl);
  } catch (e) {
    throw Object.assign(new Error("Unsafe media URL."), { code: "UNSAFE" });
  }
  const vTmp = tmpPath("ck-v", ".mp4");
  const aTmp = tmpPath("ck-a", ".m4a");
  const oTmp = tmpPath("ck-m", ".mp4");
  try {
    await Promise.all([fetchToTemp(vs, vTmp), fetchToTemp(as, aTmp)]);
    await new Promise((resolve, reject) => {
      const ff = spawn(FFMPEG_BIN, [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        vTmp,
        "-i",
        aTmp,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-shortest",
        oTmp,
      ]);
      let errOut = "";
      ff.stderr.on("data", (d) => (errOut += d));
      ff.on("error", reject);
      ff.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error("ffmpeg merge failed (" + code + ") " + errOut))
      );
    });
    const st = await fsp.stat(oTmp);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", 'attachment; filename="clipkosh.mp4"');
    res.setHeader("Content-Length", String(st.size));
    await streamFile(oTmp, res);
  } finally {
    await Promise.all(
      [vTmp, aTmp, oTmp].map((p) => fsp.rm(p, { force: true }).catch(() => {}))
    );
  }
}

/** Map yt-dlp stderr hints to a friendly, specific user message. */
function classifyYtError(stderr) {
  const s = String(stderr || "").toLowerCase();
  if (/sign in to confirm|confirm you'?re not a bot|captcha|bot check|automated request|recaptcha/i.test(s)) {
    return { code: "BOT", message: "The platform flagged this request as automated (bot check). Wait a few minutes and try again." };
  }
  if (/age-restricted|age restriction|signed out.*age|18\+ video|age-gated/i.test(s)) {
    return { code: "AGE", message: "This video is age-restricted and needs sign-in cookies to resolve." };
  }
  if (/not available in your country|blocked.*country|playback.*country|geo-restricted|regional restriction|unavailable in your region/i.test(s)) {
    return { code: "REGION", message: "This video is not available in your region." };
  }
  if (/private video|video is private|only you can see|requires a sign-in|login required|must be signed in/i.test(s)) {
    return { code: "PRIVATE", message: "This content is private and can't be downloaded without the owner's access." };
  }
  if (/too many requests|rate.?limit|throttl|http error 429/i.test(s)) {
    return { code: "RATE_LIMIT", message: "Too many requests were sent too quickly — wait a minute and retry." };
  }
  if (/video unavailable|unavailable|has been removed|taken down|deleted|404|not found/i.test(s)) {
    return { code: "UNAVAILABLE", message: "This video is unavailable, has been removed, or the link is broken." };
  }
  if (/unsupported url|invalid url|no video id|unable to extract|unable to download/i.test(s)) {
    return { code: "INVALID", message: "This doesn't look like a valid, supported link." };
  }
  return {
    code: "UNKNOWN",
    message: "Couldn't extract this media. This can happen if it's private, region-locked, or unavailable.",
  };
}

/**
 * Set by Facebook/Instagram extractors when they identify a specific reason
 * for failure (login wall, removed, etc.), read by the resolve route so the
 * user gets an accurate message instead of the catch-all.
 */
let lastResolveClass = null;

/** Best-effort content length via a HEAD request (memoized 15 min). */
async function headLength(url) {
  const hit = headLengthCache.get(url);
  if (hit && hit.exp > Date.now()) return hit.v;
  let len = 0;
  try {
    const r = await fetch(url, {
      method: "HEAD",
      headers: { "User-Agent": USER_AGENT, Referer: refererForUrl(url) },
    });
    if (r.ok) {
      const n = parseInt(r.headers.get("content-length") || "0", 10);
      if (Number.isFinite(n)) len = n;
    }
  } catch (e) {
    /* ignore */
  }
  headLengthCache.set(url, { v: len, exp: Date.now() + 15 * 60 * 1000 });
  return len;
}

/* Lazy shared headless browser. */
let browserPromise = null;
function getBrowser() {
  if (!browserPromise) {
    try {
      const puppeteer = require("puppeteer");
      browserPromise = puppeteer.launch({
        headless: "new",
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
        ],
      });
    } catch (e) {
      browserPromise = Promise.reject(e);
    }
  }
  return browserPromise;
}

/**
 * Render a page in headless Chromium and extract media from the live DOM.
 * Cookie-aware, with short bounded waits so a slow render can't stall the
 * whole request. `parse(html)` is platform-specific; otherwise we fall back
 * to the generic video_url / og:video scrapes.
 */
async function renderPageForMedia(pageUrl, opts) {
  opts = opts || {};
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setUserAgent(USER_AGENT);
    await page.setViewport({ width: 1280, height: 900 });
    const cks = cookiesFromHeader(opts.cookies);
    if (cks.length) {
      const host = new URL(pageUrl).hostname;
      for (const c of cks) c.domain = host;
      await page.setCookie(...cks).catch(() => {});
    }
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (opts.marker) {
      await page
        .waitForFunction(
          (m) => document.documentElement.outerHTML.includes(m),
          { timeout: 15000 },
          opts.marker
        )
        .catch(() => {});
    }
    // Small bounded settle — over-waiting here multiplies latency for every resolve.
    await new Promise((r) => setTimeout(r, opts.settleMs || 650));
    const html = await page.evaluate(() => document.documentElement.outerHTML);
    let result = opts.parse ? opts.parse(html) : null;
    if (!result || !result.video) {
      const best = pickBestVideo(html);
      if (best) result = { video: best, thumb: parseThumb(html) };
    }
    if (!result) result = { video: parseStatic(html) || null, thumb: parseThumb(html) };
    return result;
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Extract a Facebook video URL.
 * Chain: static page (with cookies, retry) → mobile variant → headless render.
 * Returns null when no playable URL is found.
 */
async function extractFacebook(pageUrl) {
  const cookie = FB_COOKIES_FILE ? cookieHeader(FB_COOKIES_FILE) : "";

  const attemptStatic = async (target) => {
    const res = await fetchWithRetry(
      target,
      { headers: { "User-Agent": USER_AGENT, ...(cookie ? { Cookie: cookie } : {}) } },
      { timeoutMs: 15000, attempts: 2 }
    );
    if (!res) return null;
    const html = await res.text();
    // A consent/login wall won't carry playable_url — skip straight to the browser.
    if (/consent|login|sign in|checkpoint|support\.facebook\.com/i.test(html) && !/playable_url/i.test(html)) {
      lastResolveClass = {
        code: "AUTH",
        message: "This content is behind a login or consent page; it may be private or restricted.",
      };
      return null;
    }
    const v = parseFacebookVideo(html);
    if (v) return { video: v, thumb: parseThumb(html) };
    return null;
  };

  try {
    const r = await attemptStatic(pageUrl);
    if (r) return r;
  } catch (e) { /* fall through */ }

  // Lighter mobile page often embeds playable_url without a login wall.
  try {
    const mUrl = pageUrl.replace(/^https?:\/\/(www\.|m\.)?/, "https://m.");
    if (mUrl !== pageUrl) {
      const r = await attemptStatic(mUrl);
      if (r) return r;
    }
  } catch (e) { /* ignore */ }

  try {
    const r = await renderPageForMedia(pageUrl, {
      cookies: cookie,
      marker: "playable_url",
      parse: (html) => {
        const v = parseFacebookVideo(html);
        return v ? { video: v, thumb: parseThumb(html) } : null;
      },
    });
    if (r && r.video) return r;
  } catch (e) {
    console.warn("[clipkosh] facebook browser extraction failed:", e.message);
  }
  return null;
}

/**
 * Instagram via yt-dlp — a Chrome-independent extractor. This is what makes
 * Instagram work identically on a bare localhost and on Render (which already
 * ships yt-dlp for YouTube). Returns null when yt-dlp is absent or can't parse.
 */
async function extractInstagramYtDlp(pageUrl) {
  if (!(await hasYtDlp())) return null;
  try {
    const r = await runYtDlp(["--print-json"], pageUrl, { cookies: true });
    if (r.err || !r.stdout.trim()) {
      const reason = classifyYtError(r.stderr);
      if (reason.code !== "UNKNOWN") lastResolveClass = reason;
      return null;
    }
    let info;
    try {
      info = JSON.parse(r.stdout.trim());
    } catch (e) {
      return null;
    }
    const fmts = (info && info.formats) || [];
    let pick = null;
    for (const f of fmts) {
      if (f.ext === "mp4" && f.url && /^https?:/.test(f.url)) {
        if (!pick || (f.height || 0) > (pick.height || 0)) pick = f;
      }
    }
    if (!pick) return null;
    return { video: pick.url, thumb: info.thumbnail || null, title: info.title || null };
  } catch (e) {
    return null;
  }
}

/**
 * Extract an Instagram video/reel URL.
 * Chain: static (fast, cookie-aware) → yt-dlp (no browser) → headless render
 * → external resolver.
 */
async function extractInstagram(pageUrl) {
  const cookie = IG_COOKIES_FILE ? cookieHeader(IG_COOKIES_FILE) : "";

  const attemptStatic = async () => {
    const res = await fetchWithRetry(
      pageUrl,
      { headers: { "User-Agent": USER_AGENT, ...(cookie ? { Cookie: cookie } : {}) } },
      { timeoutMs: 15000, attempts: 2 }
    );
    if (!res) return null;
    if (!res.ok) {
      const reason = classifySocialError("instagram", res.status, "");
      if (reason) lastResolveClass = reason;
      return null;
    }
    const html = await res.text();
    const best = pickBestVideo(html);
    if (best) return { video: best, thumb: parseThumb(html) };
    const staticUrl = parseStatic(html);
    if (staticUrl) return { video: staticUrl, thumb: parseThumb(html) };
    return null;
  };

  try {
    const r = await attemptStatic();
    if (r) return r;
  } catch (e) { /* fall through */ }

  // yt-dlp path — no browser needed, works anywhere yt-dlp is installed.
  try {
    const r = await extractInstagramYtDlp(pageUrl);
    if (r) return r;
  } catch (e) { /* ignore */ }

  try {
    const r = await renderPageForMedia(pageUrl, {
      cookies: cookie,
      marker: "video_versions",
    });
    if (r && r.video) return r;
  } catch (e) {
    console.warn("[clipkosh] instagram browser extraction failed:", e.message);
  }

  // External resolver fallback (optional — set RESOLVER_URL to enable).
  const resolver = process.env.RESOLVER_URL;
  if (resolver) {
    try {
      const r = await fetchWithRetry(
        resolver,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: pageUrl }),
        },
        { timeoutMs: 20000, attempts: 2 }
      );
      if (r && r.ok) {
        const data = await r.json();
        const mediaUrl = data.downloadUrl || (data.data && data.data[0]);
        if (mediaUrl && /^https?:\/\//.test(mediaUrl)) {
          return { video: mediaUrl, thumb: data.thumbnail || null };
        }
      }
    } catch (e) { /* ignore */ }
  }
  return null;
}

/**
 * Dispatch extraction based on the source platform.
 * Throws { code: "YTDLP_MISSING" } when YouTube requires yt-dlp and it's absent.
 */
async function extractMedia(pageUrl, platform) {
  // Cache resolved results per post/video so repeat lookups skip the whole chain.
  if (platform === "instagram" || platform === "facebook") {
    const key = platform.slice(0, 2) + ":" + (shortcodeOf(platform, pageUrl) || pageUrl);
    const cached = cacheGet(key);
    if (cached) return cached;
    const r = platform === "instagram" ? await extractInstagram(pageUrl) : await extractFacebook(pageUrl);
    if (r && r.video) cacheSet(key, r);
    return r;
  }
  if (platform === "youtube") {
    const id = ytId(pageUrl);
    if (!id) return null;

    const present = await hasYtDlp();
    if (!present) {
      const missing = new Error(
        "YouTube (and Instagram fallback) need the 'yt-dlp' tool, which isn't installed. " +
          "Run: python -m pip install -U yt-dlp  (or see server/.env.example / README)."
      );
      missing.code = "YTDLP_MISSING";
      throw missing;
    }

    // Reuse a recent resolution for the same video — the expensive yt-dlp
    // walk (and any bot-check retries) only runs once per video per TTL.
    const cacheKey = "yt:" + id;
    const cached = cacheGet(cacheKey);
    if (cached) return cached;

    const info = await getYtInfo(pageUrl);
    if (!info) {
      // No usable info — figure out *why* so the user gets a specific message.
      const probe = await runYtDlp(["--js-runtime", "node", "--print", "%(url)s", "-f", YT_VIDEO_FMT], pageUrl);
      const reason = classifyYtError(probe.stderr);
      const blocked = new Error(reason.message);
      blocked.code = "YT_RESOLVE_FAILED";
      blocked.detail = reason.code;
      throw blocked;
    }

    const formats = buildFormats(info);
    if (!formats.defVideo) {
      const blocked = new Error(
        "Couldn't extract this YouTube video (it may be private, age/region-restricted, or unavailable)."
      );
      blocked.code = "YT_RESOLVE_FAILED";
      blocked.detail = "UNKNOWN";
      throw blocked;
    }

    const result = {
      video: formats.defVideo.url,
      thumb: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg",
      audioUrl: formats.defAudio ? formats.defAudio.url : null,
      formats,
    };
    cacheSet(cacheKey, result);
    return result;
  }
  return null;
}

/* ---------------- routes ---------------- */

const PLATFORM_TITLES = {
  instagram: "Instagram",
  facebook: "Facebook",
  youtube: "YouTube",
};

app.post("/api/resolve", async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url) {
      return res.status(400).json({ error: "Please paste a link first." });
    }

    const targetUrl = normalizeUrl(url);
    if (!targetUrl) {
      return res.status(400).json({
        error: "That doesn't look like a valid Instagram, Facebook, or YouTube link.",
        detail: "INVALID",
      });
    }

    const platform = detectPlatform(targetUrl);
    if (!platform) {
      return res.status(400).json({
        error: "That link isn't from Instagram, Facebook, or YouTube.",
        detail: "INVALID",
      });
    }

    lastResolveClass = null;

    let media;
    try {
      media = await extractMedia(targetUrl, platform);
    } catch (err) {
      if (err && err.code) {
        const detail = err.code === "YT_RESOLVE_FAILED" ? (err.detail || "UNKNOWN") : err.code;
        return res.status(422).json({ error: err.message, detail });
      }
      throw err;
    }
    if (!media || !media.video) {
      const reason = lastResolveClass;
      return res.status(422).json({
        error: reason ? reason.message : "Couldn't reach the media. It may be private, removed, region-locked, or the link is wrong.",
        detail: reason ? reason.code : "UNKNOWN",
      });
    }

    // Start the size HEAD concurrently while we assemble the response fields.
    const sizePromise = headLength(media.video);
    // Build download links from the public host/protocol the request came in on
    // (so LAN and Render's HTTPS proxy produce correct URLs), unless BASE_URL is
    // set. trust proxy is not enabled, so read the forwarded scheme explicitly.
    const proto =
      (req.headers["x-forwarded-proto"] || "").split(",")[0].trim() ||
      req.protocol;
    const base =
      process.env.BASE_URL || proto + "://" + req.get("host");
    const isYt = platform === "youtube";
    let downloadUrl, audioDownloadUrl;
    if (isYt && media.formats && media.formats.defVideoId) {
      const F = media.formats;
      const hasAV = F.defVideo && F.defVideo.hasAudio;
      downloadUrl =
        base +
        "/api/download-yt?url=" +
        encodeURIComponent(url) +
        "&fmt=" +
        encodeURIComponent(F.defVideoId) +
        (F.defAudioId && !hasAV
          ? "&aud=" + encodeURIComponent(F.defAudioId)
          : "");
      audioDownloadUrl = F.defAudioId
        ? base +
          "/api/download-audio-yt?url=" +
          encodeURIComponent(url) +
          "&fmt=" +
          encodeURIComponent(F.defAudioId) +
          "&abr=192"
        : null;
    } else {
      downloadUrl =
        base +
        "/api/download?url=" +
        encodeURIComponent(media.video) +
        "&ref=" +
        platform;
      audioDownloadUrl = media.audioUrl
        ? base +
          "/api/download-audio?url=" +
          encodeURIComponent(media.audioUrl) +
          "&ref=" +
          platform
        : null;
    }
    res.json({
      platform,
      title: PLATFORM_TITLES[platform] || "Media",
      mimeType: "video/mp4",
      thumbnail: media.thumb,
      sizeBytes: await sizePromise,
      downloadUrl,
      audioUrl: media.audioUrl || null,
      audioDownloadUrl,
      formats: media.formats || null,
      watch: isYt ? targetUrl : null,
    });
  } catch (err) {
    if (err && err.code === "YTDLP_MISSING") {
      return res.status(501).json({ error: err.message });
    }
    if (err && err.code === "YT_RESOLVE_FAILED") {
      return res.status(422).json({ error: err.message, detail: err.detail || null });
    }
    console.error("[clipkosh] resolve error:", err && err.message);
    res.status(500).json({ error: "Server error while processing that link." });
  }
});

// Lightweight health check — lets the frontend (or any tunnel) confirm the
// API is reachable vs. hitting a static file server.
app.get("/api/health", (req, res) => {
  res.json({ ok: true, service: "clipkosh" });
});

/** YouTube download via yt-dlp (robust vs. throttled direct URLs). */
app.get("/api/download-yt", async (req, res) => {
  const watch = req.query.url;
  const fmt = req.query.fmt;
  const aud = req.query.aud;
  if (!watch || !fmt) return res.status(400).send("Missing url/fmt.");
  if (!downloadLimiter(req.ip)) return res.status(429).send("Too many requests — slow down.");
  // Only allow YouTube URLs here (defense-in-depth; the watch URL is passed to
  // yt-dlp as a single argument, never through a shell).
  let wt;
  try {
    wt = new URL(watch);
  } catch (e) {
    return res.status(400).send("Invalid URL.");
  }
  if (!isAllowedFetchHost(wt.hostname)) return res.status(400).send("URL host not allowed.");
  const spec = aud && aud !== fmt ? fmt + "+" + aud : fmt;
  const oTmp = tmpPath("ck-yt", ".mp4");
  try {
    const r = await downloadYtFormat(wt.toString(), spec, oTmp);
    if (r.err || !fs.existsSync(oTmp)) {
      const reason = classifyYtError(r.stderr);
      return res.status(502).send(reason.message);
    }
    const st = await fsp.stat(oTmp);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", 'attachment; filename="clipkosh.mp4"');
    res.setHeader("Content-Length", String(st.size));
    await streamFile(oTmp, res);
  } finally {
    await fsp.rm(oTmp, { force: true }).catch(() => {});
  }
});

/** YouTube audio → MP3 via yt-dlp + ffmpeg transcode. */
app.get("/api/download-audio-yt", async (req, res) => {
  const watch = req.query.url;
  const fmt = req.query.fmt;
  const abr = Math.min(320, Math.max(32, parseInt(req.query.abr, 10) || 192));
  if (!watch || !fmt) return res.status(400).send("Missing url/fmt.");
  if (!downloadLimiter(req.ip)) return res.status(429).send("Too many requests — slow down.");
  let wt;
  try {
    wt = new URL(watch);
  } catch (e) {
    return res.status(400).send("Invalid URL.");
  }
  if (!isAllowedFetchHost(wt.hostname)) return res.status(400).send("URL host not allowed.");
  const aTmp = tmpPath("ck-ya", ".m4a");
  const oTmp = tmpPath("ck-ymp3", ".mp3");
  try {
    const r = await downloadYtFormat(wt.toString(), fmt, aTmp);
    if (r.err || !fs.existsSync(aTmp)) {
      return res.status(502).send(classifyYtError(r.stderr).message);
    }
    await new Promise((resolve, reject) => {
      const ff = spawn(FFMPEG_BIN, [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        aTmp,
        "-vn",
        "-b:a",
        abr + "k",
        oTmp,
      ]);
      let errOut = "";
      ff.stderr.on("data", (d) => (errOut += d));
      ff.on("error", reject);
      ff.on("close", (code) =>
        code === 0 ? resolve() : reject(new Error("ffmpeg (" + code + ") " + errOut))
      );
    });
    const st = await fsp.stat(oTmp);
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Disposition", 'attachment; filename="clipkosh.mp3"');
    res.setHeader("Content-Length", String(st.size));
    await streamFile(oTmp, res);
  } finally {
    await Promise.all(
      [aTmp, oTmp].map((p) => fsp.rm(p, { force: true }).catch(() => {}))
    );
  }
});

app.get("/api/download", async (req, res) => {
  const mediaUrl = req.query.url;
  if (!mediaUrl) return res.status(400).send("Missing url parameter.");
  if (!downloadLimiter(req.ip)) return res.status(429).send("Too many requests — slow down.");

  // SSRF guard BEFORE doing anything with the URL.
  let safe;
  try {
    safe = await assertSafeMediaUrl(mediaUrl);
  } catch (e) {
    return res.status(400).send(e.message);
  }

  // DASH video-only → merge with the chosen audio stream via ffmpeg.
  if (req.query.merge === "1" && req.query.audioUrl) {
    try {
      return await serveMerged(req, res, safe, req.query.audioUrl);
    } catch (err) {
      return res.status(502).send(err && err.code ? err.message : "Merge failed.");
    }
  }

  try {
    const headers = {
      "User-Agent": USER_AGENT,
      Referer: refererForUrl(safe, req.query.ref),
      Accept: "video/mp4,video/*,*/*;q=0.8",
    };
    if (req.headers.range) headers.Range = req.headers.range;

    const remote = await fetch(safe, { headers });

    if (!remote.ok) {
      return res.status(remote.status).send("Could not fetch media.");
    }

    const declared = parseInt(remote.headers.get("content-length") || "0", 10);
    if (Number.isFinite(declared) && declared > MAX_MEDIA_BYTES) {
      return res.status(413).send("File exceeds the maximum allowed size.");
    }

    res.status(remote.status);
    res.setHeader("Content-Type", remote.headers.get("content-type") || "video/mp4");
    res.setHeader("Content-Disposition", 'attachment; filename="clipkosh.mp4"');
    const cr = remote.headers.get("content-range");
    if (cr) res.setHeader("Content-Range", cr);
    const len = remote.headers.get("content-length");
    if (len) res.setHeader("Content-Length", len);

    let total = 0;
    for await (const chunk of remote.body) {
      total += chunk.length;
      if (total > MAX_MEDIA_BYTES) {
        res.destroy();
        return;
      }
      res.write(chunk);
    }
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).send("Download failed.");
  }
});

// Proxy thumbnail images (Instagram CDN blocks hotlinking from non-Instagram referers).
app.get("/api/thumb", async (req, res) => {
  const thumbUrl = req.query.url;
  if (!thumbUrl || !/^https?:\/\//.test(thumbUrl)) {
    return res.status(400).end();
  }
  if (!downloadLimiter(req.ip)) return res.status(429).end();
  let safe;
  try {
    safe = await assertSafeMediaUrl(thumbUrl);
  } catch (e) {
    return res.status(400).end();
  }
  try {
    const remote = await fetch(safe, {
      headers: {
        "User-Agent": USER_AGENT,
        Referer: refererForUrl(safe, req.query.ref),
      },
    });
    if (!remote.ok) return res.status(remote.status).end();
    const ct = remote.headers.get("content-type");
    if (ct) res.setHeader("Content-Type", ct);
    let total = 0;
    for await (const chunk of remote.body) {
      total += chunk.length;
      if (total > MAX_MEDIA_BYTES) {
        res.destroy();
        return;
      }
      res.write(chunk);
    }
    res.end();
  } catch (err) {
    res.status(502).end();
  }
});

// Audio download: fetches the requested audio stream to a temp file, transcodes
// it to MP3 at the requested bitrate with ffmpeg, then streams the result.
// Using a file-based pipeline (not a pipe) avoids premature-close/invalid
// responses that the old streaming ffmpeg pipe produced on Render.
app.get("/api/download-audio", async (req, res) => {
  const mediaUrl = req.query.url;
  if (!mediaUrl) return res.status(400).send("Missing url parameter.");
  if (!downloadLimiter(req.ip)) return res.status(429).send("Too many requests — slow down.");
  let safe;
  try {
    safe = await assertSafeMediaUrl(mediaUrl);
  } catch (e) {
    return res.status(400).send(e.message);
  }

  const abr = parseInt(req.query.abr, 10);
  const kbps =
    Number.isFinite(abr) && abr > 0 ? Math.min(Math.max(abr, 32), 320) : 192;

  const srcTmp = tmpPath("ck-a-src", ".m4a");
  const outTmp = tmpPath("ck-a-out", ".mp3");
  try {
    await fetchToTemp(safe, srcTmp);
    await new Promise((resolve, reject) => {
      const ff = spawn(FFMPEG_BIN, [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        srcTmp,
        "-vn",
        "-ac",
        "2",
        "-b:a",
        kbps + "k",
        "-f",
        "mp3",
        outTmp,
      ]);
      let errOut = "";
      ff.stderr.on("data", (d) => (errOut += d));
      ff.on("error", reject);
      ff.on("close", (code) =>
        code === 0
          ? resolve()
          : reject(new Error("ffmpeg audio failed (" + code + ") " + errOut))
      );
    });
    const st = await fsp.stat(outTmp);
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Content-Disposition", 'attachment; filename="clipkosh-audio.mp3"');
    res.setHeader("Content-Length", String(st.size));
    await streamFile(outTmp, res);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return res.status(501).send("ffmpeg is not installed on the server (audio conversion unavailable).");
    }
    if (!res.headersSent) {
      res.status(502).send("Audio download failed: " + (err.message || ""));
    }
  } finally {
    await Promise.all(
      [srcTmp, outTmp].map((p) => fsp.rm(p, { force: true }).catch(() => {}))
    );
  }
});

// 404 + central error handler (sanitized; no stacks/paths leaked).
app.use((req, res) => {
  res.status(404).json({ error: "Not found." });
});
app.use((err, req, res, next) => {
  console.error("[clipkosh] unhandled error:", err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Server error." });
});

Promise.all([resolveFfmpeg(), initImpersonate()]).then(() => {
  const server = app.listen(PORT, () => {
    console.log(
      "ClipKosh running → http://localhost:" + PORT +
      " (ffmpeg: " + FFMPEG_BIN +
      ", impersonate: " + (YT_IMPERSONATE_ACTIVE || "off") + ")"
    );
  });
});

process.on("SIGINT", async () => {
  try {
    if (browserPromise) {
      const b = await browserPromise;
      await b.close().catch(() => {});
    }
  } finally {
    server.close(() => process.exit(0));
  }
});
