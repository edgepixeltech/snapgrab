'use strict';

const api = globalThis.browser ?? globalThis.chrome;
const isFirefox = typeof api.runtime.getBrowserInfo === 'function';

const DEFAULT_SETTINGS = {
  folderMode: 'single',
  baseFolder: 'SnapGrab',
  groupBySite: false,
  showToasts: true,
  minImageSize: 100,
  confirmAbove: 40,
  maxVideoHeight: 1080,
  helperMode: 'fallback',
  audioFormat: 'm4a',
  helperCookies: false,
  skipDownloaded: true,
  hideFromHistory: false,
  hideDownloadBubble: true
};

const $ = (id) => document.getElementById(id);
let settings = { ...DEFAULT_SETTINGS };
let siteExample = 'example.com';

function cleanFolder(value) {
  const parts = String(value || '')
    .split(/[\\/]+/)
    .map((p) => p.trim().replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);
  return parts.join('/') || 'SnapGrab';
}

function renderPaths() {
  const base = cleanFolder(settings.baseFolder);
  const group = settings.groupBySite ? `/${siteExample}${siteExample === 'instagram.com' ? '/username' : ''}` : '';
  const rows = settings.folderMode === 'separate'
    ? [['Images', `${base}/Images${group}/`], ['Videos', `${base}/Videos${group}/`]]
    : [['All media', `${base}${group}/`]];
  const box = $('paths');
  box.textContent = '';
  for (const [label, path] of rows) {
    const line = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = `${label}: `;
    line.append(b, `Downloads/${path}`);
    box.appendChild(line);
  }
}

function render() {
  for (const r of document.querySelectorAll('input[name="folderMode"]')) r.checked = r.value === settings.folderMode;
  $('baseFolder').value = settings.baseFolder;
  $('groupBySite').checked = settings.groupBySite;
  $('showToasts').checked = settings.showToasts;
  $('minImageSize').value = settings.minImageSize;
  $('confirmAbove').value = settings.confirmAbove;
  $('maxVideoHeight').value = String(settings.maxVideoHeight);
  $('helperMode').value = settings.helperMode;
  $('helperCookies').checked = settings.helperCookies;
  $('skipDownloaded').checked = settings.skipDownloaded;
  $('hideFromHistory').checked = settings.hideFromHistory;
  $('hideDownloadBubble').checked = settings.hideDownloadBubble;
  renderPaths();
}

let savedTimer;
async function save(patch) {
  settings = { ...settings, ...patch };
  renderPaths();
  await api.storage.sync.set(patch);
  const el = $('saved');
  el.textContent = 'Settings saved';
  el.classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => el.classList.remove('show'), 1200);
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function bind() {
  for (const r of document.querySelectorAll('input[name="folderMode"]')) {
    r.addEventListener('change', () => r.checked && save({ folderMode: r.value }));
  }
  $('baseFolder').addEventListener('input', (e) => {
    settings.baseFolder = e.target.value;
    renderPaths();
  });
  $('baseFolder').addEventListener('change', (e) => {
    const v = cleanFolder(e.target.value);
    e.target.value = v;
    save({ baseFolder: v });
  });
  $('groupBySite').addEventListener('change', (e) => save({ groupBySite: e.target.checked }));
  $('showToasts').addEventListener('change', (e) => save({ showToasts: e.target.checked }));
  $('minImageSize').addEventListener('change', (e) => {
    const v = clampInt(e.target.value, 0, 2000, DEFAULT_SETTINGS.minImageSize);
    e.target.value = v;
    save({ minImageSize: v });
  });
  $('confirmAbove').addEventListener('change', (e) => {
    const v = clampInt(e.target.value, 0, 1000, DEFAULT_SETTINGS.confirmAbove);
    e.target.value = v;
    save({ confirmAbove: v });
  });

  $('skipDownloaded').addEventListener('change', (e) => save({ skipDownloaded: e.target.checked }));
  $('hideFromHistory').addEventListener('change', (e) => save({ hideFromHistory: e.target.checked }));
  $('hideDownloadBubble').addEventListener('change', (e) => save({ hideDownloadBubble: e.target.checked }));
  // Only Chromium browsers let an extension hide the downloads bubble; Firefox gets instructions.
  const canHideBubble = typeof api.downloads?.setUiOptions === 'function';
  $('hideBubbleRow').hidden = !canHideBubble;
  $('hideBubbleFirefox').hidden = canHideBubble || !isFirefox || document.body.classList.contains('mobile');
  $('clearHistory').addEventListener('click', async () => {
    await api.runtime.sendMessage({ type: 'SNAPGRAB_CLEAR_HISTORY' }).catch(() => {});
    showHistorySize();
  });
  $('maxVideoHeight').addEventListener('change', (e) => save({ maxVideoHeight: Number(e.target.value) }));
  $('helperMode').addEventListener('change', (e) => save({ helperMode: e.target.value }));
  $('helperCookies').addEventListener('change', async (e) => {
    let on = e.target.checked;
    if (on) {
      // Cookie access is an optional permission, asked for only when this is switched on.
      try { on = await api.permissions.request({ permissions: ['cookies'] }); } catch { on = false; }
      e.target.checked = on;
    }
    save({ helperCookies: on });
  });

  const grab = async (audioOnly, allVideos = false) => {
    const btn = $(allVideos ? 'grabAll' : audioOnly ? 'grabAudio' : 'grab');
    const status = $('status');
    $('grab').disabled = $('grabAudio').disabled = $('grabAll').disabled = true;
    status.className = 'status';
    status.textContent = audioOnly ? 'Looking for audio in this tab…' : allVideos ? 'Finding the videos on this page…' : 'Scanning this tab…';
    try {
      const res = await api.runtime.sendMessage({ type: 'SNAPGRAB_RUN', audioOnly, allVideos });
      if (res?.ok) {
        const extra = res.skipped ? ` (${res.skipped} already downloaded, skipped)` : '';
        status.textContent = `${res.queued ? 'Added to the queue:' : 'Downloading'} ${res.label} to Downloads/${res.folder}${extra}`;
        setTimeout(() => window.close(), 1400);
      } else {
        status.className = 'status error';
        status.textContent = res?.error || 'Nothing to download here.';
      }
    } catch (e) {
      const msg = String(e?.message || e);
      if (/message channel closed/i.test(msg)) {
        // Chrome can restart SnapGrab's background worker while a grab runs; the work itself
        // carries on and reports on the page, only this reply is lost.
        status.textContent = 'Started — follow the progress on the page.';
        setTimeout(() => window.close(), 1600);
      } else {
        status.className = 'status error';
        status.textContent = msg;
      }
    } finally {
      $('grab').disabled = $('grabAudio').disabled = $('grabAll').disabled = false;
      btn.blur();
    }
  };
  $('stopQueue').addEventListener('click', async () => {
    const btn = $('stopQueue');
    btn.disabled = true;
    btn.textContent = 'Stopping…';
    try { await api.runtime.sendMessage({ type: 'SNAPGRAB_CANCEL', tabId: activeTabId }); } catch { /* worker restarted */ }
    $('status').className = 'status';
    $('status').textContent = 'Stopped. Files already saved stay in your Downloads folder.';
    btn.hidden = true;
    btn.disabled = false;
  });
  // History: Firefox sidebar, Chrome/Edge side panel, otherwise (Android) a page in a tab.
  // The sidebar / side panel only open straight from a click, so nothing is awaited before them.
  $('openHistory').addEventListener('click', () => {
    if (api.sidebarAction?.open) {
      api.sidebarAction.open().then(() => window.close(), openHistoryTab);
    } else if (api.sidePanel?.open && popupWindowId != null) {
      api.sidePanel.open({ windowId: popupWindowId }).then(() => window.close(), openHistoryTab);
    } else {
      openHistoryTab();
    }
  });
  $('grab').addEventListener('click', () => grab(false));
  $('grabAudio').addEventListener('click', () => grab(true));
  $('grabAll').addEventListener('click', () => grab(false, true));

  $('changeShortcut').addEventListener('click', async () => {
    const help = $('shortcutHelp');
    if (isFirefox) {
      if (typeof api.commands.openShortcutSettings === 'function') {
        await api.commands.openShortcutSettings();
        window.close();
        return;
      }
      help.textContent = 'Open about:addons → gear icon (⚙) → Manage Extension Shortcuts, then edit “SnapGrab”.';
    } else {
      try {
        await api.tabs.create({ url: 'chrome://extensions/shortcuts' });
        window.close();
        return;
      } catch {
        help.textContent = 'Open chrome://extensions/shortcuts and edit the SnapGrab shortcut.';
      }
    }
    help.hidden = false;
  });

  $('grant').addEventListener('click', async () => {
    try {
      const granted = await api.permissions.request({ origins: ['<all_urls>'] });
      $('permission').hidden = granted;
    } catch { /* user dismissed */ }
  });
}

async function init() {
  $('version').textContent = `v${api.runtime.getManifest().version}`;
  settings = { ...DEFAULT_SETTINGS, ...(await api.storage.sync.get(DEFAULT_SETTINGS)) };

  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    popupWindowId = tab?.windowId ?? null;
    const host = tab?.url && new URL(tab.url).hostname.replace(/^www\./, '');
    if (host && /^https?:/.test(tab.url)) siteExample = host;
    // Audio-only and "all videos" are built in for YouTube only.
    const yt = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(host || '');
    $('grabAudio').hidden = $('grabAll').hidden = !yt;
  } catch { $('grabAudio').hidden = $('grabAll').hidden = true; }

  // Firefox for Android: no keyboard shortcuts, no right-click menu, no helper (native apps can't be
  // reached), and no downloads panel setting. Hide what can't work there.
  try {
    if ((await api.runtime.getPlatformInfo()).os === 'android') {
      document.body.classList.add('mobile');
      $('shortcutCard').hidden = $('shortcutHelp').hidden = $('helperCard').hidden = true;
      $('hideBubbleRow').hidden = $('hideBubbleFirefox').hidden = true;
    }
  } catch { /* desktop */ }

  try {
    const commands = await api.commands?.getAll?.();
    if (!commands) throw new Error('no shortcuts');
    const cmd = commands.find((c) => c.name === 'snapgrab-download');
    $('shortcut').textContent = cmd?.shortcut || 'Not set';
  } catch { /* keep default label */ }

  try {
    const has = await api.permissions.contains({ origins: ['<all_urls>'] });
    $('permission').hidden = has;
  } catch { /* permissions API unavailable */ }

  render();
  bind();
  showQueue();
  showHelperStatus();
  showHistorySize();
}

let activeTabId = null;
let popupWindowId = null;

function openHistoryTab() {
  api.tabs.create({ url: api.runtime.getURL('history/history.html') }).then(() => window.close(), () => {});
}

/** "Stop downloads" while this tab has a SnapGrab queue running. */
async function showQueue() {
  const btn = $('stopQueue');
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id ?? null;
    const q = activeTabId == null ? null : await api.runtime.sendMessage({ type: 'SNAPGRAB_QUEUE_STATUS', tabId: activeTabId });
    btn.hidden = !q?.active;
    if (q?.active) btn.textContent = `Stop downloads (${q.remaining} left)`;
  } catch {
    btn.hidden = true;
  }
}

async function showHistorySize() {
  let n = 0;
  try { n = await api.runtime.sendMessage({ type: 'SNAPGRAB_HISTORY_SIZE' }); } catch { /* keep 0 */ }
  $('historySize').textContent = n ? `${n} remembered` : 'Nothing remembered yet';
  $('clearHistory').hidden = !n;
}

async function showHelperStatus() {
  const el = $('helperStatus');
  for (const n of document.querySelectorAll('.extid')) n.textContent = api.runtime.id;
  let info;
  try { info = await api.runtime.sendMessage({ type: 'SNAPGRAB_HELPER_STATUS' }); } catch (e) { info = { installed: false, error: String(e) }; }
  if (info?.installed && info.ytdlp) {
    el.className = 'helper-status ok';
    const simple = info.ffmpeg ? 'Connected' : 'Connected · install ffmpeg for best quality: winget install yt-dlp.FFmpeg';
    // Testing details (versions, save folder) stay out of sight: double-click the status line to toggle them.
    const details = `Connected · yt-dlp ${info.ytdlp.version || ''}${info.ffmpeg ? ' · ffmpeg' : ' · no ffmpeg (lower quality)'} · saves to ${info.downloads}`;
    el.textContent = simple;
    el.ondblclick = () => { el.textContent = el.textContent === simple ? details : simple; };
    $('helperInstall').hidden = true;
  } else if (info?.installed) {
    el.className = 'helper-status bad';
    el.textContent = 'Helper installed, but yt-dlp was not found. Install it: winget install yt-dlp.yt-dlp';
    $('helperInstall').hidden = true;
  } else {
    el.className = 'helper-status';
    el.textContent = 'Not installed. Not needed: SnapGrab works without it (YouTube included). It only adds extra sites.';
    $('helperInstall').hidden = false;
  }
}

init();
