/* SnapGrab background script.
 * Runs as a service worker in Chrome and as an event page in Firefox
 * (manifest lists both "service_worker" and "scripts"; each browser picks its own).
 */
'use strict';

const api = globalThis.browser ?? globalThis.chrome;

const ROOT_MENU_ID = 'snapgrab-root';
const MENU_ID = 'snapgrab-download';
const AUDIO_MENU_ID = 'snapgrab-audio';
const ALL_MENU_ID = 'snapgrab-all';
const COMMAND_ID = 'snapgrab-download';
// Audio-only and "all videos" are built in for YouTube only, so those entries show only there.
const YOUTUBE_PAGES = ['*://*.youtube.com/*', '*://*.youtube-nocookie.com/*'];
const isYouTubeUrl = (url) => { try { return /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i.test(new URL(url).hostname); } catch { return false; } };

const DEFAULT_SETTINGS = {
  folderMode: 'single',     // 'single' | 'separate'
  baseFolder: 'SnapGrab',
  groupBySite: false,       // add <site>/<username>/ subfolders
  showToasts: true,
  minImageSize: 100,        // px; smaller images are skipped in page/gallery scans
  confirmAbove: 40,         // ask before downloading more than this many items
  maxVideoHeight: 1080,     // best streamed-video quality to fetch (YouTube / HLS / DASH)
  helperMode: 'fallback',   // SnapGrab Helper (yt-dlp): 'fallback' | 'prefer' | 'off'
  audioFormat: 'm4a',       // audio-only downloads: 'm4a' (original stream) | 'mp3' (helper + ffmpeg)
  helperCookies: false,     // let yt-dlp use this site's cookies (for sites you're logged in to)
  skipDownloaded: true,     // don't download what SnapGrab already saved (and is still on disk)
  hideFromHistory: false,   // remove finished SnapGrab downloads from the browser's download list (files stay; History can't open them then)
  hideDownloadBubble: true  // Chrome/Edge/Brave/Vivaldi: hide the browser's download bubble while SnapGrab downloads
};

async function getSettings() {
  try {
    const stored = await api.storage.sync.get(DEFAULT_SETTINGS);
    return { ...DEFAULT_SETTINGS, ...stored };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/* ------------------------------------------------------------------ */
/* Context menu + keyboard shortcut                                    */
/* ------------------------------------------------------------------ */

// Firefox for Android has no context menus and no keyboard shortcuts: there SnapGrab is driven from the popup.
const hasMenus = !!api.contextMenus?.create;

async function createMenus() {
  if (!hasMenus) return;
  try { await api.contextMenus.removeAll(); } catch { /* ignore */ }
  const add = (props) => api.contextMenus.create(props, () => void api.runtime.lastError);
  const ALL = ['page', 'image', 'video', 'audio', 'link', 'frame', 'selection'];
  add({ id: ROOT_MENU_ID, title: 'SnapGrab', contexts: ALL });
  // One "download" entry whose label says what it will save. Firefox relabels it as the menu
  // opens (see onShown below); Chrome can't, so it keeps this neutral label.
  add({ id: MENU_ID, parentId: ROOT_MENU_ID, title: 'Download media', contexts: ALL });
  add({ id: AUDIO_MENU_ID, parentId: ROOT_MENU_ID, title: 'Download audio', contexts: ALL, documentUrlPatterns: YOUTUBE_PAGES });
  add({ id: ALL_MENU_ID, parentId: ROOT_MENU_ID, title: 'Download all videos on this page', contexts: ALL, documentUrlPatterns: YOUTUBE_PAGES });
}

api.runtime.onInstalled.addListener(createMenus);
api.runtime.onStartup.addListener(createMenus);

const MENU_TITLES = {
  video: 'Download video',
  image: 'Download image',
  post: 'Download post (all photos & videos)',
  videos: 'Download all videos on this page',
  page: 'Download all media on this page'
};

// Firefox: contextMenus is its full "menus" API (onShown / refresh); Chrome's has no onShown.
// (browser.menus itself only exists with the "menus" permission, which SnapGrab doesn't request.)
const menusApi = api.menus?.onShown ? api.menus : api.contextMenus?.onShown ? api.contextMenus : null;

if (menusApi) {
  let shownSeq = 0;
  menusApi.onHidden.addListener(() => { shownSeq++; });
  menusApi.onShown.addListener(async (info, tab) => {
    const seq = ++shownSeq;
    let kind = info.mediaType === 'video' ? 'video' : info.mediaType === 'image' ? 'image' : 'page';
    const yt = isYouTubeUrl(info.pageUrl || '');
    if (tab?.id != null) {
      try {
        const r = await api.tabs.sendMessage(tab.id, { type: 'SNAPGRAB_DESCRIBE' }, { frameId: info.frameId || 0 });
        if (r?.kind) kind = r.kind;
      } catch { /* page without SnapGrab's script: keep the browser's guess */ }
    }
    if (yt && kind !== 'videos') kind = 'video';
    if (seq !== shownSeq) return; // menu already closed or reopened
    await menusApi.update(MENU_ID, { title: MENU_TITLES[kind] || MENU_TITLES.page }).catch(() => {});
    // On a YouTube list the main entry already is "all videos": don't list it twice.
    await menusApi.update(ALL_MENU_ID, { visible: kind !== 'videos' }).catch(() => {});
    if (yt) await menusApi.update(AUDIO_MENU_ID, { title: kind === 'videos' ? 'Download audio of all videos' : 'Download audio' }).catch(() => {});
    menusApi.refresh();
  });
}

const MENU_IDS = new Set([MENU_ID, AUDIO_MENU_ID, ALL_MENU_ID]);

if (hasMenus) api.contextMenus.onClicked.addListener((info, tab) => {
  if (!MENU_IDS.has(info.menuItemId)) return;
  runGrab(tab, {
    source: 'menu',
    audioOnly: info.menuItemId === AUDIO_MENU_ID,
    allVideos: info.menuItemId === ALL_MENU_ID,
    mediaType: info.mediaType || null,
    srcUrl: info.srcUrl || null,
    linkUrl: info.linkUrl || null,
    frameId: info.frameId || 0
  });
});

if (api.commands?.onCommand) api.commands.onCommand.addListener(async (command, tab) => {
  if (command !== COMMAND_ID) return;
  if (!tab) [tab] = await api.tabs.query({ active: true, currentWindow: true });
  runGrab(tab, { source: 'shortcut' });
});

// Hosts content.js may ask the background to fetch JSON from (bypasses page CORS).
const FETCH_ALLOW = new Set(['cdn.syndication.twimg.com']);

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'SNAPGRAB_FETCH_JSON') {
    let u;
    try { u = new URL(msg.url); } catch { sendResponse(null); return false; }
    if (u.protocol !== 'https:' || !FETCH_ALLOW.has(u.hostname)) { sendResponse(null); return false; }
    fetch(u.href, { credentials: 'omit' })
      .then((r) => (r.ok ? r.json() : null))
      .then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg?.type === 'SNAPGRAB_INJECT_HOOK') {
    if (!sender.tab?.id) { sendResponse(false); return false; }
    api.scripting.executeScript({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] },
      files: ['hook.js'],
      world: 'MAIN'
    }).then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (msg?.type === 'SNAPGRAB_HEARTBEAT') {
    // Keeps us alive during long jobs. The reply tells the page whether we still have work for it:
    // Chrome sometimes restarts the worker (e.g. after several downloads fail at once), and a fresh
    // worker has no jobs, so the page can stop its heartbeat and clear a stale progress toast.
    const tabId = sender.tab?.id;
    sendResponse(tabId == null || scanning.has(tabId) || tabJobs.has(tabId));
    return false;
  }
  if (msg?.type === 'SNAPGRAB_JOB_PROGRESS') { streamProgress.get(msg.jobId)?.(msg); return false; }
  if (msg?.type === 'SNAPGRAB_CANCEL') {
    sendResponse(cancelTab(msg.tabId ?? sender.tab?.id));
    return false;
  }
  if (msg?.type === 'SNAPGRAB_QUEUE_STATUS') {
    const job = tabJobs.get(msg.tabId);
    sendResponse(job && !job.cancelled ? { active: true, remaining: job.total - job.done - job.failed } : { active: false });
    return false;
  }
  if (msg?.type === 'SNAPGRAB_CLEAR_HISTORY') {
    history = new Map();
    api.storage.local.remove(HISTORY_KEY).then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  // History panel / sidebar. The background is the only writer of the library.
  if (msg?.type === 'SNAPGRAB_LIB_REMOVE') {
    const drop = new Set(msg.uids || []);
    loadLibrary().then(() => {
      library = library.filter((e) => !drop.has(e.uid));
      saveLibrary();
      sendResponse(true);
    }, () => sendResponse(false));
    return true;
  }
  if (msg?.type === 'SNAPGRAB_LIB_CLEAR') {
    library = [];
    api.storage.local.set({ [LIBRARY_KEY]: [] }).then(() => sendResponse(true), () => sendResponse(false));
    return true;
  }
  if (msg?.type === 'SNAPGRAB_JOBS') {
    const list = [];
    for (const job of jobs.values()) {
      if (job.finished) continue;
      const remaining = Math.max(0, job.total - job.done - job.failed);
      list.push({
        tabId: job.tabId, label: job.label || '', title: job.streamTitle || '', remaining, done: job.done, total: job.total,
        frac: job.mediaCount ? Math.min(1, Math.max(0, job.streamFrac || 0)) : null, cancelled: !!job.cancelled
      });
    }
    sendResponse(list);
    return false;
  }
  if (msg?.type === 'SNAPGRAB_HISTORY_SIZE') {
    loadHistory().then((h) => sendResponse(h.size), () => sendResponse(0));
    return true;
  }
  if (msg?.type === 'SNAPGRAB_HELPER_STATUS') {
    helperStatus(true).then(sendResponse, (e) => sendResponse({ installed: false, error: String(e?.message || e) }));
    return true;
  }
  if (msg?.type !== 'SNAPGRAB_RUN') return false;
  (async () => {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return runGrab(tab, { source: 'popup', audioOnly: !!msg.audioOnly, allVideos: !!msg.allVideos });
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});

/* ------------------------------------------------------------------ */
/* Stream capture: remember real video files behind blob: players      */
/* ------------------------------------------------------------------ */

const VIDEO_PATH = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i;
// HLS / DASH manifests: downloaded and assembled by engine/streams.js.
const MANIFEST_PATH = /\.(m3u8|mpd)$/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
// Segments and audio-only tracks cannot be saved as a playable file on their own.
const SKIP_PATH = /\.(m4s|ts|m4a|aac|mp3|vtt|f4f)$/i;
const SKIP_HOST = /(^|\.)(googlevideo\.com|doubleclick\.net|googlesyndication\.com)$/i;
const RANGE_PARAMS = ['bytestart', 'byteend', 'range', 'rn', 'rbuf'];

const captures = new Map();   // tabId -> [{url, size, time}]
const tabUrls = new Map();    // tabId -> last URL without hash
let persistTimer = null;

const capturesReady = (async () => {
  try {
    const { snapgrabCaptures } = await api.storage.session.get('snapgrabCaptures');
    for (const [k, v] of Object.entries(snapgrabCaptures || {})) captures.set(Number(k), v);
  } catch { /* storage.session unavailable: memory only */ }
})();

function persistCaptures() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const obj = Object.fromEntries(captures);
    api.storage.session?.set({ snapgrabCaptures: obj }).catch(() => {});
  }, 400);
}

function recordCapture(tabId, entry) {
  capturesReady.then(() => {
    const list = captures.get(tabId) || [];
    const i = list.findIndex((e) => e.url === entry.url);
    if (i >= 0) {
      entry.size = Math.max(entry.size, list[i].size);
      list.splice(i, 1);
    }
    list.push(entry);
    while (list.length > 40) list.shift();
    captures.set(tabId, list);
    persistCaptures();
  });
}

api.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0 || (d.statusCode && d.statusCode >= 400)) return;
  let u;
  try { u = new URL(d.url); } catch { return; }
  if (!/^https?:$/.test(u.protocol) || SKIP_HOST.test(u.hostname) || SKIP_PATH.test(u.pathname)) return;

  const headers = {};
  for (const h of d.responseHeaders || []) headers[h.name.toLowerCase()] = h.value || '';
  const ct = (headers['content-type'] || '').toLowerCase();
  if (MANIFEST_PATH.test(u.pathname) || MANIFEST_TYPE.test(ct)) {
    recordCapture(d.tabId, { url: d.url, size: 0, time: Date.now(), manifest: true }); // keep query: it carries auth tokens
    return;
  }
  const isVideoType = ct.startsWith('video/') && !/mp2t|mpegurl|dash/.test(ct);
  if (!isVideoType && !VIDEO_PATH.test(u.pathname)) return;
  if (ct && !isVideoType && !ct.includes('octet-stream')) return;

  let size = 0;
  const range = headers['content-range'];
  if (range) size = Number((range.match(/\/(\d+)\s*$/) || [])[1]) || 0;
  if (!size) size = Number(headers['content-length']) || 0;
  if (size && size < 60 * 1024) return; // tiny: thumbnails, previews, beacons

  for (const p of RANGE_PARAMS) u.searchParams.delete(p);
  u.hash = '';
  recordCapture(d.tabId, { url: u.href, size, time: Date.now() });
}, { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] }, ['responseHeaders']);

api.tabs.onRemoved.addListener((tabId) => {
  captures.delete(tabId);
  tabUrls.delete(tabId);
  persistCaptures();
});

api.tabs.onUpdated.addListener((tabId, change) => {
  if (!change.url) return;
  const clean = change.url.split('#')[0];
  if (tabUrls.get(tabId) !== clean) {
    // New page (or SPA route): streams captured earlier belong to the old view.
    capturesReady.then(() => {
      if (tabUrls.has(tabId)) { captures.delete(tabId); persistCaptures(); }
      tabUrls.set(tabId, clean);
    });
  }
});

async function getCaptured(tabId) {
  await capturesReady;
  return [...(captures.get(tabId) || [])];
}

/* ------------------------------------------------------------------ */
/* Talking to the content script                                       */
/* ------------------------------------------------------------------ */

async function ensureContent(tabId, frameId = 0) {
  try {
    const r = await api.tabs.sendMessage(tabId, { type: 'SNAPGRAB_PING' }, { frameId });
    if (r?.ok) return true;
  } catch { /* not injected yet (tab opened before install, or a sub-frame) */ }
  try {
    await api.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['content.js'] });
    return true;
  } catch {
    return false;
  }
}

let toastsEnabled = true;

function toast(tabId, data) {
  if (!toastsEnabled && data.state !== 'confirm') return;
  // Progress for a running queue gets a Cancel button (see SNAPGRAB_CANCEL).
  if (data.state === 'busy' && !data.cancellable) {
    const job = typeof tabJobs !== 'undefined' && tabJobs.get(tabId);
    if (job && !job.cancelled && !job.finished) data = { ...data, cancellable: true };
  }
  api.tabs.sendMessage(tabId, { type: 'SNAPGRAB_TOAST', toast: data }, { frameId: 0 }).catch(() => {});
}

function keepAlive(tabId, on) {
  api.tabs.sendMessage(tabId, { type: 'SNAPGRAB_KEEPALIVE', on }, { frameId: 0 }).catch(() => {});
  updateSelfKeepAlive();
}

/*
 * The page's heartbeat stops if its tab is closed mid-queue, so SnapGrab also keeps itself awake
 * while it has work: Chrome resets the service worker's idle timer on extension API calls;
 * Firefox's event page stays up while it receives messages, sent by a keep-alive frame inside it.
 */
let selfKeepTimer = null;
let selfKeepFrame = null;
/**
 * Chromium browsers (Chrome, Edge, Brave, Vivaldi, Opera…) let an extension hide the download
 * bubble/shelf (downloads.setUiOptions, "downloads.ui" permission). Hide it while a queue whose
 * setting asks for it is running, and show it again when the last one ends. The browser hides it
 * for every download in that time. Firefox has no such API (about:config
 * browser.download.alwaysOpenPanel is the user's own switch there).
 */
let downloadUiHidden = false;
function syncDownloadUi() {
  if (typeof api.downloads?.setUiOptions !== 'function') return;
  const hide = typeof jobs !== 'undefined' && [...jobs.values()].some((j) => j.hideBubble && !j.finished);
  if (hide === downloadUiHidden) return;
  downloadUiHidden = hide;
  api.downloads.setUiOptions({ enabled: !hide }).catch?.(() => {});
}
// A restarted worker has no queues: make sure the bubble isn't left hidden.
if (typeof api.downloads?.setUiOptions === 'function') {
  downloadUiHidden = true;
  setTimeout(syncDownloadUi, 0);
}

function updateSelfKeepAlive() {
  syncDownloadUi();
  const busy = (typeof jobs !== 'undefined' && jobs.size > 0) || scanning.size > 0;
  if (busy && !selfKeepTimer) {
    selfKeepTimer = setInterval(() => { api.runtime.getPlatformInfo?.().catch?.(() => {}); }, 20000);
    if (typeof document !== 'undefined' && document.body && !selfKeepFrame) {
      selfKeepFrame = document.createElement('iframe');
      selfKeepFrame.src = api.runtime.getURL('keepalive/keepalive.html');
      document.body.appendChild(selfKeepFrame);
    }
  } else if (!busy && selfKeepTimer) {
    clearInterval(selfKeepTimer);
    selfKeepTimer = null;
    selfKeepFrame?.remove();
    selfKeepFrame = null;
  }
}

async function flashBadge(tabId, text, color) {
  try {
    await api.action.setBadgeBackgroundColor({ tabId, color });
    await api.action.setBadgeText({ tabId, text });
    setTimeout(() => api.action.setBadgeText({ tabId, text: '' }).catch(() => {}), 4000);
  } catch { /* tab gone */ }
}

/* ------------------------------------------------------------------ */
/* The grab action                                                     */
/* ------------------------------------------------------------------ */

const scanning = new Map(); // tabId -> promise of the grab being scanned on that tab

/**
 * Grabs on one tab run their scans one after another (a second right-click waits instead of
 * being refused); their downloads then join that tab's queue (downloadAll).
 */
async function runGrab(tab, opts) {
  if (!tab?.id) return { ok: false, error: 'No active tab.' };
  if (!/^(https?|file):/i.test(tab.url || '')) {
    flashBadge(tab.id, '!', '#ef4444');
    return { ok: false, error: 'This page is protected by the browser; SnapGrab cannot read it.' };
  }
  if (opts.audioOnly && !isYouTubeUrl(tab.url)) {
    return { ok: false, error: 'Audio downloads work on YouTube videos.' };
  }
  const prev = scanning.get(tab.id) || Promise.resolve();
  const p = prev.catch(() => {}).then(() => grabOnce(tab, opts));
  scanning.set(tab.id, p);
  try {
    return await p;
  } finally {
    if (scanning.get(tab.id) === p) scanning.delete(tab.id);
    updateSelfKeepAlive();
  }
}

async function grabOnce(tab, opts) {
  let handedOff = false;
  try {
    const settings = await getSettings();
    toastsEnabled = settings.showToasts;
    const frameId = opts.frameId || 0;
    const busy = tabJobs.has(tab.id); // a queue is already downloading here: keep its progress on screen

    const injected = await ensureContent(tab.id, 0);
    if (frameId) await ensureContent(tab.id, frameId);
    if (!injected) {
      flashBadge(tab.id, '!', '#ef4444');
      return { ok: false, error: 'SnapGrab cannot access this page. Check the extension\'s site access.' };
    }

    // Heartbeats from the page keep this worker alive through long scans and downloads
    // (an idle MV3 service worker is stopped after ~30 s, killing the job mid-way).
    keepAlive(tab.id, true);
    if (!busy) toast(tab.id, { state: 'busy', text: 'Getting things ready…' });

    let res;
    try {
      res = await api.tabs.sendMessage(tab.id, { type: 'SNAPGRAB_COLLECT', opts, settings }, { frameId });
    } catch (e) {
      res = { error: String(e?.message || e) };
    }
    if (!res || res.error) {
      toast(tab.id, { state: 'error', text: `SnapGrab: ${res?.error || 'Scan failed.'}` });
      return { ok: false, error: res?.error || 'Scan failed.' };
    }
    if (res.cancelled) {
      if (!busy) toast(tab.id, { state: 'info', text: 'SnapGrab: Cancelled.' });
      return { ok: false, error: 'Cancelled.' };
    }

    res.pageUrl = tab.url;
    let { items, unresolved } = await resolveBlobVideos(tab.id, res);
    ({ items, unresolved } = await routeToHelper(tab, opts, settings, res, items, unresolved));
    if (!items.length) {
      const why = opts.audioOnly
        ? 'Audio downloads work on YouTube videos.'
        : unresolved
          ? 'This video streams in pieces. Play it for a few seconds, then try again.'
          : 'No downloadable media found here.';
      toast(tab.id, { state: 'error', text: `SnapGrab: ${why}` });
      flashBadge(tab.id, '0', '#64748b');
      return { ok: false, error: why };
    }

    const { fresh, skipped } = await dropDuplicates(items, res, settings);
    if (!fresh.length) {
      const one = items.length === 1;
      const noun = one ? (items[0].kind === 'image' ? 'This image' : items[0].kind === 'audio' ? 'This audio' : 'This video') : `All ${items.length}`;
      const why = skipped.queued === skipped.total
        ? `${noun} ${one ? 'is' : 'are'} already in the download queue.`
        : `${noun} ${one ? 'was' : 'were'} already downloaded. Nothing new to save.`;
      toast(tab.id, { state: 'info', text: `SnapGrab: ${why}` });
      return { ok: false, error: why };
    }
    if (res.needsConfirm && fresh.length > 1) {
      const n = fresh.length;
      const what = opts.audioOnly ? `the audio of ${n} videos` : `${n} videos`;
      const extra = skipped.total ? ` (${skipped.total} already downloaded or queued will be skipped)` : '';
      let ok = false;
      try {
        ok = await api.tabs.sendMessage(tab.id, { type: 'SNAPGRAB_CONFIRM', text: `Download ${what} from this page?${extra}`, okLabel: `Download ${n}` }, { frameId: 0 });
      } catch { /* tab gone */ }
      if (!ok) {
        if (!busy) toast(tab.id, { state: 'info', text: 'SnapGrab: Cancelled.' });
        return { ok: false, error: 'Cancelled.' };
      }
    }

    handedOff = true; // the tab's queue turns the heartbeat off when it finishes
    return downloadAll(tab.id, fresh, res, settings, unresolved, skipped.total);
  } finally {
    if (!handedOff && !tabJobs.has(tab.id)) keepAlive(tab.id, false);
  }
}

/**
 * Decide which items the SnapGrab Helper (local yt-dlp) should handle instead of the built-in
 * downloader. Helper items look like {kind, helper: {url, audioOnly}} and are saved by yt-dlp.
 * YouTube is always built in (video and audio-only) and never handed to the helper.
 *  - audio-only: YouTube only (built in, M4A).
 *  - 'prefer':   other streamed video (HLS / DASH / blob players) goes to yt-dlp.
 *  - 'fallback': yt-dlp is tried on the page (or link) when SnapGrab found no media or only
 *                unresolved streaming players; failed stream downloads also retry with it.
 */
async function routeToHelper(tab, opts, settings, res, items, unresolved) {
  const mode = settings.helperMode || 'fallback';
  const pageUrl = opts.linkUrl && /^https?:/i.test(opts.linkUrl) ? opts.linkUrl : tab.url;
  const ready = async () => mode !== 'off' && helperUsable(await helperStatus());
  const storeId = tab.cookieStoreId;

  if (opts.audioOnly) {
    const yt = items.filter((i) => i.stream?.type === 'youtube');
    return { items: yt.map((i) => ({ ...i, kind: 'audio', audioOnly: true })), unresolved: yt.length ? 0 : 'audio-youtube-only' };
  }
  if (items.length && items.every((i) => i.stream?.type === 'youtube')) return { items, unresolved };

  if (mode === 'prefer' && items.some((i) => i.stream) && (await ready())) {
    let pageAdded = false;
    const out = [];
    for (const i of items) {
      if (!i.stream || i.stream.type === 'youtube') { out.push(i); continue; }
      if (!pageAdded) {
        pageAdded = true;
        out.push({ kind: 'video', url: pageUrl, helper: { url: pageUrl, storeId, ...manifestFallback(i, pageUrl) } });
      }
    }
    return { items: out, unresolved };
  }

  const onlyStreamsMissing = unresolved && !items.some((i) => i.kind === 'video');
  if ((!items.length || onlyStreamsMissing) && (await ready())) {
    return { items: [...items, { kind: 'video', url: pageUrl, helper: { url: pageUrl, storeId, probe: !items.length } }], unresolved: 0 };
  }
  return { items, unresolved };
}

/** For a captured HLS/DASH stream: let yt-dlp fetch the manifest itself if it doesn't support the page. */
function manifestFallback(item, pageUrl) {
  const list = item?.stream?.type === 'manifest' ? (item.stream.candidates || []) : [];
  return list.length ? { fallbackUrls: list.slice(0, 8), referer: pageUrl, title: item.stream.title || '' } : {};
}

/**
 * The best captured manifest for yt-dlp: a DASH .mpd or an HLS master playlist (it lists every
 * quality, so yt-dlp can honour the quality setting); else the newest playlist. Same rule as the engine.
 */
async function pickManifest(urls) {
  const dash = urls.find((u) => /\.mpd(?:$|[?#])/i.test(u));
  if (dash) return dash;
  for (const url of urls) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000);
      const text = await fetch(url, { credentials: 'omit', signal: ctl.signal }).then((r) => (r.ok ? r.text() : ''));
      clearTimeout(timer);
      if (text.startsWith('#EXTM3U') && text.includes('#EXT-X-STREAM-INF')) return url;
    } catch { /* try the next one */ }
  }
  return urls[0];
}

/**
 * Swap blob: video placeholders for something downloadable, keeping gallery order:
 * a captured HLS/DASH manifest (assembled by the stream engine) or a captured progressive file.
 */
async function resolveBlobVideos(tabId, res) {
  const have = new Set(res.items.map((i) => i.url));
  const captured = (await getCaptured(tabId)).reverse(); // newest first
  const manifests = captured.filter((c) => c.manifest).map((c) => c.url);
  const files = captured.filter((c) => !c.manifest && !have.has(c.url));
  const manifestItem = (name) => ({
    url: manifests[0], kind: 'video', name: name || res.title || null,
    stream: { type: 'manifest', candidates: manifests.slice(0, 8), title: res.title || '' }
  });

  const items = [];
  let unresolved = 0;
  let manifestUsed = false;
  for (const it of res.items) {
    if (!it.blob) { items.push(it); continue; }
    if (manifests.length && !manifestUsed) {
      items.push(manifestItem(it.name));
      manifestUsed = true;
      continue;
    }
    const c = files.shift();
    if (c) items.push({ url: c.url, kind: 'video', name: it.name });
    else unresolved++;
  }
  // A whole-page scan also takes any other streams the page played.
  if (res.scope === 'page') {
    for (const c of files) items.push({ url: c.url, kind: 'video', name: null });
    if (manifests.length && !manifestUsed) items.push(manifestItem(null));
  }
  return { items, unresolved };
}

/* ------------------------------------------------------------------ */
/* Downloads                                                           */
/* ------------------------------------------------------------------ */

const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
  'image/heic': 'heic', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'video/ogg': 'ogv', 'video/x-matroska': 'mkv', 'video/x-m4v': 'm4v'
};
const KNOWN_EXT = /^(jpe?g|jfif|png|gif|webp|avif|bmp|svg|heic|mp4|m4v|webm|mov|mkv|ogv)$/i;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i;

function sanitizeSegment(s, max = 80) {
  let out = String(s || '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}._\-@()[\]',!&+ ]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[.\s_]+|[.\s_]+$/g, '')
    .slice(0, max)
    .replace(/[.\s]+$/g, '');
  if (!out || RESERVED.test(out)) out = `_${out || 'file'}`;
  return out;
}

function folderParts(kind, settings, group) {
  const parts = String(settings.baseFolder || 'SnapGrab')
    .split(/[\\/]+/)
    .map((p) => sanitizeSegment(p, 60))
    .filter((p) => p && p !== '_file');
  if (!parts.length) parts.push('SnapGrab');
  if (settings.folderMode === 'separate') parts.push(kind === 'video' ? 'Videos' : kind === 'audio' ? 'Audio' : 'Images');
  if (settings.groupBySite) {
    if (group?.site) parts.push(sanitizeSegment(group.site, 60));
    if (group?.user) parts.push(sanitizeSegment(group.user, 60));
  }
  return parts;
}

function extensionFor(item) {
  const { url, kind } = item;
  if (url.startsWith('data:')) {
    const mime = (url.slice(5).split(/[;,]/)[0] || '').toLowerCase();
    return MIME_EXT[mime] || (kind === 'video' ? 'mp4' : 'jpg');
  }
  try {
    const u = new URL(url);
    for (const key of ['format', 'fm', 'ext']) {
      const v = u.searchParams.get(key);
      if (v && KNOWN_EXT.test(v)) return v.toLowerCase().replace('jpeg', 'jpg');
    }
    const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (m && KNOWN_EXT.test(m[1])) return m[1].toLowerCase().replace('jpeg', 'jpg');
  } catch { /* fall through */ }
  return kind === 'video' ? 'mp4' : 'jpg';
}

function baseNameFor(item, index, res) {
  if (item.name) return sanitizeSegment(item.name);
  if (!item.url.startsWith('data:')) {
    try {
      const last = decodeURIComponent(new URL(item.url).pathname.split('/').filter(Boolean).pop() || '');
      const stem = last.replace(/\.[a-z0-9]{2,5}$/i, '');
      if (stem && stem.length >= 3) return sanitizeSegment(stem);
    } catch { /* fall through */ }
  }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return sanitizeSegment(`${res.group?.site || 'media'}_${stamp}_${index + 1}`);
}

/** Firefox cannot download data: URLs; convert them to object URLs (event pages have a DOM). */
async function toDownloadableUrl(url) {
  if (!url.startsWith('data:') || typeof URL.createObjectURL !== 'function' || !globalThis.browser) {
    return { url, revoke: null };
  }
  const blob = await (await fetch(url)).blob();
  const objectUrl = URL.createObjectURL(blob);
  return { url: objectUrl, revoke: objectUrl };
}

/* ------------------------------------------------------------------ */
/* Stream jobs (YouTube / HLS / DASH)                                  */
/* Chrome: engine runs in an offscreen document (service workers have  */
/* no Blob URLs). Firefox: engine is loaded into this background page. */
/* ------------------------------------------------------------------ */

const LOCAL_ENGINE = typeof globalThis.SnapGrabEngine?.runJob === 'function' && typeof document !== 'undefined';
const streamProgress = new Map(); // engine job id -> progress callback
let streamSeq = 0;
let activeStreams = 0;
let offscreenReady = null;

async function ensureOffscreen() {
  if (offscreenReady) return offscreenReady;
  offscreenReady = (async () => {
    const existing = await api.runtime.getContexts?.({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []);
    if (existing?.length) return;
    await api.offscreen.createDocument({
      url: 'offscreen/offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Download streamed video segments and merge them into a single file.'
    });
  })();
  try { await offscreenReady; } catch (e) { offscreenReady = null; throw e; }
  return offscreenReady;
}

async function releaseStreamUrls(urls) {
  if (!urls.length) return;
  if (LOCAL_ENGINE) { urls.forEach((u) => URL.revokeObjectURL(u)); return; }
  try { await api.runtime.sendMessage({ target: 'offscreen', type: 'SNAPGRAB_JOB_REVOKE', urls }); } catch { /* closed */ }
  if (!activeStreams) {
    offscreenReady = null;
    api.offscreen.closeDocument().catch(() => {});
  }
}

/**
 * YouTube's player response for one video, asked from the YouTube tab (the API refuses
 * extension-origin requests). Without a usable tab the engine asks YouTube itself.
 */
async function askTabForPlayer(tabId, videoId) {
  const r = await api.tabs.sendMessage(tabId, { type: 'SNAPGRAB_YT_PLAYER', videoId }, { frameId: 0 });
  if (r && !r.error) return r;
  if (r?.error && r.error !== 'not-youtube') throw new Error(r.error);
  return null;
}

let ytOwnTab = null; // a background YouTube tab SnapGrab opened itself; closed when the queues finish

/**
 * Another tab where SnapGrab can talk to YouTube's player API (the page's own origin): an open
 * YouTube tab, else a small YouTube page SnapGrab opens in the background. (Asking from the
 * extension itself is refused with HTTP 403, as tested in Firefox.)
 */
async function youtubeTabFor(excludeId) {
  try {
    const tabs = await api.tabs.query({ url: ['*://www.youtube.com/*', '*://m.youtube.com/*', '*://music.youtube.com/*'] });
    for (const t of tabs) {
      if (t.id === excludeId || t.discarded || t.status !== 'complete') continue;
      if (await ensureContent(t.id, 0)) return t.id;
    }
  } catch { /* none usable */ }
  if (ytOwnTab != null) {
    try { await api.tabs.get(ytOwnTab); return ytOwnTab; } catch { ytOwnTab = null; }
  }
  try {
    const t = await api.tabs.create({ url: 'https://www.youtube.com/robots.txt', active: false });
    ytOwnTab = t.id;
    await new Promise((resolve) => {
      const done = () => { api.tabs.onUpdated.removeListener(onUpd); clearTimeout(timer); resolve(); };
      const onUpd = (id, info) => { if (id === t.id && info.status === 'complete') done(); };
      const timer = setTimeout(done, 15000);
      api.tabs.onUpdated.addListener(onUpd);
    });
    return (await ensureContent(t.id, 0)) ? t.id : null;
  } catch {
    return null;
  }
}

function closeOwnYouTubeTab() {
  if (ytOwnTab == null || jobs.size) return;
  api.tabs.remove(ytOwnTab).catch(() => {});
  ytOwnTab = null;
}

/**
 * YouTube's player response for one video, asked from a YouTube tab (the API refuses
 * extension-origin requests): the grab's own tab, or, if that was closed or left YouTube,
 * another one. Without any, the engine asks YouTube itself.
 */
async function youtubePlayerFor(tabId, stream) {
  if (stream.player) return stream;
  const rethrow = (e) => { if (/rate-limiting|refused/i.test(String(e?.message))) throw e; };
  try {
    const player = await askTabForPlayer(tabId, stream.videoId);
    if (player) return { ...stream, player };
  } catch (e) { rethrow(e); }
  const other = await youtubeTabFor(tabId);
  if (other != null) {
    try {
      const player = await askTabForPlayer(other, stream.videoId);
      if (player) return { ...stream, player };
    } catch (e) { rethrow(e); }
  }
  return stream;
}

function cancelledError() {
  const e = new Error('Cancelled');
  e.name = 'Cancelled';
  return e;
}
const isCancelled = (e) => e?.name === 'Cancelled' || e?.name === 'AbortError';

/** Run one stream download; resolves {title, author, id, files:[{url, ext, suffix}]}. */
async function runStreamJob(item, settings, onProgress, tabId, owner = {}) {
  const stream = item.stream?.type === 'youtube' ? await youtubePlayerFor(tabId, item.stream) : item.stream;
  if (owner.cancelled) throw cancelledError();
  const job = { id: ++streamSeq, stream, maxHeight: Number(settings.maxVideoHeight) || 1080, audioOnly: !!item.audioOnly };
  activeStreams++;
  try {
    if (LOCAL_ENGINE) {
      const ctl = new AbortController();
      owner.abort = () => ctl.abort();
      const res = await globalThis.SnapGrabEngine.runJob(job, { maxHeight: job.maxHeight, audioOnly: job.audioOnly, onProgress, signal: ctl.signal });
      return {
        ...res,
        files: res.files.map((f) => ({ url: URL.createObjectURL(new Blob(f.parts, { type: f.mime })), ext: f.ext, suffix: f.suffix || '' }))
      };
    }
    await ensureOffscreen();
    streamProgress.set(job.id, onProgress);
    owner.abort = () => api.runtime.sendMessage({ target: 'offscreen', type: 'SNAPGRAB_JOB_CANCEL', jobId: job.id }).catch(() => {});
    const res = await api.runtime.sendMessage({ target: 'offscreen', type: 'SNAPGRAB_JOB_RUN', job });
    if (res?.cancelled) throw cancelledError();
    if (!res || res.error) throw new Error(res?.error || 'The video download failed.');
    return res;
  } finally {
    owner.abort = null;
    streamProgress.delete(job.id);
    activeStreams--;
  }
}

/** "17.3 MB" style size; MB with one decimal below 100 MB, GB above 1 GB. */
function fmtSize(n) {
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(2)} GB`;
  return `${(n / 1048576).toFixed(n < 104857600 ? 1 : 0)} MB`;
}

/** Track bytes received for the current item; returns smoothed speed in bytes/s (0 until known). */
function sampleSpeed(job, bytes) {
  const now = Date.now();
  const s = job.speed || (job.speed = { t: now, b: bytes, rate: 0 });
  if (bytes < s.b) { s.t = now; s.b = bytes; s.rate = 0; return 0; } // a new item started
  const dt = (now - s.t) / 1000;
  if (dt >= 0.8) {
    const r = (bytes - s.b) / dt;
    s.rate = s.rate ? s.rate * 0.6 + r * 0.4 : r;
    s.t = now;
    s.b = bytes;
  }
  return s.rate;
}

/**
 * The one progress message for video / audio downloads: a friendly line, the title, and a bar.
 * frac is this item's progress (0..1); a list shows "Video 2 of 7" and an overall bar.
 * bytes: {done, total?, speed?} adds "17.0 of 25.0 MB · 3.2 MB/s" when known.
 * How the file is made (separate streams, merging, yt-dlp) stays out of sight.
 */
function mediaToast(job, frac, { finishing = false, bytes = null } = {}) {
  const now = Date.now();
  if (!finishing && frac > 0 && frac < 1 && now - (job.lastToast || 0) < 300) return;
  job.lastToast = now;
  const audio = !!job.audioOnly;
  const pct = Math.max(0, Math.min(99, Math.floor(frac * 100)));
  const count = job.mediaCount || 1;
  const index = job.mediaIndex || 0;
  let size = '';
  if (bytes?.done && !finishing) {
    size = bytes.total > bytes.done ? ` · ${fmtSize(bytes.done)} of ${fmtSize(bytes.total)}` : ` · ${fmtSize(bytes.done)}`;
    if (bytes.speed > 1024) size += ` · ${fmtSize(bytes.speed)}/s`;
  }
  let text;
  if (count > 1) {
    text = `${audio ? 'Track' : 'Video'} ${index + 1} of ${count} · ${finishing ? 'almost done' : `${pct}%`}${size}`;
  } else if (finishing) {
    text = 'Almost done…';
  } else if (pct < 1 && !size) {
    text = audio ? 'Getting your audio…' : 'Getting your video…';
  } else {
    const phrase = pct < 30 ? 'Downloading' : pct < 75 ? 'Going strong' : 'Almost there';
    text = `${phrase}… ${pct}%${size}`;
  }
  const t = job.streamTitle || '';
  toast(job.tabId, {
    state: 'busy',
    text,
    sub: t.length > 70 ? `${t.slice(0, 67)}…` : t,
    progress: count > 1 ? (index + (finishing ? 1 : frac)) / count : (finishing ? 1 : frac)
  });
}

function streamToast(job, title, p) {
  if (p.phase === 'start') mediaToast(job, job.streamFrac || 0);
  else if (p.phase === 'merge') mediaToast(job, 1, { finishing: true });
  else if (p.phase === 'download' && p.total) {
    // Parallel parts raise the total as they start; never let the number step back.
    job.streamFrac = Math.max(job.streamFrac || 0, p.done / p.total);
    const got = p.bytes ?? 0;
    mediaToast(job, job.streamFrac, { bytes: got ? { done: got, total: p.bytesTotal || 0, speed: sampleSpeed(job, got) } : null });
  }
}

/* ------------------------------------------------------------------ */
/* SnapGrab Helper: optional native host that runs the user's yt-dlp   */
/* (helper/snapgrab_helper.py, registered by helper/install.ps1|sh).   */
/* ------------------------------------------------------------------ */

const HELPER_HOST = 'dev.snapgrab.helper';
let helperInfo = null;
let helperInfoAt = 0;
let helperSeq = 0;

const helperUsable = (info) => !!(info?.installed && info.ytdlp);

/** {installed, version, ytdlp:{version}|null, ffmpeg, downloads} or {installed:false, error}. Cached for a minute. */
async function helperStatus(force = false) {
  if (!force && helperInfo && Date.now() - helperInfoAt < 60_000) return helperInfo;
  if (typeof api.runtime.connectNative !== 'function') return { installed: false, error: 'Native messaging is unavailable.' };
  helperInfo = await new Promise((resolve) => {
    let port;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { port?.disconnect(); } catch { /* already closed */ }
      resolve(v);
    };
    try {
      port = api.runtime.connectNative(HELPER_HOST);
    } catch (e) {
      finish({ installed: false, error: String(e?.message || e) });
      return;
    }
    port.onMessage.addListener((m) => { if (m?.type === 'hello') finish({ installed: true, ...m }); });
    port.onDisconnect.addListener((p) => finish({ installed: false, error: api.runtime.lastError?.message || p?.error?.message || 'Not installed.' }));
    port.postMessage({ type: 'hello' });
    setTimeout(() => finish({ installed: false, error: 'The helper did not answer.' }), 20_000);
  });
  helperInfoAt = Date.now();
  return helperInfo;
}

/** Cookies yt-dlp needs for a logged-in site. Never for YouTube/Google (they push yt-dlp onto PO-token clients). */
async function cookiesFor(url, storeId) {
  let host;
  try { host = new URL(url).hostname; } catch { return []; }
  if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|google\.com)$/i.test(host) || !api.cookies) return [];
  try {
    const list = await api.cookies.getAll(storeId ? { url, storeId } : { url });
    return list.map((c) => ({
      domain: c.hostOnly ? c.domain : (c.domain.startsWith('.') ? c.domain : `.${c.domain}`),
      path: c.path, secure: c.secure, expires: c.expirationDate ? Math.floor(c.expirationDate) : 0,
      name: c.name, value: c.value
    }));
  } catch {
    return [];
  }
}

/** One yt-dlp download through the helper; resolves {files, title}. Progress arrives as it runs. */
function runHelperJob(req, onProgress, owner = {}) {
  return new Promise((resolve, reject) => {
    const id = ++helperSeq;
    let port;
    let settled = false;
    const end = (fn, v) => {
      if (settled) return;
      settled = true;
      try { port.disconnect(); } catch { /* closed */ }
      fn(v);
    };
    try {
      port = api.runtime.connectNative(HELPER_HOST);
    } catch {
      reject(new Error('The SnapGrab Helper is not installed.'));
      return;
    }
    port.onMessage.addListener((m) => {
      if (m?.id !== id) return;
      if (m.type === 'progress') onProgress?.(m);
      else if (m.type === 'done') (m.ok ? end(resolve, m) : end(reject, new Error(m.error || 'yt-dlp failed.')));
    });
    port.onDisconnect.addListener((p) => end(reject, new Error(api.runtime.lastError?.message || p?.error?.message || 'The SnapGrab Helper stopped unexpectedly.')));
    owner.abort = () => { try { port.postMessage({ type: 'cancel', id }); } catch { /* closed */ } end(reject, cancelledError()); };
    port.postMessage({ type: 'download', id, ...req });
  });
}

function helperToast(job, p) {
  if (p.title) job.streamTitle = p.title;
  if (p.phase === 'start') { job.helperFrac = 0; mediaToast(job, 0); return; }
  if (p.phase === 'post') { mediaToast(job, 1, { finishing: true }); return; }
  if (p.phase === 'download' && p.total) {
    // yt-dlp fetches the (big) video and then the (small) audio as separate parts: map them onto
    // 0–85 % and 85–99 % so the user sees one number that only goes up.
    const f = p.done / p.total;
    const frac = job.audioOnly ? f : (p.part || 0) === 0 ? f * 0.85 : 0.85 + f * 0.14;
    job.helperFrac = Math.max(job.helperFrac || 0, Math.min(0.99, frac));
    mediaToast(job, job.helperFrac, { bytes: { done: p.done, total: p.total, speed: p.speed || 0 } });
  }
}

/** Run a helper item inside a download job; files are written by yt-dlp itself. */
async function runHelperItem(job, item, settings, group, where = {}) {
  const h = item.helper;
  const kind = h.audioOnly ? 'audio' : 'video';
  const req = {
    url: h.url,
    audioOnly: !!h.audioOnly,
    audioFormat: settings.audioFormat === 'mp3' ? 'mp3' : 'm4a',
    maxHeight: Number(settings.maxVideoHeight) || 1080,
    folder: folderParts(kind, settings, group)
  };
  if (settings.helperCookies) req.cookies = await cookiesFor(h.url, h.storeId);
  job.streamTitle = h.title || '';
  job.audioOnly = !!h.audioOnly;
  job.helperFrac = 0;
  mediaToast(job, 0);
  let out;
  try {
    try {
      out = await runHelperJob(req, (p) => helperToast(job, p), job.current || {});
    } catch (e) {
      // yt-dlp has no extractor for this page: hand it the stream SnapGrab captured instead.
      if (!h.fallbackUrls?.length || !/Unsupported URL/i.test(String(e?.message || e))) throw e;
      const manifest = await pickManifest(h.fallbackUrls);
      const retry = { ...req, url: manifest, referer: h.referer, title: h.title || '' };
      if (settings.helperCookies) retry.cookies = await cookiesFor(manifest, h.storeId);
      out = await runHelperJob(retry, (p) => helperToast(job, p), job.current || {});
    }
  } catch (e) {
    const msg = String(e?.message || e);
    if (/Unsupported URL/i.test(msg)) throw new Error(h.probe ? 'No downloadable media found here (yt-dlp doesn\'t support this page either).' : 'yt-dlp doesn\'t support this page.');
    if (/logged-in|login|cookies/i.test(msg) && !settings.helperCookies) throw new Error(`${msg.split('. ')[0]}. Turn on “Use this site's login” in SnapGrab settings and try again.`);
    throw e;
  }
  const n = Math.max(1, out.files?.length || 0);
  job.total += n - 1;
  job.done += n;
  if (out.existing) job.existing = (job.existing || 0) + n;
  else {
    for (const rel of out.files || []) {
      addLibraryEntry({
        title: out.title || h.title || rel.split('/').pop(), kind, site: where.site || siteOf(h.url), page: where.page || h.url,
        path: rel, relative: true, size: null, did: null, listed: false, via: 'helper'
      });
    }
  }
  job.helperFolder = out.files?.[0]?.split('/').slice(0, -1).join('/');
}

/** Where a failed built-in stream download can be retried with yt-dlp, if anywhere. */
function helperFallbackFor(item, res, err) {
  if (/DRM|Live streams|premieres/i.test(String(err?.message || err))) return null;
  if (item.stream?.type === 'youtube') return null; // YouTube is built in only
  if (res.pageUrl && /^https?:/i.test(res.pageUrl)) return { url: res.pageUrl, audioOnly: !!item.audioOnly, ...manifestFallback(item, res.pageUrl) };
  return null;
}

/**
 * Start a download without letting one stuck request freeze the batch: Chrome can leave the
 * downloads.download() promise pending (seen with servers that answer 4xx), so give up after 15 s
 * (well inside the service worker's 30 s idle limit; the content-script heartbeat covers the rest).
 */
function startDownload(options) {
  return Promise.race([
    api.downloads.download(options),
    new Promise((_, reject) => setTimeout(() => reject(new Error('Download did not start in time')), 15_000))
  ]);
}

/* ------------------------------------------------------------------ */
/* Download history: never save the same thing twice                  */
/* ------------------------------------------------------------------ */

const HISTORY_KEY = 'snapgrabHistory';
const HISTORY_MAX = 5000;
const inflight = new Set(); // keys queued or downloading right now, across all tabs
let history = null;         // Map key -> {id: downloadId|null, t}
let historyTimer = null;

async function loadHistory() {
  if (history) return history;
  try {
    const { [HISTORY_KEY]: stored } = await api.storage.local.get(HISTORY_KEY);
    history = new Map(Object.entries(stored || {}));
  } catch {
    history = new Map();
  }
  return history;
}

function saveHistory() {
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => {
    while (history.size > HISTORY_MAX) history.delete(history.keys().next().value);
    api.storage.local.set({ [HISTORY_KEY]: Object.fromEntries(history) }).catch(() => {});
  }, 500);
}

async function recordDownloaded(key, downloadId) {
  if (!key) return;
  await loadHistory();
  history.delete(key); // re-insert: newest last, oldest dropped first
  history.set(key, { id: downloadId ?? null, t: Date.now() });
  saveHistory();
}

/* Library: what the History panel / sidebar lists (separate from the duplicate check above) */
const LIBRARY_KEY = 'snapgrabLibrary';
const LIBRARY_MAX = 3000;
let library = null; // array, oldest first
let libraryTimer = null;
const downloadMeta = new Map(); // downloadId -> library entry draft, until the download finishes

async function loadLibrary() {
  if (library) return library;
  try {
    const { [LIBRARY_KEY]: stored } = await api.storage.local.get(LIBRARY_KEY);
    library = Array.isArray(stored) ? stored : [];
  } catch {
    library = [];
  }
  return library;
}

function saveLibrary() {
  clearTimeout(libraryTimer);
  libraryTimer = setTimeout(() => {
    if (library.length > LIBRARY_MAX) library.splice(0, library.length - LIBRARY_MAX);
    api.storage.local.set({ [LIBRARY_KEY]: library }).catch(() => {});
  }, 400);
}

async function addLibraryEntry(entry) {
  await loadLibrary();
  library.push({ uid: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), t: Date.now(), ...entry });
  saveLibrary();
}

/** A browser download finished: read its final path and size before the list entry may be erased. */
async function recordLibraryDownload(downloadId, meta, listed) {
  let d = null;
  try { [d] = await api.downloads.search({ id: downloadId }); } catch { /* not searchable here */ }
  const size = d?.fileSize > 0 ? d.fileSize : d?.totalBytes > 0 ? d.totalBytes : null;
  await addLibraryEntry({ ...meta, did: downloadId, path: d?.filename || meta.path || null, size, listed, via: 'browser' });
}

function siteOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36) + str.length.toString(36);
}

// CDNs whose file path already names the media (the query only carries size/signature parameters).
const PATH_ONLY_HOSTS = /(^|\.)(cdninstagram\.com|fbcdn\.net|twimg\.com|ytimg\.com|googleusercontent\.com|redd\.it|pinimg\.com)$/i;

/** What makes two downloads "the same", or null when it can't be told (page blob: data). */
function itemKey(item, res) {
  if (item.stream?.type === 'youtube') return `yt:${item.stream.videoId}:${item.audioOnly ? 'a' : 'v'}`;
  if (item.helper) return `h:${item.helper.audioOnly ? 'a' : 'v'}:${item.helper.url}`;
  const url = item.stream?.type === 'manifest' ? item.stream.candidates?.[0] || item.url : item.url;
  if (!url || url.startsWith('blob:')) return null;
  if (url.startsWith('data:')) return `d:${fnv(url)}`;
  try {
    const u = new URL(url);
    const keepQuery = !PATH_ONLY_HOSTS.test(u.hostname) && item.stream?.type !== 'manifest';
    return `u:${u.origin}${u.pathname}${keepQuery ? u.search : ''}`;
  } catch {
    return `u:${url}`;
  }
}

/** True if this was saved before and the file is still there (as far as the browser knows). */
async function alreadyDownloaded(key) {
  const rec = (await loadHistory()).get(key);
  if (!rec) return false;
  if (rec.id == null) return true; // saved by the helper: the browser doesn't track it
  try {
    const [d] = await api.downloads.search({ id: rec.id });
    // Not in the browser's list any more (download history cleared): trust our record.
    if (!d) return true;
    if (d.state === 'complete' && d.exists !== false) return true;
  } catch {
    return true;
  }
  history.delete(key); // deleted from disk or never finished: allow it again
  saveHistory();
  return false;
}

/** Split items into new ones and ones already downloaded / already queued. */
async function dropDuplicates(items, res, settings) {
  const fresh = [];
  const seen = new Set();
  const skipped = { total: 0, queued: 0 };
  for (const item of items) {
    const key = itemKey(item, res);
    if (key) {
      if (seen.has(key)) continue; // listed twice on this page
      seen.add(key);
      if (inflight.has(key)) { skipped.total++; skipped.queued++; continue; }
      if (settings.skipDownloaded !== false && (await alreadyDownloaded(key))) { skipped.total++; continue; }
    }
    fresh.push({ ...item, key });
  }
  return { fresh, skipped };
}

/* ------------------------------------------------------------------ */
/* Download queue: one per tab. A new grab on a tab that is still      */
/* downloading joins the end of its queue.                             */
/* ------------------------------------------------------------------ */

const jobs = new Map();        // jobId -> job
const tabJobs = new Map();     // tabId -> the job (queue) running on that tab
const downloadJob = new Map(); // downloadId -> jobId
const downloadKey = new Map(); // downloadId -> history key
const earlyDone = new Map();   // downloadId -> state, for downloads that finish before we map them
let jobSeq = 0;

function describe(n, res, items) {
  const kinds = new Set(items.map((i) => i.kind));
  if (n === 1) return kinds.has('audio') ? '1 audio file' : kinds.has('video') ? '1 video' : '1 image';
  if (res?.scope === 'gallery') return `${n} gallery items`;
  if (kinds.size === 1) return `${n} ${kinds.has('audio') ? 'audio files' : kinds.has('video') ? 'videos' : 'images'}`;
  return `${n} items`;
}

/** Folder shown in the toast: the exact folder, or the shared base when images and videos split. */
function displayFolder(items, settings, group) {
  const paths = [...new Set(items.map((i) => folderParts(i.kind, settings, group).join('/')))];
  if (paths.length === 1) return `${paths[0]}/`;
  return `${folderParts('image', { ...settings, folderMode: 'single', groupBySite: false }, group).join('/')}/`;
}

function downloadAll(tabId, items, res, settings, unresolved, skipped = 0) {
  let job = tabJobs.get(tabId);
  if (job?.cancelled) job = null; // stopping: start a fresh queue
  const joined = !!job;
  if (!job) {
    job = {
      id: ++jobSeq, tabId, total: 0, done: 0, failed: 0, skipped: 0, items: [], queue: [],
      revokes: [], streamUrls: [], errors: [], mediaCount: 0, mediaIndex: -1, keepAlive: true, cancelledCount: 0
    };
    jobs.set(job.id, job);
    tabJobs.set(tabId, job);
    updateSelfKeepAlive();
  }
  const width = String(items.length).length;
  const pageP = api.tabs.get(tabId).then((t) => t?.url || null, () => null);
  items.forEach((item, i) => {
    let name = baseNameFor(item, i, res);
    if (!item.name && res.scope === 'gallery' && items.length > 1) name = `${String(i + 1).padStart(width, '0')}_${name}`;
    job.queue.push({ item, res, settings, name, pageP });
    if (item.key) inflight.add(item.key);
  });
  job.items.push(...items);
  job.hideFromHistory = settings.hideFromHistory !== false;
  job.hideBubble = settings.hideDownloadBubble !== false;
  syncDownloadUi();
  job.total += items.length;
  job.skipped += skipped;
  job.unresolved = (job.unresolved || 0) + (Number(unresolved) || 0);
  job.mediaCount += items.filter((i) => i.stream || i.helper).length;
  job.audioOnly = job.items.some((i) => i.audioOnly || i.helper?.audioOnly) && job.items.every((i) => i.audioOnly || i.helper?.audioOnly);
  job.label = describe(job.items.length, res, job.items);
  job.folder = displayFolder(job.items, settings, res.group);
  api.action.setBadgeBackgroundColor({ tabId, color: '#7c5cff' }).catch(() => {});
  api.action.setBadgeText({ tabId, text: String(job.total - job.done - job.failed) }).catch(() => {});

  const label = describe(items.length, res, items);
  if (joined) {
    toast(tabId, { state: 'busy', text: `Added ${label} to the queue`, sub: skipped ? `${skipped} already downloaded, skipped` : '', progress: job.mediaCount ? Math.max(0, job.mediaIndex) / job.mediaCount : 0 });
  } else if (!job.mediaCount) {
    toast(tabId, { state: 'busy', text: `Saving your ${label}…`, progress: 0 });
  }
  job.loopDone = false;
  if (!job.pumping) pumpQueue(job);
  return { ok: true, count: items.length, label, folder: job.folder, skipped, queued: joined };
}

// YouTube's bot check ("Sign in to confirm you're not a bot"), as engine/streams.js words it.
const YT_BLOCKED_RE = /temporarily blocking this video/i;
const isYouTubeBlock = (e) => YT_BLOCKED_RE.test(String(e?.message || e));
const YT_PAUSE_MIN = 3000;      // between YouTube videos in a queue
const YT_PAUSE_MAX = 6000;
const YT_LONG_PAUSE = 30000;    // after every YT_LONG_EVERY videos, and after a block
const YT_LONG_EVERY = 15;
const YT_BLOCKS_TO_STOP = 3;    // blocks in a row: YouTube is refusing this network, stop asking

/** Wait ms, waking early if the queue is cancelled. */
async function queuePause(job, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until && !job.cancelled) await new Promise((r) => setTimeout(r, Math.min(500, until - Date.now())));
}

/**
 * Space YouTube requests out like a person would: a few seconds between videos and a longer
 * break every YT_LONG_EVERY videos, so a long queue doesn't trip YouTube's bot check.
 */
async function paceYouTube(job) {
  const n = job.ytStarted || 0;
  if (!n) return;
  const long = job.ytJustBlocked || n % YT_LONG_EVERY === 0;
  const ms = long ? YT_LONG_PAUSE : YT_PAUSE_MIN + Math.random() * (YT_PAUSE_MAX - YT_PAUSE_MIN);
  job.ytJustBlocked = false;
  const count = job.mediaCount || 1;
  toast(job.tabId, {
    state: 'busy',
    text: count > 1 ? `Video ${job.mediaIndex + 2} of ${count} · ${long ? 'taking a short break' : 'next one in a moment'}…` : 'Next one in a moment…',
    sub: 'Pacing downloads so YouTube doesn’t block them',
    progress: count > 1 ? (job.mediaIndex + 1) / count : 0
  });
  await queuePause(job, ms);
}

/** YouTube refused several videos in a row: stop asking (it only extends the block). */
function stopForYouTubeBlock(job) {
  const dropped = job.queue.splice(0);
  for (const t of dropped) if (t.item.key) inflight.delete(t.item.key); // not remembered: grab them again later
  job.total -= dropped.length;
  job.notTried = (job.notTried || 0) + dropped.length;
}

async function pumpQueue(job) {
  job.pumping = true;
  try {
    while (job.queue.length && !job.cancelled) {
      const task = job.queue.shift();
      const yt = task.item.stream?.type === 'youtube';
      if (yt) {
        await paceYouTube(job);
        if (job.cancelled) {
          // Cancelled during the pause: this one never started.
          if (task.item.key) inflight.delete(task.item.key);
          job.total--;
          job.cancelledCount++;
          break;
        }
        job.ytStarted = (job.ytStarted || 0) + 1;
      }
      await runTask(job, task);
      if (yt && job.ytBlockStreak >= YT_BLOCKS_TO_STOP) stopForYouTubeBlock(job);
    }
  } finally {
    job.pumping = false;
    job.loopDone = true;
    maybeFinish(job);
  }
}

/** One queued item: stream jobs run to the end here; plain files are handed to the downloads API. */
async function runTask(job, { item, res, settings, name, pageP }) {
  const tabId = job.tabId;
  const ytId = item.stream?.type === 'youtube' ? item.stream.videoId : null;
  const page = ytId ? `https://www.youtube.com/watch?v=${ytId}` : (await pageP) || null;
  const site = siteOf(page || item.url || '');
  const fail = (e) => {
    if (item.key) inflight.delete(item.key); // never recorded: it can be grabbed again
    if (job.cancelled || isCancelled(e)) { job.total--; job.cancelledCount++; return; }
    if (isYouTubeBlock(e)) {
      job.blocked = (job.blocked || 0) + 1;
      job.ytBlockStreak = (job.ytBlockStreak || 0) + 1;
      job.ytJustBlocked = true;
      job.failed++;
      return;
    }
    job.errors.push(String(e?.message || e));
    job.failed++;
  };
  job.current = {}; // .abort() stops this item (set by the stream / helper job)
  if (item.stream || item.helper) {
    job.mediaIndex++;
    job.streamFrac = 0;
    job.speed = null;
    job.streamTitle = item.stream?.title || item.helper?.title || item.name || '';
  }
  if (item.helper) {
    try {
      await runHelperItem(job, item, settings, res.group, { page: page || item.helper.url, site });
      if (item.key) { inflight.delete(item.key); recordDownloaded(item.key, null); }
    } catch (e) {
      console.warn('SnapGrab: helper download failed', e);
      fail(e);
    }
    return;
  }
  if (item.stream) {
    try {
      mediaToast(job, 0);
      const out = await runStreamJob(item, settings, (p) => {
        if (p.title) job.streamTitle = p.title;
        streamToast(job, job.streamTitle, p);
      }, tabId, job.current);
      if (job.cancelled) {
        out.files.forEach((f) => job.streamUrls.push(f.url)); // released at the end, never saved
        throw cancelledError();
      }
      if (item.stream.type === 'youtube') job.ytBlockStreak = 0;
      const group = out.author && !res.group?.user ? { ...res.group, user: out.author } : res.group;
      const stem = item.name || (out.title ? `${out.title}${out.id ? ` [${out.id}]` : ''}` : name);
      job.total += out.files.length - 1;
      for (const [k, f] of out.files.entries()) {
        job.streamUrls.push(f.url);
        const fname = [...folderParts(item.audioOnly ? 'audio' : 'video', settings, group), `${sanitizeSegment(stem, 150)}${f.suffix || ''}.${f.ext}`].join('/');
        const id = await startDownload({ url: f.url, filename: fname, conflictAction: 'uniquify', saveAs: false });
        downloadJob.set(id, job.id);
        downloadMeta.set(id, { title: out.title || stem, kind: f.ext === 'm4a' || f.ext === 'mp3' || item.audioOnly ? 'audio' : 'video', site, page, path: fname });
        if (k === 0 && item.key) downloadKey.set(id, item.key);
        if (earlyDone.has(id)) settle(id, earlyDone.get(id).state, earlyDone.get(id).error);
        else settleUntracked(id);
      }
      if (!job.queue.length) toast(tabId, { state: 'busy', text: 'Saving to your Downloads…', sub: job.mediaCount > 1 ? '' : job.streamTitle, progress: 1 });
    } catch (e) {
      if (job.cancelled || isCancelled(e)) { fail(e); return; }
      console.warn('SnapGrab: stream download failed', e);
      const fb = settings.helperMode !== 'off' ? helperFallbackFor(item, res, e) : null;
      if (fb && helperUsable(await helperStatus())) {
        try {
          await runHelperItem(job, { ...item, helper: { ...fb, storeId: undefined } }, settings, res.group, { page, site });
          if (item.key) { inflight.delete(item.key); recordDownloaded(item.key, null); }
          return;
        } catch (e2) {
          fail(e2);
          return;
        }
      }
      fail(e);
    }
    return;
  }
  const filename = [...folderParts(item.kind, settings, res.group), `${name}.${extensionFor(item)}`].join('/');
  try {
    const { url, revoke } = await toDownloadableUrl(item.url);
    if (revoke) job.revokes.push(revoke);
    const id = await startDownload({ url, filename, conflictAction: 'uniquify', saveAs: false });
    downloadJob.set(id, job.id);
    downloadMeta.set(id, { title: item.title || name, kind: item.kind === 'audio' ? 'audio' : item.kind === 'video' ? 'video' : 'image', site, page, path: filename });
    if (item.key) downloadKey.set(id, item.key);
    if (earlyDone.has(id)) settle(id, earlyDone.get(id).state, earlyDone.get(id).error);
    else settleUntracked(id);
  } catch (e) {
    console.warn('SnapGrab: download failed', filename, e);
    job.failed++;
    if (item.key) inflight.delete(item.key);
  }
}

/**
 * Stop a tab's queue: drop what hasn't started, abort the item downloading now (no file is
 * saved), cancel files the browser is still writing. Nothing cancelled goes into the history.
 */
function cancelTab(tabId) {
  const job = tabJobs.get(tabId);
  if (!job || job.finished) return false;
  job.cancelled = true;
  const dropped = job.queue.splice(0);
  for (const t of dropped) if (t.item.key) inflight.delete(t.item.key);
  job.total -= dropped.length;
  job.cancelledCount += dropped.length;
  if (job.current) job.current.cancelled = true;
  try { job.current?.abort?.(); } catch { /* already done */ }
  for (const [id, jid] of downloadJob) if (jid === job.id) api.downloads.cancel?.(id)?.catch(() => {});
  toast(tabId, { state: 'busy', text: 'Stopping…' });
  maybeFinish(job);
  return true;
}

// Browsers that can't report download progress (possibly Firefox for Android): count the download as
// finished after a pause, long enough for the browser to read the file before SnapGrab frees its memory.
function settleUntracked(downloadId) {
  if (api.downloads.onChanged) return;
  setTimeout(() => { if (downloadJob.has(downloadId)) settle(downloadId, 'complete'); }, 30_000);
}

function settle(downloadId, state, error) {
  earlyDone.delete(downloadId);
  // Cancelled in the browser's Downloads panel: that item only is cancelled, not failed.
  const userCancelled = state === 'interrupted' && /USER_CANCEL/i.test(error || '');
  const key = downloadKey.get(downloadId);
  if (key) {
    downloadKey.delete(downloadId);
    inflight.delete(key);
    if (state === 'complete') recordDownloaded(key, downloadId);
  }
  const jobId = downloadJob.get(downloadId);
  const job = jobs.get(jobId);
  const meta = downloadMeta.get(downloadId);
  downloadMeta.delete(downloadId);
  if (!job) {
    if (state === 'complete' && meta) recordLibraryDownload(downloadId, meta, true);
    return;
  }
  downloadJob.delete(downloadId);
  if (state === 'complete') job.done++;
  else if (userCancelled) { job.total--; job.cancelledCount++; }
  else job.failed++;
  // Only the list entry goes; the file stays where it was saved. Failed downloads stay listed.
  // The library entry is read first: once erased, the browser no longer knows the file's path and size.
  if (state === 'complete') {
    const erase = () => { if (job.hideFromHistory) api.downloads.erase?.({ id: downloadId })?.catch(() => {}); };
    if (meta) recordLibraryDownload(downloadId, meta, !job.hideFromHistory).finally(erase);
    else erase();
  }
  const finished = job.done + job.failed;
  api.action.setBadgeText({ tabId: job.tabId, text: finished < job.total ? String(job.total - finished) : '' }).catch(() => {});
  // Stream items show their own progress; this one is for plain files (images, direct videos).
  if (finished < job.total && !job.mediaCount) {
    toast(job.tabId, {
      state: 'busy',
      text: `Saving your ${job.label}… ${finished} of ${job.total}`,
      progress: finished / job.total
    });
  }
  maybeFinish(job);
}

function maybeFinish(job) {
  if (!job.loopDone || job.queue.length || job.done + job.failed < job.total || job.finished) return;
  job.finished = true;
  jobs.delete(job.id);
  updateSelfKeepAlive();
  closeOwnYouTubeTab();
  if (tabJobs.get(job.tabId) === job) tabJobs.delete(job.tabId);
  for (const u of job.revokes) setTimeout(() => URL.revokeObjectURL(u), 10_000);
  if (job.streamUrls.length) setTimeout(() => releaseStreamUrls(job.streamUrls), 5_000);
  if (job.keepAlive && !scanning.has(job.tabId) && !tabJobs.has(job.tabId)) keepAlive(job.tabId, false);
  api.action.setBadgeText({ tabId: job.tabId, text: '' }).catch(() => {});

  let text;
  let state = 'success';
  const all = job.done + job.failed + job.cancelledCount;
  if (job.cancelled) {
    state = 'info';
    text = job.done
      ? `SnapGrab: Stopped. Saved ${job.done} of ${all} to ${job.folder}; the rest were cancelled.`
      : 'SnapGrab: Stopped. Nothing was saved.';
  } else if (!job.done && job.cancelledCount && !job.failed) {
    state = 'info';
    text = 'SnapGrab: Cancelled.';
  } else if (!job.done && job.blocked && !job.errors.length) {
    state = 'error';
    text = job.blocked === 1 && !job.notTried
      ? 'SnapGrab: YouTube is temporarily blocking this video for your network (too many downloads in a short time). Try again in a few hours.'
      : `SnapGrab: YouTube is blocking downloads from your network right now (too many in a short time), so SnapGrab stopped. Nothing was saved; try again in a few hours.`;
  } else if (!job.done) {
    state = 'error';
    text = job.errors.length ? `SnapGrab: ${job.errors[0]}` : `SnapGrab: Couldn't download ${job.label}.`;
  } else if (job.failed) {
    state = 'info';
    const other = job.failed - (job.blocked || 0);
    const parts = [];
    if (job.blocked) parts.push(`${job.blocked} blocked by YouTube for now`);
    if (other) parts.push(`${other} failed${job.errors.length ? `: ${job.errors[0]}` : ''}`);
    text = `SnapGrab: Saved ${job.done} of ${job.total + (job.notTried || 0)} to ${job.folder} (${parts.join('; ')}).`;
  } else if (job.existing && job.existing === job.done) {
    text = `SnapGrab: Already saved in ${job.folder}`;
  } else {
    text = `SnapGrab: Saved ${job.label} to ${job.folder}`;
  }
  if (job.cancelledCount && !job.cancelled && job.done) text += ` ${job.cancelledCount} cancelled.`;
  if (job.notTried && job.done) text += ` YouTube started blocking downloads from your network, so SnapGrab stopped; ${job.notTried} weren't tried. Grab them again in a few hours (finished ones are skipped).`;
  else if (job.blocked && job.done) text += ' Grab the page again in a few hours to get the rest; finished ones are skipped.';
  if (job.skipped) text += ` Skipped ${job.skipped} already downloaded.`;
  if (job.unresolved) text += ` ${job.unresolved} streaming video(s) skipped — play them first, then retry.`;
  // The tab that started the queue may have been closed meanwhile: tell the user another way.
  api.tabs.get(job.tabId).then(
    () => toast(job.tabId, { state, text, progress: 1 }),
    () => notify(text.replace(/^SnapGrab: /, ''))
  );
}

function notify(message) {
  try {
    api.notifications?.create(`snapgrab-${Date.now()}`, {
      type: 'basic', iconUrl: api.runtime.getURL('icons/icon128.png'), title: 'SnapGrab', message
    })?.catch?.(() => {});
  } catch { /* notifications unavailable */ }
}

api.downloads.onChanged?.addListener((delta) => {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  const error = delta.error?.current || '';
  if (downloadJob.has(delta.id)) settle(delta.id, state, error);
  else {
    earlyDone.set(delta.id, { state, error });
    setTimeout(() => earlyDone.delete(delta.id), 60_000);
  }
});
