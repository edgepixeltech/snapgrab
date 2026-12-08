/* SnapGrab page hook (runs in the page's MAIN world on x.com / twitter.com / facebook.com).
 *
 * These sites load post data through their own GraphQL API. This script watches those
 * responses (read-only: nothing is modified) and remembers the full-quality media URLs
 * they contain, keyed by post / video / photo id. content.js asks for them via postMessage.
 */
(() => {
  'use strict';
  if (window.__snapgrabHook) return;
  Object.defineProperty(window, '__snapgrabHook', { value: true });

  const store = new Map(); // "x:<tweetId>" | "fbv:<videoId>" | "fbp:<photoId>" -> entry
  const MAX_ENTRIES = 4000;
  const KEYWORDS = /extended_entities|browser_native_|playable_url|"Photo"/;
  const RELEVANT_URL = /\/graphql|\/i\/api\/|\/api\/graphql|\/ajax\//;

  function put(key, value) {
    store.delete(key);
    store.set(key, value);
    if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value);
  }

  function slimXMedia(list) {
    return list.map((m) => ({
      type: m.type,
      media_url_https: m.media_url_https,
      video_info: m.video_info ? { variants: (m.video_info.variants || []).map((v) => ({ url: v.url, bitrate: v.bitrate || 0, content_type: v.content_type })) } : null
    }));
  }

  function bestImage(o) {
    let best = null;
    for (const v of Object.values(o)) {
      if (v && typeof v === 'object' && typeof v.uri === 'string' && /^https?:/.test(v.uri)) {
        const area = (v.width || 0) * (v.height || 0);
        if (!best || area > best.area) best = { url: v.uri, area };
      }
    }
    return best;
  }

  function visit(o) {
    // X / Twitter tweet (GraphQL "legacy" shape, and the older REST shape).
    const leg = o.legacy;
    if (o.rest_id && leg && leg.extended_entities && Array.isArray(leg.extended_entities.media)) {
      const u = o.core?.user_results?.result;
      put(`x:${o.rest_id}`, { user: u?.core?.screen_name || u?.legacy?.screen_name || '', media: slimXMedia(leg.extended_entities.media) });
    } else if (o.id_str && o.extended_entities && Array.isArray(o.extended_entities.media)) {
      put(`x:${o.id_str}`, { user: o.user?.screen_name || '', media: slimXMedia(o.extended_entities.media) });
    }

    // Facebook video: progressive MP4s (with audio) in HD and SD.
    const vd = o.videoDeliveryLegacyFields || o;
    const hd = vd.browser_native_hd_url || o.playable_url_quality_hd || null;
    const sd = vd.browser_native_sd_url || o.playable_url || null;
    if ((hd || sd) && (o.videoId || o.id)) {
      const entry = { hd, sd };
      for (const id of new Set([o.videoId, o.id].filter(Boolean))) put(`fbv:${id}`, entry);
    }

    // Facebook photo: keep the largest image variant on the object.
    if (o.__typename === 'Photo' && o.id) {
      const img = bestImage(o);
      if (img) {
        const prev = store.get(`fbp:${o.id}`);
        if (!prev || img.area > prev.area) put(`fbp:${o.id}`, img);
      }
    }
  }

  function walk(root) {
    const stack = [root];
    let budget = 400000;
    while (stack.length && budget-- > 0) {
      const n = stack.pop();
      if (!n || typeof n !== 'object') continue;
      if (Array.isArray(n)) {
        for (let i = n.length - 1; i >= 0; i--) if (n[i] && typeof n[i] === 'object') stack.push(n[i]);
        continue;
      }
      try { visit(n); } catch { /* odd shape */ }
      for (const k in n) {
        const v = n[k];
        if (v && typeof v === 'object') stack.push(v);
      }
    }
  }

  function ingestText(text) {
    if (typeof text !== 'string' || text.length > 20e6 || !KEYWORDS.test(text)) return;
    const body = text.replace(/^for \(;;\);/, '');
    try { walk(JSON.parse(body)); return; } catch { /* maybe newline-delimited */ }
    for (const line of body.split('\n')) {
      if (!line || !KEYWORDS.test(line)) continue;
      try { walk(JSON.parse(line)); } catch { /* not JSON */ }
    }
  }

  const later = (fn) => setTimeout(() => { try { fn(); } catch { /* ignore */ } }, 0);

  // fetch()
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function snapgrabFetch(...args) {
      const p = origFetch.apply(this, args);
      p.then((res) => {
        if (res && RELEVANT_URL.test(res.url || '')) res.clone().text().then((t) => later(() => ingestText(t)), () => {});
      }, () => {});
      return p;
    };
  }

  // XMLHttpRequest
  const XHR = XMLHttpRequest.prototype;
  const origOpen = XHR.open;
  XHR.open = function snapgrabOpen(method, url, ...rest) {
    try {
      if (RELEVANT_URL.test(String(url))) {
        this.addEventListener('load', () => {
          try {
            if (this.responseType === '' || this.responseType === 'text') {
              const t = this.responseText;
              later(() => ingestText(t));
            } else if (this.responseType === 'json' && this.response) {
              const r = this.response;
              later(() => walk(r));
            }
          } catch { /* ignore */ }
        });
      }
    } catch { /* ignore */ }
    return origOpen.call(this, method, url, ...rest);
  };

  // Facebook ships the first screen of data inline as JSON <script> tags.
  const scanned = new WeakSet();
  function scanInlineScripts() {
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      if (scanned.has(s)) continue;
      scanned.add(s);
      ingestText(s.textContent);
    }
  }

  // Query channel with content.js (strings only, so it works across Firefox Xrays).
  window.addEventListener('message', (e) => {
    if (e.source !== window || typeof e.data !== 'string' || !e.data.startsWith('snapgrab:query:')) return;
    let q;
    try { q = JSON.parse(e.data.slice(15)); } catch { return; }
    if (/facebook\.com$/.test(location.hostname)) scanInlineScripts();
    const results = {};
    for (const k of q.keys || []) if (store.has(k)) results[k] = store.get(k);
    window.postMessage(`snapgrab:reply:${JSON.stringify({ id: q.id, results })}`, '*');
  });
})();
