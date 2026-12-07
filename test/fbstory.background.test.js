'use strict';
// Facebookove zgodbe skozi celotno ozadje (SSGen) z lažnim WebExtension API-jem in lažnim FB CDN strežnikom:
// zaznava kosov (bytestart/byteend) → normalizacija → takojšnja poizvedba → vnosi (video+zvok) → prenos → ffprobe.
// Zagon: node --test test/fbstory.background.test.js   (potrebuje ffmpeg/ffprobe, sicer se preskoči)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { DOMParser } = require('@xmldom/xmldom');
const X = require('./helpers-fb.js');

const SRC = path.join(__dirname, '..', 'src');
const skip = !X.hasFfmpeg && 'ffmpeg not installed';
const PAGE = 'https://www.facebook.com/stories/100012345/UzpfSVNDOjEyMzQ1Ng==/';
let dir;

function setup(o) {
  o = o || {};
  const L = {};
  const state = { badges: {}, downloads: [], blobs: [], frame: [], store: {} };
  const server = X.fbServer(dir, o);
  const ev = (name) => ({ addListener: (fn) => { L[name] = fn; }, removeListener: (fn) => { if (L[name] === fn) delete L[name]; } });
  const browser = {
    webRequest: { onBeforeSendHeaders: { addListener() {} }, onHeadersReceived: ev('hdr') },
    tabs: {
      onRemoved: ev('rm'), onUpdated: ev('up'),
      get: async (id) => ({ id, title: 'Zgodbe | Facebook', url: PAGE }),
      sendMessage: async (id, msg, opt) => {
        state.frame.push({ id, msg, opt });
        if (msg.type === 'ss-gfetch') return server(msg.url, { range: msg.headers.Range && msg.headers.Range.replace('bytes=', '') });
        return null;
      }
    },
    browserAction: { setBadgeText: async (x) => { state.badges.text = x.text; }, setBadgeBackgroundColor: async () => {}, setTitle: async (x) => { state.badges.title = x.title; } },
    downloads: { download: async (x) => { state.downloads.push(x); return state.downloads.length; }, onChanged: ev('dl') },
    runtime: { onMessage: ev('msg') },
    permissions: { contains: async () => true, onAdded: ev('padd'), onRemoved: ev('prem') },
    contentScripts: { register: async () => ({ unregister: async () => {} }) },
    storage: {
      local: {
        get: async (keys) => { const r = {}; [].concat(keys).forEach((k) => { if (k in state.store) r[k] = JSON.parse(JSON.stringify(state.store[k])); }); return r; },
        set: async (v) => { Object.assign(state.store, JSON.parse(JSON.stringify(v))); }
      }
    }
  };
  const ctx = {
    browser, console: { log() {} }, TextDecoder, TextEncoder, AbortController, setTimeout, clearTimeout, crypto: globalThis.crypto, DOMParser, Blob,
    fetch: async (url, init) => {
      state.fetchLog = state.fetchLog || [];
      state.fetchLog.push({ url, headers: init.headers });
      const r = await server(url, { range: init.headers && init.headers.Range ? init.headers.Range.replace('bytes=', '') : undefined });
      const h = { 'Content-Type': 'video/mp4' };
      if (r.contentRange) h['Content-Range'] = r.contentRange;
      return new Response(r.buffer, { status: r.status, headers: h });
    }
  };
  ctx.globalThis = ctx;
  ctx.URL = class extends URL {};
  ctx.URL.createObjectURL = (b) => { state.blobs.push(b); return 'blob:moz-extension://x/' + state.blobs.length; };
  ctx.URL.revokeObjectURL = () => {};
  vm.createContext(ctx);
  for (const f of ['lib/mpd.js', 'lib/mp4.js', 'lib/ts.js', 'lib/engine.js', 'lib/hls.js', 'lib/hlsdl.js', 'lib/detect.js', 'lib/fbstory.js', 'lib/transcript.js']) vm.runInContext(fs.readFileSync(path.join(SRC, f), 'utf8'), ctx, { filename: f });
  ctx.SSSink = { purgeAll: async () => {}, createSink: async () => { const parts = []; return { kind: 'test', write: async (u8) => { parts.push(Buffer.from(u8)); }, close: async () => {}, abort: async () => {}, getBlob: async () => new Blob(parts), cleanup: async () => {} }; } };
  vm.runInContext(fs.readFileSync(path.join(SRC, 'background-generic.js'), 'utf8'), ctx, { filename: 'background-generic.js' });
  vm.runInContext(fs.readFileSync(path.join(SRC, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
  return { L, state, ctx, server };
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms || 40));

/** Odziv, kot ga vidi webRequest: kos datoteke (200, Content-Length kosa) z bytestart/byteend v URL. */
function chunkResp(name, o) {
  o = o || {};
  const chunk = o.chunk || [0, 1048575];
  const url = X.fbUrl(name, Object.assign({}, o, { chunk }));
  return Object.assign({
    url, method: 'GET', tabId: 5, frameId: 0, statusCode: 200, type: 'media', documentUrl: PAGE, originUrl: PAGE,
    responseHeaders: [{ name: 'Content-Type', value: o.ct || 'video/mp4' }, { name: 'Content-Length', value: String(chunk[1] - chunk[0] + 1) }]
  }, o.extra || {});
}
const state = (t) => t.L.msg({ type: 'ss-g-state', tabId: 5 }, {});
async function waitJob(t) {
  for (let i = 0; i < 600; i++) {
    const s = await state(t);
    if (s.job && s.job.status !== 'running') return s;
    await tick(25);
  }
  throw new Error('prenos se ni končal');
}
async function blobToFile(blob, name) { const f = path.join(dir, name); fs.writeFileSync(f, Buffer.from(await blob.arrayBuffer())); return f; }
function entries(t) { const g = t.ctx.SSGen._state.get(5); return g ? Array.from(g.streams.values()) : []; }
/** Prikaz sveže zgodbe: video (+ druga kakovost) in zvok, vsak z več kosi (bytestart/byteend). */
function playStory(t, n, o) {
  o = o || {};
  const dur = { 1: 6, 2: 9, 3: 4 }[n];
  t.L.hdr(chunkResp(`s${n}v${n === 1 ? '720' : ''}`, { dur, chunk: [0, 1048575] }));
  t.L.hdr(chunkResp(`s${n}v${n === 1 ? '720' : ''}`, { dur, chunk: [1048576, 2097151] }));
  if (n === 1 && !o.noLow) t.L.hdr(chunkResp('s1v360', { dur, chunk: [0, 524287], tag: 'dash_h264-basic-gen2_360p' }));
  if (!o.noAudio) { t.L.hdr(chunkResp(`s${n}a`, { dur, chunk: [0, 65535], ct: 'video/mp4', tag: 'dash_ln_heaac_vbr3_audio' })); }
}

test('priprava fixture-ov', { skip }, () => { dir = X.buildFbFixtures(); });

test('kosi z bytestart/byteend: en vnos na datoteko, e.url je vedno brez parametrov kosa, poizvedba z Range 0-65535', { skip }, async () => {
  const t = setup();
  await tick();
  playStory(t, 1, { noLow: true, noAudio: true });
  await tick(300);
  const es = entries(t);
  assert.equal(es.length, 1, 'trije kosi iste datoteke = en vnos');
  assert.ok(es[0].fb && es[0].fb.chunks === 2);
  assert.ok(!/bytestart|byteend/.test(es[0].url), es[0].url);
  assert.ok(es[0].url.includes('oh=' + X.SIG), 'podpis ostane v URL za prenos');
  assert.equal(es[0].size, es[0].meta.totalSize, 'velikost = prava velikost datoteke iz poizvedbe, ne velikost kosa');
  assert.equal(es[0].size, fs.statSync(path.join(dir, 's1v720.mp4')).size);
  assert.equal(es[0].meta.valid, true);
  assert.equal(es[0].meta.track, 'video');
  assert.equal(es[0].meta.height, 180);
  assert.ok(Math.abs(es[0].meta.durationSec - 6) < 0.3);
  const probe = t.state.fetchLog;
  assert.equal(probe.length, 1);
  assert.equal(probe[0].headers.Range, 'bytes=0-65535');
  assert.ok(!/bytestart|byteend/.test(probe[0].url));
  const s = await state(t);
  assert.equal(s.streams.length, 1);
  assert.equal(s.streams[0].quality, 'samo video 180p', 'zvok ni zaznan → jasna oznaka, ne ugibaj');
  assert.match(s.streams[0].note, /samo video/);
});

test('par: najvišja kakovost video + zvok kot en vnos; prenos je en veljaven MP4 z obema sledema', { skip }, async () => {
  const t = setup();
  await tick();
  playStory(t, 1);
  await tick(400);
  let s = await state(t);
  assert.equal(s.streams.length, 1, JSON.stringify(s.streams.map((x) => [x.quality, x.note])));
  const st = s.streams[0];
  assert.equal(st.kindLabel, 'Facebook');
  assert.equal(st.quality, 'zgodba/video 180p', 'višja kakovost (180p), ne 90p');
  assert.ok(Math.abs(st.durationSec - 6) < 0.3);
  assert.equal(st.note, null);
  assert.equal(s.fbWarning, null);
  t.state.fetchLog.length = 0;
  await t.L.msg({ type: 'ss-g-start', tabId: 5, options: { streamId: st.id, filename: 'Zgodba', mode: 'av', concurrency: 2 } }, {});
  s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  assert.equal(t.state.downloads.length, 1);
  assert.equal(t.state.downloads[0].filename, 'Zgodba.mp4');
  const f = await blobToFile(t.state.blobs[0], 'fb-pair.mp4');
  const p = X.probe(f);
  assert.equal(p.streams.map((x) => x.codec_type).sort().join(','), 'audio,video');
  assert.equal(p.streams.find((x) => x.codec_type === 'video').height, 180);
  assert.ok(Math.abs(Number(p.format.duration) - 6) < 0.5, 'trajanje ' + p.format.duration);
  assert.equal(X.decodeErrors(f), '');
  // prenos od bajta 0, brez parametrov kosa; prva zahteva Range 0-4194303
  const dl = t.state.fetchLog;
  assert.ok(dl.length >= 2);
  assert.ok(dl.every((x) => !/bytestart|byteend/.test(x.url)), 'noben prenos ne uporabi URL kosa');
  assert.ok(dl.some((x) => x.headers.Range === 'bytes=0-4194303'));
  assert.ok(!dl.some((x) => /s1v360/.test(x.url)), 'nižja kakovost se ne prenaša');
});

test('več zgodb hkrati (vnaprejšnje nalaganje): vsaka svoj vnos, trenutno predvajana prva, pari niso pomešani', { skip }, async () => {
  const t = setup();
  await tick();
  playStory(t, 1, { noLow: true });
  await tick(5);
  playStory(t, 3);
  await tick(5);
  playStory(t, 2);
  await tick(500);
  await tick(20);
  // zgodba 1 se predvaja nazadnje: nov kos njene datoteke → najnovejši lastSeen
  t.L.hdr(chunkResp('s1v720', { dur: 6, chunk: [2097152, 3145727] }));
  t.L.hdr(chunkResp('s1a', { dur: 6, chunk: [65536, 131071], ct: 'video/mp4' }));
  let s = await state(t);
  assert.equal(s.streams.length, 3, JSON.stringify(s.streams.map((x) => [x.quality, x.durationSec, x.note])));
  assert.equal(Math.round(s.streams[0].durationSec), 6, 'prva = nazadnje videna zgodba');
  assert.deepEqual(Array.from(s.streams.map((x) => Math.round(x.durationSec))).sort((a, b) => a - b), [4, 6, 9]);
  assert.ok(s.streams.every((x) => x.quality === 'zgodba/video 180p' && x.note === null), 'vsak vnos je par');
  assert.equal(s.mainId, s.streams[0].id);
  // prenesi zgodbo 3 (4 s) – ne sme dobiti zvoka zgodbe 1 ali 2
  const st3 = s.streams.find((x) => Math.round(x.durationSec) === 4);
  await t.L.msg({ type: 'ss-g-start', tabId: 5, options: { streamId: st3.id, filename: 'z3', mode: 'av' } }, {});
  s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  const f = await blobToFile(t.state.blobs[0], 'fb-s3.mp4');
  const p = X.probe(f);
  assert.equal(p.streams.length, 2);
  assert.ok(Math.abs(Number(p.format.duration) - 4) < 0.5, 'trajanje ' + p.format.duration);
  const used = t.state.fetchLog.filter((x) => x.headers.Range === 'bytes=0-4194303').map((x) => /\/(s\d[av]\d*)\.mp4/.exec(x.url)[1]).sort();
  assert.deepEqual(used, ['s3a', 's3v']);
});

test('dvoumno (dve zgodbi z enakim trajanjem in višino): ne združi, jasna oznaka', { skip }, async () => {
  const t = setup();
  await tick();
  t.L.hdr(chunkResp('s1v720', { dur: 6 })); t.L.hdr(chunkResp('s1a', { dur: 6 }));
  t.L.hdr(chunkResp('d1v', { dur: 6 })); t.L.hdr(chunkResp('d1a', { dur: 6 }));
  await tick(500);
  const s = await state(t);
  assert.equal(s.streams.length, 4, JSON.stringify(s.streams.map((x) => x.quality)));
  assert.ok(s.streams.every((x) => /^samo (video|zvok)/.test(x.quality)));
  assert.ok(s.streams.every((x) => /ni mogoče zanesljivo povezati/.test(x.note)));
});

test('zvok in video z različnima trajanjema se ne združita', { skip }, async () => {
  const t = setup();
  await tick();
  t.L.hdr(chunkResp('s1v720', { dur: 6 }));
  t.L.hdr(chunkResp('s2a', { dur: 9 }));
  await tick(400);
  const s = await state(t);
  assert.deepEqual(Array.from(s.streams.map((x) => x.quality)).sort(), ['samo video 180p', 'samo zvok']);
});

test('samo zvok iz para: način »Samo zvok« shrani M4A z eno sledjo', { skip }, async () => {
  const t = setup();
  await tick();
  playStory(t, 2, {});
  await tick(400);
  let s = await state(t);
  await t.L.msg({ type: 'ss-g-start', tabId: 5, options: { streamId: s.streams[0].id, filename: 'zvok', mode: 'audio' } }, {});
  s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  assert.equal(t.state.downloads[0].filename, 'zvok.m4a');
  const f = await blobToFile(t.state.blobs[0], 'fb-audio.m4a');
  assert.equal(X.probe(f).streams.map((x) => x.codec_type).join(','), 'audio');
});

test('potekel podpis (403 v ozadju in v okvirju): nobenega vnosa, opozorilo namesto neveljavne datoteke', { skip }, async () => {
  const t = setup();
  await tick();
  t.L.hdr(chunkResp('s1v720', { dur: 6, oe: 'EXPIRED' }));
  t.L.hdr(chunkResp('s1a', { dur: 6, oe: 'EXPIRED' }));
  await tick(500);
  const s = await state(t);
  assert.equal(s.streams.length, 0);
  assert.match(s.fbWarning, /Facebook ni dal celotnega posnetka/);
  assert.equal(t.state.downloads.length, 0);
  assert.ok(t.state.frame.some((x) => x.msg.type === 'ss-gfetch'), 'preklop na okvir strani (frameFetch) ob 403 deluje kot doslej');
  assert.ok(entries(t).every((e) => !/bytestart|byteend/.test(e.url)));
});

test('delček brez začetnega dela (moof/mdat) pri poizvedbi: ni ponujen, opozorilo', { skip }, async () => {
  const t = setup();
  await tick();
  t.L.hdr(chunkResp('frag', { dur: 6 }));
  await tick(300);
  const e = entries(t)[0];
  assert.equal(e.meta.valid, false);
  assert.equal(e.meta.reason, 'fragment-no-init');
  const s = await state(t);
  assert.equal(s.streams.length, 0);
  assert.match(s.fbWarning, /Facebook ni dal celotnega posnetka/);
  // poskus prenosa neveljavnega vnosa ne zapiše ničesar
  await t.L.msg({ type: 'ss-g-start', tabId: 5, options: { streamId: e.id, filename: 'x' } }, {});
  const s2 = await waitJob(t);
  assert.equal(s2.job.status, 'error');
  assert.equal(t.state.downloads.length, 0);
  assert.equal(t.state.blobs.length, 0);
});

test('poizvedba uspe, a prenos dobi delček (podpis potekel sredi poti): napaka, nič se ne shrani', { skip }, async () => {
  const t = setup({ fragmentAfterFirst: true });
  await tick();
  playStory(t, 1, { noLow: true });
  await tick(400);
  let s = await state(t);
  assert.equal(s.streams.length, 1);
  await t.L.msg({ type: 'ss-g-start', tabId: 5, options: { streamId: s.streams[0].id, filename: 'x', mode: 'av' } }, {});
  s = await waitJob(t);
  assert.equal(s.job.status, 'error');
  assert.match(s.job.error, /Prejet je delček brez začetnega dela, datoteka ni shranjena/);
  assert.equal(t.state.downloads.length, 0, 'nič se ne shrani na disk');
  assert.equal(t.state.blobs.length, 0);
});

test('diagnostika: privzeto izklopljena; ko je vklopljena, izvoz vsebuje korake brez podpisov, piškotkov in celih URL-jev', { skip }, async () => {
  // 1) izklopljena: nič ne beleži
  const off = setup();
  await tick();
  playStory(off, 1, { noLow: true });
  await tick(400);
  let d = await off.L.msg({ type: 'ss-g-diag', op: 'get' }, { tab: { id: 5 } });
  assert.equal(d.available, true); assert.equal(d.on, false); assert.equal(d.count, 0);

  // 2) vklopljena PRED prvim ogledom
  const t = setup();
  await tick();
  d = await t.L.msg({ type: 'ss-g-diag', op: 'set', on: true }, {});
  assert.equal(d.on, true);
  playStory(t, 1);
  await tick(500);
  const s = await state(t);
  await t.L.msg({ type: 'ss-g-start', tabId: 5, options: { streamId: s.streams[0].id, filename: 'diag', mode: 'av' } }, {});
  const s2 = await waitJob(t);
  assert.equal(s2.job.status, 'done', s2.job.error);
  const r = await t.L.msg({ type: 'ss-g-diag', op: 'export' }, {});
  assert.ok(r.text && r.count > 5);
  const j = JSON.parse(r.text);
  const evs = new Set(j.entries.map((x) => x.ev));
  for (const need of ['detect', 'probe', 'group', 'job']) assert.ok(evs.has(need), 'manjka dogodek ' + need + ': ' + [...evs]);
  const det = j.entries.find((x) => x.ev === 'detect');
  assert.equal(det.host, 'scontent.fbtest-1.fna.fbcdn.net');
  assert.equal(det.status, 200);
  assert.equal(det.bytestart, 0); assert.equal(det.byteend, 1048575);
  assert.equal(det.ct, 'video/mp4');
  assert.equal(det.tags.vencode_tag, 'dash_h264-basic-gen2_720p');
  const pr = j.entries.find((x) => x.ev === 'probe');
  assert.equal(pr.ok, true); assert.equal(pr.moov, true); assert.equal(pr.ftyp, true); assert.equal(pr.height, 180);
  const grp = j.entries.filter((x) => x.ev === 'group').pop();
  assert.equal(grp.groups[0].type, 'pair');
  assert.ok(j.entries.some((x) => x.ev === 'job' && x.step === 'merge' && x.ok === true));
  // brez podpisov, piškotkov, celih URL-jev
  const text = r.text;
  for (const bad of [X.SIG, 'zzTOKEN', '6573AAAA', 'oh=', 'oe=', '_nc_', 'http://', 'https://', 'fbcdn.net/v/', 'video_id', '123456789']) assert.ok(!text.includes(bad), 'v izvozu je ' + bad);
  assert.ok(!/cookie/i.test(text) && !/authorization/i.test(text));
  // shranjeno v storage.local (krožni medpomnilnik ≤ 300) po zakasnitvi
  await tick(600);
  assert.ok(t.state.store.fbDiagLog.length <= 300 && t.state.store.fbDiagLog.length > 0);
  assert.equal(t.state.store.fbDiagOn, true);
  // počisti
  d = await t.L.msg({ type: 'ss-g-diag', op: 'clear' }, {});
  assert.equal(d.count, 0);
});
