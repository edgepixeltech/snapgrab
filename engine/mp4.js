/* SnapGrab engine: fragmented-MP4 track merger.
 *
 * Streaming sites (YouTube DASH, fMP4 HLS, DASH) deliver video and audio as two separate
 * fragmented MP4 files: ftyp, moov, [sidx], then moof/mdat pairs. yt-dlp merges them with
 * ffmpeg; this does the same remux in plain JS without re-encoding. It is codec-agnostic
 * (H.264, AV1, HEVC, AAC, Opus-in-MP4 ...) because it only rewrites box headers.
 *
 * Output: ftyp + one moov holding both traks + fragments interleaved by decode time.
 */
(function (root) {
  'use strict';
  const E = (root.SnapGrabEngine = root.SnapGrabEngine || {});

  const fourcc = (buf, o) => String.fromCharCode(buf[o], buf[o + 1], buf[o + 2], buf[o + 3]);
  const dv = (buf) => new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  function readU64(view, o) {
    return view.getUint32(o) * 2 ** 32 + view.getUint32(o + 4);
  }
  function writeU64(view, o, v) {
    view.setUint32(o, Math.floor(v / 2 ** 32));
    view.setUint32(o + 4, v % 2 ** 32);
  }

  /** List the boxes in buf[start, end). Each: {type, start, size, hdr}. */
  function boxes(buf, start = 0, end = buf.length) {
    const view = dv(buf);
    const out = [];
    let o = start;
    while (o + 8 <= end) {
      let size = view.getUint32(o);
      let hdr = 8;
      if (size === 1) { size = readU64(view, o + 8); hdr = 16; } else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) break; // truncated trailing box
      out.push({ type: fourcc(buf, o + 4), start: o, size, hdr });
      o += size;
    }
    return out;
  }
  const children = (buf, box) => boxes(buf, box.start + box.hdr, box.start + box.size);
  const child = (buf, box, type) => box && children(buf, box).find((b) => b.type === type);
  const path = (buf, box, ...types) => types.reduce((b, t) => child(buf, b, t), box);

  function makeBox(type, payloads) {
    const len = payloads.reduce((n, p) => n + p.length, 8);
    const out = new Uint8Array(len);
    dv(out).setUint32(0, len);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let o = 8;
    for (const p of payloads) { out.set(p, o); o += p.length; }
    return out;
  }

  /* ---------------- parsing one single-track fragmented MP4 ---------------- */

  function parseTrack(buf, label) {
    const top = boxes(buf);
    const ftyp = top.find((b) => b.type === 'ftyp');
    const moov = top.find((b) => b.type === 'moov');
    if (!moov) throw new Error(`${label}: no moov box (not an MP4 stream)`);
    const traks = children(buf, moov).filter((b) => b.type === 'trak');
    if (traks.length !== 1) throw new Error(`${label}: expected one track, found ${traks.length}`);
    const trak = traks[0];
    const mvhd = child(buf, moov, 'mvhd');
    const trex = path(buf, moov, 'mvex', 'trex');
    const mdhd = path(buf, trak, 'mdia', 'mdhd');
    const mdhdView = dv(buf);
    const mdhdV1 = buf[mdhd.start + mdhd.hdr] === 1;
    const timescale = mdhdView.getUint32(mdhd.start + mdhd.hdr + (mdhdV1 ? 20 : 12));
    const mvhdV1 = buf[mvhd.start + mvhd.hdr] === 1;
    const movieTimescale = mdhdView.getUint32(mvhd.start + mvhd.hdr + (mvhdV1 ? 20 : 12));

    // Fragments: each moof plus the mdat(s) that follow it.
    const fragments = [];
    for (let i = 0; i < top.length; i++) {
      if (top[i].type !== 'moof') continue;
      const moof = top[i];
      const datas = [];
      while (i + 1 < top.length && top[i + 1].type === 'mdat') datas.push(top[++i]);
      const tfdt = path(buf, moof, 'traf', 'tfdt');
      let time = null;
      if (tfdt) {
        const v1 = buf[tfdt.start + tfdt.hdr] === 1;
        const o = tfdt.start + tfdt.hdr + 4;
        time = v1 ? readU64(dv(buf), o) : dv(buf).getUint32(o);
      }
      fragments.push({ moof, datas, time });
    }
    if (!fragments.length) throw new Error(`${label}: no media fragments`);

    // Total duration from sidx (seconds), if present.
    let duration = 0;
    const sidx = top.find((b) => b.type === 'sidx');
    if (sidx) {
      const view = dv(buf);
      let o = sidx.start + sidx.hdr;
      const v1 = buf[o] === 1;
      o += 4 + 4; // version/flags, reference_ID
      const ts = view.getUint32(o); o += 4;
      o += v1 ? 16 : 8; // earliest_presentation_time + first_offset
      o += 2; // reserved
      const count = view.getUint16(o); o += 2;
      let total = 0;
      for (let k = 0; k < count; k++, o += 12) total += view.getUint32(o + 4);
      if (ts) duration = total / ts;
    }
    return { buf, ftyp, mvhd, trak, trex, timescale, movieTimescale, fragments, duration };
  }

  /* ---------------- rewriting ---------------- */

  /** Copy a trak and set its track_ID and durations; rescale edit lists to the new movie timescale. */
  function rewriteTrak(t, trackId, movieTimescale, durationSec) {
    const out = t.buf.slice(t.trak.start, t.trak.start + t.trak.size);
    const view = dv(out);
    const root0 = { start: 0, size: out.length, hdr: 8 };
    const tkhd = child(out, root0, 'tkhd');
    const tv1 = out[tkhd.hdr + tkhd.start] === 1;
    const tb = tkhd.start + tkhd.hdr + 4;
    view.setUint32(tb + (tv1 ? 16 : 8), trackId);
    const tkDurOff = tb + (tv1 ? 24 : 16);
    const movieDur = Math.round(durationSec * movieTimescale);
    if (durationSec) { if (tv1) writeU64(view, tkDurOff, movieDur); else view.setUint32(tkDurOff, Math.min(movieDur, 0xffffffff)); }

    const mdhd = path(out, root0, 'mdia', 'mdhd');
    const mv1 = out[mdhd.start + mdhd.hdr] === 1;
    const mb = mdhd.start + mdhd.hdr + 4;
    const mediaDur = Math.round(durationSec * t.timescale);
    if (durationSec) { if (mv1) writeU64(view, mb + 20, mediaDur); else view.setUint32(mb + 12, Math.min(mediaDur, 0xffffffff)); }

    const elst = path(out, root0, 'edts', 'elst');
    if (elst && t.movieTimescale && t.movieTimescale !== movieTimescale) {
      const ev1 = out[elst.start + elst.hdr] === 1;
      let o = elst.start + elst.hdr + 4;
      const n = view.getUint32(o); o += 4;
      for (let k = 0; k < n; k++) {
        const scale = (x) => Math.round((x * movieTimescale) / t.movieTimescale);
        if (ev1) { writeU64(view, o, scale(readU64(view, o))); o += 20; } else { view.setUint32(o, scale(view.getUint32(o))); o += 12; }
      }
    }
    return out;
  }

  function makeTrex(t, trackId) {
    if (t.trex) {
      const out = t.buf.slice(t.trex.start, t.trex.start + t.trex.size);
      dv(out).setUint32(t.trex.hdr + 4, trackId);
      return out;
    }
    const payload = new Uint8Array(24);
    const view = dv(payload);
    view.setUint32(4, trackId);
    view.setUint32(8, 1); // default_sample_description_index
    return makeBox('trex', [payload]);
  }

  function makeMvhd(t, durationSec, nextTrackId) {
    const out = t.buf.slice(t.mvhd.start, t.mvhd.start + t.mvhd.size);
    const view = dv(out);
    const v1 = out[t.mvhd.hdr] === 1;
    const b = t.mvhd.hdr + 4;
    const dur = Math.round(durationSec * t.movieTimescale);
    if (durationSec) { if (v1) writeU64(view, b + 20, dur); else view.setUint32(b + 12, Math.min(dur, 0xffffffff)); }
    view.setUint32(out.length - 4, nextTrackId);
    return out;
  }

  function makeMehd(durationSec, movieTimescale) {
    const payload = new Uint8Array(12);
    payload[0] = 1; // version 1: 64-bit fragment_duration
    writeU64(dv(payload), 4, Math.round(durationSec * movieTimescale));
    return makeBox('mehd', [payload]);
  }

  /** Copy a moof, renumber it and point its traf at trackId. Fixes absolute base_data_offset if used. */
  function rewriteMoof(t, frag, trackId, seq, newPos) {
    const { buf, } = t;
    const out = buf.slice(frag.moof.start, frag.moof.start + frag.moof.size);
    const view = dv(out);
    const root0 = { start: 0, size: out.length, hdr: frag.moof.hdr };
    const mfhd = child(out, root0, 'mfhd');
    if (mfhd) view.setUint32(mfhd.start + mfhd.hdr + 4, seq);
    for (const traf of children(out, root0).filter((b) => b.type === 'traf')) {
      const tfhd = child(out, traf, 'tfhd');
      if (!tfhd) continue;
      const b = tfhd.start + tfhd.hdr;
      const flags = (out[b + 1] << 16) | (out[b + 2] << 8) | out[b + 3];
      view.setUint32(b + 4, trackId);
      if (flags & 0x1) {
        const orig = readU64(view, b + 8);
        writeU64(view, b + 8, newPos + (orig - frag.moof.start));
      }
    }
    return out;
  }

  /**
   * Merge a video-only and an audio-only fragmented MP4 into one file.
   * Returns an array of Uint8Array parts (concatenate, or pass to new Blob()).
   */
  E.mergeFragmentedMp4 = function mergeFragmentedMp4(videoBuf, audioBuf, opts = {}) {
    return E.remuxFragmentedMp4([[videoBuf, 'video'], [audioBuf, 'audio']], opts);
  };

  /**
   * Remux one or more single-track fragmented MP4s (e.g. YouTube DASH streams) into one clean
   * fragmented MP4: tracks renumbered 1..n, sidx dropped, durations filled in.
   * tracks: [[buffer, 'video'|'audio'], ...]. Returns an array of Uint8Array parts.
   */
  E.remuxFragmentedMp4 = function remuxFragmentedMp4(tracks, opts = {}) {
    const ts = tracks.map(([buf, kind]) => parseTrack(buf, kind));
    const first = ts[0];
    const duration = Math.max(opts.durationHint || 0, ...ts.map((t) => t.duration || 0));

    const mvhd = makeMvhd(first, duration, ts.length + 1);
    const traks = ts.map((t, i) => rewriteTrak(t, i + 1, first.movieTimescale, duration && (t.duration || duration)));
    const mvexParts = [];
    if (duration) mvexParts.push(makeMehd(duration, first.movieTimescale));
    ts.forEach((t, i) => mvexParts.push(makeTrex(t, i + 1)));
    const moov = makeBox('moov', [mvhd, ...traks, makeBox('mvex', mvexParts)]);
    const brands = (list) => new Uint8Array([...list.join('')].map((c) => c.charCodeAt(0)));
    let ftyp;
    if (tracks.every(([, kind]) => kind === 'audio')) {
      // Audio-only: brand it as M4A so music players and file managers treat it as an audio file.
      const body = brands(['M4A ', '    ', 'M4A ', 'mp42', 'isom', 'iso6']);
      ftyp = makeBox('ftyp', [body]);
    } else {
      ftyp = first.ftyp ? first.buf.subarray(first.ftyp.start, first.ftyp.start + first.ftyp.size) : makeBox('ftyp', [brands(['iso6', '    ', 'iso6', 'mp41'])]);
    }

    // Interleave fragments by decode time so players can stream/seek the result.
    const order = [];
    const push = (t, id) => t.fragments.forEach((f, i) => order.push({ t, f, id, key: f.time != null ? f.time / t.timescale : i * 1e-6 }));
    ts.forEach((t, i) => push(t, i + 1));
    order.sort((x, y) => x.key - y.key || x.id - y.id);

    const parts = [ftyp, moov];
    let pos = ftyp.length + moov.length;
    let seq = 1;
    for (const { t, f, id } of order) {
      const moof = rewriteMoof(t, f, id, seq++, pos);
      parts.push(moof);
      pos += moof.length;
      for (const d of f.datas) {
        const data = t.buf.subarray(d.start, d.start + d.size);
        parts.push(data);
        pos += data.length;
      }
    }
    return parts;
  };

  /** True if the buffer looks like an MP4 (ftyp/styp/moov/moof first). */
  E.isMp4 = (buf) => buf.length >= 8 && ['ftyp', 'styp', 'moov', 'moof', 'sidx'].includes(fourcc(buf, 4));
  E._mp4 = { boxes, parseTrack };
})(globalThis);
