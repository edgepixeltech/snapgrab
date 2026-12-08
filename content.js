/* SnapGrab content script: finds media on the page, walks galleries, shows toasts. */
(() => {
  'use strict';
  if (globalThis.__snapgrabLoaded) return;
  globalThis.__snapgrabLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;

  // Firefox content scripts expose `content.fetch`, which runs with the page's
  // origin and cookies (needed for same-origin APIs and page-created blob: URLs).
  /* global content */
  const pageFetch = (typeof content === 'object' && content && typeof content.fetch === 'function')
    ? content.fetch.bind(content)
    : globalThis.fetch.bind(globalThis);

  const IMG_EXT = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic)(?:$|[?#])/i;
  const VID_EXT = /\.(mp4|m4v|webm|mov|mkv|ogv)(?:$|[?#])/i;
  const STREAM_EXT = /\.(m3u8|mpd)(?:$|[?#])/i;
  const FULLRES_ATTRS = ['data-full', 'data-full-src', 'data-fullsrc', 'data-large', 'data-large-src',
    'data-large_image', 'data-zoom-image', 'data-zoom-src', 'data-hi-res', 'data-hires', 'data-highres',
    'data-original-src', 'data-orig-file', 'data-src-large'];
  const LAZY_ATTRS = ['data-src', 'data-lazy-src', 'data-original', 'data-lazy', 'data-url', 'lazy-src', 'data-img', 'data-image'];
  const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset'];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const absUrl = (u) => { try { return new URL(String(u).trim(), document.baseURI).href; } catch { return null; } };
  const attr = (el, name) => (el.getAttribute && el.getAttribute(name)) || '';

  /* ---------------------------------------------------------------- */
  /* Right-click tracking                                              */
  /* ---------------------------------------------------------------- */

  let lastCtx = null;
  addEventListener('contextmenu', (e) => {
    const path = e.composedPath ? e.composedPath() : [];
    lastCtx = { x: e.clientX, y: e.clientY, target: path[0] || e.target, time: Date.now() };
  }, true);

  /* ---------------------------------------------------------------- */
  /* URL helpers                                                       */
  /* ---------------------------------------------------------------- */

  function parseSrcset(srcset) {
    const out = [];
    const s = String(srcset || '').trim();
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /[\s,]/.test(s[i])) i++;
      if (i >= s.length) break;
      let start = i;
      while (i < s.length && !/\s/.test(s[i])) i++;
      let url = s.slice(start, i);
      let desc = '';
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
      } else {
        start = i;
        let depth = 0;
        while (i < s.length) {
          const c = s[i];
          if (c === '(') depth++;
          else if (c === ')') depth--;
          else if (c === ',' && depth <= 0) break;
          i++;
        }
        desc = s.slice(start, i).trim();
        i++;
      }
      const m = desc.match(/([\d.]+)\s*([wxh])/i);
      const unit = m ? m[2].toLowerCase() : 'x';
      const val = m ? parseFloat(m[1]) : 1;
      out.push({ url, w: unit === 'w' ? val : 0, x: unit === 'x' ? val : 0 });
    }
    return out;
  }

  /** Rewrite known CDN thumbnails to their original-size variant. */
  function upgradeUrl(url) {
    try {
      const u = new URL(url);
      if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
        u.searchParams.set('name', 'orig');
        return u.href;
      }
    } catch { /* not a URL */ }
    return url;
  }

  function isUsableUrl(url) {
    if (!url) return false;
    if (url.startsWith('data:')) return url.length > 3000 && !url.startsWith('data:image/svg');
    if (url.startsWith('blob:')) return true;
    if (!/^https?:/i.test(url)) return false;
    if (/\.svg(?:$|[?#])/i.test(url)) return false;
    return !/(?:^|[/_.-])(spacer|blank|pixel|placeholder|transparent|1x1)\.(gif|png)/i.test(url);
  }

  function dedupeKey(url) {
    if (url.startsWith('data:')) return url.slice(0, 200) + url.length;
    try {
      const u = new URL(url);
      u.hash = '';
      // Instagram/Facebook and Twitter CDNs serve size variants of the same file via query params.
      if (/(cdninstagram\.com|fbcdn\.net)$/i.test(u.hostname)) return u.pathname.split('/').pop();
      if (u.hostname === 'pbs.twimg.com') return u.pathname;
      return u.href;
    } catch {
      return url;
    }
  }

  class MediaBag {
    constructor() { this.map = new Map(); }
    get size() { return this.map.size; }
    add(item) {
      if (!item || !isUsableUrl(item.url)) return false;
      const key = dedupeKey(item.url);
      const prev = this.map.get(key);
      if (prev) {
        if ((item.score || 0) > (prev.score || 0)) Object.assign(prev, item);
        return false;
      }
      this.map.set(key, { ...item });
      return true;
    }
    list() { return [...this.map.values()]; }
  }

  /* ---------------------------------------------------------------- */
  /* Element -> media item                                             */
  /* ---------------------------------------------------------------- */

  function renderedSize(el) {
    const r = el.getBoundingClientRect();
    return { w: r.width, h: r.height };
  }

  function tooSmall(w, h, min) {
    return min > 0 && w > 0 && h > 0 && w < min && h < min;
  }

  function fromImg(img, ctx) {
    const cands = [];
    const natW = img.naturalWidth || 0;
    const push = (url, score) => {
      const abs = url && absUrl(url);
      if (abs && isUsableUrl(abs)) cands.push({ url: upgradeUrl(abs), score });
    };
    const fromSrcset = (srcset) => {
      for (const c of parseSrcset(srcset)) push(c.url, c.w || c.x * (natW || 1000));
    };

    fromSrcset(img.srcset || attr(img, 'srcset'));
    for (const a of LAZY_SRCSET_ATTRS) fromSrcset(attr(img, a));
    if (img.parentElement?.tagName === 'PICTURE') {
      for (const s of img.parentElement.querySelectorAll('source')) {
        fromSrcset(s.srcset || attr(s, 'srcset'));
        for (const a of LAZY_SRCSET_ATTRS) fromSrcset(attr(s, a));
      }
    }
    push(img.currentSrc, natW || 1);
    push(attr(img, 'src'), natW || 1);
    for (const a of LAZY_ATTRS) push(attr(img, a), natW || 2);
    for (const a of FULLRES_ATTRS) push(attr(img, a), 1e7);
    // Thumbnail wrapped in a link to the full image (classic lightbox gallery).
    const link = img.closest('a[href]');
    if (link && IMG_EXT.test(link.href)) push(link.href, 1e8);

    if (!cands.length) return null;
    cands.sort((a, b) => b.score - a.score);
    const best = cands[0];

    if (ctx.min && img.complete && natW) {
      const r = renderedSize(img);
      const w = Math.max(natW, r.w);
      const h = Math.max(img.naturalHeight || 0, r.h);
      if (best.score < 1e7 && tooSmall(w, h, ctx.min)) return null;
    }
    if (ctx.minRendered) {
      const r = renderedSize(img);
      const hidden = r.w === 0 && r.h === 0; // off-screen carousel slide: keep
      if (!hidden && r.w < ctx.minRendered && r.h < ctx.minRendered) return null;
    }
    return { url: best.url, kind: 'image', score: best.score };
  }

  let unresolvedSeq = 0;

  function fromVideo(video) {
    let url = video.currentSrc || attr(video, 'src');
    if (!url) {
      // Pick the largest <source> if the page lists several resolutions.
      const sources = [...video.querySelectorAll('source[src]')]
        .filter((s) => !STREAM_EXT.test(s.src))
        .map((s) => ({ src: s.src, q: parseInt(attr(s, 'size') || attr(s, 'res') || attr(s, 'data-res') || attr(s, 'label'), 10) || 0 }))
        .sort((a, b) => b.q - a.q);
      url = sources[0]?.src || '';
    }
    url = url && absUrl(url);
    if (!url || video.srcObject || url.startsWith('blob:') || STREAM_EXT.test(url)) {
      // Streamed through MediaSource / HLS: the background resolves this from captured requests.
      const placeholder = url && url.startsWith('blob:') ? url : `blob:unresolved#${++unresolvedSeq}`;
      return { url: placeholder, kind: 'video', blob: true, score: 1 };
    }
    return { url, kind: 'video', score: 1e6 };
  }

  function backgroundUrl(el) {
    const bg = getComputedStyle(el).backgroundImage || '';
    const m = bg.match(/url\((['"]?)(.*?)\1\)/);
    return m ? absUrl(m[2]) : null;
  }

  function fromBackground(el, ctx) {
    const url = backgroundUrl(el);
    if (!url || !isUsableUrl(url)) return null;
    const r = renderedSize(el);
    if (tooSmall(r.w, r.h, Math.max(ctx.min, 80))) return null;
    return { url: upgradeUrl(url), kind: 'image', score: Math.max(r.w, 1) };
  }

  function fromLink(href) {
    const url = absUrl(href);
    if (!url || !/^https?:/i.test(url)) return null;
    if (VID_EXT.test(url)) return { url, kind: 'video', score: 1e8 };
    if (IMG_EXT.test(url)) return { url: upgradeUrl(url), kind: 'image', score: 1e8 };
    return null;
  }

  function itemFromElement(el, ctx) {
    if (!el) return null;
    if (el.tagName === 'IMG') return fromImg(el, ctx);
    if (el.tagName === 'VIDEO') return fromVideo(el);
    if (el.tagName === 'PICTURE') { const img = el.querySelector('img'); return img && fromImg(img, ctx); }
    if (el.tagName === 'SOURCE') return itemFromElement(el.parentElement, ctx);
    return fromBackground(el, ctx);
  }

  /** Collect every media item under `root` into `bag`. */
  function collectWithin(root, ctx, bag, { backgrounds = false } = {}) {
    for (const el of root.querySelectorAll('img, video')) bag.add(itemFromElement(el, ctx));
    for (const a of root.querySelectorAll('a[href]')) bag.add(fromLink(a.getAttribute('href')));
    if (backgrounds) {
      for (const el of root.querySelectorAll('[style*="background"]')) bag.add(fromBackground(el, ctx));
    }
  }

  /** OpenGraph / Twitter card / JSON-LD media. */
  function collectMeta(bag) {
    const meta = (sel) => [...document.querySelectorAll(sel)].map((m) => absUrl(m.content || m.href)).filter(Boolean);
    for (const u of meta('meta[property="og:image"], meta[property="og:image:secure_url"], meta[name="twitter:image"], link[rel="image_src"]')) {
      bag.add({ url: upgradeUrl(u), kind: 'image', score: 5e5 });
    }
    const vType = document.querySelector('meta[property="og:video:type"]')?.content || '';
    for (const u of meta('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]')) {
      if (VID_EXT.test(u) || /^video\//i.test(vType)) bag.add({ url: u, kind: 'video', score: 1e6 });
    }

    const SKIP_KEYS = new Set(['logo', 'author', 'publisher', 'creator', 'brand', 'thumbnail', 'thumbnailUrl', 'sameAs', 'potentialAction']);
    const addStr = (s, kind) => {
      const u = absUrl(s);
      if (!u || STREAM_EXT.test(u)) return;
      bag.add({ url: kind === 'image' ? upgradeUrl(u) : u, kind, score: 5e5 });
    };
    const walk = (node, depth, hint) => {
      if (node == null || depth > 8) return;
      if (typeof node === 'string') { if (hint) addStr(node, hint); return; }
      if (Array.isArray(node)) { node.forEach((n) => walk(n, depth + 1, hint)); return; }
      if (typeof node !== 'object') return;
      const type = [].concat(node['@type'] || []).join(' ');
      if (/VideoObject/i.test(type) && typeof node.contentUrl === 'string') addStr(node.contentUrl, 'video');
      if (/ImageObject/i.test(type) || hint === 'image') {
        const u = node.contentUrl || node.url;
        if (typeof u === 'string') addStr(u, 'image');
      }
      for (const [k, v] of Object.entries(node)) {
        if (SKIP_KEYS.has(k) || k === 'contentUrl' || k === 'url') continue;
        if (k === 'image') walk(v, depth + 1, 'image');
        else if (v && typeof v === 'object') walk(v, depth + 1, null);
      }
    };
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { walk(JSON.parse(s.textContent), 0, null); } catch { /* invalid JSON-LD */ }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Galleries and carousels                                           */
  /* ---------------------------------------------------------------- */

  const GALLERY_RE = /carousel|slider|slideshow|swiper|slick|splide|glide|flickity|gallery|embla|keen-slider|owl-|lightbox|photoswipe|fancybox|pswp|lg-outer/i;
  const CAROUSEL_SEL = ['[aria-roledescription*="carousel" i]', '[class*="carousel" i]', '[class*="slider" i]',
    '[class*="swiper" i]', '[class*="slick" i]', '[class*="splide" i]', '[class*="glide" i]', '[class*="flickity" i]',
    '[class*="gallery" i]', '[class*="slideshow" i]', '[class*="embla" i]', '[class*="keen-slider" i]'].join(',');
  const NEXT_SEL = ['[aria-label*="next" i]', '[title*="next" i]', '[class*="next" i]', '[data-slide="next"]',
    '[data-action="next"]', '[data-direction="next"]', '[data-glide-dir=">"]', '[class*="arrow-right" i]',
    '[class*="arrow--right" i]', '[class*="right-arrow" i]', '[class*="arrow_right" i]'].join(',');
  const NEXT_TEXT = /^(next|next slide|›|»|→|❯|〉|>)$/i;

  function isVisible(el) {
    if (!el.getClientRects().length) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && parseFloat(s.opacity || '1') > 0.05;
  }

  function isDisabled(el) {
    if (el.disabled || attr(el, 'aria-disabled') === 'true') return true;
    if (/(^|[\s_-])disabled/i.test(attr(el, 'class'))) return true;
    return getComputedStyle(el).pointerEvents === 'none';
  }

  function navigatesAway(el) {
    if (el.tagName !== 'A') return false;
    const href = attr(el, 'href');
    return !!href && !href.startsWith('#') && !/^javascript:/i.test(href);
  }

  function labelOf(el) {
    return `${attr(el, 'aria-label')} ${attr(el, 'title')} ${attr(el, 'class')}`;
  }

  function findNextButton(scope) {
    const ok = (btn) => btn && isVisible(btn) && !isDisabled(btn) && !navigatesAway(btn)
      && !btn.querySelector('img, video') && !/prev|previous|back/i.test(labelOf(btn));
    for (const el of scope.querySelectorAll(NEXT_SEL)) {
      const btn = el.closest('button, [role="button"], a') || el;
      if (!scope.contains(btn) && btn !== el) continue;
      if (btn === el && !el.matches('button, [role="button"], a, [tabindex]') && getComputedStyle(el).cursor !== 'pointer') continue;
      if (ok(btn)) return btn;
    }
    for (const btn of scope.querySelectorAll('button, [role="button"]')) {
      if (NEXT_TEXT.test((btn.textContent || '').trim()) && ok(btn)) return btn;
    }
    return null;
  }

  function countMedia(el) {
    return el.querySelectorAll('img, video').length;
  }

  function isGalleryish(el) {
    if (el.matches('[role="dialog"], [aria-modal="true"]')) return true;
    return GALLERY_RE.test(`${attr(el, 'class')} ${el.id || ''} ${attr(el, 'aria-roledescription')} ${attr(el, 'data-testid')}`);
  }

  /** Walk up from a media element to the gallery/carousel that contains it, if any. */
  function findGalleryContainer(el) {
    let candidate = null;
    let candidateDepth = 0;
    let depth = 0;
    for (let n = el; n && n !== document.body && n !== document.documentElement && depth < 16; n = n.parentElement, depth++) {
      if (candidate && depth - candidateDepth > 3) break;
      if (!isGalleryish(n)) continue;
      const media = countMedia(n);
      if (media >= 1 && findNextButton(n)) return n;
      if (!candidate && media >= 2) { candidate = n; candidateDepth = depth; }
    }
    if (candidate) {
      // Controls are often siblings of the slide track.
      const parent = candidate.parentElement;
      if (parent && parent !== document.body && findNextButton(parent)) return parent;
    }
    return candidate;
  }

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  }

  function visibleCarousels() {
    const found = [];
    for (const el of document.querySelectorAll(CAROUSEL_SEL)) {
      if (found.some((f) => f.contains(el) || el.contains(f))) continue;
      if (!inViewport(el) || el.getBoundingClientRect().height > innerHeight * 1.5) continue;
      if (!el.querySelector('img, video, [style*="background"]') || !findNextButton(el)) continue;
      found.push(el);
      if (found.length >= 3) break;
    }
    return found;
  }

  async function waitForImages(root, timeout = 1500) {
    const pending = [...root.querySelectorAll('img')].filter((i) => !i.complete && inViewport(i));
    if (!pending.length) return;
    await Promise.race([
      Promise.all(pending.map((i) => new Promise((r) => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); }))),
      sleep(timeout)
    ]);
  }

  /** Click through a carousel's "Next" control, collecting slides as they lazy-load. */
  async function stepThrough(container, grab, bag, onStep) {
    let stale = 0;
    for (let step = 1; step <= 40; step++) {
      const btn = findNextButton(container);
      if (!btn) break;
      const before = bag.size;
      btn.click();
      await sleep(450);
      await waitForImages(container);
      grab();
      if (bag.size === before) {
        if (++stale >= 3) break; // looped carousel, or nothing new is loading
      } else {
        stale = 0;
      }
      onStep?.(step, bag.size);
    }
  }

  async function scanContainer(container, ctx, report) {
    const bag = new MediaBag();
    const grab = () => collectWithin(container, ctx, bag, { backgrounds: true });
    grab();
    await stepThrough(container, grab, bag, (step, n) => report(`SnapGrab: Scanning gallery… ${n} found`));
    return bag.list();
  }

  async function scanPage(ctx, report) {
    const bag = new MediaBag();
    collectWithin(document, ctx, bag);
    collectMeta(bag);
    for (const c of visibleCarousels()) {
      const grab = () => collectWithin(c, ctx, bag, { backgrounds: true });
      grab();
      await stepThrough(c, grab, bag, (step, n) => report(`SnapGrab: Scanning carousel… ${n} found`));
    }
    return bag.list();
  }

  /* ---------------------------------------------------------------- */
  /* Resolving what was right-clicked                                  */
  /* ---------------------------------------------------------------- */

  function mediaAtPoint(x, y) {
    let bgHit = null;
    for (const el of document.elementsFromPoint(x, y)) {
      if (el === document.body || el === document.documentElement) break;
      if (el.tagName === 'IMG' || el.tagName === 'VIDEO') return el;
      if (el.tagName === 'PICTURE') return el.querySelector('img') || el;
      if (!bgHit && backgroundUrl(el)) bgHit = el;
    }
    return bgHit;
  }

  function resolveTarget(opts) {
    if (opts.source !== 'menu') return null;
    if (opts.srcUrl) {
      for (const el of document.querySelectorAll('img, video, source')) {
        if (el.currentSrc === opts.srcUrl || el.src === opts.srcUrl) {
          return { el: el.tagName === 'SOURCE' ? el.parentElement : el, anchor: el };
        }
      }
    }
    if (lastCtx && Date.now() - lastCtx.time < 120000) {
      const el = mediaAtPoint(lastCtx.x, lastCtx.y);
      return { el, anchor: el || lastCtx.target, clicked: lastCtx.target };
    }
    return null;
  }

  /**
   * What the right-click menu should offer for the last right-click (Firefox relabels the menu):
   * 'video' | 'image' | 'post' (a social post with several photos/videos) | 'videos' (a YouTube list)
   * | 'page' (nothing specific under the cursor).
   */
  function describeTarget() {
    if (!lastCtx || Date.now() - lastCtx.time > 10000) return 'page';
    const el = mediaAtPoint(lastCtx.x, lastCtx.y);
    const hit = el || lastCtx.target;
    if (isYouTube()) {
      const link = [lastCtx.target, hit].map((n) => n?.closest?.('a[href]')).find((a) => a && ytVideoId(a.href));
      if (link || ytVideoId(location.href)) return 'video';
      return 'videos';
    }
    if (isInstagram() || isX() || isFacebook()) {
      const post = hit?.closest?.('article, [role="article"], [role="dialog"], [aria-posinset]');
      if (post) {
        const visible = [...post.querySelectorAll('img, video')].filter((m) => {
          const r = m.getBoundingClientRect();
          return r.width >= 120 && r.height >= 120;
        });
        const carousel = !!findNextButton(post) || post.querySelectorAll('ul li img, ul li video').length > 1;
        if (carousel || visible.length > 1) return 'post';
        if (visible.some((m) => m.tagName === 'VIDEO')) return 'video';
        if (visible.length === 1) return 'image';
      }
    }
    if (el?.tagName === 'VIDEO') return 'video';
    if (el) return 'image';
    return 'page';
  }

  function mostVisible(nodes) {
    let best = null;
    let bestArea = 0;
    for (const n of nodes) {
      const r = n.getBoundingClientRect();
      const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
      const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
      const area = Math.max(0, w) * Math.max(0, h);
      if (area > bestArea) { bestArea = area; best = n; }
    }
    return best;
  }

  /* ---------------------------------------------------------------- */
  /* Instagram                                                         */
  /* ---------------------------------------------------------------- */

  const IG_POST = /\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]{5,})/;
  const IG_APP_ID = '936619743392459'; // public id of the instagram.com web client

  const isInstagram = () => /(^|\.)instagram\.com$/i.test(location.hostname);

  function igCodeToId(code) {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let id = 0n;
    for (const ch of code.slice(0, 11)) {
      const i = A.indexOf(ch);
      if (i < 0) return null;
      id = id * 64n + BigInt(i);
    }
    return id.toString();
  }

  function igCodeFrom(scope) {
    if (!scope) return null;
    const links = [...scope.querySelectorAll('a[href]')].filter((a) => IG_POST.test(attr(a, 'href')));
    const a = links.find((l) => l.querySelector('time')) || links[0];
    return a ? attr(a, 'href').match(IG_POST)[1] : null;
  }

  function pickLargest(list) {
    return (list || []).reduce((best, c) => (!best || (c.width || 0) * (c.height || 0) > (best.width || 0) * (best.height || 0) ? c : best), null);
  }

  async function igFetchMedia(mediaId) {
    const res = await pageFetch(`${location.origin}/api/v1/media/${mediaId}/info/`, {
      credentials: 'include',
      headers: { 'X-IG-App-ID': IG_APP_ID, 'X-Requested-With': 'XMLHttpRequest' }
    });
    if (!res.ok) throw new Error(`Instagram API ${res.status}`);
    const data = await res.json();
    const m = data?.items?.[0];
    if (!m) throw new Error('Instagram API: no media');
    const user = m.user?.username || m.owner?.username || '';
    const code = m.code || mediaId;
    const slides = m.carousel_media?.length ? m.carousel_media : [m];
    const width = String(slides.length).length;
    const items = slides.map((s, i) => {
      const name = `${user || 'instagram'}_${code}${slides.length > 1 ? `_${String(i + 1).padStart(width, '0')}` : ''}`;
      const vid = pickLargest(s.video_versions);
      if (vid?.url) return { url: vid.url, kind: 'video', name, score: 1e9 };
      const img = pickLargest(s.image_versions2?.candidates);
      return img?.url ? { url: img.url, kind: 'image', name, score: 1e9 } : null;
    }).filter(Boolean);
    return { items, user };
  }

  async function collectInstagram(target, ctx, report) {
    const el = target?.el || target?.anchor || null;
    let scope = el?.closest?.('article') || null;
    let mediaId = null;
    let code = null;

    const story = location.pathname.match(/\/stories\/[^/]+\/(\d+)/);
    if (story) {
      mediaId = story[1];
    } else {
      const link = el?.closest?.('a[href]');
      code = (link && attr(link, 'href').match(IG_POST)?.[1]) || igCodeFrom(scope);
      if (!code) code = location.pathname.match(IG_POST)?.[1] || null; // permalink page or open post dialog
      if (!code && !el) {
        scope = mostVisible(document.querySelectorAll('article'));
        code = igCodeFrom(scope);
      }
      if (code) mediaId = igCodeToId(code);
    }

    if (mediaId) {
      try {
        const { items, user } = await igFetchMedia(mediaId);
        if (items.length) {
          return { items, scope: items.length > 1 ? 'gallery' : 'single', group: { site: 'instagram.com', user } };
        }
      } catch (e) {
        console.debug('[SnapGrab] Instagram API unavailable, falling back to page scan:', e);
      }
    }

    // Fallback: walk the post's carousel in the DOM.
    const dialog = document.querySelector('[role="dialog"]');
    scope = scope || dialog?.querySelector('article') || dialog || mostVisible(document.querySelectorAll('article'));
    if (!scope) return null;
    const items = await scanContainer(scope, { ...ctx, minRendered: 120 }, report);
    const userLink = scope.querySelector('header a[href^="/"]');
    const user = userLink ? attr(userLink, 'href').split('/').filter(Boolean)[0] : '';
    return { items, scope: items.length > 1 ? 'gallery' : 'single', group: { site: 'instagram.com', user } };
  }

  /* ---------------------------------------------------------------- */
  /* Page-hook lookups (hook.js caches X / Facebook API responses)     */
  /* ---------------------------------------------------------------- */

  function queryHook(keys, timeout = 400) {
    return new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const onMsg = (e) => {
        if (typeof e.data !== 'string' || !e.data.startsWith('snapgrab:reply:')) return;
        let d;
        try { d = JSON.parse(e.data.slice(15)); } catch { return; }
        if (d.id !== id) return;
        removeEventListener('message', onMsg);
        clearTimeout(timer);
        resolve(d.results || {});
      };
      addEventListener('message', onMsg);
      const timer = setTimeout(() => { removeEventListener('message', onMsg); resolve(null); }, timeout);
      window.postMessage(`snapgrab:query:${JSON.stringify({ id, keys })}`, '*');
    });
  }

  async function hookLookup(keys) {
    let r = await queryHook(keys);
    if (r === null) {
      // Tab was open before SnapGrab was installed/updated: inject the hook now.
      try { await api.runtime.sendMessage({ type: 'SNAPGRAB_INJECT_HOOK' }); } catch { /* ignore */ }
      r = await queryHook(keys);
    }
    return r || {};
  }

  /* ---------------------------------------------------------------- */
  /* X / Twitter                                                       */
  /* ---------------------------------------------------------------- */

  const isX = () => /(^|\.)(x|twitter)\.com$/i.test(location.hostname);
  const X_STATUS = /\/status(?:es)?\/(\d+)/;

  function xStatusFrom(scope) {
    if (!scope) return null;
    const links = [...scope.querySelectorAll('a[href*="/status/"]')];
    const a = links.find((l) => l.querySelector('time')) || links[0];
    return a ? attr(a, 'href').match(X_STATUS)?.[1] || null : null;
  }

  function xSyndicationUrl(id) {
    const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    return `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${token}`;
  }

  function xItems(entry, id) {
    const media = entry.media || [];
    const width = String(media.length).length;
    return media.map((m, i) => {
      const name = `${entry.user || 'x'}_${id}${media.length > 1 ? `_${String(i + 1).padStart(width, '0')}` : ''}`;
      if (m.type === 'video' || m.type === 'animated_gif') {
        const best = (m.video_info?.variants || [])
          .filter((v) => v.content_type === 'video/mp4' && v.url)
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
        return best ? { url: best.url.replace(/\?tag=\d+$/, ''), kind: 'video', name, score: 1e9 } : null;
      }
      if (!m.media_url_https) return null;
      try {
        const u = new URL(m.media_url_https);
        const ext = (u.pathname.match(/\.(\w+)$/) || [])[1] || 'jpg';
        u.pathname = u.pathname.replace(/\.\w+$/, '');
        u.search = `?format=${ext}&name=orig`;
        return { url: u.href, kind: 'image', name, score: 1e9 };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  async function collectX(target) {
    const el = target?.el || target?.anchor || null;
    let article = el?.closest?.('article') || null;
    let id = xStatusFrom(article);
    if (!id) id = location.pathname.match(X_STATUS)?.[1] || null; // status page or photo/video viewer
    if (!id && !el) {
      article = mostVisible(document.querySelectorAll('article[data-testid="tweet"], article'));
      id = xStatusFrom(article);
    }
    if (!id) return null;

    let entry = (await hookLookup([`x:${id}`]))[`x:${id}`];
    if (!entry?.media?.length) {
      try {
        const data = await api.runtime.sendMessage({ type: 'SNAPGRAB_FETCH_JSON', url: xSyndicationUrl(id) });
        if (data?.mediaDetails?.length) entry = { user: data.user?.screen_name || '', media: data.mediaDetails };
      } catch { /* fall back to the page */ }
    }
    if (!entry?.media?.length) return null;
    const items = xItems(entry, id);
    return items.length ? { items, scope: items.length > 1 ? 'gallery' : 'single', group: { site: 'x.com', user: entry.user } } : null;
  }

  /* ---------------------------------------------------------------- */
  /* Facebook                                                          */
  /* ---------------------------------------------------------------- */

  const isFacebook = () => /(^|\.)facebook\.com$/i.test(location.hostname);

  function fbIdsFromHref(href) {
    const out = [];
    let m;
    if ((m = href.match(/\/reels?\/(\d{5,})/))) out.push(['v', m[1]]);
    if ((m = href.match(/\/videos\/(?:[^/?#]+\/)?(\d{5,})/))) out.push(['v', m[1]]);
    if ((m = href.match(/\/watch\/?(?:live\/?)?\?(?:.*&)?v=(\d{5,})/))) out.push(['v', m[1]]);
    if ((m = href.match(/[?&]fbid=(\d{5,})/))) out.push(['p', m[1]]);
    if ((m = href.match(/\/photos\/(?:[^/?#]+\/)*(\d{8,})/))) out.push(['p', m[1]]);
    return out;
  }

  async function collectFacebook(target, ctx) {
    const el = target?.el || target?.anchor || null;
    let scope = el?.closest?.('[aria-posinset], [role="article"], [role="dialog"]') || null;
    if (!scope && !el) scope = mostVisible(document.querySelectorAll('[aria-posinset], [role="main"] [role="article"]'));

    const ids = []; // [kind, id, linkElement]
    const seen = new Set();
    const add = (kind, id, link) => {
      if (seen.has(kind + id)) return;
      seen.add(kind + id);
      ids.push([kind, id, link]);
    };
    const ownLink = el?.closest?.('a[href]');
    if (ownLink) for (const [k, id] of fbIdsFromHref(ownLink.href)) add(k, id, ownLink);
    if (scope) for (const a of scope.querySelectorAll('a[href]')) for (const [k, id] of fbIdsFromHref(a.href)) add(k, id, a);
    if (!ids.length) for (const [k, id] of fbIdsFromHref(location.href)) add(k, id, null); // reel / watch / photo page
    if (!ids.length) return null;

    const found = await hookLookup(ids.map(([k, id]) => `fb${k}:${id}`));
    const items = [];
    for (const [k, id, link] of ids) {
      const hit = found[`fb${k}:${id}`];
      if (k === 'v' && (hit?.hd || hit?.sd)) items.push({ url: hit.hd || hit.sd, kind: 'video', name: `facebook_${id}`, score: 1e9 });
      else if (k === 'v' && (link?.querySelector('video') || (ids.length === 1 && el?.tagName === 'VIDEO'))) {
        // Not in the page data: let the background match it to a captured stream.
        items.push({ ...fromVideo(link?.querySelector('video') || el), name: `facebook_${id}` });
      }
      else if (k === 'p' && hit?.url) items.push({ url: hit.url, kind: 'image', name: `facebook_${id}`, score: 1e9 });
      else if (k === 'p' && link?.querySelector('img')) {
        const img = fromImg(link.querySelector('img'), { min: 0 });
        if (img) items.push({ ...img, name: `facebook_${id}` });
      }
    }
    if (!items.length) return null;
    return { items, scope: items.length > 1 ? 'gallery' : 'single', group: { site: 'facebook.com', user: '' } };
  }

  /* ---------------------------------------------------------------- */
  /* YouTube                                                           */
  /* ---------------------------------------------------------------- */

  // Video download itself runs in the extension (engine/streams.js); here we only work out
  // which video was meant, plus the page's visitor id that YouTube's player API expects.
  const isYouTube = () => /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(location.hostname);

  function ytVideoId(href) {
    try {
      const u = new URL(href, location.href);
      if (/(^|\.)youtu\.be$/i.test(u.hostname)) return u.pathname.slice(1, 12) || null;
      if (!/(^|\.)(youtube\.com|youtube-nocookie\.com)$/i.test(u.hostname)) return null;
      const v = u.searchParams.get('v');
      if (v && /^[\w-]{11}$/.test(v)) return v;
      return u.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/)?.[1] || null;
    } catch {
      return null;
    }
  }

  function ytVisitorData() {
    for (const s of document.scripts) {
      const m = s.textContent.match(/"VISITOR_DATA":"([^"]+)"/);
      if (m) return m[1];
    }
    return null;
  }

  function ytTitleFor(link) {
    const card = link.closest('ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer, ytd-reel-item-renderer, yt-lockup-view-model, ytm-shorts-lockup-view-model');
    const t = card?.querySelector('#video-title, h3, .yt-lockup-metadata-view-model__title, .shortsLockupViewModelHostMetadataTitle');
    return (t?.textContent || link.getAttribute('title') || link.getAttribute('aria-label') || '').trim().slice(0, 200);
  }

  // YouTube's player API answers 403 to requests from an extension origin, so this call is made
  // from the page (same origin, no cookies). Clients from yt-dlp's INNERTUBE_CLIENTS
  // (yt_dlp/extractor/youtube/_base.py): 'visionos' is yt-dlp's default when it has no JS runtime
  // (its stream URLs need no signature / n-challenge solving and no PO token); 'ios_producer' is
  // the fallback yt-dlp uses for "made for kids" videos that visionos refuses.
  // Keep in sync with YT_CLIENTS in engine/streams.js.
  const YT_CLIENTS = [
    { id: '101', client: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en' } },
    { id: '92', client: { clientName: 'IOS_PRODUCER', clientVersion: '0.147.945', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en' } }
  ];

  async function ytFetchPlayer(videoId, visitorData) {
    let first = null;
    for (const c of YT_CLIENTS) {
      const r = await ytFetchPlayerAs(c, videoId, visitorData);
      if (r.playabilityStatus?.status === 'OK' && (r.streamingData.adaptiveFormats || r.streamingData.formats)) return r;
      first = first || r;
    }
    return first;
  }

  async function ytFetchPlayerAs({ id, client }, videoId, visitorData) {
    const res = await pageFetch(`${location.origin}/youtubei/v1/player?prettyPrint=false`, {
      method: 'POST',
      credentials: 'omit',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': id,
        'X-YouTube-Client-Version': client.clientVersion,
        ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {})
      },
      body: JSON.stringify({
        context: { client: { ...client, ...(visitorData ? { visitorData } : {}) } },
        videoId,
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true,
        racyCheckOk: true
      })
    });
    const text = await res.text();
    if (!res.ok || text.trimStart().startsWith('<')) {
      throw new Error(res.status === 429 || text.includes('automated queries')
        ? 'YouTube is rate-limiting requests from your network right now. Try again in a few minutes.'
        : `YouTube refused the request (HTTP ${res.status}).`);
    }
    const j = JSON.parse(text);
    // Only what the engine needs (keeps the extension message small).
    const sd = j.streamingData || {};
    const vd = j.videoDetails || {};
    return {
      playabilityStatus: { status: j.playabilityStatus?.status, reason: j.playabilityStatus?.reason, messages: j.playabilityStatus?.messages },
      streamingData: { formats: sd.formats, adaptiveFormats: sd.adaptiveFormats, licenseInfos: sd.licenseInfos, drmParams: sd.drmParams },
      videoDetails: { title: vd.title, author: vd.author, lengthSeconds: vd.lengthSeconds, isLive: vd.isLive, isUpcoming: vd.isUpcoming }
    };
  }

  const ytItem = (id, title) => ({
    url: `https://www.youtube.com/watch?v=${id}`, kind: 'video', name: null,
    stream: { type: 'youtube', videoId: id, title: title || '' }
  });

  function ytCurrentTitle() {
    const h = document.querySelector('ytd-watch-metadata h1, h1.ytd-watch-metadata, #title h1');
    return (h?.textContent || document.title.replace(/^\(\d+\)\s*/, '').replace(/\s+-\s+YouTube$/, '')).trim();
  }

  // Ads, the masthead and the left guide link to videos too; leave those out.
  const YT_SKIP = 'ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-promoted-sparkles-web-renderer, ytd-display-ad-renderer, ytd-player-legacy-desktop-watch-ads-renderer, [is-ad], #masthead-container, ytd-masthead, tp-yt-app-drawer, ytd-mini-guide-renderer, ytd-guide-renderer';

  /** Every video linked on the page, in page order (a playlist's own list when there is one). */
  function ytAllVideos() {
    const seen = new Set();
    const out = [];
    const add = (id, title) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(ytItem(id, title));
    };
    const here = ytVideoId(location.href);
    const inPlaylist = new URL(location.href).searchParams.has('list');
    if (here) add(here, ytCurrentTitle());
    const panel = inPlaylist && document.querySelector('ytd-playlist-panel-renderer #items, ytd-playlist-video-list-renderer #contents');
    const scopeEl = panel || document.querySelector('ytd-app #content, ytd-app') || document;
    for (const a of scopeEl.querySelectorAll('a[href]')) {
      if (a.closest(YT_SKIP)) continue;
      const id = ytVideoId(a.href);
      if (id) add(id, ytTitleFor(a));
    }
    return out;
  }

  /**
   * YouTube never falls back to the generic page scan (it would save every thumbnail):
   *  - a thumbnail / playlist entry: that video;
   *  - anywhere on a watch / Shorts / embed page: the video being watched;
   *  - elsewhere (home, channel, search, playlist), or opts.allVideos: every video on the page.
   * The player response is fetched later, one video at a time (SNAPGRAB_YT_PLAYER), so a long
   * list starts at once and its stream URLs are fresh when each download begins.
   */
  async function collectYouTube(opts, target) {
    const group = { site: 'youtube.com', user: '' };
    const el = target?.el || target?.anchor || null;
    if (!opts.allVideos) {
      // The link that was right-clicked wins over a picture that happens to sit under the pointer.
      const clickedLink = target?.clicked?.closest?.('a[href]');
      const link = clickedLink && ytVideoId(clickedLink.href) ? clickedLink : el?.closest?.('a[href]');
      const linked = link ? ytVideoId(link.href) : null;
      if (linked) return { items: [ytItem(linked, ytTitleFor(link))], scope: 'single', group };
      const here = ytVideoId(location.href);
      if (here) return { items: [ytItem(here, ytCurrentTitle())], scope: 'single', group };
    }
    const items = ytAllVideos();
    return { items, scope: items.length > 1 ? 'youtube-list' : 'single', group };
  }

  /* ---------------------------------------------------------------- */
  /* Main collection entry point                                       */
  /* ---------------------------------------------------------------- */

  async function blobToDataUrl(url, maxBytes) {
    const res = await pageFetch(url);
    const blob = await res.blob();
    if (blob.size > maxBytes) throw new Error('too large to transfer');
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  async function collect(opts, settings) {
    const ctx = { min: Math.max(0, Number(settings.minImageSize) || 0) };
    const site = location.hostname.replace(/^www\./, '') || 'local-file';
    const report = (text) => { if (settings.showToasts) Toast.show({ state: 'busy', text }); };

    const target = resolveTarget(opts);
    let result = null;

    if (isYouTube()) {
      result = await collectYouTube(opts, target);
      if (!result.items.length) return { error: 'No videos found here. Right-click a video or its thumbnail.' };
      // A list is confirmed by the background after it drops videos already downloaded,
      // so the question can say how many are new.
      return {
        items: result.items, scope: result.scope, group: result.group,
        needsConfirm: result.items.length > 1,
        title: (document.title || '').trim().slice(0, 150)
      };
    }
    if (isInstagram()) result = await collectInstagram(target, ctx, report);
    else if (isX()) result = await collectX(target);
    else if (isFacebook()) result = await collectFacebook(target, ctx);

    if (!result || !result.items.length) {
      let items = [];
      let scope = 'single';
      if (target?.anchor) {
        const container = findGalleryContainer(target.el || target.anchor);
        if (container) {
          items = await scanContainer(container, ctx, report);
          scope = 'gallery';
          // Make sure the clicked item itself is included even if it is tiny.
          const own = itemFromElement(target.el, { min: 0 });
          if (own && !items.some((i) => dedupeKey(i.url) === dedupeKey(own.url))) items.unshift(own);
        } else if (target.el) {
          const own = itemFromElement(target.el, { min: 0 });
          if (own) items = [own];
        }
      }
      if (!items.length && opts.srcUrl) {
        const isVideo = opts.mediaType === 'video';
        items = [{ url: opts.srcUrl, kind: isVideo ? 'video' : 'image', blob: isVideo && opts.srcUrl.startsWith('blob:') }];
      }
      if (!items.length && opts.linkUrl) {
        const linked = fromLink(opts.linkUrl);
        if (linked) items = [linked];
      }
      if (!items.length) {
        items = await scanPage(ctx, report);
        scope = 'page';
      }
      result = { items, scope, group: { site } };
    }

    let items = result.items.filter((i) => i && i.url);

    const limit = Number(settings.confirmAbove) || 0;
    if (limit > 0 && items.length > limit) {
      const ok = await Toast.confirm(`SnapGrab found ${items.length} items on this page. Download them all?`, `Download ${items.length}`);
      if (!ok) return { cancelled: true };
    }

    // Page-made blob: images (and non-streamed blob: videos) are converted so the downloads API can save them.
    const out = [];
    for (const it of items) {
      if (it.url.startsWith('blob:') && !it.url.startsWith('blob:unresolved')) {
        try {
          out.push({ ...it, url: await blobToDataUrl(it.url, 40 * 1024 * 1024), blob: false });
          continue;
        } catch {
          if (it.kind !== 'video') continue; // unreadable image blob: skip
          out.push({ ...it, blob: true });
          continue;
        }
      }
      out.push(it);
    }
    return {
      items: out.map(({ url, kind, name, blob, stream }) => ({ url, kind, name: name || null, blob: !!blob, ...(stream ? { stream } : {}) })),
      scope: result.scope,
      group: result.group,
      title: (document.title || '').trim().slice(0, 150)
    };
  }

  /* ---------------------------------------------------------------- */
  /* Toast UI (shadow DOM, styled via CSSOM so page CSP cannot block)  */
  /* ---------------------------------------------------------------- */

  const Toast = (() => {
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let host;
    let card;
    let iconWrap;
    let textEl;
    let subEl;
    let cancelRow;
    let cancelBtn;
    let barFill;
    let actions;
    let hideTimer;
    let spin;
    let busy = false;

    const mk = (tag, css, parent) => {
      const el = document.createElement(tag);
      if (css) el.style.cssText = css;
      if (parent) parent.appendChild(el);
      return el;
    };

    const svg = (paths, opts = {}) => {
      const s = document.createElementNS(SVG_NS, 'svg');
      s.setAttribute('viewBox', '0 0 24 24');
      s.setAttribute('width', '16');
      s.setAttribute('height', '16');
      s.setAttribute('fill', 'none');
      s.setAttribute('stroke', opts.stroke || '#fff');
      s.setAttribute('stroke-width', opts.width || '2.6');
      s.setAttribute('stroke-linecap', 'round');
      s.setAttribute('stroke-linejoin', 'round');
      for (const d of paths) {
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', d);
        s.appendChild(p);
      }
      return s;
    };

    const ICONS = {
      busy: () => svg(['M12 3a9 9 0 1 1-9 9'], { width: '2.8' }),
      success: () => svg(['M5 12.5l4.2 4.2L19 7']),
      error: () => svg(['M12 7v6', 'M12 17h.01']),
      info: () => svg(['M12 11v6', 'M12 7h.01']),
      confirm: () => svg(['M12 4v11', 'M7 10.5l5 5 5-5', 'M6 20h12'])
    };
    const TINT = {
      busy: 'linear-gradient(135deg,#7c5cff,#22d3ee)',
      success: 'linear-gradient(135deg,#10b981,#22d3ee)',
      error: 'linear-gradient(135deg,#f43f5e,#f97316)',
      info: 'linear-gradient(135deg,#7c5cff,#a78bfa)',
      confirm: 'linear-gradient(135deg,#7c5cff,#22d3ee)'
    };

    function build() {
      host = document.createElement('snapgrab-toast');
      host.style.cssText = 'all:initial;position:fixed;right:20px;bottom:20px;z-index:2147483647;pointer-events:none;display:block;';
      const root = host.attachShadow({ mode: 'closed' });
      card = mk('div', [
        'pointer-events:auto;box-sizing:border-box;position:relative;overflow:hidden',
        'display:flex;align-items:flex-start;gap:11px;min-width:260px;max-width:380px',
        'padding:12px 34px 14px 12px;border-radius:14px',
        'background:rgba(17,19,38,.94);color:#eef2ff;border:1px solid rgba(255,255,255,.09)',
        'box-shadow:0 12px 32px rgba(8,8,24,.35),0 2px 6px rgba(8,8,24,.25)',
        'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)',
        'font:500 13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;letter-spacing:.1px'
      ].join(';'), root);
      card.setAttribute('role', 'status');
      card.setAttribute('aria-live', 'polite');
      iconWrap = mk('div', 'flex:none;width:26px;height:26px;border-radius:8px;display:flex;align-items:center;justify-content:center;margin-top:1px', card);
      const body = mk('div', 'flex:1;min-width:0;padding-top:4px', card);
      textEl = mk('div', 'word-wrap:break-word;overflow-wrap:anywhere', body);
      subEl = mk('div', 'display:none;margin-top:2px;font-weight:400;font-size:12px;color:#a5b4fc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis', body);
      actions = mk('div', 'display:none;gap:8px;margin-top:10px', body);
      // Cancel for a running queue: built once and only shown/hidden, so progress updates
      // several times a second don't recreate the button under the pointer.
      cancelRow = mk('div', 'display:none;margin-top:8px', body);
      cancelBtn = mk('button', [
        'all:unset;cursor:pointer;padding:4px 10px;border-radius:7px;font:600 11.5px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif',
        'background:rgba(255,255,255,.08);color:#e0e7ff;border:1px solid rgba(255,255,255,.12)'
      ].join(';'), cancelRow);
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        cancelBtn.textContent = 'Stopping…';
        api.runtime.sendMessage({ type: 'SNAPGRAB_CANCEL' }).catch(() => {});
      });
      const close = mk('button', [
        'all:unset;cursor:pointer;position:absolute;top:8px;right:8px;width:22px;height:22px;border-radius:6px',
        'display:flex;align-items:center;justify-content:center;color:#a5b4fc;opacity:.75'
      ].join(';'), card);
      close.setAttribute('aria-label', 'Dismiss');
      close.appendChild(svg(['M6 6l12 12', 'M18 6L6 18'], { stroke: '#c7d2fe', width: '2.2' }));
      close.addEventListener('click', () => (cancelAsk ? cancelAsk() : hide(true)));
      const bar = mk('div', 'position:absolute;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,.06)', card);
      barFill = mk('div', 'height:100%;width:0;background:linear-gradient(90deg,#7c5cff,#22d3ee);transition:width .25s ease', bar);
    }

    function mount() {
      if (!host) build();
      if (!host.isConnected) {
        (document.body || document.documentElement).appendChild(host);
        if (!reduceMotion) {
          try {
            card.animate([{ opacity: 0, transform: 'translateY(10px) scale(.98)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.2,.8,.2,1)' });
          } catch { /* animations unavailable */ }
        }
      }
    }

    function setIcon(state) {
      iconWrap.textContent = '';
      iconWrap.style.background = TINT[state] || TINT.info;
      const icon = (ICONS[state] || ICONS.info)();
      iconWrap.appendChild(icon);
      spin?.cancel?.();
      spin = null;
      if (state === 'busy' && !reduceMotion) {
        try { spin = icon.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], { duration: 800, iterations: Infinity }); } catch { /* static */ }
      }
    }

    function hide(immediate) {
      clearTimeout(hideTimer);
      if (!host?.isConnected) return;
      const done = () => { host.remove(); spin?.cancel?.(); lastState = ''; };
      if (immediate || reduceMotion) return done();
      try {
        card.animate([{ opacity: 1 }, { opacity: 0, transform: 'translateY(6px)' }], { duration: 180 }).onfinish = done;
      } catch { done(); }
    }

    let lastState = '';
    let asking = false;  // a confirm prompt is on screen
    let cancelAsk = null; // answers it with Cancel (the close button)
    let deferred = null; // the latest update that arrived while it was
    function show(data = {}) {
      // A running queue keeps sending progress: hold it back so the prompt and its buttons stay.
      if (asking) { deferred = data; return; }
      paint(data);
    }
    function paint({ state = 'info', text = '', sub = '', progress, cancellable = false } = {}) {
      busy = state === 'busy';
      mount();
      // Progress updates arrive several times a second: keep the spinning icon running.
      if (state !== lastState || state !== 'busy') setIcon(state);
      lastState = state;
      textEl.textContent = text;
      subEl.textContent = sub;
      subEl.style.display = sub ? 'block' : 'none';
      const showCancel = cancellable && state === 'busy';
      if (showCancel && cancelRow.style.display === 'none') cancelBtn.textContent = 'Cancel';
      cancelRow.style.display = showCancel ? 'block' : 'none';
      actions.style.display = 'none';
      actions.textContent = '';
      barFill.parentElement.style.display = typeof progress === 'number' ? 'block' : 'none';
      if (typeof progress === 'number') barFill.style.width = `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%`;
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => hide(), state === 'busy' ? 90000 : state === 'error' ? 7000 : 4500);
    }

    function button(label, primary) {
      const b = mk('button', [
        'all:unset;cursor:pointer;padding:6px 12px;border-radius:8px;font:600 12px/1.2 system-ui,-apple-system,"Segoe UI",sans-serif',
        primary ? 'background:linear-gradient(135deg,#7c5cff,#22d3ee);color:#0b1020' : 'background:rgba(255,255,255,.08);color:#e0e7ff'
      ].join(';'), actions);
      b.textContent = label;
      return b;
    }

    function confirm(text, okLabel) {
      return new Promise((resolve) => {
        const behind = busy ? { state: 'busy', text: textEl?.textContent || '', sub: subEl?.textContent || '', cancellable: cancelRow?.style.display === 'block' } : null;
        paint({ state: 'confirm', text });
        asking = true;
        deferred = behind;
        clearTimeout(hideTimer);
        actions.style.display = 'flex';
        const ok = button(okLabel, true);
        const cancel = button('Cancel', false);
        let settled = false;
        const finish = (v) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          asking = false;
          cancelAsk = null;
          const next = deferred;
          deferred = null;
          if (next) paint(next); else if (!v) hide();
          resolve(v);
        };
        ok.addEventListener('click', () => finish(true));
        cancel.addEventListener('click', () => finish(false));
        const timer = setTimeout(() => finish(false), 30000);
        cancelAsk = () => finish(false);
        ok.focus();
      });
    }

    return { show, hide, confirm, isBusy: () => busy && !!host?.isConnected };
  })();

  /* ---------------------------------------------------------------- */
  /* Messaging                                                         */
  /* ---------------------------------------------------------------- */

  // While a long video job runs, ping the background so the browser doesn't suspend it
  // (Chrome service worker / Firefox event page idle timeouts).
  let keepTimer = null;
  // While SnapGrab is scanning or downloading for this tab, closing or reloading it asks first
  // ("Leave page?"): the browser's own dialog, shown only after the user has interacted with the page.
  const warnLeave = (e) => { e.preventDefault(); e.returnValue = ''; };
  function setKeepAlive(on) {
    clearInterval(keepTimer);
    keepTimer = null;
    removeEventListener('beforeunload', warnLeave);
    if (!on) return;
    addEventListener('beforeunload', warnLeave);
    const until = Date.now() + 3 * 3600 * 1000;
    keepTimer = setInterval(() => {
      if (Date.now() > until) return setKeepAlive(false);
      api.runtime.sendMessage({ type: 'SNAPGRAB_HEARTBEAT' }).then((busy) => {
        if (busy !== false) return;
        // The browser restarted SnapGrab's background worker mid-job, so no final update will come.
        setKeepAlive(false);
        if (Toast.isBusy()) {
          Toast.show({ state: 'info', text: 'SnapGrab: The browser interrupted this job. Files that had already started will still finish in your Downloads folder; grab again for anything missing.' });
        }
      }, () => {});
    }, 20000);
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg?.type) {
      case 'SNAPGRAB_PING':
        sendResponse({ ok: true });
        return false;
      case 'SNAPGRAB_KEEPALIVE':
        setKeepAlive(!!msg.on);
        sendResponse(true);
        return false;
      case 'SNAPGRAB_TOAST':
        if (window === window.top) Toast.show(msg.toast);
        sendResponse({ ok: true });
        return false;
      case 'SNAPGRAB_COLLECT':
        collect(msg.opts || {}, msg.settings || {}).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
        return true;
      case 'SNAPGRAB_DESCRIBE':
        try { sendResponse({ kind: describeTarget() }); } catch { sendResponse({ kind: 'page' }); }
        return false;
      case 'SNAPGRAB_CONFIRM':
        if (window !== window.top) { sendResponse(false); return false; }
        Toast.confirm(msg.text, msg.okLabel || 'Download').then(sendResponse, () => sendResponse(false));
        return true;
      case 'SNAPGRAB_YT_PLAYER':
        if (!isYouTube()) { sendResponse({ error: 'not-youtube' }); return false; }
        ytFetchPlayer(msg.videoId, ytVisitorData()).then(sendResponse, (e) => sendResponse({ error: String(e?.message || e) }));
        return true;
      default:
        return false;
    }
  });
})();
