/*
 * Stream Saver – splošno zaznavanje video tokov (HLS / DASH / navadne datoteke) na poljubni strani.
 * Dovoljenje za vse strani (<all_urls>) je NEOBVEZNO: uporabnik ga vklopi v oknu razširitve.
 * Brez njega ta del ne naredi nič (ne posluša zahtev, ne vstavlja skriptov).
 *
 * Opazovanje je samo branje glav odgovorov (brez blokiranja in brez branja teles). Prenos prek ozadja
 * ali – če strežnik zavrne – prek okvirja strani (vaše piškotke, Referer in Origin kot predvajalnik).
 * TRDO: DRM se zavrne (HLS SAMPLE-AES/FairPlay/PlayReady/Widevine, DASH ContentProtection, CENC v MP4).
 */
/* global SSMpd, SSMp4, SSEngine, SSSink, SSHls, SSHlsDl, SSDetect, SSFb */
'use strict';

globalThis.SSGen = (function () {
  const MAX_STREAMS = 24;
  const gtabs = new Map(); // tabId -> {streams: Map, hidden: Set, seq, job, lastNotify}
  let deps = null;
  let enabled = false;
  let registered = null;
  let nextId = 1;

  const LOG = (...a) => (deps && deps.LOG ? deps.LOG(...a) : console.log('[Stream Saver]', ...a));
  // Diagnostični dnevnik za Facebook (privzeto izklopljen; vsebuje samo zgoščene poti in oznake, nikoli podpisov ali celih URL-jev)
  let diag = null;
  const dlog = (ev, data) => { if (diag) { try { diag.log(ev, data); } catch (e) { /* ignore */ } } };
  const FB_MSG_DENIED = 'Facebook ni dal celotnega posnetka (podpis URL je potekel ali je zahteva zavrnjena).';
  const FB_MSG_DRM = 'Facebookov posnetek je zaščiten (šifriran) – prenos ni mogoč.';

  const FILTER_TTL_MS = 10 * 60 * 1000;
  const MENU_ID = 'ss-save-this';
  function gstate(tabId) {
    let g = gtabs.get(tabId);
    if (!g) { g = { streams: new Map(), hidden: new Set(), job: null, notifyTimer: null }; gtabs.set(tabId, g); }
    return g;
  }
  function jobRunningAnywhere(tabId) {
    const g = gtabs.get(tabId);
    return !!(g && g.job && g.job.status === 'running');
  }
  function isDynamic(parsed) { return (parsed.warnings || []).some((w) => /dynamic/i.test(w)); }
  function pathKey(u) { try { const x = new URL(u); return x.origin + x.pathname; } catch (e) { return u; } }

  // ---------------- zaznavanje ----------------
  function onHeaders(d) {
    try {
      if (d.tabId < 0) return;
      const from = d.initiator || d.originUrl || d.documentUrl || '';
      if (from.startsWith('moz-extension:') || from.startsWith('chrome-extension:')) return;
      if (jobRunningAnywhere(d.tabId)) return; // lastne zahteve med prenosom ne štejemo
      const r = SSDetect.classify({
        url: d.url, method: d.method, status: d.statusCode,
        contentType: SSDetect.hdr(d.responseHeaders, 'content-type'),
        contentLength: SSDetect.hdr(d.responseHeaders, 'content-length'),
        contentRange: SSDetect.hdr(d.responseHeaders, 'content-range')
      });
      if (!r) return;
      const g = gstate(d.tabId);
      // FB CDN: r.url je URL brez bytestart/byteend (celotna datoteka); URL kosa se nikoli ne shrani
      const useUrl = r.url || d.url;
      if (g.hidden.has(pathKey(useUrl))) return;
      let e = g.streams.get(r.key);
      const fbHdrs = () => ({ status: d.statusCode, ct: SSDetect.hdr(d.responseHeaders, 'content-type'), cl: SSDetect.hdr(d.responseHeaders, 'content-length'), cr: SSDetect.hdr(d.responseHeaders, 'content-range') });
      if (e) {
        e.url = useUrl; e.frameId = d.frameId;
        if (!(e.fb && e.probe === 'running')) e.lastSeen = Date.now();
        if (r.size && (!e.size || r.size > e.size)) e.size = r.size;
        if (e.fb) {
          e.fb.chunks++;
          if (e.fb.chunks <= 6) dlog('detect', Object.assign({ entry: e.id, isNew: false, n: e.fb.chunks }, SSFb.describeUrl(d.url), fbHdrs()));
        }
        return;
      }
      if (g.streams.size >= MAX_STREAMS) return;
      e = {
        id: nextId++, kind: r.kind, key: r.key, url: useUrl, frameId: d.frameId, documentUrl: d.documentUrl || d.initiator || null,
        contentType: SSDetect.hdr(d.responseHeaders, 'content-type') || '', size: r.size, audioOnly: r.audioOnly,
        small: !!r.small, ext: r.ext || null, time: Date.now(), lastSeen: Date.now(), meta: null, probe: 'new', fb: null
      };
      if (r.fb && typeof SSFb !== 'undefined') {
        const desc = SSFb.describeUrl(d.url);
        e.fb = { chunks: 1, efgDuration: desc.tags && desc.tags.duration_s || null };
        dlog('detect', Object.assign({ entry: e.id, isNew: true, n: 1 }, desc, fbHdrs()));
      }
      g.streams.set(r.key, e);
      LOG('splošni tok zaznan', r.kind, (e.fb ? '[fb]' : useUrl.slice(0, 120)));
      scheduleProbe(d.tabId, e);
      changed(d.tabId);
    } catch (err) { LOG('onHeaders', err && err.message); }
  }

  function changed(tabId) {
    if (deps) deps.setBadge(tabId);
    const g = gtabs.get(tabId);
    if (!g || g.notifyTimer) return;
    g.notifyTimer = setTimeout(() => { g.notifyTimer = null; notifyTop(tabId); }, 250);
  }
  function notifyTop(tabId) {
    browser.tabs.get(tabId).then((tab) => {
      return browser.tabs.sendMessage(tabId, { type: 'ss-gupdate', state: summary(tabId, tab) }, { frameId: 0 }).catch(() => {});
    }, () => {});
  }

  // ---------------- poizvedba o toku (trajanje, kakovosti, DRM) ----------------
  const probeQueue = [];
  let probing = false;
  function scheduleProbe(tabId, e) {
    if (e.kind !== 'hls' && e.kind !== 'dash' && !e.fb) return;
    probeQueue.push({ tabId, e });
    pumpProbes();
  }
  async function pumpProbes() {
    if (probing) return;
    probing = true;
    try {
      while (probeQueue.length) {
        const { tabId, e } = probeQueue.shift();
        if (e.probe !== 'new') continue;
        const g = gtabs.get(tabId);
        if (!g || !g.streams.has(e.key) || jobRunningAnywhere(tabId)) continue;
        e.probe = 'running';
        try { await probeEntry(tabId, e, g); e.probe = 'done'; }
        catch (err) { e.probe = 'failed'; e.meta = e.meta || { error: String(err && err.message || err) }; }
        changed(tabId);
      }
    } finally { probing = false; }
  }
  /** Facebook: takoj prebere začetek NORMALIZIRANEGA URL (Range 0-65535) in ugotovi, ali je veljaven MP4 z ftyp/moov. */
  async function probeFb(tabId, e, fetcher) {
    let range = SSFb.HEAD_BYTES, head = null, total = null, status = null, err = null;
    try {
      for (let attempt = 0; attempt < 2 && !head; attempt++) {
        const u8 = await SSEngine.fetchWithRetry(fetcher, e.url, { maxAttempts: 3, range: `0-${range - 1}` });
        status = u8.httpStatus;
        const m = u8.contentRange && /\/(\d+)\s*$/.exec(u8.contentRange);
        total = m ? Number(m[1]) : (u8.httpStatus === 200 ? u8.length : null);
        const ins = SSFb.inspectHead(u8);
        if (ins.reason === 'need-more' && attempt === 0 && ins.needBytes <= SSFb.HEAD_MAX_BYTES) { range = ins.needBytes; continue; }
        ins.boxes = SSMp4.boxes(u8.subarray(0, Math.min(u8.length, 4096))).slice(0, 6).map((x) => x.type);
        head = ins;
      }
    } catch (ex) { err = ex; }
    if (!head) {
      e.meta = { fb: true, valid: false, reason: 'fetch-failed', status: err && err.status || null, error: String(err && err.message || err) };
      dlog('probe', { entry: e.id, ok: false, reason: 'fetch-failed', status: e.meta.status, error: e.meta.error });
      return;
    }
    const meta = { fb: true, valid: head.ok, reason: head.reason, track: head.trackKind, durationSec: head.durationSec, height: head.height, width: head.width, totalSize: total, durationSource: head.durationSec ? 'head' : null };
    if (head.ok && head.reason === 'ok-no-moov') meta.track = e.audioOnly ? 'audio' : 'video';
    if (!meta.durationSec && e.fb && e.fb.efgDuration) { meta.durationSec = e.fb.efgDuration; meta.durationSource = 'efg'; }
    if (head.encrypted) { meta.valid = false; meta.drm = 'CENC'; }
    if (!meta.track) meta.valid = false;
    e.meta = meta;
    if (total && (!e.size || total > e.size)) e.size = total;
    dlog('probe', { entry: e.id, ok: meta.valid, reason: head.reason, status, ftyp: head.hasFtyp, moov: head.hasMoov, first: head.first, boxes: head.boxes, track: meta.track, durationSec: meta.durationSec, durationSource: meta.durationSource, height: meta.height, totalSize: total });
  }
  async function probeEntry(tabId, e, g) {
    const fetcher = makeFetcher(tabId, e);
    if (e.fb) return probeFb(tabId, e, fetcher);
    if (e.kind === 'hls') {
      const top = await SSHlsDl.loadPlaylist(fetcher, e.url);
      if (top.type === 'master') {
        const vs = SSHls.sortedVariants(top);
        const hide = new Set(vs.map((v) => pathKey(v.uri)));
        (top.renditions || []).forEach((r) => { if (r.uri) hide.add(pathKey(r.uri)); });
        hide.forEach((k) => { g.hidden.add(k); });
        for (const [k, other] of g.streams) { if (hide.has(pathKey(other.url))) g.streams.delete(k); }
        e.meta = { master: true, drm: top.drm || null, variants: vs.map((v, i) => ({ index: i, label: SSHls.describeVariant(v), audioOnly: v.audioOnly })), label: vs.length ? SSHls.describeVariant(vs[0]) : null, audioOnlyStream: !!(vs.length && vs.every((v) => v.audioOnly)) };
        if (vs.length) {
          try {
            const m = await SSHlsDl.loadPlaylist(fetcher, vs[0].uri);
            if (m.type === 'media') Object.assign(e.meta, { durationSec: m.totalDuration, live: m.live, drm: e.meta.drm || m.drm || null, iframesOnly: m.iframesOnly });
          } catch (err) { /* trajanje ni nujno */ }
        }
      } else {
        e.meta = { master: false, durationSec: top.totalDuration, live: top.live, drm: top.drm || null, iframesOnly: top.iframesOnly };
      }
    } else if (e.kind === 'dash') {
      const raw = await SSEngine.fetchWithRetry(fetcher, e.url, { maxAttempts: 3 });
      const parsed = SSMpd.parseMpd(new TextDecoder().decode(raw), e.url);
      const vids = (parsed.tracks || []).filter((t) => t.type === 'video' && !t.unsupported).sort((a, b) => ((b.height || 0) - (a.height || 0)) || (b.bandwidth - a.bandwidth));
      e.meta = { durationSec: parsed.durationSec || 0, drm: parsed.drm || null, live: isDynamic(parsed), label: vids[0] ? (vids[0].height ? vids[0].height + 'p' : 'video') : (parsed.tracks && parsed.tracks.length ? 'samo zvok' : null) };
      if (!vids[0] && parsed.tracks && parsed.tracks.length) e.audioOnly = true;
    }
  }

  // ---------------- povzetek za pojavni meni in plavajoči gumb ----------------
  function visibleStreams(g) {
    return Array.from(g.streams.values()).filter((e) => !e.fb && !g.hidden.has(pathKey(e.url)) && e.probe !== 'failed-hidden');
  }
  /** Facebook: preverjene datoteke → vnosi (najvišja kakovost video + zvok iste zgodbe); sveže predvajan je prvi. */
  function fbGroups(g) {
    if (typeof SSFb === 'undefined') return [];
    const done = Array.from(g.streams.values()).filter((e) => e.fb && e.probe === 'done' && e.meta && !g.hidden.has(pathKey(e.url)));
    const groups = SSFb.group(done);
    if (diag) {
      const sig = JSON.stringify(groups.map((x) => [x.type, x.video && x.video.id, x.audio && x.audio.id, x.ambiguous]));
      if (sig !== g.fbSig) {
        g.fbSig = sig;
        dlog('group', { groups: groups.map((x) => ({ type: x.type, video: x.video && x.video.id, audio: x.audio && x.audio.id, durationSec: x.durationSec, height: x.height, ambiguous: x.ambiguous, reason: x.reason })), invalid: done.filter((x) => !x.meta.valid).length });
      }
    }
    return groups;
  }
  function fbState(g) {
    const fbs = Array.from(g.streams.values()).filter((e) => e.fb);
    return {
      pending: fbs.filter((e) => e.probe === 'new' || e.probe === 'running').length,
      failed: fbs.filter((e) => e.probe === 'done' && e.meta && !e.meta.valid).length,
      drm: fbs.some((e) => e.meta && e.meta.drm)
    };
  }
  /** Avtor, ki ga je ob kliku prebral vsebinski skript (samo če je bil nedvoumen); sicer null. */
  function groupAuthor(grp) {
    const m = [grp.video, grp.audio].filter(Boolean).find((e) => e.author);
    return m ? m.author : null;
  }
  function fbView(grp, rank) {
    const primary = grp.video || grp.audio;
    const h = grp.height ? ' ' + grp.height + 'p' : '';
    let quality, note = null;
    if (grp.type === 'pair' || grp.type === 'av') quality = 'zgodba/video' + h;
    else if (grp.type === 'video') quality = 'samo video' + h;
    else quality = 'samo zvok';
    if (grp.ambiguous) note = 'Video in zvok ni mogoče zanesljivo povezati (' + grp.reason + '), zato sta ločena vnosa.';
    else if (grp.type === 'video') note = 'Zvok ni bil zaznan – shranjen bo samo video.';
    const author = groupAuthor(grp);
    const when = grp.firstSeen || primary.time || null;
    const prov = SSFb.providerOf(primary.url), uniq = SSFb.uniqOf(primary.url);
    return {
      id: grp.primaryId, kind: 'mp4', kindLabel: 'Facebook', url: primary.url, host: hostOf(primary.url), hint: '',
      fbInfo: { kindText: SSFb.kindText(grp.type), height: grp.height || null, author, detectedAt: when, clock: when ? SSFb.fmtClock(when) : '', uniq, provider: prov },
      name: SSFb.buildFileName({ author, when, durationSec: grp.durationSec, kind: grp.type, provider: prov, uniq }),
      size: grp.size, durationSec: grp.durationSec, quality, variants: null, live: false, drm: null, audioOnly: grp.type === 'audio',
      flags: SSDetect.flags({ audioOnly: grp.type === 'audio', meta: { durationSec: grp.durationSec } }), score: 100 - rank * 10 - (grp.ambiguous ? 5 : 0),
      probing: false, note, fbType: grp.type
    };
  }
  function kindLabel(e) {
    if (e.kind === 'hls') return 'HLS';
    if (e.kind === 'dash') return 'DASH';
    return (e.ext || 'datoteka').toUpperCase();
  }
  function hostOf(u) { try { return new URL(u).host; } catch (e) { return ''; } }
  function nameHint(u) { try { const p = new URL(u).pathname.split('/').filter(Boolean); return decodeURIComponent(p[p.length - 1] || ''); } catch (e) { return ''; } }

  function view(e) {
    const m = e.meta || {};
    return {
      id: e.id, kind: e.kind, kindLabel: kindLabel(e), url: e.url, host: hostOf(e.url), hint: nameHint(e.url),
      size: e.size || null, durationSec: m.durationSec || null, quality: m.label || null,
      variants: m.variants || null, live: !!m.live, drm: m.drm || null, audioOnly: !!e.audioOnly || !!m.audioOnlyStream,
      flags: SSDetect.flags(Object.assign({}, e, { meta: m })), score: SSDetect.score(Object.assign({}, e, { meta: m })),
      probing: e.probe === 'new' || e.probe === 'running', note: m.error || null
    };
  }

  function summary(tabId, tab) {
    const g = gtabs.get(tabId);
    const own = g && !(deps && deps.hasStream(tabId));
    const groups = own ? fbGroups(g) : [];
    let streams = own ? visibleStreams(g).map(view).concat(groups.map(fbView)).sort((a, b) => b.score - a.score) : [];
    // desni klik: zožen seznam (več ujemanj) ali celoten seznam s sporočilom (ni ujemanja); poteče po 10 minutah
    let filter = null;
    if (own && g.filter && Date.now() - g.filter.at < FILTER_TTL_MS) {
      const total = streams.length;
      if (g.filter.reason === 'ambiguous') {
        const only = streams.filter((x) => g.filter.ids.includes(x.id));
        if (only.length) streams = only;
      }
      filter = { reason: g.filter.reason, message: g.filter.message, shown: streams.length, total };
    }
    const fst = own ? fbState(g) : { pending: 0, failed: 0, drm: false };
    const fbWarning = own && !groups.length && !fst.pending && fst.failed ? (fst.drm ? FB_MSG_DRM : FB_MSG_DENIED) : null;
    const job = g && g.job ? Object.assign({}, g.job, { ctrl: undefined }) : null;
    const title = tab && tab.title ? tab.title : '';
    return {
      enabled, streams, filter, mainId: streams.length ? streams[0].id : null, job, fbWarning, fbPending: fst.pending,
      defaultName: SSDetect.nameFromTitle(SSMpd.titleFromTab ? SSMpd.titleFromTab(title) : title, 'posnetek'),
      pageHost: tab && tab.url ? hostOf(tab.url) : '', pageUrl: tab && tab.url ? tab.url : ''
    };
  }
  function badge(tabId) {
    if (!enabled) return null;
    const g = gtabs.get(tabId);
    if (!g || (deps && deps.hasStream(tabId) && !g.job)) return null;
    if (g.job) {
      if (g.job.status === 'running') { const pct = g.job.total ? Math.floor(g.job.done / g.job.total * 100) : 0; return { job: true, text: pct + '%', color: '#1565c0', title: `Stream Saver – prenašam (${pct} %)` }; }
      if (g.job.status === 'error') return { job: true, text: '!', color: '#c62828', title: 'Stream Saver – napaka pri prenosu' };
      if (g.job.status === 'done') return { job: true, text: 'OK', color: '#2e7d32', title: 'Stream Saver – prenos končan' };
    }
    if (g.filter && Date.now() - g.filter.at < FILTER_TTL_MS) return { job: false, text: '?', color: '#e65100', title: 'Stream Saver – ' + g.filter.message };
    const n = visibleStreams(g).length + fbGroups(g).length;
    return n ? { job: false, text: '▼', color: '#2e7d32', title: `Stream Saver – zaznanih tokov: ${n}, klikni za prenos` } : null;
  }

  // ---------------- prenos prek ozadja / okvirja ----------------
  async function bgFetch(url, opts) {
    const headers = {};
    if (opts && opts.range) headers.Range = 'bytes=' + opts.range;
    const r = await fetch(url, { credentials: 'include', headers, signal: opts && opts.signal, cache: 'no-store' });
    const ok = r.status >= 200 && r.status < 300;
    return { status: r.status, retryAfter: r.headers.get('Retry-After'), contentRange: r.headers.get('Content-Range'), buffer: ok ? await r.arrayBuffer() : null };
  }
  async function frameFetch(tabId, frameId, url, opts) {
    const headers = {};
    if (opts && opts.range) headers.Range = 'bytes=' + opts.range;
    const raw = await browser.tabs.sendMessage(tabId, { type: 'ss-gfetch', url, headers }, { frameId: frameId || 0 });
    const r = typeof SSCompat !== 'undefined' ? SSCompat.decodeFetchResult(raw) : raw;
    if (!r) throw new Error('Okvir strani se ne odziva (osveži stran).');
    if (r.error) throw new Error(r.error);
    return r;
  }
  /** Najprej ozadje; ob 401/403/napaki omrežja preklop na okvir strani (kot predvajalnik: piškotki, Referer, Origin). */
  function makeFetcher(tabId, entry) {
    let mode = 'bg';
    const f = async (url, opts) => {
      if (mode === 'frame') return frameFetch(tabId, entry.frameId, url, opts);
      let r;
      try { r = await bgFetch(url, opts); }
      catch (e) { if (e.name === 'AbortError') throw e; r = { status: 0, error: e }; }
      if (r.status === 401 || r.status === 403 || (r.status === 0 && r.error)) {
        try {
          const r2 = await frameFetch(tabId, entry.frameId, url, opts);
          if (r2.status >= 200 && r2.status < 300) { mode = 'frame'; LOG('preklop na prenos prek okvirja strani'); }
          return r2;
        } catch (e) { if (r.error) throw r.error; return r; }
      }
      if (r.error) throw r.error;
      return r;
    };
    f.mode = () => mode;
    return f;
  }

  // ---------------- prenos ----------------
  function extFor(kind, res, entry, mode) {
    if (res && res.ext) return res.ext;
    if (kind === 'dash') return mode === 'audio' ? 'm4a' : 'mp4';
    return entry.ext || (entry.audioOnly ? 'm4a' : 'mp4');
  }
  const MIME = { mp4: 'video/mp4', m4a: 'audio/mp4', webm: 'video/webm', ts: 'video/mp2t', mp3: 'audio/mpeg', ogg: 'audio/ogg' };

  /**
   * Facebook: prenese CELOTNI datoteki (od bajta 0, normaliziran URL), vsako preveri (ftyp/moov), po potrebi defragmentira
   * in združi video + zvok. Če je kaj neveljavno (npr. delček brez začetnega dela), vrže napako in NIČ ne shrani.
   * @returns {{files:Array<{blob:Blob, ext:string, suffix:string}>, hasVideo:boolean, hasAudio:boolean}}
   */
  async function fbDownload(tabId, g, entry, mode, base, fetcher, job, sinkName, baseName) {
    const grp = fbGroups(g).find((x) => x.primaryId === entry.id);
    if (!grp) throw new Error('Vnos ni več na voljo – osveži stran in ga predvajaj ponovno.');
    let parts;
    if (mode === 'audio' && grp.audio) parts = [{ role: 'audio', e: grp.audio }];
    else if (mode === 'audio' && grp.type !== 'av') throw new Error('Za ta vnos zvok ni bil zaznan.');
    else parts = [grp.video && { role: 'video', e: grp.video }, grp.audio && { role: 'audio', e: grp.audio }].filter(Boolean);
    dlog('job', { step: 'start', mode, type: grp.type, parts: parts.map((p) => ({ role: p.role, entry: p.e.id })) });
    const datas = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const psink = await SSSink.createSink(sinkName + '.' + i);
      job.sinkKind = psink.kind;
      const onProgress = (o) => base.onProgress({ done: Math.round((i + (o.total ? o.done / o.total : 0)) * 1000), total: parts.length * 1000, bytes: o.bytes, message: (p.role === 'audio' ? 'Zvok: ' : 'Video: ') + (o.message || '') });
      let u8;
      try {
        const r = await SSEngine.runProgressive(Object.assign({}, base, { url: p.e.url, sink: psink, onProgress }));
        if (r && r.ranged === false) job.warning = 'Strežnik ne podpira delnih prenosov – datoteka je bila prenesena naenkrat (porabi več pomnilnika).';
        u8 = new Uint8Array(await (await psink.getBlob()).arrayBuffer());
        dlog('job', { step: 'part', role: p.role, entry: p.e.id, bytes: u8.length, ranged: !!(r && r.ranged), chunks: r && r.chunks || 1, boxes: SSMp4.boxes(u8.subarray(0, Math.min(u8.length, 4096))).slice(0, 6).map((x) => x.type) });
      } catch (err) { dlog('job', { step: 'part-error', role: p.role, entry: p.e.id, error: String(err && err.message || err) }); await psink.abort(); throw err; }
      await psink.cleanup();
      const chk = SSFb.isCompleteMp4(u8);
      dlog('job', { step: 'validate', role: p.role, ok: chk.ok, reason: chk.reason, fragmented: chk.fragmented });
      if (!chk.ok) { const err = new Error(chk.message); err.code = 'FB_FRAGMENT'; throw err; }
      datas.push({ role: p.role, u8, audio: p.e.meta && p.e.meta.track === 'audio' });
    }
    const flat = (u8) => {
      if (!SSMp4.isFragmented(u8)) return u8;
      try { return SSMp4.defragmentToProgressive(u8, null, {}); }
      catch (e) { job.notes.push('Datoteka je ostala fragmentirana; če jo predvajalnik ne predvaja, jo pretvori: ffmpeg -i vhod.mp4 -c copy -movflags +faststart izhod.mp4'); return u8; }
    };
    const mk = (u8, ext, suffix) => ({ blob: new Blob([u8], { type: MIME[ext] }), ext, suffix });
    if (datas.length === 1) {
      const a = datas[0].audio;
      job.message = 'Prilagajam datoteko za VLC/mpv …';
      return { files: [mk(flat(datas[0].u8), a ? 'm4a' : 'mp4', '')], hasVideo: !a, hasAudio: !!(a || grp.type === 'av') };
    }
    const v = datas.find((x) => x.role === 'video'), a = datas.find((x) => x.role === 'audio');
    job.message = 'Združujem video in zvok …';
    try {
      const out = SSFb.mergeAv(v.u8, a.u8, { durationSec: grp.durationSec });
      dlog('job', { step: 'merge', ok: true, bytes: out.length });
      return { files: [mk(out, 'mp4', '')], hasVideo: true, hasAudio: true };
    } catch (err) {
      dlog('job', { step: 'merge', ok: false, error: String(err && err.message || err) });
      job.notes.push('Združitev videa in zvoka v eno datoteko ni uspela (' + (err && err.message || err) + '). Shranjeni sta dve veljavni datoteki; združi ju z ukazom: ffmpeg -i "' + baseName + '.video.mp4" -i "' + baseName + '.zvok.m4a" -c copy "' + baseName + '.mp4"');
      return { files: [mk(flat(v.u8), 'mp4', '.video'), mk(flat(a.u8), 'm4a', '.zvok')], hasVideo: true, hasAudio: true };
    }
  }

  async function startJob(tabId, opts) {
    const g = gstate(tabId);
    if (g.job && g.job.status === 'running') throw new Error('Prenos že teče.');
    const entry = opts.entry || Array.from(g.streams.values()).find((e) => e.id === opts.streamId);
    if (!entry) throw new Error('Tok ni več na voljo – osveži stran in ga predvajaj ponovno.');
    if (entry.fb && entry.probe !== 'done') throw new Error('Facebookov posnetek se še preverja – počakaj trenutek in poskusi znova.');
    const tab = await browser.tabs.get(tabId).catch(() => null);
    const ctrl = new AbortController();
    const mode = opts.mode === 'audio' ? 'audio' : 'av';
    const name = SSMpd.sanitizeFilename(opts.filename || SSDetect.nameFromTitle(SSMpd.titleFromTab(tab && tab.title), 'posnetek'));
    const sub = SSMpd.sanitizeSubfolder(opts.subfolder || '');
    const job = { status: 'running', done: 0, total: 0, bytes: 0, message: 'Pripravljam …', filename: name, ctrl, started: Date.now(), error: null, notes: [], warning: null };
    g.job = job;
    g.filter = null;
    if (opts.note) job.notes.push(opts.note);
    changed(tabId);
    let sink = null;
    let lastBadge = 0;
    const onProgress = (p) => {
      job.done = p.done; job.total = p.total; job.bytes = p.bytes; job.message = p.message || job.message;
      if (Date.now() - lastBadge > 1000) { lastBadge = Date.now(); changed(tabId); }
    };
    if (typeof SSBlob !== 'undefined' && SSBlob.beginKeepAlive) await SSBlob.beginKeepAlive();
    try {
      const fetcher = makeFetcher(tabId, entry);
      const base = { fetchBytes: fetcher, concurrency: opts.concurrency || 4, signal: ctrl.signal, onProgress };
      const sinkName = 'ss-' + Date.now() + '.bin';
      let ext, defrag = null, blobType, outputs = null;
      if (entry.kind === 'hls') {
        const plan = await SSHlsDl.plan({ fetchBytes: fetcher, url: entry.url, variantIndex: opts.variantIndex, mode, signal: ctrl.signal });
        if (plan.warning) job.warning = plan.warning;
        const res = await SSHlsDl.run(Object.assign({ plan, durationSec: plan.durationSec, openSink: async () => { sink = await SSSink.createSink(sinkName); job.sinkKind = sink.kind; return sink; } }, base));
        sink = res.sink || sink;
        res.notes.forEach((n) => job.notes.push(n));
        ext = res.ext; if (res.needsDefrag) defrag = res.defragOpts || {};
        job.hasVideo = res.hasVideo; job.hasAudio = res.hasAudio;
      } else if (entry.kind === 'dash') {
        const raw = await SSEngine.fetchWithRetry(fetcher, entry.url, { maxAttempts: 4, signal: ctrl.signal });
        const parsed = SSMpd.parseMpd(new TextDecoder().decode(raw), entry.url);
        if (parsed.drm) { const e = SSEngine.drmError(parsed.drm); throw e; }
        if (isDynamic(parsed)) throw new Error('To je živi prenos (DASH dynamic). Živih prenosov Stream Saver ne podpira.');
        const tracks = SSMpd.selectTracks(parsed, mode);
        if (!tracks.length) throw new Error('V DASH seznamu ni uporabnih sledi.');
        job.hasVideo = tracks.some((t) => t.type === 'video'); job.hasAudio = tracks.some((t) => t.type === 'audio');
        sink = await SSSink.createSink(sinkName); job.sinkKind = sink.kind;
        await SSEngine.runDownload(Object.assign({
          tracks, durationSec: parsed.durationSec, sink,
          getKey: async (track) => {
            const enc = track.encryption;
            if (enc && enc.type === 'sea' && enc.keyUri) {
              const kraw = await SSEngine.fetchWithRetry(fetcher, enc.keyUri, { maxAttempts: 4, signal: ctrl.signal });
              return { key: await crypto.subtle.importKey('raw', kraw, { name: 'AES-CBC' }, false, ['decrypt']), iv: enc.iv || null };
            }
            return null;
          }
        }, base));
        ext = job.hasVideo ? 'mp4' : 'm4a'; defrag = {};
      } else if (entry.fb) {
        const out = await fbDownload(tabId, g, entry, mode, base, fetcher, job, sinkName, name);
        outputs = out.files; ext = outputs[0].ext;
        job.hasVideo = out.hasVideo; job.hasAudio = out.hasAudio;
      } else {
        sink = await SSSink.createSink(sinkName); job.sinkKind = sink.kind;
        const r = await SSEngine.runProgressive(Object.assign({ url: entry.url, sink }, base));
        if (r && r.ranged === false) job.warning = 'Strežnik ne podpira delnih prenosov – datoteka je bila prenesena naenkrat (porabi več pomnilnika).';
        ext = extFor('mp4', null, entry, mode);
        job.hasVideo = !entry.audioOnly; job.hasAudio = true;
      }
      let blob = outputs ? outputs[0].blob : await sink.getBlob();
      if (defrag) {
        job.message = 'Prilagajam datoteko za VLC/mpv …'; changed(tabId);
        try {
          const raw = new Uint8Array(await blob.arrayBuffer());
          if (SSMp4.isFragmented(raw)) {
            const flat = SSMp4.defragmentToProgressive(raw, null, defrag);
            blob = new Blob([flat], { type: MIME[ext] || 'video/mp4' });
          }
        } catch (e) {
          LOG('defragmentacija ni uspela', e && e.message);
          job.notes.push('Datoteka je ostala fragmentirana; če jo predvajalnik ne predvaja, jo pretvori: ffmpeg -i vhod.mp4 -c copy -movflags +faststart izhod.mp4');
        }
      }
      blob = new Blob([blob], { type: MIME[ext] || 'application/octet-stream' });
      const filename = (sub ? sub + '/' : '') + name + (outputs ? outputs[0].suffix : '') + '.' + ext;
      job.filename = filename;
      job.message = 'Shranjujem datoteko …';
      const url = (typeof SSBlob !== 'undefined' && SSBlob.createObjectURL) ? await SSBlob.createObjectURL(blob) : URL.createObjectURL(blob);
      let downloadId;
      try { downloadId = await browser.downloads.download({ url, filename, saveAs: !!opts.saveAs, conflictAction: 'uniquify' }); }
      catch (e) { if (typeof SSBlob !== 'undefined' && SSBlob.revokeObjectURL) SSBlob.revokeObjectURL(url); else URL.revokeObjectURL(url); throw new Error('Shranjevanje ni uspelo: ' + e.message); }
      deps.pendingDownloads.set(downloadId, { url, sink });
      sink = null;
      if (outputs) {
        for (const extra of outputs.slice(1)) {
          const eurl = (typeof SSBlob !== 'undefined' && SSBlob.createObjectURL) ? await SSBlob.createObjectURL(extra.blob) : URL.createObjectURL(extra.blob);
          try {
            const id2 = await browser.downloads.download({ url: eurl, filename: (sub ? sub + '/' : '') + name + extra.suffix + '.' + extra.ext, saveAs: false, conflictAction: 'uniquify' });
            deps.pendingDownloads.set(id2, { url: eurl, sink: null });
          } catch (e2) { if (typeof SSBlob !== 'undefined' && SSBlob.revokeObjectURL) SSBlob.revokeObjectURL(eurl); else URL.revokeObjectURL(eurl); job.notes.push('Druge datoteke ni bilo mogoče shraniti: ' + e2.message); }
        }
      }
      job.status = 'done';
      job.message = `Končano: ${(job.bytes / 1048576).toFixed(0)} MB.`;
      if (entry.fb) dlog('job', { step: 'done', files: outputs ? outputs.length : 1, notes: job.notes.length });
    } catch (e) {
      LOG('splošni prenos – napaka', e);
      if (entry.fb) dlog('job', { step: 'error', code: e.code || null, error: String(e && e.message || e) });
      job.status = e.name === 'AbortError' ? 'cancelled' : 'error';
      job.error = e.name === 'AbortError' ? 'Prenos preklican.' : (e.message || String(e));
      job.message = job.error;
      if (e.code === 'DRM') job.drm = true;
      if (sink) await sink.abort();
    } finally {
      if (typeof SSBlob !== 'undefined' && SSBlob.endKeepAlive) SSBlob.endKeepAlive();
      delete job.ctrl;
      changed(tabId);
    }
  }

  // ---------------- kontekstni meni »Stream Saver: shrani ta video« ----------------
  // Samo ob izrecnem kliku. Meni obstaja le, če API obstaja (Firefox: menus; v Chromu brez dovoljenja contextMenus ga ni).
  let menuReady = false;
  function menusApi() {
    try { return (typeof browser !== 'undefined' && (browser.menus || browser.contextMenus)) || null; } catch (e) { return null; }
  }
  function setupMenu() {
    const m = menusApi();
    if (menuReady || !m || typeof m.create !== 'function' || !m.onClicked) return;
    try {
      m.create({ id: MENU_ID, title: 'Stream Saver: shrani ta video', contexts: ['video', 'audio', 'page', 'frame'], visible: enabled }, () => { try { void browser.runtime.lastError; } catch (e) { /* ignore */ } });
      m.onClicked.addListener((info, tab) => { onMenuClicked(info, tab).catch((e) => LOG('meni', e && e.message)); });
      menuReady = true;
    } catch (e) { LOG('meni ni na voljo', e && e.message); }
  }
  function menuVisible(on) {
    const m = menusApi();
    if (!menuReady || !m || typeof m.update !== 'function') return;
    try { Promise.resolve(m.update(MENU_ID, { visible: !!on })).catch(() => {}); } catch (e) { /* ignore */ }
  }
  function fmtSec(d) { return Number.isInteger(d) ? String(d) : (Math.round(d * 10) / 10).toString().replace('.', ','); }
  async function openPopupSafe() {
    try { if (browser.browserAction && browser.browserAction.openPopup) { await browser.browserAction.openPopup(); return true; } } catch (e) { /* ni dovoljeno */ }
    return false;
  }
  async function onMenuClicked(info, tab) {
    if (!info || info.menuItemId !== MENU_ID || !tab || tab.id == null) return;
    const tabId = tab.id;
    if (!enabled) { await openPopupSafe(); return; } // v oknu je gumb »Vklopi zaznavanje na vseh straneh«
    const g = gstate(tabId);
    let q = null;
    try { q = await browser.tabs.sendMessage(tabId, { type: 'ss-g-ctx-query', targetElementId: info.targetElementId }, { frameId: info.frameId || 0 }); } catch (e) { q = null; }
    if (!q || !q.ok) q = { ok: false, found: false };
    const now = Number.isFinite(q.clickTime) ? q.clickTime : Date.now();
    const all = fbGroups(g);
    const d = SSFb.decide(all, { duration: q.duration, paused: q.paused, srcKind: q.srcKind, src: q.src, clickTime: now });
    let name = null, authorLen = 0;
    const author = q.author && typeof q.author === 'string' ? q.author : null;
    if (d.decision === 'start' && author) { [d.picked.video, d.picked.audio].filter(Boolean).forEach((e) => { e.author = author; }); }
    if (d.decision === 'start') {
      const p = d.picked, primary = p.video || p.audio;
      name = SSFb.buildFileName({ author: author || groupAuthor(p), when: SSFb.viewTime(p.firstSeen, now, p.durationSec), durationSec: p.durationSec, kind: p.type, provider: SSFb.providerOf(primary.url), uniq: SSFb.uniqOf(primary.url) });
    } else if (d.decision === 'direct') {
      let url = q.src;
      try { const n = SSDetect.isFbCdnHost(new URL(url).hostname) ? SSDetect.normalizeFbUrl(url) : null; if (n) url = n.url; } catch (e) { /* ostane */ }
      d.directUrl = url;
      name = SSFb.buildFileName({ author, when: now, durationSec: q.duration, kind: 'video', provider: SSFb.providerOf(url), uniq: SSFb.uniqOf(url) });
    }
    authorLen = author ? author.length : 0;
    dlog('ctxmenu', {
      duration: q.duration || null, currentTime: q.currentTime || 0, paused: q.paused === undefined ? null : !!q.paused, srcKind: q.srcKind || null,
      frameId: info.frameId || 0, found: !!q.found, groups: all.length, candidates: all.map((x) => x.durationSec ? Math.round(x.durationSec * 10) / 10 : null),
      matches: d.matches.length, decision: d.decision, tiebreak: d.tiebreak, authorSrc: q.authorSrc || null, authorLen, nameLen: name ? name.length : 0
    });
    if (d.decision === 'start' || d.decision === 'direct') {
      const st = await browser.storage.local.get(['subfolder', 'concurrency', 'saveAs']).catch(() => ({}));
      const opts = { filename: name, subfolder: st.subfolder || '', mode: 'av', variantIndex: 0, concurrency: st.concurrency || 4, saveAs: !!st.saveAs };
      if (d.decision === 'start') opts.streamId = d.picked.primaryId;
      else {
        if (SSFb.providerOf(d.directUrl)) opts.note = 'Prenesen je samo ta tok videa; če zvoka ni, ga predvajaj nekaj sekund in uporabi prenos iz okna.';
        opts.entry = { id: -1, kind: 'mp4', key: 'direct', url: d.directUrl, frameId: info.frameId || 0, ext: 'mp4', audioOnly: false, fb: null, meta: null };
      }
      startJob(tabId, opts).catch((e) => { g.job = { status: 'error', error: e.message, message: e.message, done: 0, total: 0, bytes: 0, notes: [] }; changed(tabId); });
      return;
    }
    if (d.decision === 'ambiguous') g.filter = { reason: 'ambiguous', ids: d.matches.map((x) => x.primaryId), message: 'Več posnetkov ima enako trajanje. Izberi pravega.', at: Date.now() };
    else g.filter = { reason: 'none', ids: [], message: q.duration ? 'Za ta video nisem našel ujetega posnetka s trajanjem ' + fmtSec(q.duration) + ' s. Predvajaj ga nekaj sekund in poskusi znova.' : 'Trajanja tega videa nisem mogel prebrati. Predvajaj ga nekaj sekund in poskusi znova.', at: Date.now() };
    changed(tabId);
    await openPopupSafe(); // če ni dovoljeno, ostane značka »?« in sporočilo ob naslednjem odprtju okna
  }

  // ---------------- dovoljenje in vklop ----------------
  const FILTER = { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] };
  async function register() {
    try {
      if (browser.scripting && browser.scripting.registerContentScripts) {
        try { await browser.scripting.unregisterContentScripts({ ids: ['ss-generic'] }); } catch (e) { /* ignore */ }
        await browser.scripting.registerContentScripts([{
          id: 'ss-generic',
          matches: ['http://*/*', 'https://*/*'],
          js: ['lib/compat.js', 'lib/fbauthor.js', 'content-generic.js'],
          allFrames: true,
          matchOriginAsFallback: true,
          runAt: 'document_idle'
        }]);
        registered = { unregister: () => browser.scripting.unregisterContentScripts({ ids: ['ss-generic'] }) };
        return;
      }
      if (registered) { try { await registered.unregister(); } catch (e) { /* ignore */ } registered = null; }
    else if (browser.scripting && browser.scripting.unregisterContentScripts) {
      try { await browser.scripting.unregisterContentScripts({ ids: ['ss-generic'] }); } catch (e) { /* ignore */ }
    }
      registered = await browser.contentScripts.register({
        matches: ['http://*/*', 'https://*/*'], js: [{ file: '/lib/fbauthor.js' }, { file: '/content-generic.js' }],
        allFrames: true, matchAboutBlank: true, runAt: 'document_idle'
      });
    } catch (e) { LOG('registracija skripte ni uspela', e && e.message); }
  }
  async function enable() {
    if (enabled) return;
    try {
      browser.webRequest.onHeadersReceived.addListener(onHeaders, FILTER, ['responseHeaders']);
    } catch (e) { LOG('webRequest <all_urls> ni na voljo', e && e.message); return; }
    enabled = true;
    await register();
    menuVisible(true);
    LOG('splošno zaznavanje vklopljeno');
    for (const id of gtabs.keys()) changed(id);
  }
  async function disable() {
    if (!enabled) return;
    enabled = false;
    try { browser.webRequest.onHeadersReceived.removeListener(onHeaders); } catch (e) { /* ignore */ }
    if (registered) { try { await registered.unregister(); } catch (e) { /* ignore */ } registered = null; }
    for (const [id, g] of gtabs) { if (!(g.job && g.job.status === 'running')) gtabs.delete(id); if (deps) deps.setBadge(id); }
    menuVisible(false);
    LOG('splošno zaznavanje izklopljeno');
  }
  async function hasPermission() {
    try { return await browser.permissions.contains({ origins: ['<all_urls>'] }); } catch (e) { return false; }
  }
  async function refresh() { if (await hasPermission()) await enable(); else await disable(); }

  function init(d) {
    deps = d;
    try {
      if (typeof SSFb !== 'undefined' && typeof browser !== 'undefined' && browser.storage && browser.storage.local) diag = SSFb.createDiag({ storage: browser.storage.local });
    } catch (e) { diag = null; }
    setupMenu();
    refresh();
    try {
      browser.permissions.onAdded.addListener(() => { refresh(); });
      browser.permissions.onRemoved.addListener(() => { refresh(); });
    } catch (e) { /* ignore */ }
  }

  function reset(tabId) {
    const g = gtabs.get(tabId);
    if (!g) return false;
    if (g.job && g.job.status === 'running') return false;
    if (g.notifyTimer) clearTimeout(g.notifyTimer);
    gtabs.delete(tabId);
    return true;
  }
  function remove(tabId) { return reset(tabId); }

  /** Sporočila iz pojavnega okna / plavajočega gumba. Vrne undefined, če sporočilo ni naše. */
  function onMessage(msg, sender) {
    const tabIdOf = () => (msg.tabId != null ? msg.tabId : (sender.tab && sender.tab.id));
    if (msg.type === 'ss-g-state') {
      const tabId = tabIdOf();
      if (tabId == null) return Promise.resolve({ enabled, streams: [] });
      return browser.tabs.get(tabId).then((tab) => summary(tabId, tab), () => summary(tabId, null));
    }
    if (msg.type === 'ss-g-start') {
      const tabId = tabIdOf();
      startJob(tabId, msg.options || {}).catch((e) => {
        const g = gstate(tabId);
        g.job = { status: 'error', error: e.message, message: e.message, done: 0, total: 0, bytes: 0, notes: [] };
        changed(tabId);
      });
      return Promise.resolve(true);
    }
    if (msg.type === 'ss-g-cancel') {
      const g = gtabs.get(tabIdOf());
      if (g && g.job && g.job.ctrl) g.job.ctrl.abort();
      return Promise.resolve(true);
    }
    if (msg.type === 'ss-g-diag') {
      if (!diag) return Promise.resolve({ available: false });
      const info = async (extra) => Object.assign({ available: true, on: diag.isOn(), count: await diag.count() }, extra || {});
      if (msg.op === 'set') return diag.setOn(!!msg.on).then(() => info());
      if (msg.op === 'clear') return diag.clear().then(() => info());
      if (msg.op === 'export') return diag.exportJson().then(async (text) => info({ text }));
      return diag.ready.then(() => info());
    }
    if (msg.type === 'ss-g-filter-clear') {
      const g = gtabs.get(tabIdOf());
      if (g) g.filter = null;
      changed(tabIdOf());
      return Promise.resolve(true);
    }
    if (msg.type === 'ss-g-reset') {
      const tabId = tabIdOf();
      const g = gtabs.get(tabId);
      if (g && g.job && g.job.status !== 'running') g.job = null;
      changed(tabId);
      return Promise.resolve(true);
    }
    return undefined;
  }

  return { init, onMessage, reset, remove, badge, summary, onHeaders, classifyOnly: SSDetect && SSDetect.classify, _state: gtabs, isEnabled: () => enabled, enable, disable };
})();
