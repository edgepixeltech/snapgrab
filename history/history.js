/* SnapGrab history: the Firefox sidebar, the Chrome/Edge side panel, and a full page on Android. */
'use strict';

const api = globalThis.browser ?? globalThis.chrome;
const LIBRARY_KEY = 'snapgrabLibrary';
const PAGE = 200;

const $ = (id) => document.getElementById(id);
let entries = [];        // newest first
let kind = '';
let query = '';
let shown = PAGE;
let helperDir = null;    // absolute folder the helper saves into (for its relative paths)

const ICONS = {
  video: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="13" height="14" rx="2"/><path d="M16 10l5-3v10l-5-3z"/></svg>',
  audio: '<svg viewBox="0 0 24 24"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
  image: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>'
};

const canOpen = typeof api.downloads?.open === 'function';
const canShow = typeof api.downloads?.show === 'function';

function fmtSize(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
}

function dayLabel(t) {
  const d = new Date(t);
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(new Date()) - start(d)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: diff < 7 ? 'long' : undefined, day: 'numeric', month: 'long', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

function fullPath(e) {
  if (!e.path) return '';
  if (!e.relative) return e.path;
  if (!helperDir) return `Downloads/${e.path}`;
  const sep = helperDir.includes('\\') ? '\\' : '/';
  return helperDir.replace(/[\\/]+$/, '') + sep + e.path.split('/').join(sep);
}

let toastTimer;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

function matches(e) {
  if (kind && e.kind !== kind) return false;
  if (!query) return true;
  return `${e.title || ''} ${e.site || ''} ${e.path || ''}`.toLowerCase().includes(query);
}

function render() {
  const list = $('list');
  list.textContent = '';
  const visible = entries.filter(matches);
  $('count').textContent = entries.length ? `${entries.length} saved` : '';
  $('empty').hidden = entries.length > 0;
  $('clear').hidden = entries.length === 0;
  $('hiddenNote').hidden = !entries.some((e) => e.via === 'browser' && !e.listed);
  if (entries.length && !visible.length) {
    const p = document.createElement('p');
    p.className = 'empty';
    p.textContent = 'Nothing matches.';
    list.appendChild(p);
  }
  let lastDay = '';
  for (const e of visible.slice(0, shown)) {
    const day = dayLabel(e.t);
    if (day !== lastDay) {
      const h = document.createElement('div');
      h.className = 'day';
      h.textContent = day;
      list.appendChild(h);
      lastDay = day;
    }
    list.appendChild(renderItem(e));
  }
  $('more').hidden = visible.length <= shown;
}

function button(label, onClick, cls = 'link') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function renderItem(e) {
  const row = document.createElement('div');
  row.className = 'item';

  const icon = document.createElement('div');
  icon.className = `icon ${e.kind || 'video'}`;
  icon.innerHTML = ICONS[e.kind] || ICONS.video; // fixed markup above, no page data
  row.appendChild(icon);

  const body = document.createElement('div');
  body.className = 'body';
  const title = document.createElement('div');
  title.className = 'title';
  title.textContent = e.title || (e.path || '').split(/[\\/]/).pop() || 'Untitled';
  title.title = title.textContent;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = [e.site, fmtSize(e.size), new Date(e.t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · ');
  body.append(title, meta);

  const path = fullPath(e);
  if (path) {
    const p = document.createElement('div');
    p.className = 'path';
    p.textContent = path;
    p.title = path;
    body.appendChild(p);
  }

  const actions = document.createElement('div');
  actions.className = 'actions';
  const listed = e.via === 'browser' && e.listed && e.did != null;
  if (listed && canOpen) {
    // Called straight from the click: Firefox only opens files from a user action.
    actions.appendChild(button('Open', () => {
      Promise.resolve(api.downloads.open(e.did)).catch(() => toast('The browser no longer has this file in its download list (moved, deleted, or list cleared).'));
    }));
  }
  if (listed && canShow) {
    actions.appendChild(button('Show in folder', () => {
      try { api.downloads.show(e.did); } catch { toast('The browser no longer has this file in its download list.'); }
    }));
  }
  if (path && navigator.clipboard) {
    actions.appendChild(button('Copy path', () => {
      navigator.clipboard.writeText(path).then(() => toast('Path copied'), () => toast('Couldn’t copy'));
    }));
  }
  if (e.page) {
    actions.appendChild(button('Open page', () => { api.tabs.create({ url: e.page }); }));
  }
  actions.appendChild(button('Remove', async () => {
    await api.runtime.sendMessage({ type: 'SNAPGRAB_LIB_REMOVE', uids: [e.uid] }).catch(() => {});
  }, 'link danger'));
  body.appendChild(actions);

  row.appendChild(body);
  return row;
}

async function loadEntries() {
  const { [LIBRARY_KEY]: stored } = await api.storage.local.get(LIBRARY_KEY).catch(() => ({}));
  entries = (Array.isArray(stored) ? stored : []).slice().reverse();
  if (!helperDir && entries.some((e) => e.relative)) {
    try {
      const info = await api.runtime.sendMessage({ type: 'SNAPGRAB_HELPER_STATUS' });
      if (info?.downloads) helperDir = String(info.downloads);
    } catch { /* helper not available: show Downloads/... */ }
  }
  render();
}

/* Downloads in progress (all tabs), refreshed while the panel is visible. */
async function refreshJobs() {
  if (document.hidden) return;
  let jobs = [];
  try { jobs = (await api.runtime.sendMessage({ type: 'SNAPGRAB_JOBS' })) || []; } catch { /* background restarting */ }
  const box = $('active');
  box.textContent = '';
  box.hidden = !jobs.length;
  for (const j of jobs) {
    const el = document.createElement('div');
    el.className = 'job';
    const row = document.createElement('div');
    row.className = 'job-row';
    const text = document.createElement('div');
    text.className = 'job-text';
    const t = document.createElement('div');
    t.className = 'job-title';
    t.textContent = j.cancelled ? 'Stopping…' : j.title || `Downloading ${j.label}`;
    const sub = document.createElement('div');
    sub.className = 'job-sub';
    sub.textContent = `${j.done} of ${j.total} saved${j.remaining ? ` · ${j.remaining} left` : ''}`;
    text.append(t, sub);
    row.appendChild(text);
    if (!j.cancelled) {
      row.appendChild(button('Stop', async () => {
        await api.runtime.sendMessage({ type: 'SNAPGRAB_CANCEL', tabId: j.tabId }).catch(() => {});
        refreshJobs();
      }, 'stop'));
    }
    el.appendChild(row);
    if (j.frac != null) {
      const bar = document.createElement('div');
      bar.className = 'bar';
      const fill = document.createElement('i');
      fill.style.width = `${Math.round(j.frac * 100)}%`;
      bar.appendChild(fill);
      el.appendChild(bar);
    }
    box.appendChild(el);
  }
}

function bind() {
  $('search').addEventListener('input', (ev) => { query = ev.target.value.trim().toLowerCase(); shown = PAGE; render(); });
  for (const chip of document.querySelectorAll('.chip')) {
    chip.addEventListener('click', () => {
      for (const c of document.querySelectorAll('.chip')) c.classList.toggle('on', c === chip);
      kind = chip.dataset.kind;
      shown = PAGE;
      render();
    });
  }
  $('more').addEventListener('click', () => { shown += PAGE; render(); });
  // Two clicks instead of confirm(): dialogs don't show in Chrome's side panel.
  let clearTimer;
  $('clear').addEventListener('click', async () => {
    const btn = $('clear');
    if (!btn.dataset.armed) {
      btn.dataset.armed = '1';
      btn.textContent = 'Click again to clear the list';
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => { delete btn.dataset.armed; btn.textContent = 'Clear list'; }, 4000);
      return;
    }
    clearTimeout(clearTimer);
    delete btn.dataset.armed;
    btn.textContent = 'Clear list';
    await api.runtime.sendMessage({ type: 'SNAPGRAB_LIB_CLEAR' }).catch(() => {});
  });
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[LIBRARY_KEY]) loadEntries();
  });
  document.addEventListener('visibilitychange', refreshJobs);
  setInterval(refreshJobs, 1000);
}

bind();
loadEntries();
refreshJobs();
