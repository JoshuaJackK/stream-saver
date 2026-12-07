'use strict';
// Desni klik »Stream Saver: shrani ta video« skozi celotno ozadje (SSGen) z lažnim browser.menus, lažnim odzivom vsebinskega
// skripta (ss-g-ctx-query) in lažnim FB CDN strežnikom.
// Zagon: node --test test/fbstory.ctxmenu.test.js   (potrebuje ffmpeg/ffprobe, sicer se preskoči)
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
const AUTHOR = 'Hillary Scott';
let dir;

/** o.noMenus: brez browser.menus; o.perm=false: splošno zaznavanje izklopljeno; o.reply: odziv vsebinskega skripta (objekt ali funkcija) */
function setup(o) {
  o = o || {};
  const L = {};
  const state = { badges: {}, downloads: [], blobs: [], frame: [], store: {}, menu: [], menuUpdates: [], popups: 0, queries: [], fetchLog: [] };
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
        if (msg.type === 'ss-g-ctx-query') {
          state.queries.push({ id, msg, opt });
          const r = typeof o.reply === 'function' ? o.reply() : o.reply;
          if (r instanceof Error) throw r;
          return r || null;
        }
        return null;
      }
    },
    browserAction: {
      setBadgeText: async (x) => { state.badges.text = x.text; }, setBadgeBackgroundColor: async () => {}, setTitle: async (x) => { state.badges.title = x.title; },
      openPopup: async () => { state.popups++; }
    },
    downloads: { download: async (x) => { state.downloads.push(x); return state.downloads.length; }, onChanged: ev('dl') },
    runtime: { onMessage: ev('msg') },
    permissions: { contains: async () => o.perm !== false, onAdded: ev('padd'), onRemoved: ev('prem') },
    contentScripts: { register: async () => ({ unregister: async () => {} }) },
    storage: {
      local: {
        get: async (keys) => { const r = {}; [].concat(keys).forEach((k) => { if (k in state.store) r[k] = JSON.parse(JSON.stringify(state.store[k])); }); return r; },
        set: async (v) => { Object.assign(state.store, JSON.parse(JSON.stringify(v))); }
      }
    }
  };
  if (!o.noMenus) browser.menus = { create: (m) => { state.menu.push(m); }, update: async (id, p) => { state.menuUpdates.push([id, p]); }, onClicked: ev('menuClick') };
  const ctx = {
    browser, console: { log() {} }, TextDecoder, TextEncoder, AbortController, setTimeout, clearTimeout, crypto: globalThis.crypto, DOMParser, Blob,
    fetch: async (url, init) => {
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
function chunkResp(name, o) {
  o = o || {};
  const chunk = o.chunk || [0, 1048575];
  const url = X.fbUrl(name, Object.assign({}, o, { chunk }));
  return {
    url, method: 'GET', tabId: 5, frameId: 0, statusCode: 200, type: 'media', documentUrl: PAGE, originUrl: PAGE,
    responseHeaders: [{ name: 'Content-Type', value: o.ct || 'video/mp4' }, { name: 'Content-Length', value: String(chunk[1] - chunk[0] + 1) }]
  };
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
const click = (t, extra) => t.L.menuClick(Object.assign({ menuItemId: 'ss-save-this', frameId: 0, targetElementId: 7 }, extra || {}), { id: 5 });
const ctxReply = (o) => Object.assign({ ok: true, found: true, duration: 6.02, currentTime: 2.5, paused: false, ended: false, readyState: 4, videoWidth: 320, videoHeight: 180, srcKind: 'blob', src: null, clickTime: Date.now(), author: AUTHOR, authorSrc: 'dom-article' }, o || {});
/** Zgodba 1 (6 s, par video + zvok). */
function story1(t) {
  t.L.hdr(chunkResp('s1v720', { dur: 6, chunk: [0, 1048575] }));
  t.L.hdr(chunkResp('s1v720', { dur: 6, chunk: [1048576, 2097151] }));
  t.L.hdr(chunkResp('s1a', { dur: 6, chunk: [0, 65535], tag: 'dash_ln_heaac_vbr3_audio' }));
}
function story2(t) {
  t.L.hdr(chunkResp('s2v', { dur: 9 }));
  t.L.hdr(chunkResp('s2a', { dur: 9, chunk: [0, 65535], tag: 'dash_ln_heaac_vbr3_audio' }));
}
const NAME_RE = (dur, prov) => new RegExp('^' + AUTHOR + ' \\d{4}-\\d\\d-\\d\\d \\d\\d-\\d\\d ' + dur + (prov ? ' ' + prov : '') + ' [0-9a-f]{4}\\.mp4$');

test('priprava fixture-ov', { skip }, () => { dir = X.buildFbFixtures(); });

test('meni: ustvarjen enkrat (id, naslov, konteksti), viden ko je splošno zaznavanje vklopljeno', { skip }, async () => {
  const t = setup();
  await tick(100);
  assert.equal(t.state.menu.length, 1);
  const m = t.state.menu[0];
  assert.equal(m.id, 'ss-save-this');
  assert.equal(m.title, 'Stream Saver: shrani ta video');
  for (const c of ['video', 'audio', 'page', 'frame']) assert.ok(m.contexts.includes(c), c);
  assert.ok(t.state.menuUpdates.some((u) => u[0] === 'ss-save-this' && u[1].visible === true), 'meni je viden po vklopu zaznavanja');
  assert.equal(typeof t.L.menuClick, 'function');
});

test('meni se ne ustvari, če API menus ne obstaja (npr. Chrome); ostalo deluje', { skip }, async () => {
  const t = setup({ noMenus: true });
  await tick(100);
  assert.equal(t.state.menu.length, 0);
  assert.equal(t.L.menuClick, undefined);
  story1(t);
  await tick(300);
  const s = await state(t);
  assert.equal(s.streams.length, 1);
});

test('splošno zaznavanje izklopljeno: meni skrit; klik odpre okno, vsebinskega skripta ne sprašuje', { skip }, async () => {
  const t = setup({ perm: false, reply: ctxReply() });
  await tick(100);
  assert.equal(t.state.menu[0].visible, false);
  await click(t);
  await tick(50);
  assert.equal(t.state.popups, 1);
  assert.equal(t.state.queries.length, 0);
  assert.equal(t.state.downloads.length, 0);
});

test('en tok ustreza po trajanju: prenos se začne z novim imenom (avtor, čas ogleda, trajanje, FB, uniq); poizvedba gre v pravi okvir', { skip }, async () => {
  const t = setup({ reply: () => ctxReply({ duration: 6.02 }) });
  await tick();
  story1(t); story2(t);
  await tick(500);
  await click(t, { frameId: 3 });
  const s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  assert.equal(t.state.queries.length, 1);
  assert.equal(t.state.queries[0].msg.targetElementId, 7);
  assert.equal(t.state.queries[0].opt.frameId, 3);
  assert.equal(t.state.downloads.length, 1);
  assert.match(t.state.downloads[0].filename, NAME_RE('0\\.0[56]', 'FB'));
  assert.equal(t.state.popups, 0);
  const f = await blobToFile(t.state.blobs[0], 'ctx-pair.mp4');
  const p = X.probe(f);
  assert.equal(p.streams.map((x) => x.codec_type).sort().join(','), 'audio,video', 'združen par');
  assert.ok(Math.abs(Number(p.format.duration) - 6) < 0.5);
  // poizvedba za zgodbo 2 (9 s) ne dobi zvoka zgodbe 1
  const used = t.state.fetchLog.filter((x) => x.headers.Range === 'bytes=0-4194303').map((x) => /\/(s\d[av]\d*)\.mp4/.exec(x.url)[1]).sort();
  assert.deepEqual(used, ['s1a', 's1v720']);
});

test('ime v oknu: vsak vnos ima svoje ime, opis in oznako; imena se razlikujejo', { skip }, async () => {
  const t = setup();
  await tick();
  story1(t); story2(t);
  await tick(500);
  const s = await state(t);
  assert.equal(s.streams.length, 2);
  const names = s.streams.map((x) => x.name);
  assert.notEqual(names[0], names[1]);
  for (const st of s.streams) {
    assert.match(st.name, /^\d{4}-\d\d-\d\d \d\d-\d\d \d\.\d\d FB [0-9a-f]{4}$/);
    assert.equal(st.fbInfo.kindText, 'združeno video + zvok');
    assert.equal(st.fbInfo.height, 180);
    assert.match(st.fbInfo.clock, /^\d\d:\d\d:\d\d$/);
    assert.match(st.fbInfo.uniq, /^[0-9a-f]{4}$/);
    assert.equal(st.fbInfo.author, null, 'avtor ni znan, dokler ga ne prebere vsebinski skript');
  }
});

test('dva toka enakega trajanja: prenos se NE začne, okno se odpre z zoženim seznamom; »Pokaži vse« filter odstrani', { skip }, async () => {
  const t = setup({ reply: () => ctxReply({ duration: 6, paused: true }) });
  await tick();
  t.L.hdr(chunkResp('s1v720', { dur: 6 })); t.L.hdr(chunkResp('s1a', { dur: 6 }));
  t.L.hdr(chunkResp('d1v', { dur: 6 })); t.L.hdr(chunkResp('d1a', { dur: 6 }));
  story2(t);
  await tick(500);
  assert.equal((await state(t)).streams.length, 5, 'brez filtra: 4 neločljivi vnosi + zgodba 2');
  await click(t);
  await tick(100);
  assert.equal(t.state.downloads.length, 0, 'ne ugiba');
  assert.equal(t.state.popups, 1);
  let s = await state(t);
  assert.equal(s.job, null);
  assert.equal(s.streams.length, 4, 'samo ujemajoči');
  assert.ok(s.streams.every((x) => Math.abs(x.durationSec - 6) < 0.5));
  assert.equal(s.filter.reason, 'ambiguous');
  assert.equal(s.filter.message, 'Več posnetkov ima enako trajanje. Izberi pravega.');
  assert.equal(s.filter.total, 5); assert.equal(s.filter.shown, 4);
  assert.equal(t.state.badges.text, '?', 'značka opozarja, če se okno ne bi odprlo');
  await t.L.msg({ type: 'ss-g-filter-clear', tabId: 5 }, {});
  s = await state(t);
  assert.equal(s.streams.length, 5);
  assert.equal(s.filter, null);
});

test('tiebreaker: samo en tok viden v zadnjih 10 s in video se predvaja → prenos brez vprašanja; dva sveža → ne', { skip }, async () => {
  const t = setup({ reply: () => ctxReply({ duration: 6, paused: false }) });
  await tick();
  t.L.hdr(chunkResp('s1v720', { dur: 6 })); t.L.hdr(chunkResp('s1a', { dur: 6 }));
  t.L.hdr(chunkResp('d1v', { dur: 6 })); t.L.hdr(chunkResp('d1a', { dur: 6 }));
  await tick(500);
  // vsi so sveži → dvoumno
  await click(t);
  await tick(100);
  assert.equal(t.state.downloads.length, 0);
  assert.equal(t.state.popups, 1);
  // samo dvojnik d1v je bil pravkar viden; ostali pred minuto
  for (const e of entries(t)) e.lastSeen = /d1v/.test(e.url) ? Date.now() - 500 : Date.now() - 60000;
  await click(t);
  const s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  assert.equal(t.state.downloads.length, 1);
  assert.equal(t.state.popups, 1, 'okna ni bilo treba odpreti še enkrat');
  assert.ok(t.state.fetchLog.some((x) => /\/d1v\.mp4/.test(x.url)), 'prenesen je pravi tok');
  assert.ok(!t.state.fetchLog.some((x) => x.headers.Range === 'bytes=0-4194303' && /\/s1v720\.mp4/.test(x.url)));
});

test('nobeden ne ustreza (blob src): celoten seznam in sporočilo s trajanjem; prenos se ne začne', { skip }, async () => {
  const t = setup({ reply: () => ctxReply({ duration: 20 }) });
  await tick();
  story1(t); story2(t);
  await tick(500);
  await click(t);
  await tick(100);
  assert.equal(t.state.downloads.length, 0);
  assert.equal(t.state.popups, 1);
  const s = await state(t);
  assert.equal(s.streams.length, 2, 'celoten seznam');
  assert.equal(s.filter.reason, 'none');
  assert.equal(s.filter.message, 'Za ta video nisem našel ujetega posnetka s trajanjem 20 s. Predvajaj ga nekaj sekund in poskusi znova.');
});

test('vsebinski skript ne najde videa ali se ne odzove: nič se ne prenese, okno z jasnim sporočilom', { skip }, async () => {
  for (const reply of [{ ok: true, found: false }, null, new Error('Could not establish connection')]) {
    const t = setup({ reply });
    await tick();
    story1(t);
    await tick(400);
    await click(t);
    await tick(100);
    assert.equal(t.state.downloads.length, 0);
    assert.equal(t.state.popups, 1);
    const s = await state(t);
    assert.equal(s.filter.reason, 'none');
    assert.match(s.filter.message, /Trajanja tega videa nisem mogel prebrati/);
    assert.equal(s.streams.length, 1);
  }
});

test('navaden http(s) src: neposreden prenos z normaliziranim URL (brez bytestart/byteend) in imenom', { skip }, async () => {
  const src = X.fbUrl('s1v720', { dur: 6, chunk: [0, 1048575] });
  const t = setup({ reply: () => ctxReply({ srcKind: 'http', src, duration: 6 }) });
  await tick();
  await click(t);
  const s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  assert.equal(t.state.downloads.length, 1);
  assert.match(t.state.downloads[0].filename, NAME_RE('0\\.0[56]', 'FB'));
  assert.ok(t.state.fetchLog.length >= 1);
  assert.ok(t.state.fetchLog.every((x) => /s1v720\.mp4/.test(x.url) && !/bytestart|byteend/.test(x.url)), 'brez parametrov kosa');
  assert.ok(s.job.notes.some((n) => /samo ta tok/.test(n)));
  const f = await blobToFile(t.state.blobs[0], 'ctx-direct.mp4');
  assert.equal(X.probe(f).streams.map((x) => x.codec_type).join(','), 'video');
  assert.equal(t.state.popups, 0);
});

test('blob src brez ujemanja in brez avtorja: ime brez avtorja se ne začne s presledkom; neznan avtor ni izmišljen', { skip }, async () => {
  const t = setup({ reply: () => ctxReply({ duration: 6, author: null, authorSrc: null }) });
  await tick();
  story1(t);
  await tick(400);
  await click(t);
  const s = await waitJob(t);
  assert.equal(s.job.status, 'done', s.job.error);
  assert.match(t.state.downloads[0].filename, /^\d{4}-\d\d-\d\d \d\d-\d\d 0\.0[56] FB [0-9a-f]{4}\.mp4$/);
});

test('diagnostika ctxmenu: odločitev, kandidati in vir avtorja; izvoz brez URL-jev, podpisov, piškotkov in imena avtorja', { skip }, async () => {
  const src = X.fbUrl('s2v', { dur: 9, chunk: [0, 1048575] });
  let step = 0;
  const t = setup({ reply: () => (step === 0 ? ctxReply({ duration: 6 }) : (step === 1 ? ctxReply({ duration: 20 }) : ctxReply({ srcKind: 'http', src, duration: 9 }))) });
  await tick();
  await t.L.msg({ type: 'ss-g-diag', op: 'set', on: true }, {});
  story1(t);
  await tick(500);
  await click(t);                    // 1) en tok ustreza
  await waitJob(t);
  await t.L.msg({ type: 'ss-g-reset', tabId: 5 }, {});
  step = 1; await click(t); await tick(100);   // 2) nobenega
  step = 2; await click(t);                    // 3) neposreden (zgodba 2 ni ujeta, trajanje 9 ne ustreza)
  for (let i = 0; i < 200 && t.state.downloads.length < 2; i++) await tick(25);
  await waitJob(t);
  const r = await t.L.msg({ type: 'ss-g-diag', op: 'export' }, {});
  const j = JSON.parse(r.text);
  const cm = j.entries.filter((x) => x.ev === 'ctxmenu');
  assert.equal(cm.length, 3);
  assert.equal(cm[0].decision, 'start'); assert.equal(cm[0].matches, 1); assert.equal(cm[0].groups, 1); assert.deepEqual(cm[0].candidates.map(Math.round), [6]);
  assert.equal(cm[0].srcKind, 'blob'); assert.equal(cm[0].paused, false); assert.equal(cm[0].tiebreak, false);
  assert.equal(cm[0].authorSrc, 'dom-article'); assert.equal(cm[0].authorLen, AUTHOR.length); assert.ok(cm[0].nameLen > AUTHOR.length);
  assert.equal(cm[0].duration, 6); assert.equal(cm[0].currentTime, 2.5);
  assert.equal(cm[1].decision, 'none'); assert.equal(cm[1].matches, 0);
  assert.equal(cm[2].decision, 'direct'); assert.equal(cm[2].srcKind, 'http');
  const text = r.text;
  for (const bad of [AUTHOR, 'Hillary', X.SIG, 'zzTOKEN', '6573AAAA', 'oh=', 'oe=', '_nc_', 'http://', 'https://', 'fbcdn.net/v/']) assert.ok(!text.includes(bad), 'v izvozu je ' + bad);
  assert.ok(!/cookie/i.test(text) && !/authorization/i.test(text));
});
