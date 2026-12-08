/* SnapGrab engine: streaming-video downloader (YouTube, HLS, DASH).
 *
 * Modelled on yt-dlp:
 *  - YouTube: ask the InnerTube player API as the "visionos" client (yt-dlp's default when no
 *    JS runtime is available). Its stream URLs need no signature / n-challenge solving and no
 *    PO token. Download in 10 MB `&range=` chunks like yt-dlp's http_chunk_size, then merge
 *    best video + best audio (engine/mp4.js stands in for ffmpeg).
 *  - HLS / DASH (any site): parse the manifest, pick the best rendition, fetch every segment,
 *    join them, and merge separate audio when needed.
 *
 * DRM / encrypted streams are refused, never decrypted. Runs in an extension page (Chrome
 * offscreen document, Firefox background page); also loads in Node for testing.
 */
(function (root) {
  'use strict';
  const E = (root.SnapGrabEngine = root.SnapGrabEngine || {});

  const CHUNK = 10 << 20;          // 10 MiB, as yt-dlp uses for YouTube
  const PARALLEL = 4;              // concurrent chunk / segment requests
  const MAX_BYTES = 3 * 2 ** 30;   // refuse > 3 GiB: everything is assembled in memory

  class UserError extends Error {}
  E.UserError = UserError;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  class Cancelled extends Error {
    constructor() { super('Cancelled'); this.name = 'Cancelled'; }
  }
  E.Cancelled = Cancelled;
  const checkCancel = (signal) => { if (signal?.aborted) throw new Cancelled(); };

  async function request(url, opts = {}, tries = 4) {
    for (let attempt = 1; ; attempt++) {
      checkCancel(opts.signal);
      let res;
      try {
        res = await fetch(url, { credentials: 'omit', cache: 'no-store', ...opts });
        if (res.ok) return res;
      } catch (e) {
        checkCancel(opts.signal);
        if (attempt >= tries) throw e;
      }
      if (res && (res.status === 403 || res.status === 404 || res.status === 410 || attempt >= tries)) {
        throw new Error(`HTTP ${res.status} for ${new URL(url).hostname}`);
      }
      await sleep(600 * attempt);
    }
  }
  const getText = async (url) => (await request(url)).text();
  const getBytes = async (url, opts) => {
    try {
      return new Uint8Array(await (await request(url, opts)).arrayBuffer());
    } catch (e) {
      checkCancel(opts?.signal); // an aborted body read surfaces as AbortError: report it as a cancel
      throw e;
    }
  };

  /** Shared progress accounting across parallel downloads. */
  // done/total drive the percentage (bytes for ranged files, a count for segment lists);
  // bytes is always the data received so far, and bytesTotal is set only when every part's size is known.
  function progress(ctx, phase) {
    const state = { done: 0, total: 0, bytes: 0, bytesTotal: 0, segments: false };
    return {
      signal: ctx.signal, // cancels every request made with this progress object
      add(total, { segments = false } = {}) {
        state.total += total || 0;
        if (segments) state.segments = true; else state.bytesTotal += total || 0;
      },
      tick(n, bytes = n) {
        state.done += n;
        state.bytes += bytes;
        ctx.onProgress?.({ phase, done: state.done, total: state.total, bytes: state.bytes, bytesTotal: state.segments ? 0 : state.bytesTotal });
      }
    };
  }

  async function pool(items, worker, limit = PARALLEL) {
    const results = new Array(items.length);
    let next = 0;
    const run = async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return results;
  }

  function concat(chunks, total) {
    const size = total ?? chunks.reduce((n, c) => n + c.length, 0);
    if (size > MAX_BYTES) throw new UserError('This video is too large to assemble in the browser (over 3 GB). Pick a lower quality in SnapGrab settings.');
    const out = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  /** Download a whole file in ranged chunks. useParam: YouTube-style `&range=a-b` query. */
  async function downloadFile(url, size, prog, { useParam = false } = {}) {
    if (!size) {
      const head = await request(url, { method: 'HEAD', signal: prog.signal }).catch(() => null);
      checkCancel(prog.signal);
      size = Number(head?.headers.get('content-length')) || 0;
    }
    if (!size) {
      const data = await getBytes(url, { signal: prog.signal });
      prog.add(data.length);
      prog.tick(data.length);
      return data;
    }
    if (size > MAX_BYTES) throw new UserError('This video is too large to assemble in the browser (over 3 GB). Pick a lower quality in SnapGrab settings.');
    prog.add(size);
    const ranges = [];
    for (let s = 0; s < size; s += CHUNK) ranges.push([s, Math.min(s + CHUNK, size) - 1]);
    const out = new Uint8Array(size);
    await pool(ranges, async ([s, e]) => {
      const part = useParam
        ? await getBytes(`${url}${url.includes('?') ? '&' : '?'}range=${s}-${e}`, { signal: prog.signal })
        : await getBytes(url, { headers: { Range: `bytes=${s}-${e}` }, signal: prog.signal });
      out.set(part.subarray(0, e - s + 1), s);
      prog.tick(part.length);
    });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* YouTube                                                             */
  /* ------------------------------------------------------------------ */

  // From yt-dlp yt_dlp/extractor/youtube/_base.py INNERTUBE_CLIENTS: 'visionos' (yt-dlp's default
  // without a JS runtime), then 'ios_producer' (yt-dlp's fallback for "made for kids" videos).
  // Keep in sync with YT_CLIENTS in content.js.
  const YT_CLIENTS = [
    { id: '101', client: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.5.23O471', hl: 'en' } },
    { id: '92', client: { clientName: 'IOS_PRODUCER', clientVersion: '0.147.945', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en' } }
  ];

  async function youtubeVisitorData(videoId) {
    try {
      const html = await getText(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`);
      return html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] || null;
    } catch {
      return null;
    }
  }

  async function youtubePlayer(videoId, visitorData) {
    const vd = visitorData || (await youtubeVisitorData(videoId));
    let first = null;
    for (const c of YT_CLIENTS) {
      const data = await youtubePlayerAs(c, videoId, vd);
      if (data.playabilityStatus?.status === 'OK' && data.streamingData) return data;
      first = first || data;
    }
    return first;
  }

  async function youtubePlayerAs({ id, client }, videoId, vd) {
    const res = await request('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-YouTube-Client-Name': id,
        'X-YouTube-Client-Version': client.clientVersion,
        ...(vd ? { 'X-Goog-Visitor-Id': vd } : {})
      },
      body: JSON.stringify({
        context: { client: { ...client, ...(vd ? { visitorData: vd } : {}) } },
        videoId,
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true,
        racyCheckOk: true
      })
    }, 2);
    const text = await res.text();
    if (text.trimStart().startsWith('<')) throw new UserError('YouTube is rate-limiting requests from your network right now. Try again in a few minutes.');
    return JSON.parse(text);
  }

  function pickYouTubeFormats(sd, maxHeight) {
    const all = (sd.adaptiveFormats || []).filter((f) => f.url);
    const isMp4 = (f, kind) => f.mimeType?.startsWith(`${kind}/mp4`);
    const codecRank = (f) => (/avc1/.test(f.mimeType) ? 2 : /av01/.test(f.mimeType) ? 1 : 0);

    let videos = all.filter((f) => isMp4(f, 'video') && f.height);
    const fitting = videos.filter((f) => f.height <= maxHeight);
    videos = (fitting.length ? fitting : videos.sort((x, y) => x.height - y.height).slice(0, 1))
      .sort((x, y) => y.height - x.height || codecRank(y) - codecRank(x) || (y.fps || 0) - (x.fps || 0) || (y.bitrate || 0) - (x.bitrate || 0));

    const audios = all.filter((f) => isMp4(f, 'audio'))
      .sort((x, y) => Number(y.audioTrack?.audioIsDefault !== false) - Number(x.audioTrack?.audioIsDefault !== false) || (y.bitrate || 0) - (x.bitrate || 0));

    const progressive = (sd.formats || []).filter((f) => f.url && isMp4(f, 'video'));
    return { video: videos[0], audio: audios[0], progressive: progressive.sort((x, y) => (y.height || 0) - (x.height || 0))[0] };
  }

  async function youtubeJob(stream, ctx) {
    // In the extension the content script supplies the player response (the API rejects
    // extension-origin requests); outside a browser (tests) the engine asks itself.
    const data = stream.player || (await youtubePlayer(stream.videoId, stream.visitorData));
    const ps = data.playabilityStatus || {};
    if (ps.status !== 'OK') {
      const reason = ps.reason || ps.messages?.join(' ') || ps.status || 'unavailable';
      // "Sign in to confirm you're not a bot": YouTube's rate limit for this network, not a real
      // sign-in requirement. background.js recognises this message (YT_BLOCKED_RE) to pace the queue.
      if (/not a bot|confirm you.?re not|unusual traffic/i.test(reason)) {
        throw new UserError('YouTube is temporarily blocking this video for your network (too many downloads in a short time). Try again in a few hours.');
      }
      throw new UserError(`YouTube: ${reason}`);
    }
    const sd = data.streamingData || {};
    const details = data.videoDetails || {};
    if (sd.licenseInfos || sd.drmParams || (sd.adaptiveFormats || []).some((f) => f.drmFamilies)) {
      throw new UserError('This YouTube video is DRM-protected (purchased/rented content) and cannot be downloaded.');
    }
    if (details.isLive || details.isUpcoming) throw new UserError('Live streams and premieres can be downloaded after they finish.');

    const { video, audio, progressive } = pickYouTubeFormats(sd, ctx.maxHeight || 1080);
    const title = details.title || stream.title || stream.videoId;
    const meta = { title, author: details.author || '', id: stream.videoId };
    const prog = progress(ctx, 'download');
    const durationHint = Number(details.lengthSeconds) || 0;

    if (ctx.audioOnly) {
      if (!audio) throw new UserError('YouTube did not offer an audio-only stream for this video.');
      const kbps = audio.bitrate ? `${Math.round(audio.bitrate / 1000)} kbps` : 'audio';
      ctx.onProgress?.({ phase: 'start', label: `audio, ${kbps}`, title });
      const a = await downloadFile(audio.url, Number(audio.contentLength) || 0, prog, { useParam: true });
      ctx.onProgress?.({ phase: 'merge' });
      return { ...meta, files: [{ parts: E.remuxFragmentedMp4([[a, 'audio']], { durationHint }), ext: 'm4a', mime: 'audio/mp4' }] };
    }

    if (video && audio) {
      ctx.onProgress?.({ phase: 'start', label: `${video.qualityLabel || `${video.height}p`}`, title });
      const [v, a] = await Promise.all([
        downloadFile(video.url, Number(video.contentLength) || 0, prog, { useParam: true }),
        downloadFile(audio.url, Number(audio.contentLength) || 0, prog, { useParam: true })
      ]);
      ctx.onProgress?.({ phase: 'merge' });
      return { ...meta, files: [{ parts: E.mergeFragmentedMp4(v, a, { durationHint }), ext: 'mp4', mime: 'video/mp4', quality: video.qualityLabel }] };
    }
    if (progressive) {
      ctx.onProgress?.({ phase: 'start', label: progressive.qualityLabel || '', title });
      const v = await downloadFile(progressive.url, Number(progressive.contentLength) || 0, prog, { useParam: true });
      return { ...meta, files: [{ parts: [v], ext: 'mp4', mime: 'video/mp4', quality: progressive.qualityLabel }] };
    }
    throw new UserError('YouTube did not offer a downloadable format for this video.');
  }

  /* ------------------------------------------------------------------ */
  /* HLS                                                                 */
  /* ------------------------------------------------------------------ */

  function hlsAttrs(s) {
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) out[m[1]] = m[2].replace(/^"|"$/g, '');
    return out;
  }

  const DRM_KEY = /#EXT-X-(SESSION-)?KEY:(?![^\n]*METHOD=NONE)/;

  function parseMaster(text, base) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    const media = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith('#EXT-X-STREAM-INF:')) {
        const a = hlsAttrs(l.slice(18));
        let uri = '';
        while (++i < lines.length && (!lines[i].trim() || lines[i].startsWith('#')));
        if (i < lines.length) uri = lines[i].trim();
        const [w, h] = (a.RESOLUTION || '').split('x').map(Number);
        variants.push({ url: new URL(uri, base).href, bandwidth: Number(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH) || 0, height: h || 0, width: w || 0, audio: a.AUDIO, codecs: a.CODECS || '' });
      } else if (l.startsWith('#EXT-X-MEDIA:')) {
        const a = hlsAttrs(l.slice(13));
        if (a.TYPE === 'AUDIO') media.push({ group: a['GROUP-ID'], url: a.URI ? new URL(a.URI, base).href : null, isDefault: a.DEFAULT === 'YES', lang: a.LANGUAGE });
      }
    }
    return { variants, media };
  }

  function parseMediaPlaylist(text, base) {
    if (DRM_KEY.test(text)) throw new UserError('This stream is encrypted/DRM-protected and cannot be downloaded.');
    if (!/#EXT-X-ENDLIST/.test(text)) throw new UserError('This is a live stream. SnapGrab can download it after the broadcast ends.');
    const lines = text.split(/\r?\n/);
    const segs = [];
    let map = null;
    let pendingRange = null;
    let duration = 0;
    const lastEnd = new Map();
    const range = (spec, url) => {
      const [len, off] = spec.split('@').map(Number);
      const start = Number.isFinite(off) ? off : lastEnd.get(url) || 0;
      lastEnd.set(url, start + len);
      return [start, start + len - 1];
    };
    for (const raw of lines) {
      const l = raw.trim();
      if (!l) continue;
      if (l.startsWith('#EXT-X-MAP:')) {
        const a = hlsAttrs(l.slice(11));
        const url = new URL(a.URI, base).href;
        map = { url, range: a.BYTERANGE ? range(a.BYTERANGE, url) : null };
      } else if (l.startsWith('#EXT-X-BYTERANGE:')) {
        pendingRange = l.slice(17);
      } else if (l.startsWith('#EXTINF:')) {
        duration += parseFloat(l.slice(8)) || 0;
      } else if (!l.startsWith('#')) {
        const url = new URL(l, base).href;
        segs.push({ url, range: pendingRange ? range(pendingRange, url) : null });
        pendingRange = null;
      }
    }
    if (!segs.length) throw new Error('Empty HLS playlist');
    return { segs, map, duration };
  }

  async function downloadSegments(pl, prog) {
    const list = pl.map ? [pl.map, ...pl.segs] : pl.segs;
    prog.add(list.length, { segments: true });
    const chunks = await pool(list, async (s) => {
      const opts = s.range ? { headers: { Range: `bytes=${s.range[0]}-${s.range[1]}` }, signal: prog.signal } : { signal: prog.signal };
      const data = await getBytes(s.url, opts);
      prog.tick(1, data.length);
      return data;
    }, 6);
    return concat(chunks);
  }

  const containerOf = (buf) => (buf[0] === 0x47 ? 'ts' : E.isMp4(buf) ? 'mp4' : buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33 ? 'id3' : 'unknown');

  async function hlsJob(urls, ctx, title) {
    let master = null;
    let mediaPl = null;
    for (const url of urls.slice(0, 8)) {
      const text = await getText(url).catch(() => '');
      if (!text.startsWith('#EXTM3U')) continue;
      if (text.includes('#EXT-X-STREAM-INF')) { master = { url, text }; break; }
      if (!mediaPl) mediaPl = { url, text };
    }
    if (!master && !mediaPl) throw new Error('No usable HLS playlist found');
    if (master && /#EXT-X-SESSION-KEY:(?![^\n]*METHOD=NONE)/.test(master.text)) {
      throw new UserError('This stream is encrypted/DRM-protected and cannot be downloaded.');
    }

    let videoPlUrl = mediaPl?.url;
    let audioPlUrl = null;
    let quality = '';
    if (master) {
      const { variants, media } = parseMaster(master.text, master.url);
      const max = ctx.maxHeight || 1080;
      const fit = variants.filter((v) => !v.height || v.height <= max);
      const pickFrom = fit.length ? fit : variants;
      // At equal height prefer widely playable codecs (H.264 video, AAC audio), then bandwidth.
      const compat = (v) => 2 * Number(/avc1/.test(v.codecs)) + Number(/mp4a/.test(v.codecs));
      const best = pickFrom.sort((a, b) => b.height - a.height || compat(b) - compat(a) || b.bandwidth - a.bandwidth)[0];
      if (!best) throw new Error('HLS master playlist has no variants');
      videoPlUrl = best.url;
      quality = best.height ? `${best.height}p` : '';
      if (best.audio) {
        const group = media.filter((m) => m.group === best.audio && m.url);
        audioPlUrl = (group.find((m) => m.isDefault) || group[0])?.url || null;
      }
    }

    ctx.onProgress?.({ phase: 'start', label: quality });
    const videoPl = parseMediaPlaylist(videoPlUrl === mediaPl?.url ? mediaPl.text : await getText(videoPlUrl), videoPlUrl);
    const audioPl = audioPlUrl ? parseMediaPlaylist(await getText(audioPlUrl), audioPlUrl) : null;
    const prog = progress(ctx, 'download');
    const [v, a] = await Promise.all([downloadSegments(videoPl, prog), audioPl ? downloadSegments(audioPl, prog) : null]);

    const vType = containerOf(v);
    if (!a) {
      return { title, files: [{ parts: [v], ext: vType === 'mp4' ? 'mp4' : 'ts', mime: vType === 'mp4' ? 'video/mp4' : 'video/mp2t', quality }] };
    }
    const aType = containerOf(a);
    if (vType === 'mp4' && aType === 'mp4') {
      ctx.onProgress?.({ phase: 'merge' });
      return { title, files: [{ parts: E.mergeFragmentedMp4(v, a, { durationHint: videoPl.duration }), ext: 'mp4', mime: 'video/mp4', quality }] };
    }
    // MPEG-TS with a separate audio rendition: no lossless JS remux; save both tracks.
    return {
      title,
      files: [
        { parts: [v], ext: vType === 'mp4' ? 'mp4' : 'ts', mime: 'video/mp2t', suffix: ' (video)', quality },
        { parts: [a], ext: aType === 'mp4' ? 'm4a' : aType === 'ts' ? 'ts' : 'aac', mime: 'audio/aac', suffix: ' (audio)' }
      ]
    };
  }

  /* ------------------------------------------------------------------ */
  /* DASH                                                                */
  /* ------------------------------------------------------------------ */

  /** Tiny XML parser (MPDs are simple; DOMParser is unavailable in Node/workers). */
  function parseXml(text) {
    const rootEl = { name: '#root', attrs: {}, children: [] };
    const stack = [rootEl];
    const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    let m;
    while ((m = re.exec(text))) {
      const top = stack[stack.length - 1];
      if (m[1] != null) top.text = (top.text || '') + m[1];
      else if (m[3]) {
        const name = m[3].replace(/^.*:/, '');
        if (m[2]) { if (stack.length > 1) stack.pop(); continue; }
        const attrs = {};
        const ar = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
        let a;
        while ((a = ar.exec(m[4] || ''))) attrs[a[1].replace(/^.*:/, '')] = decode(a[3] ?? a[4] ?? '');
        const el = { name, attrs, children: [] };
        top.children.push(el);
        if (!m[5]) stack.push(el);
      } else if (m[6] && m[6].trim()) top.text = (top.text || '') + decode(m[6].trim());
    }
    return rootEl;
  }
  const kids = (el, name) => (el?.children || []).filter((c) => c.name === name);
  const kid = (el, name) => kids(el, name)[0];

  function isoDuration(s) {
    const m = /P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?/.exec(s || '');
    if (!m) return 0;
    return (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600 + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0);
  }

  function fillTemplate(tpl, vars) {
    return tpl.replace(/\$(RepresentationID|Number|Time|Bandwidth)(?:%0(\d+)d)?\$|\$\$/g, (all, key, width) => {
      if (!key) return '$';
      const v = String(vars[key] ?? '');
      return width ? v.padStart(Number(width), '0') : v;
    });
  }

  function baseOf(el, inherited) {
    const b = kid(el, 'BaseURL')?.text;
    return b ? new URL(b.trim(), inherited).href : inherited;
  }

  /** Expand a Representation into an ordered list of {url, range} requests. */
  function dashSegments(rep, as, period, mpd, mpdUrl, periodDuration) {
    const base = baseOf(rep, baseOf(as, baseOf(period, baseOf(mpd, mpdUrl))));
    const vars = { RepresentationID: rep.attrs.id, Bandwidth: rep.attrs.bandwidth };
    const tpl = kid(rep, 'SegmentTemplate') || kid(as, 'SegmentTemplate') || kid(period, 'SegmentTemplate');
    if (tpl) {
      const t = { ...(kid(period, 'SegmentTemplate')?.attrs || {}), ...(kid(as, 'SegmentTemplate')?.attrs || {}), ...(kid(rep, 'SegmentTemplate')?.attrs || {}) };
      const timeline = kid(tpl, 'SegmentTimeline');
      const timescale = Number(t.timescale) || 1;
      let number = Number(t.startNumber ?? 1);
      const out = [];
      if (t.initialization) out.push({ url: new URL(fillTemplate(t.initialization, vars), base).href });
      if (timeline) {
        let time = 0;
        const ss = kids(timeline, 'S');
        ss.forEach((s, idx) => {
          if (s.attrs.t != null) time = Number(s.attrs.t);
          const d = Number(s.attrs.d);
          let r = Number(s.attrs.r || 0);
          if (r < 0) {
            const end = ss[idx + 1]?.attrs.t != null ? Number(ss[idx + 1].attrs.t) : periodDuration * timescale;
            r = Math.ceil((end - time) / d) - 1;
          }
          for (let k = 0; k <= r; k++) {
            out.push({ url: new URL(fillTemplate(t.media, { ...vars, Number: number++, Time: time }), base).href });
            time += d;
          }
        });
      } else if (t.duration) {
        const count = Math.ceil((periodDuration * timescale) / Number(t.duration));
        for (let k = 0; k < count; k++) out.push({ url: new URL(fillTemplate(t.media, { ...vars, Number: number++, Time: k * Number(t.duration) }), base).href });
      }
      return out;
    }
    const list = kid(rep, 'SegmentList') || kid(as, 'SegmentList');
    if (list) {
      const out = [];
      const init = kid(list, 'Initialization');
      const rng = (r) => (r ? r.split('-').map(Number) : null);
      if (init) out.push({ url: new URL(init.attrs.sourceURL || '', base).href, range: rng(init.attrs.range) });
      for (const s of kids(list, 'SegmentURL')) out.push({ url: new URL(s.attrs.media || '', base).href, range: rng(s.attrs.mediaRange) });
      return out;
    }
    return [{ url: base, whole: true }]; // SegmentBase / single file
  }

  async function dashJob(url, ctx, title) {
    const doc = parseXml(await getText(url));
    const mpd = kid(doc, 'MPD');
    if (!mpd) throw new Error('Not a DASH manifest');
    if (mpd.attrs.type === 'dynamic') throw new UserError('This is a live stream. SnapGrab can download it after the broadcast ends.');
    const period = kid(mpd, 'Period');
    const periodDuration = isoDuration(period?.attrs.duration) || isoDuration(mpd.attrs.mediaPresentationDuration);
    const sets = kids(period, 'AdaptationSet');
    const drm = sets.some((as) => kid(as, 'ContentProtection') || kids(as, 'Representation').some((r) => kid(r, 'ContentProtection')));
    if (drm) throw new UserError('This stream is DRM-protected and cannot be downloaded.');

    const typeOf = (as, rep) => {
      const mime = rep.attrs.mimeType || as.attrs.mimeType || '';
      return as.attrs.contentType || mime.split('/')[0];
    };
    const max = ctx.maxHeight || 1080;
    const reps = sets.flatMap((as) => kids(as, 'Representation').map((rep) => ({ as, rep, type: typeOf(as, rep), mime: rep.attrs.mimeType || as.attrs.mimeType || '', codecs: rep.attrs.codecs || as.attrs.codecs || '', height: Number(rep.attrs.height || as.attrs.height) || 0, bw: Number(rep.attrs.bandwidth) || 0 })));
    const mp4First = (a, b) => Number(/mp4/.test(b.mime)) - Number(/mp4/.test(a.mime));
    const vids = reps.filter((r) => r.type === 'video');
    const fitting = vids.filter((r) => !r.height || r.height <= max);
    const video = (fitting.length ? fitting : vids).sort((a, b) => mp4First(a, b) || b.height - a.height || Number(/avc1/.test(b.codecs)) - Number(/avc1/.test(a.codecs)) || b.bw - a.bw)[0];
    const audio = reps.filter((r) => r.type === 'audio').sort((a, b) => mp4First(a, b) || b.bw - a.bw)[0];
    if (!video && !audio) throw new Error('DASH manifest has no audio/video');

    ctx.onProgress?.({ phase: 'start', label: video?.height ? `${video.height}p` : '' });
    const prog = progress(ctx, 'download');
    const fetchRep = async (r) => {
      const segs = dashSegments(r.rep, r.as, period, mpd, url, periodDuration);
      if (segs.length === 1 && segs[0].whole) return downloadFile(segs[0].url, 0, prog);
      return downloadSegments({ segs }, prog);
    };
    const [v, a] = await Promise.all([video ? fetchRep(video) : null, audio ? fetchRep(audio) : null]);
    const quality = video?.height ? `${video.height}p` : '';
    if (v && a && E.isMp4(v) && E.isMp4(a)) {
      ctx.onProgress?.({ phase: 'merge' });
      return { title, files: [{ parts: E.mergeFragmentedMp4(v, a, { durationHint: periodDuration }), ext: 'mp4', mime: 'video/mp4', quality }] };
    }
    const ext = (buf, kind) => (E.isMp4(buf) ? (kind === 'audio' ? 'm4a' : 'mp4') : 'webm');
    if (v && !a) return { title, files: [{ parts: [v], ext: ext(v, 'video'), mime: 'video/mp4', quality }] };
    if (a && !v) return { title, files: [{ parts: [a], ext: ext(a, 'audio'), mime: 'audio/mp4' }] };
    return {
      title,
      files: [
        { parts: [v], ext: ext(v, 'video'), mime: 'video/webm', suffix: ' (video)', quality },
        { parts: [a], ext: ext(a, 'audio'), mime: 'audio/webm', suffix: ' (audio)' }
      ]
    };
  }

  /* ------------------------------------------------------------------ */
  /* Job entry point                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * job.stream: {type:'youtube', videoId, visitorData?, title?}
   *           | {type:'manifest', candidates:[url...], title?}   (HLS or DASH, newest first)
   * ctx: {maxHeight, onProgress({phase, done, total, label})}
   * Resolves {title, author?, files:[{parts, ext, mime, suffix?, quality?}]}.
   */
  E.runJob = async function runJob(job, ctx = {}) {
    const res = await runJobInner(job, ctx);
    checkCancel(ctx.signal); // cancelled while merging: hand back nothing
    return res;
  };

  async function runJobInner(job, ctx) {
    const s = job.stream || {};
    if (s.type === 'youtube') return youtubeJob(s, ctx);
    if (s.type === 'manifest') {
      if (ctx.audioOnly) throw new UserError('Audio-only download from this site needs the SnapGrab Helper (yt-dlp).');
      const urls = s.candidates || [];
      const dash = urls.find((u) => /\.mpd(?:$|[?#])/i.test(u));
      const hls = urls.filter((u) => !/\.mpd(?:$|[?#])/i.test(u));
      if (hls.length) return hlsJob(hls, ctx, s.title || '');
      if (dash) return dashJob(dash, ctx, s.title || '');
    }
    throw new Error('Unknown stream type');
  }

  E._test = { parseXml, parseMaster, parseMediaPlaylist, fillTemplate, isoDuration, pickYouTubeFormats };
})(globalThis);
