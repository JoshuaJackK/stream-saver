'use strict';
// Čista logika za Facebookove zgodbe: normalizacija URL, ključ, pregled začetka datoteke, zavrnitev delčka,
// združevanje video + zvok, diagnostični dnevnik brez podpisov.
// Zagon: node --test test/fbstory.unit.test.js   (preizkusi z ffmpeg se brez njega preskočijo)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const D = require('../src/lib/detect.js');
const Mp4 = require('../src/lib/mp4.js');
const F = require('../src/lib/fbstory.js');
const X = require('./helpers-fb.js');

const skip = !X.hasFfmpeg && 'ffmpeg not installed';
let dir;
const u8 = (name) => new Uint8Array(fs.readFileSync(path.join(dir, name)));

test('priprava fixture-ov', { skip }, () => { dir = X.buildFbFixtures(); });

// ---------- URL in ključ ----------
test('normalizeFbUrl: odstrani samo bytestart/byteend, ostalo (tudi podpis) ostane nespremenjeno', () => {
  const raw = X.fbUrl('abc', { chunk: [704, 99999] });
  const n = D.normalizeFbUrl(raw);
  assert.deepEqual(n.chunk, { bytestart: '704', byteend: '99999' });
  assert.ok(!/bytestart|byteend/.test(n.url));
  assert.equal(n.url, X.fbUrl('abc'), 'enak URL, kot da kosa ni bilo');
  assert.ok(n.url.includes('oh=' + X.SIG) && n.url.includes('_nc_ohc=zzTOKEN'));
  // brez parametrov kosa: nespremenjen
  assert.equal(D.normalizeFbUrl(X.fbUrl('abc')).chunk, null);
  // parametra na začetku/sredi poizvedbe
  assert.equal(D.normalizeFbUrl('https://video.xx.fbcdn.net/v/a.mp4?bytestart=0&byteend=9&oh=1&oe=2').url, 'https://video.xx.fbcdn.net/v/a.mp4?oh=1&oe=2');
  assert.equal(D.normalizeFbUrl('https://video.xx.fbcdn.net/v/a.mp4?oh=1&bytestart=0&byteend=9').url, 'https://video.xx.fbcdn.net/v/a.mp4?oh=1');
  assert.equal(D.normalizeFbUrl('https://video.xx.fbcdn.net/v/a.mp4?bytestart=0&byteend=9').url, 'https://video.xx.fbcdn.net/v/a.mp4');
  // instagram
  assert.ok(!/bytestart/.test(D.normalizeFbUrl('https://scontent.cdninstagram.com/v/a.mp4?bytestart=5&byteend=9&oh=1').url));
  // drug gostitelj: ne dotakne se
  const other = 'https://cdn.example.org/a.mp4?bytestart=0&byteend=9';
  assert.equal(D.normalizeFbUrl(other).url, other);
  assert.equal(D.normalizeFbUrl(other).chunk, null);
});

test('classify: FB kosi iste datoteke imajo isti ključ, URL je vedno brez kosa, velikost kosa ni velikost datoteke', () => {
  const mk = (chunk, extra) => D.classify(Object.assign({ url: X.fbUrl('s1v720', { chunk }), status: 200, contentType: 'video/mp4', contentLength: '1048576' }, extra));
  const a = mk([0, 1048575]), b = mk([1048576, 2097151]), c = mk([2097152, 3145727]);
  assert.ok(a && b && c);
  assert.equal(a.key, b.key); assert.equal(b.key, c.key);
  assert.ok(a.fb);
  [a, b, c].forEach((r) => { assert.ok(!/bytestart|byteend/.test(r.url), r.url); assert.equal(r.size, null, 'velikost kosa se ne šteje'); });
  assert.deepEqual(b.chunk, { bytestart: '1048576', byteend: '2097151' });
  // pri 206 z Content-Range je skupna velikost znana
  const d = mk([0, 99], { status: 206, contentLength: '100', contentRange: 'bytes 0-99/4242424' });
  assert.equal(d.size, 4242424);
  // majhni kosi (pod 512 kB) se ne zavržejo (zvok zgodbe je majhen); ključ ostane
  const small = D.classify({ url: X.fbUrl('s1a', { chunk: [0, 50000] }), status: 200, contentType: 'audio/mp4', contentLength: '50001' });
  assert.ok(small && small.fb && small.audioOnly);
  // brez FB gostitelja: nespremenjeno vedenje (ključ vsebuje poizvedbo za datoteke brez končnice, majhne datoteke se zavržejo)
  assert.equal(D.classify({ url: 'https://cdn.example.org/thumb.mp4', status: 200, contentType: 'video/mp4', contentLength: '1200' }), null);
});

// ---------- pregled začetka datoteke ----------
test('inspectHead: veljaven fMP4 (ftyp+moov+sidx) – vrsta sledi, trajanje, višina', { skip }, () => {
  const v = F.inspectHead(u8('s1v720.mp4').subarray(0, F.HEAD_BYTES));
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.hasFtyp, true); assert.equal(v.hasMoov, true);
  assert.equal(v.trackKind, 'video');
  assert.equal(v.height, 180);
  assert.ok(Math.abs(v.durationSec - 6) < 0.2, 'trajanje ' + v.durationSec);
  const lo = F.inspectHead(u8('s1v360.mp4').subarray(0, F.HEAD_BYTES));
  assert.equal(lo.height, 90);
  const a = F.inspectHead(u8('s1a.mp4').subarray(0, F.HEAD_BYTES));
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.trackKind, 'audio');
  assert.ok(Math.abs(a.durationSec - 6) < 0.3, 'trajanje zvoka ' + a.durationSec);
});

test('inspectHead: moov večji od prebranega dela → need-more z velikostjo', { skip }, () => {
  const all = u8('s1v720.mp4');
  const moov = Mp4.boxes(all).find((b) => b.type === 'moov');
  const r = F.inspectHead(all.subarray(0, moov.start + 20));
  assert.equal(r.reason, 'need-more');
  assert.ok(r.needBytes >= moov.end);
});

test('inspectHead: delček brez začetnega dela (moof) in neveljavni podatki niso veljavni', { skip }, () => {
  const r = F.inspectHead(u8('frag.mp4').subarray(0, F.HEAD_BYTES));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'fragment-no-init');
  assert.equal(r.first, 'moof');
  assert.equal(F.inspectHead(new TextEncoder().encode('<!DOCTYPE html><html>napaka</html>')).ok, false);
  assert.equal(F.inspectHead(new Uint8Array(4)).ok, false);
});

test('isCompleteMp4: cela datoteka je veljavna, delček je zavrnjen', { skip }, () => {
  const ok = F.isCompleteMp4(u8('s1v720.mp4'));
  assert.equal(ok.ok, true); assert.equal(ok.fragmented, true);
  const bad = F.isCompleteMp4(u8('frag.mp4'));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'fragment');
  assert.match(bad.message, /delček brez začetnega dela/);
  const cut = F.isCompleteMp4(u8('s1v720.mp4').subarray(0, 4000)); // okrnjena datoteka
  assert.equal(cut.ok, false);
});

test('prava Joshuova datoteka (SS_FB_FRAGMENT): začne z moof, brez ftyp/moov → zavrnjena kot delček', (t) => {
  const f = process.env.SS_FB_FRAGMENT || 'C:\\Users\\joshua\\Downloads\\Facebook.mp4';
  if (!fs.existsSync(f)) { t.skip('datoteke ni (' + f + ') – nastavi SS_FB_FRAGMENT'); return; }
  const b = new Uint8Array(fs.readFileSync(f));
  const top = Mp4.boxes(b);
  assert.equal(top[0].type, 'moof', 'pričakovan začetek z moof');
  assert.ok(!top.some((x) => x.type === 'ftyp' || x.type === 'moov'));
  const head = F.inspectHead(b.subarray(0, F.HEAD_BYTES));
  assert.equal(head.ok, false);
  assert.equal(head.reason, 'fragment-no-init');
  const full = F.isCompleteMp4(b);
  assert.equal(full.ok, false);
  assert.match(full.message, /delček brez začetnega dela/);
  // takšen tok se zato ne ponudi (group ga ne vidi) – glej fbstory.background.test.js
});

// ---------- združitev video + zvok ----------
test('mergeAv: video + zvok → en klasičen MP4 s 2 sledema, brez napak pri dekodiranju', { skip }, () => {
  const out = F.mergeAv(u8('s1v720.mp4'), u8('s1a.mp4'), { durationSec: 6 });
  assert.equal(Mp4.isFragmented(out), false);
  const f = path.join(dir, 'merged-unit.mp4');
  fs.writeFileSync(f, out);
  const p = X.probe(f);
  assert.equal(p.streams.map((s) => s.codec_type).sort().join(','), 'audio,video');
  assert.equal(p.streams.find((s) => s.codec_type === 'video').height, 180);
  assert.ok(Math.abs(Number(p.format.duration) - 6) < 0.5, 'trajanje ' + p.format.duration);
  assert.equal(X.decodeErrors(f), '');
});

// ---------- združevanje v vnose ----------
const ent = (id, track, dur, h, t, size, seen) => ({ id, time: t, lastSeen: seen || t, url: 'u' + id, meta: { valid: true, track, durationSec: dur, height: h, totalSize: size } });

test('group: najvišja kakovost videa + zvok iste zgodbe v en vnos, nižje kakovosti se skrijejo', () => {
  const g = F.group([ent(1, 'video', 6.0, 360, 1000, 500), ent(2, 'video', 6.0, 720, 1100, 900), ent(3, 'audio', 6.02, 0, 1200, 100)]);
  assert.equal(g.length, 1);
  assert.equal(g[0].type, 'pair');
  assert.equal(g[0].video.id, 2); assert.equal(g[0].audio.id, 3);
  assert.equal(g[0].height, 720);
});

test('group: različno trajanje ali prevelik razmik zaznave → ne združi', () => {
  let g = F.group([ent(1, 'video', 6.0, 720, 1000, 900), ent(2, 'audio', 6.8, 0, 1100, 100)]);
  assert.deepEqual(g.map((x) => x.type).sort(), ['audio', 'video']);
  g = F.group([ent(1, 'video', 6.0, 720, 1000, 900), ent(2, 'audio', 6.0, 0, 1000 + F.PAIR_WINDOW_MS + 1, 100)]);
  assert.deepEqual(g.map((x) => x.type).sort(), ['audio', 'video']);
  // trajanje neznano → ne ugibaj
  g = F.group([ent(1, 'video', null, 720, 1000, 900), ent(2, 'audio', null, 0, 1000, 100)]);
  assert.deepEqual(g.map((x) => x.type).sort(), ['audio', 'video']);
});

test('group: več zgodb hkrati (vnaprejšnje nalaganje) – vsaka svoj vnos, nazadnje videna prva', () => {
  const g = F.group([
    ent(1, 'video', 6, 720, 1000, 900, 5000), ent(2, 'audio', 6, 0, 1001, 100, 5000),
    ent(3, 'video', 9, 720, 1002, 900, 9000), ent(4, 'audio', 9, 0, 1003, 100, 9000),
    ent(5, 'video', 4, 720, 1004, 900, 7000), ent(6, 'audio', 4, 0, 1005, 100, 7000)
  ]);
  assert.equal(g.length, 3);
  assert.ok(g.every((x) => x.type === 'pair'));
  assert.deepEqual(g.map((x) => x.video.id), [3, 5, 1], 'vrstni red po zadnji zaznavi');
  assert.equal(g[0].audio.id, 4); assert.equal(g[1].audio.id, 6); assert.equal(g[2].audio.id, 2);
});

test('group: dvoumnost (dva videa enake višine in trajanja) → vnosi ostanejo ločeni, označeni', () => {
  const g = F.group([ent(1, 'video', 6, 720, 1000, 900), ent(2, 'audio', 6, 0, 1000, 100), ent(3, 'video', 6, 720, 1001, 905), ent(4, 'audio', 6, 0, 1001, 101)]);
  assert.equal(g.length, 4);
  assert.ok(g.every((x) => x.ambiguous && (x.type === 'video' || x.type === 'audio')));
});

test('group: samo video / samo zvok / video+zvok v eni datoteki / neveljavni vnosi', () => {
  assert.equal(F.group([ent(1, 'video', 6, 720, 1, 9)])[0].type, 'video');
  assert.equal(F.group([ent(1, 'audio', 6, 0, 1, 9)])[0].type, 'audio');
  assert.equal(F.group([ent(1, 'av', 6, 720, 1, 9)])[0].type, 'av');
  const bad = ent(1, 'video', 6, 720, 1, 9); bad.meta.valid = false;
  assert.equal(F.group([bad]).length, 0);
});

// ---------- diagnostika ----------
function memStorage() {
  const m = {};
  return { m, get: async (keys) => { const o = {}; [].concat(keys).forEach((k) => { if (k in m) o[k] = JSON.parse(JSON.stringify(m[k])); }); return o; }, set: async (o) => { Object.assign(m, JSON.parse(JSON.stringify(o))); } };
}

test('describeUrl: samo gostitelj, zgoščena pot, imena parametrov, bytestart/byteend in oznake efg – brez podpisov', () => {
  const url = X.fbUrl('s1v720', { chunk: [704, 4194303], tag: 'dash_h264-basic-gen2_720p' });
  const d = F.describeUrl(url);
  assert.equal(d.host, 'scontent.fbtest-1.fna.fbcdn.net');
  assert.equal(d.bytestart, 704); assert.equal(d.byteend, 4194303);
  assert.equal(d.tags.vencode_tag, 'dash_h264-basic-gen2_720p');
  assert.ok(d.params.includes('oh') && d.params.includes('oe') && d.params.includes('efg'));
  const text = JSON.stringify(d);
  for (const bad of [X.SIG, 'zzTOKEN', '6573AAAA', 'oh=', 'oe=', '_nc_', 'https://', 's1v720', 'video_id', '123456789']) assert.ok(!text.includes(bad), 'v opisu je ' + bad + ': ' + text);
});

test('dnevnik: privzeto izklopljen; vklop; krožni medpomnilnik 300; izvoz brez podpisov, piškotkov in URL-jev', async () => {
  const st = memStorage();
  const d = F.createDiag({ storage: st });
  await d.ready;
  assert.equal(d.isOn(), false);
  d.log('detect', { x: 1 });
  assert.equal(await d.count(), 0, 'izklopljen dnevnik ne beleži');
  await d.setOn(true);
  for (let i = 0; i < 450; i++) d.log('detect', { i });
  assert.equal(await d.count(), 300);
  const first = JSON.parse(await d.exportJson());
  assert.equal(first.entries.length, 300);
  assert.equal(first.entries[0].i, 150, 'najstarejši vnosi so izrinjeni');
  // poskus zapisa občutljivih podatkov: vse se zamegli
  d.log('probe', {
    url: X.fbUrl('s1v720'), note: 'Cookie: sid=abc; Authorization: Bearer xyz', q: 'x?oh=' + X.SIG + '&oe=1&_nc_ohc=zz', err: 'GET ' + X.fbUrl('s1v720') + ' ni uspel',
    describe: F.describeUrl(X.fbUrl('s1v720', { chunk: [1, 2] }))
  });
  const text = await d.exportJson();
  for (const bad of [X.SIG, 'zzTOKEN', '6573AAAA', 'oh=', 'oe=', '_nc_', 'https://', 'http://', 'fbcdn.net/v/', 'sid=abc', 'Bearer xyz']) assert.ok(!text.includes(bad), 'v izvozu je ' + bad);
  assert.ok(!/cookie/i.test(text) && !/authorization/i.test(text));
  JSON.parse(text); // veljaven JSON
  // izklop počisti dnevnik
  await d.setOn(false);
  assert.equal(await d.count(), 0);
  assert.equal(st.m.fbDiagOn, false);
});

test('dnevnik: stanje stikala se prebere iz shrambe ob zagonu', async () => {
  const st = memStorage();
  st.m.fbDiagOn = true; st.m.fbDiagLog = [{ t: 'x', ev: 'stari' }];
  const d = F.createDiag({ storage: st });
  await d.ready;
  assert.equal(d.isOn(), true);
  assert.equal(await d.count(), 1);
});
