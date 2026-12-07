/*
 * Stream Saver – Facebook/Instagram CDN (zgodbe, videi, Reels): čista logika brez omrežja.
 *  - inspectHead: ali začetek datoteke vsebuje ftyp/moov (veljaven MP4) ali samo delček (moof/mdat), vrsta sledi, trajanje, višina
 *  - isCompleteMp4: preverjanje prenesene datoteke (delček brez moov se zavrne)
 *  - group: združevanje zaznanih datotek v vnose (video + zvok iste zgodbe); ob dvomu NE združuje
 *  - mergeAv: združitev video + zvok (dve fMP4 datoteki) v en klasičen MP4
 *  - createDiag: diagnostični dnevnik (privzeto izklopljen, krožni medpomnilnik, brez podpisov in celih URL-jev)
 * Izvoz: globalThis.SSFb oz. module.exports.
 */
(function (root) {
  'use strict';
  const Mp4 = (typeof module !== 'undefined' && module.exports) ? require('./mp4.js') : root.SSMp4;

  const HEAD_BYTES = 65536;          // koliko bajtov z začetka datoteke preberemo takoj ob zaznavi
  const HEAD_MAX_BYTES = 4194304;    // zgornja meja, če je moov večji od začetnega branja
  const DURATION_TOL = 0.5;          // s – toleranca trajanja pri združevanju video + zvok
  const PAIR_WINDOW_MS = 15000;      // največji razmik prve zaznave video in zvoka iste zgodbe
  const DIAG_MAX = 300;

  // ---------------- pregled začetka datoteke ----------------
  const KNOWN_TOP = new Set(['ftyp', 'styp', 'moov', 'moof', 'mdat', 'sidx', 'free', 'skip', 'emsg', 'prft', 'mfra', 'ssix', 'uuid', 'pdin', 'meta', 'wide']);

  /** Prehod po škatlah najvišje ravni; zadnja je lahko okrnjena (complete=false). */
  function topHeaders(b) {
    const out = [];
    let p = 0;
    while (p + 8 <= b.length) {
      let size = Mp4.u32(b, p), hdr = 8;
      const type = Mp4.fourcc(b, p + 4);
      if (size === 1) { if (p + 16 > b.length) break; size = Mp4.u64(b, p + 8); hdr = 16; }
      else if (size === 0) size = Infinity; // do konca datoteke
      if (size < hdr) break;
      const complete = p + size <= b.length;
      out.push({ type, start: p, size, hdr, end: complete ? p + size : null, complete });
      if (!complete) break;
      p += size;
    }
    return out;
  }

  function mvDuration(b, mvhd) {
    const v = b[mvhd.start + 8];
    const ts = Mp4.u32(b, mvhd.start + (v === 1 ? 28 : 20));
    const d = v === 1 ? Mp4.u64(b, mvhd.start + 32) : Mp4.u32(b, mvhd.start + 24);
    return ts && d && d < 0xFFFFFFFF ? d / ts : 0;
  }
  function mehdDuration(b, moov, timescale) {
    const mvex = Mp4.child(b, moov, 'mvex');
    const mehd = mvex ? Mp4.child(b, mvex, 'mehd') : null;
    if (!mehd || !timescale) return 0;
    const d = b[mehd.start + 8] === 1 ? Mp4.u64(b, mehd.start + 12) : Mp4.u32(b, mehd.start + 12);
    return d && d < 0xFFFFFFFF ? d / timescale : 0;
  }
  function mdhdDuration(b, trak) {
    const mdhd = Mp4.path(b, trak, ['mdia', 'mdhd']);
    if (!mdhd) return 0;
    const v = b[mdhd.start + 8];
    const ts = Mp4.u32(b, mdhd.start + (v === 1 ? 28 : 20));
    const d = v === 1 ? Mp4.u64(b, mdhd.start + 32) : Mp4.u32(b, mdhd.start + 24);
    return ts && d && d < 0xFFFFFFFF ? d / ts : 0;
  }
  function sidxDuration(b, sidx) {
    const v = b[sidx.start + 8];
    const ts = Mp4.u32(b, sidx.start + 16);
    let o = sidx.start + (v === 1 ? 36 : 28); // reserved(2) + reference_count(2) sledita
    if (o + 4 > sidx.end) return 0;
    const n = (b[o + 2] << 8) | b[o + 3];
    o += 4;
    let sum = 0;
    for (let i = 0; i < n && o + 12 <= sidx.end; i++, o += 12) sum += Mp4.u32(b, o + 4);
    return ts ? sum / ts : 0;
  }
  function trackDims(b, trak) {
    const tkhd = Mp4.child(b, trak, 'tkhd');
    let w = 0, h = 0;
    if (tkhd) {
      const o = tkhd.start + (b[tkhd.start + 8] === 1 ? 96 : 84);
      if (o + 8 <= tkhd.end) { w = Mp4.u32(b, o) >>> 16; h = Mp4.u32(b, o + 4) >>> 16; }
    }
    if (!h) { // rezerva: vizualni vnos vzorca (avc1/hvc1 …): širina/višina pri odmiku 32/34 vnosa
      const stsd = Mp4.path(b, trak, ['mdia', 'minf', 'stbl', 'stsd']);
      if (stsd && stsd.start + 52 <= stsd.end) { w = (b[stsd.start + 48] << 8) | b[stsd.start + 49]; h = (b[stsd.start + 50] << 8) | b[stsd.start + 51]; }
    }
    return { width: w, height: h };
  }

  /**
   * @param {Uint8Array} b začetek datoteke
   * @returns {{ok:boolean, reason:string, needBytes?:number, first:string|null, hasFtyp:boolean, hasMoov:boolean,
   *            trackKind:'video'|'audio'|'av'|null, durationSec:number|null, height:number|null, width:number|null, encrypted:boolean}}
   * reason: 'ok' | 'ok-no-moov' (klasičen MP4 z moov na koncu) | 'fragment-no-init' | 'not-mp4' | 'too-short' | 'need-more' | 'no-moov' | 'bad-moov'
   */
  function inspectHead(b) {
    const res = { ok: false, reason: 'too-short', first: null, hasFtyp: false, hasMoov: false, trackKind: null, durationSec: null, height: null, width: null, encrypted: false };
    if (!b || b.length < 8) return res;
    const top = topHeaders(b);
    if (!top.length) { res.reason = 'not-mp4'; return res; }
    res.first = top[0].type;
    if (!KNOWN_TOP.has(top[0].type)) { res.reason = 'not-mp4'; return res; }
    res.hasFtyp = top.some((x) => x.type === 'ftyp');
    const moov = top.find((x) => x.type === 'moov');
    const firstMedia = top.findIndex((x) => x.type === 'moof' || x.type === 'mdat');
    if (moov && !moov.complete) {
      res.reason = 'need-more'; res.needBytes = Number.isFinite(moov.size) ? moov.start + moov.size + 4096 : HEAD_MAX_BYTES;
      return res;
    }
    if (!moov) {
      // brez moov pred podatki: če se začne z moof/mdat/sidx brez ftyp, je to delček brez začetnega dela
      if (!res.hasFtyp && (top[0].type === 'moof' || top[0].type === 'mdat' || top[0].type === 'sidx' || top[0].type === 'styp')) { res.reason = 'fragment-no-init'; return res; }
      if (res.hasFtyp && firstMedia >= 0 && !moov) { res.ok = true; res.reason = 'ok-no-moov'; return res; } // moov je verjetno na koncu datoteke
      res.reason = res.hasFtyp ? 'no-moov' : 'fragment-no-init';
      return res;
    }
    res.hasMoov = true;
    try {
      const init = Mp4.parseInit(b);
      const vid = init.traks.filter((t) => t.handler === 'vide');
      const aud = init.traks.filter((t) => t.handler === 'soun');
      res.trackKind = vid.length && aud.length ? 'av' : (vid.length ? 'video' : (aud.length ? 'audio' : null));
      res.encrypted = init.traks.some((t) => t.encrypted);
      const cand = [mvDuration(b, init.mvhd), mehdDuration(b, init.moov, init.movieTimescale)];
      init.traks.forEach((t) => cand.push(mdhdDuration(b, t.box)));
      top.filter((x) => x.type === 'sidx' && x.complete).forEach((x) => cand.push(sidxDuration(b, x)));
      const d = Math.max.apply(null, cand.concat([0]));
      res.durationSec = d > 0 ? Math.round(d * 1000) / 1000 : null;
      if (vid.length) { const dm = trackDims(b, vid[0].box); res.height = dm.height || null; res.width = dm.width || null; }
    } catch (e) { res.reason = 'bad-moov'; return res; }
    res.ok = true; res.reason = 'ok';
    return res;
  }

  /** Preverjanje prenesene datoteke: mora imeti moov in podatke (moof/mdat); delček se zavrne. */
  function isCompleteMp4(u8) {
    const out = { ok: false, reason: 'not-mp4', fragmented: false, message: 'Prenesena datoteka ni veljaven MP4, datoteka ni shranjena.' };
    if (!u8 || u8.length < 16) { out.message = 'Prenesena datoteka je prazna ali prekratka, datoteka ni shranjena.'; return out; }
    const top = Mp4.boxes(u8);
    if (!top.length) return out;
    const has = (t) => top.some((x) => x.type === t);
    out.fragmented = has('moof');
    if (!has('moov') || !(has('mdat') || has('moof')) || !['ftyp', 'styp', 'moov', 'free', 'skip'].includes(top[0].type)) {
      out.reason = 'fragment';
      out.message = 'Prejet je delček brez začetnega dela, datoteka ni shranjena.';
      return out;
    }
    if (top.truncated) { out.reason = 'truncated'; out.message = 'Prenesena datoteka je okrnjena, datoteka ni shranjena.'; return out; }
    out.ok = true; out.reason = 'ok'; out.message = '';
    return out;
  }

  // ---------------- združevanje v vnose ----------------
  /**
   * @param {Array<{id, time, lastSeen, url, meta:{valid:boolean, track:'video'|'audio'|'av', durationSec:number|null, height:number|null, totalSize:number|null}}>} entries
   *   samo vnosi, ki so že preverjeni (probe 'done')
   * @returns {Array<{primaryId, type:'pair'|'video'|'audio'|'av', video, audio, ambiguous:boolean, reason:string, durationSec, height, size, lastSeen}>}
   *   najprej tisti, ki je bil nazadnje viden (trenutno predvajan)
   */
  function group(entries) {
    const items = (entries || []).filter((e) => e && e.meta && e.meta.valid && e.meta.track);
    const groups = [];
    const mk = (type, video, audio, extra) => {
      const members = [video, audio].filter(Boolean);
      const vm = video && video.meta || {}, am = audio && audio.meta || {};
      return Object.assign({
        primaryId: (video || audio).id, type, video: video || null, audio: audio || null, ambiguous: false, reason: '',
        durationSec: vm.durationSec || am.durationSec || null, height: vm.height || null,
        size: members.reduce((s, x) => s + (x.meta.totalSize || 0), 0) || null,
        lastSeen: Math.max.apply(null, members.map((x) => x.lastSeen || 0)),
        firstSeen: Math.min.apply(null, members.map((x) => x.time || x.lastSeen || 0))
      }, extra || {});
    };
    const single = [];
    for (const e of items) {
      if (e.meta.track === 'av') groups.push(mk('av', e, null));
      else single.push(e);
    }
    // gruče: enako trajanje (±0,5 s) in prva zaznava znotraj okna
    const parent = single.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    for (let i = 0; i < single.length; i++) {
      for (let j = i + 1; j < single.length; j++) {
        const a = single[i], b = single[j];
        const da = a.meta.durationSec, db = b.meta.durationSec;
        if (!da || !db) continue;
        if (Math.abs(da - db) <= DURATION_TOL && Math.abs((a.time || 0) - (b.time || 0)) <= PAIR_WINDOW_MS) parent[find(i)] = find(j);
      }
    }
    const clusters = new Map();
    single.forEach((e, i) => { const r = find(i); if (!clusters.has(r)) clusters.set(r, []); clusters.get(r).push(e); });
    for (const members of clusters.values()) {
      const vids = members.filter((e) => e.meta.track === 'video');
      const auds = members.filter((e) => e.meta.track === 'audio');
      const known = members.every((e) => e.meta.durationSec);
      let ambiguous = false, reason = '';
      if (!known) { ambiguous = members.length > 1; reason = 'trajanje ni znano'; }
      const heights = vids.map((v) => v.meta.height || 0);
      if (new Set(heights).size !== heights.length) { ambiguous = true; reason = 'več videov enake višine'; }
      const sizes = auds.map((a) => a.meta.totalSize || 0);
      if (auds.length > 1 && (sizes.some((s) => !s) || new Set(sizes).size !== sizes.length)) { ambiguous = true; reason = 'več zvokov, ki jih ni mogoče ločiti'; }
      if (ambiguous) {
        members.forEach((e) => groups.push(mk(e.meta.track === 'audio' ? 'audio' : 'video', e.meta.track === 'audio' ? null : e, e.meta.track === 'audio' ? e : null, { ambiguous: true, reason })));
        continue;
      }
      const best = (list, fn) => list.slice().sort((x, y) => fn(y) - fn(x))[0] || null;
      const v = best(vids, (e) => (e.meta.height || 0) * 1e12 + (e.meta.totalSize || 0));
      const a = best(auds, (e) => e.meta.totalSize || 0);
      groups.push(mk(v && a ? 'pair' : (v ? 'video' : 'audio'), v, a));
    }
    groups.sort((x, y) => (y.lastSeen - x.lastSeen) || (y.primaryId - x.primaryId));
    return groups;
  }

  // ---------------- združitev video + zvok ----------------
  function initOf(b) {
    const keep = Mp4.boxes(b).filter((x) => x.type === 'ftyp' || x.type === 'moov');
    if (!keep.some((x) => x.type === 'moov')) throw new Error('Datoteka nima moov.');
    return Mp4.concat(keep.map((x) => b.slice(x.start, x.end)));
  }
  /** Dve fMP4 datoteki (ena sled vsaka) → en klasičen MP4 (ftyp+moov+mdat). Vrže napako, če združitev ni mogoča. */
  function mergeAv(videoBytes, audioBytes, opts) {
    opts = opts || {};
    const merged = Mp4.mergeInits([initOf(videoBytes), initOf(audioBytes)], { durationSec: opts.durationSec });
    const state = { seq: 0, offset: merged.bytes.length, mfra: {} };
    const pieces = [merged.bytes];
    [videoBytes, audioBytes].forEach((bytes, i) => {
      const m = merged.maps[i];
      const writer = Mp4.createFragmentWriter({ [m.oldId]: m.newId, '*': m.newId }, state);
      for (const p of writer(bytes)) pieces.push(p);
    });
    const raw = Mp4.concat(pieces);
    return Mp4.defragmentToProgressive(raw, null, {});
  }

  // ---------------- diagnostika (brez podpisov) ----------------
  function fnv(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return ('00000000' + h.toString(16)).slice(-8);
  }
  function b64urlDecode(s) {
    const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    s = String(s).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
    const out = [];
    let acc = 0, bits = 0;
    for (let i = 0; i < s.length; i++) {
      acc = (acc << 6) | A.indexOf(s[i]); bits += 6;
      if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; }
    }
    return new Uint8Array(out);
  }
  /** Razkodira parameter efg (base64 JSON); vrne SAMO varne oznake (vencode_tag, encode_tag) in trajanje v sekundah, če obstaja. */
  function decodeEfg(value) {
    const out = {};
    try {
      let raw = String(value);
      try { raw = decodeURIComponent(raw); } catch (e) { /* ostane */ }
      const j = JSON.parse(new TextDecoder().decode(b64urlDecode(raw)));
      ['vencode_tag', 'encode_tag'].forEach((k) => { if (typeof j[k] === 'string' && /^[A-Za-z0-9_.\-]{1,80}$/.test(j[k])) out[k] = j[k]; });
      const d = Number(j.duration_s);
      if (Number.isFinite(d) && d > 0 && d < 36000) out.duration_s = d;
    } catch (e) { /* ni veljaven efg */ }
    return out;
  }
  /** Imena parametrov brez predpone _nc_ (v izvozu ne sme biti niza »_nc_«). */
  function safeParamName(n) { return String(n).replace(/^_nc_/i, 'nc.').replace(/[^A-Za-z0-9._\-]/g, '').slice(0, 24); }

  /** Povzetek zahteve brez podpisov: gostitelj, zgoščena pot, imena parametrov, bytestart/byteend, oznake efg. */
  function describeUrl(rawUrl) {
    let u;
    try { u = new URL(rawUrl); } catch (e) { return { host: null }; }
    const names = [];
    let bytestart = null, byteend = null, efg = null;
    if (u.search) {
      for (const part of u.search.slice(1).split('&')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        const name = eq < 0 ? part : part.slice(0, eq);
        const val = eq < 0 ? '' : part.slice(eq + 1);
        const lname = name.toLowerCase();
        if (lname === 'bytestart') bytestart = /^\d{1,12}$/.test(val) ? Number(val) : null;
        else if (lname === 'byteend') byteend = /^\d{1,12}$/.test(val) ? Number(val) : null;
        else if (lname === 'efg') efg = val;
        names.push(safeParamName(name));
      }
    }
    const ext = (/\.([a-z0-9]{2,5})$/i.exec(u.pathname) || [])[1] || null;
    return {
      host: u.hostname, pathHash: fnv(u.pathname), pathSegs: u.pathname.split('/').filter(Boolean).length, ext: ext ? ext.toLowerCase() : null,
      params: names, bytestart, byteend, tags: efg ? decodeEfg(efg) : null
    };
  }

  function redactText(s) {
    return String(s)
      .replace(/https?:\/\/[^\s"'<>]*/gi, '[url]')
      .replace(/\b(?:oh|oe|efg|_nc_[A-Za-z0-9_]*)=[^&\s"']*/gi, '[param]')
      .replace(/_nc_/gi, 'nc.')
      .replace(/(?:cookie|authorization)[^\n"]*/gi, '[x]');
  }
  function scrub(v, depth) {
    depth = depth || 0;
    if (v === null || v === undefined) return v;
    if (typeof v === 'string') return redactText(v).slice(0, 300);
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (depth > 5) return null;
    if (Array.isArray(v)) return v.slice(0, 40).map((x) => scrub(x, depth + 1));
    if (typeof v === 'object') { const o = {}; Object.keys(v).slice(0, 40).forEach((k) => { o[redactText(k)] = scrub(v[k], depth + 1); }); return o; }
    return null;
  }

  /**
   * Diagnostični dnevnik. o: {storage:{get,set} (browser.storage.local), max?, now?}
   * Stikalo v storage 'fbDiagOn', vnosi v 'fbDiagLog'. Privzeto izklopljen: log() ne naredi nič.
   */
  function createDiag(o) {
    const max = o.max || DIAG_MAX;
    const now = o.now || (() => new Date().toISOString());
    let on = false, buf = [], early = [], timer = null, ready = false;
    const persist = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; Promise.resolve(o.storage.set({ fbDiagLog: buf })).catch(() => {}); }, 400);
    };
    const loaded = Promise.resolve(o.storage.get(['fbDiagOn', 'fbDiagLog'])).then((st) => {
      st = st || {};
      on = !!st.fbDiagOn;
      if (on) buf = (Array.isArray(st.fbDiagLog) ? st.fbDiagLog : []).concat(early).slice(-max);
      early = []; ready = true;
    }, () => { ready = true; early = []; });
    function push(ev, data) { buf.push(scrub(Object.assign({ t: now(), ev }, data || {}))); if (buf.length > max) buf.splice(0, buf.length - max); persist(); }
    return {
      ready: loaded,
      isOn: () => on,
      log(ev, data) {
        if (!ready) { early.push(scrub(Object.assign({ t: now(), ev }, data || {}))); if (early.length > 50) early.shift(); return; }
        if (on) push(ev, data);
      },
      async setOn(v) {
        await loaded;
        on = !!v;
        if (!on) { buf = []; }
        try { await o.storage.set(on ? { fbDiagOn: true } : { fbDiagOn: false, fbDiagLog: [] }); } catch (e) { /* ignore */ }
        return on;
      },
      async clear() { await loaded; buf = []; try { await o.storage.set({ fbDiagLog: [] }); } catch (e) { /* ignore */ } },
      async count() { await loaded; return buf.length; },
      /** JSON besedilo za odložišče. */
      async exportJson() {
        await loaded;
        const text = JSON.stringify({ app: 'stream-saver', kind: 'fb-diagnostika', exportedAt: now(), on, count: buf.length, entries: buf }, null, 1);
        return redactText(text) === text ? text : redactText(text); // zadnja zaščita
      }
    };
  }

  // ---------------- desni klik: ujemanje po trajanju, odločitev, imena ----------------
  const TIEBREAK_MS = 10000;        // tok, ki se je zadnji prenašal v tem času pred klikom (in video se predvaja), je nedvoumen izbor
  const NAME_MAX = 120;             // največja dolžina imena datoteke (brez končnice)
  const VIEW_SLACK_MS = 60000;      // čas prve zaznave velja kot čas ogleda, če je največ (trajanje + toliko) pred klikom

  /** Trajanje mora biti končno število > 0. */
  function validDuration(d) { return typeof d === 'number' && Number.isFinite(d) && d > 0; }

  /** Skupine (vnosi) s trajanjem znotraj tolerance; par video + zvok je ena skupina. Neveljavno trajanje: nobenega ujemanja. */
  function matchByDuration(groups, durationSec, tol) {
    if (!validDuration(durationSec)) return [];
    const t = tol === undefined ? DURATION_TOL : tol;
    return (groups || []).filter((g) => g && validDuration(g.durationSec) && Math.abs(g.durationSec - durationSec) <= t + 1e-9);
  }

  /**
   * Tiebreaker: SAMO če je nedvoumen. Med ujemajočimi je natanko ena skupina, ki se je prenašala v zadnjih 10 s pred klikom,
   * in video se predvaja (ni paused). Sicer null (pravilo b: ne ugibaj).
   */
  function pickByPlayback(matches, info, now) {
    if (!info || info.paused !== false) return null;
    const t = Number.isFinite(now) ? now : Date.now();
    const recent = (matches || []).filter((g) => g.lastSeen && g.lastSeen <= t + 1000 && t - g.lastSeen <= TIEBREAK_MS);
    return recent.length === 1 ? recent[0] : null;
  }

  /**
   * Odločitev ob kliku. info: {duration, paused, srcKind:'blob'|'http'|'none', src, clickTime}
   * @returns {{decision:'start'|'direct'|'ambiguous'|'none', matches:Array, tiebreak:boolean, picked:object|null}}
   * Vrstni red: eno ujemanje po trajanju (pravi par z zvokom) → navaden http(s) src (neposredno) → tiebreaker → dvoumno → nobenega.
   */
  function decide(groups, info, tol) {
    info = info || {};
    const matches = matchByDuration(groups, info.duration, tol);
    if (matches.length === 1) return { decision: 'start', matches, tiebreak: false, picked: matches[0] };
    if (info.srcKind === 'http' && info.src) return { decision: 'direct', matches, tiebreak: false, picked: null };
    if (matches.length > 1) {
      const p = pickByPlayback(matches, info, info.clickTime);
      return p ? { decision: 'start', matches, tiebreak: true, picked: p } : { decision: 'ambiguous', matches, tiebreak: false, picked: null };
    }
    return { decision: 'none', matches, tiebreak: false, picked: null };
  }

  /** Čas ogleda: čas prve zaznave skupine, če je pred klikom največ (trajanje + 60 s); sicer čas klika. */
  function viewTime(firstSeen, clickTime, durationSec) {
    if (!Number.isFinite(clickTime)) return firstSeen;
    if (Number.isFinite(firstSeen) && firstSeen <= clickTime && clickTime - firstSeen <= (durationSec || 0) * 1000 + VIEW_SLACK_MS) return firstSeen;
    return clickTime;
  }

  const pad = (n, w) => String(n).padStart(w || 2, '0');
  /** m.ss ali h.mm.ss (zaokroženo na sekundo). */
  function fmtDuration(sec) {
    if (!validDuration(sec)) return '';
    const s = Math.round(sec), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return h ? `${h}.${pad(m)}.${pad(x)}` : `${m}.${pad(x)}`;
  }
  /** YYYY-MM-DD HH-mm v lokalnem času brskalnika. */
  function fmtWhen(when) {
    const d = when instanceof Date ? when : new Date(when);
    if (!Number.isFinite(d.getTime())) return '';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
  }
  /** HH:mm:ss lokalno (za opis vnosa v oknu). */
  function fmtClock(when) {
    const d = new Date(when);
    return Number.isFinite(d.getTime()) ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : '';
  }
  function providerOf(url) {
    let h = '';
    try { h = new URL(url).hostname; } catch (e) { h = String(url || ''); }
    if (/(^|\.)fbcdn\.net$/i.test(h)) return 'FB';
    if (/(^|\.)cdninstagram\.com$/i.test(h)) return 'IG';
    return '';
  }
  /** 4 znaki iz zgoščene poti (brez poizvedbe, torej brez podpisa). */
  function uniqOf(url) {
    try { return fnv(new URL(url).pathname).slice(0, 4); } catch (e) { return ''; }
  }
  function cleanPart(s) {
    return String(s || '').normalize('NFC')
      .replace(/[‒-―−]/g, '-')
      .replace(/[\u0000-\u001f\u007f\\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  /**
   * Ime datoteke (brez končnice) iz tega, kar je znano: avtor, čas ogleda, trajanje, ponudnik, uniq.
   * Skupaj največ 120 znakov; okleščen je avtor, ne dodatki. Brez končnih pik in presledkov.
   * @param {{author?:string, when?:number|Date, durationSec?:number, kind?:string, provider?:string, uniq?:string}} o
   */
  function buildFileName(o) {
    o = o || {};
    const tail = [o.when !== undefined && o.when !== null ? fmtWhen(o.when) : '', fmtDuration(o.durationSec), cleanPart(o.provider), cleanPart(o.uniq)].filter(Boolean).join(' ');
    let author = cleanPart(o.author);
    const room = NAME_MAX - (tail ? tail.length + 1 : 0);
    if (author.length > room) author = author.slice(0, Math.max(0, room)).trim();
    let name = [author, tail].filter(Boolean).join(' ').replace(/[. ]+$/g, '').replace(/^[. ]+/, '');
    if (name.length > NAME_MAX) name = name.slice(0, NAME_MAX).replace(/[. ]+$/g, '');
    return name || 'posnetek';
  }
  /** Razločljiv opis vrste vnosa za okno. */
  function kindText(type) {
    return type === 'pair' ? 'združeno video + zvok' : (type === 'av' ? 'video + zvok' : (type === 'audio' ? 'samo zvok' : 'samo video'));
  }

  const api = { matchByDuration, pickByPlayback, decide, viewTime, buildFileName, fmtDuration, fmtWhen, fmtClock, providerOf, uniqOf, kindText, validDuration, TIEBREAK_MS, NAME_MAX, inspectHead, isCompleteMp4, group, mergeAv, describeUrl, decodeEfg, createDiag, scrub, redactText, fnv, HEAD_BYTES, HEAD_MAX_BYTES, DURATION_TOL, PAIR_WINDOW_MS, DIAG_MAX };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SSFb = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
