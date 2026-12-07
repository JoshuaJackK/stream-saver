'use strict';
// Čista logika desnega klika in imen: buildFileName, matchByDuration, odločitev (vključno s tiebreakerjem), čas ogleda,
// ter branje avtorja na jsdom (readAuthor). Brez ffmpeg.
// Zagon: node --test test/fbstory.names.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../src/lib/fbstory.js');
const A = require('../src/lib/fbauthor.js');

// ---------- buildFileName ----------
const WHEN = new Date(2026, 11, 7, 18, 45, 12); // lokalni čas

test('buildFileName: vzorec iz navodil (avtor, datum+ura, trajanje, ponudnik, uniq)', () => {
  assert.equal(F.buildFileName({ author: 'Hillary Scott', when: WHEN, durationSec: 23, kind: 'pair', provider: 'FB', uniq: 'a3f9' }), 'Hillary Scott 2026-12-07 18-45 0.23 FB a3f9');
});
test('buildFileName: šumniki ostanejo, nedovoljeni znaki in dolge pomišljaje odstrani', () => {
  const n = F.buildFileName({ author: 'Črt Šuštar', when: WHEN, durationSec: 5, provider: 'FB', uniq: '0001' });
  assert.ok(n.startsWith('Črt Šuštar 2026-12-07'), n);
  const bad = F.buildFileName({ author: 'A/B:C*D?"E<F>G|H\\I\u0001J', when: WHEN, durationSec: 5 });
  assert.ok(!/[\\/:*?"<>|\u0000-\u001f]/.test(bad), bad);
  assert.ok(bad.startsWith('A B C D E F G H I J '), bad);
  const dash = F.buildFileName({ author: 'Ana — Berta – Cene', when: WHEN, durationSec: 5 });
  assert.ok(!/[–—]/.test(dash) && dash.startsWith('Ana - Berta - Cene'), dash);
});
test('buildFileName: največ 120 znakov; okleščen je avtor, dodatki ostanejo', () => {
  const n = F.buildFileName({ author: 'x'.repeat(300), when: WHEN, durationSec: 23, provider: 'FB', uniq: 'a3f9' });
  assert.equal(n.length, 120);
  assert.ok(n.endsWith(' 2026-12-07 18-45 0.23 FB a3f9'), n);
  // okleščen avtor se ne konča s presledkom (brez dvojnih presledkov)
  const m = F.buildFileName({ author: 'ab '.repeat(80), when: WHEN, durationSec: 23, provider: 'FB', uniq: 'a3f9' });
  assert.ok(m.length <= 120 && !/ {2}/.test(m), m);
});
test('buildFileName: brez avtorja, brez podatkov, trajanje nad uro, ponudnik', () => {
  assert.equal(F.buildFileName({ when: WHEN, durationSec: 23, provider: 'FB', uniq: 'a3f9' }), '2026-12-07 18-45 0.23 FB a3f9');
  assert.equal(F.buildFileName({ when: WHEN, durationSec: 3725 }), '2026-12-07 18-45 1.02.05');
  assert.equal(F.buildFileName({ when: WHEN, durationSec: 59.6 }), '2026-12-07 18-45 1.00');
  assert.equal(F.buildFileName({}), 'posnetek');
  assert.equal(F.buildFileName({ author: 'Foo...  ' }), 'Foo');
  assert.equal(F.buildFileName({ author: 'Foo', durationSec: NaN }), 'Foo');
  assert.equal(F.providerOf('https://scontent.fbtest-1.fna.fbcdn.net/v/x.mp4'), 'FB');
  assert.equal(F.providerOf('https://scontent-a.cdninstagram.com/v/x.mp4'), 'IG');
  assert.equal(F.providerOf('https://example.com/v.mp4'), '');
  assert.equal(F.providerOf('https://evilfbcdn.net/v.mp4'), '', 'samo pravi poddomeni');
});
test('uniqOf: 4 znaki iz poti, ne iz podpisa; različne poti različni', () => {
  const a = F.uniqOf('https://x.fbcdn.net/v/a.mp4?oh=AAA&oe=1'), b = F.uniqOf('https://x.fbcdn.net/v/a.mp4?oh=BBB'), c = F.uniqOf('https://x.fbcdn.net/v/b.mp4?oh=AAA');
  assert.match(a, /^[0-9a-f]{4}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

// ---------- matchByDuration ----------
const G = (id, d, extra) => Object.assign({ primaryId: id, durationSec: d, lastSeen: 0 }, extra || {});

test('matchByDuration: eno, več, nobeno; meja 0,5 s je vključena, 0,51 ne', () => {
  const gs = [G(1, 6), G(2, 6.5), G(3, 6.51), G(4, 9), G(5, null)];
  assert.deepEqual(F.matchByDuration(gs, 9).map((x) => x.primaryId), [4]);
  assert.deepEqual(F.matchByDuration(gs, 6).map((x) => x.primaryId), [1, 2]);
  assert.deepEqual(F.matchByDuration(gs, 30), []);
  assert.deepEqual(F.matchByDuration(gs, 6.2, 0.1), []);
});
test('matchByDuration: neveljavno trajanje (0, NaN, Infinity, negativno, niz, null) ne da nobenega ujemanja', () => {
  const gs = [G(1, 6), G(2, 0)];
  for (const bad of [0, NaN, Infinity, -Infinity, -3, '6', null, undefined]) assert.deepEqual(F.matchByDuration(gs, bad), [], String(bad));
});
test('matchByDuration: združen par video + zvok šteje kot ena skupina', () => {
  const mk = (id, track, dur, size) => ({ id, time: 1000, lastSeen: 2000, url: 'https://x.fbcdn.net/v/' + id, meta: { valid: true, track, durationSec: dur, height: track === 'video' ? 180 : null, totalSize: size } });
  const groups = F.group([mk(1, 'video', 6, 1000), mk(2, 'audio', 6.1, 500)]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].type, 'pair');
  assert.equal(F.matchByDuration(groups, 6.2).length, 1);
});

// ---------- odločitev in tiebreaker ----------
const NOW = 1000000;
test('decide: eno ujemanje → start; nobeno → none (blob); neveljavno trajanje → none', () => {
  const gs = [G(1, 6, { lastSeen: NOW }), G(2, 9, { lastSeen: NOW })];
  const d = F.decide(gs, { duration: 9.1, srcKind: 'blob', clickTime: NOW });
  assert.equal(d.decision, 'start'); assert.equal(d.picked.primaryId, 2); assert.equal(d.tiebreak, false);
  assert.equal(F.decide(gs, { duration: 20, srcKind: 'blob', clickTime: NOW }).decision, 'none');
  assert.equal(F.decide(gs, { duration: null, srcKind: 'blob', clickTime: NOW }).decision, 'none');
  assert.equal(F.decide(gs, { duration: Infinity, srcKind: 'blob', clickTime: NOW }).decision, 'none');
});
test('decide: navaden http(s) src brez ujemanja → direct; z natanko enim ujemanjem prednost pari z zvokom', () => {
  const gs = [G(1, 6, { lastSeen: NOW })];
  assert.equal(F.decide([], { duration: 6, srcKind: 'http', src: 'https://a/b.mp4', clickTime: NOW }).decision, 'direct');
  assert.equal(F.decide(gs, { duration: 30, srcKind: 'http', src: 'https://a/b.mp4', clickTime: NOW }).decision, 'direct');
  assert.equal(F.decide(gs, { duration: 6, srcKind: 'http', src: 'https://a/b.mp4', clickTime: NOW }).decision, 'start');
  assert.equal(F.decide(gs, { duration: 30, srcKind: 'blob', src: null, clickTime: NOW }).decision, 'none');
});
test('decide: več ujemanj brez nedvoumnega tiebreakerja → ambiguous (ne ugiba)', () => {
  const old = NOW - 60000;
  // oba stara
  let d = F.decide([G(1, 6, { lastSeen: old }), G(2, 6, { lastSeen: old })], { duration: 6, paused: false, clickTime: NOW });
  assert.equal(d.decision, 'ambiguous'); assert.equal(d.matches.length, 2);
  // oba sveža
  d = F.decide([G(1, 6, { lastSeen: NOW - 1000 }), G(2, 6, { lastSeen: NOW - 2000 })], { duration: 6, paused: false, clickTime: NOW });
  assert.equal(d.decision, 'ambiguous');
  // en svež, a video je ustavljen ali stanje ni znano
  const one = [G(1, 6, { lastSeen: NOW - 1000 }), G(2, 6, { lastSeen: old })];
  assert.equal(F.decide(one, { duration: 6, paused: true, clickTime: NOW }).decision, 'ambiguous');
  assert.equal(F.decide(one, { duration: 6, clickTime: NOW }).decision, 'ambiguous');
});
test('decide: tiebreaker samo ko je nedvoumen (natanko en tok viden v zadnjih 10 s in video se predvaja)', () => {
  const gs = [G(1, 6, { lastSeen: NOW - 60000 }), G(2, 6, { lastSeen: NOW - 3000 }), G(3, 9, { lastSeen: NOW - 100 })];
  const d = F.decide(gs, { duration: 6, paused: false, clickTime: NOW });
  assert.equal(d.decision, 'start'); assert.equal(d.tiebreak, true); assert.equal(d.picked.primaryId, 2);
  // tok pred več kot 10 s ne šteje
  const late = F.decide([G(1, 6, { lastSeen: NOW - 10500 }), G(2, 6, { lastSeen: NOW - 70000 })], { duration: 6, paused: false, clickTime: NOW });
  assert.equal(late.decision, 'ambiguous');
});

test('viewTime: čas prve zaznave, če je blizu klika; sicer čas klika', () => {
  const click = 10 * 60 * 1000;
  assert.equal(F.viewTime(click - 20000, click, 15), click - 20000);       // 20 s ≤ 15 s + 60 s
  assert.equal(F.viewTime(click - 200000, click, 15), click);               // predaleč: čas klika
  assert.equal(F.viewTime(click + 5000, click, 15), click);                 // zaznano po kliku: čas klika
  assert.equal(F.viewTime(1234, NaN, 15), 1234);
});

// ---------- readAuthor (jsdom) ----------
function dom(html, url, title) {
  const { JSDOM } = require('jsdom');
  const d = new JSDOM(`<!doctype html><html><head><title>${title || ''}</title></head><body>${html}</body></html>`, { url: url || 'https://www.facebook.com/stories/1/' }).window.document;
  return d;
}
const ARTICLE = (inner) => `<div role="article"><div><h2><a href="/hillary.scott">Hillary Scott</a></h2><a href="/stories/123/x">Zgodba</a>${inner || ''}<div><video id="v"></video></div></div></div>`;

test('readAuthor: nedvoumen primer (ena povezava z imenom v glavi objave) → dom-article', () => {
  const d = dom(ARTICLE(), null, 'Zgodbe | Facebook');
  assert.deepEqual(A.readAuthor(d, d.getElementById('v')), { name: 'Hillary Scott', src: 'dom-article' });
});
test('readAuthor: več različnih imen v vsebniku → null (tudi če naslov strani vsebuje ime)', () => {
  const d = dom(`<div role="article"><h2><a href="/a.b">Ana Novak</a></h2><h3><a href="/c.d">Cene Kos</a></h3><video id="v"></video></div>`, null, 'Ana Novak | Facebook');
  assert.equal(A.readAuthor(d, d.getElementById('v')), null);
});
test('readAuthor: ista povezava večkrat je še vedno nedvoumna; povezave na /photo, /watch, /stories se ne štejejo', () => {
  const d = dom(`<div role="article"><h2><a href="/p">Ana Novak</a></h2><strong><a href="/p">Ana Novak</a></strong><a href="/photo?fbid=1">Janez Horvat</a><a href="/watch/?v=1">Mojca Zupan</a><video id="v"></video></div>`);
  assert.deepEqual(A.readAuthor(d, d.getElementById('v')), { name: 'Ana Novak', src: 'dom-article' });
});
test('readAuthor: besedilo, ki ni videti kot ime, vrne null', () => {
  for (const text of ['12 min', '2026', 'Stories', 'Zgodbe', 'Facebook', 'To je zelo dolg stavek ki ni ime osebe ampak opis objave', '@neki']) {
    const d = dom(`<div role="article"><h2><a href="/x">${text}</a></h2><video id="v"></video></div>`, null, 'Zgodbe | Facebook');
    assert.equal(A.readAuthor(d, d.getElementById('v')), null, text);
  }
});
test('readAuthor: naslov strani (brez števila obvestil in »Facebook«) kot rezerva; samo »Facebook« ali »Zgodbe« je null', () => {
  const v = (t) => { const d = dom('<video id="v"></video>', null, t); return A.readAuthor(d, d.getElementById('v')); };
  assert.deepEqual(v('(3) Hillary Scott | Facebook'), { name: 'Hillary Scott', src: 'title' });
  assert.deepEqual(v('Črt Šuštar - Facebook'), { name: 'Črt Šuštar', src: 'title' });
  assert.equal(v('Facebook'), null);
  assert.equal(v('(5) Facebook'), null);
  assert.equal(v('Zgodbe | Facebook'), null);
  assert.equal(v(''), null);
});
test('readAuthor: stran, ki ni Facebook/Instagram, ali brez dokumenta → null', () => {
  const d = dom(ARTICLE(), 'https://example.com/x', 'Hillary Scott | Facebook');
  assert.equal(A.readAuthor(d, d.getElementById('v')), null);
  assert.equal(A.readAuthor(null, null), null);
});
test('looksLikeName: osnovni primeri', () => {
  for (const ok of ['Hillary Scott', 'Črt Šuštar', 'Mo']) assert.ok(A.looksLikeName(ok), ok);
  for (const bad of ['', 'A', '123', '5 h', 'Facebook', 'Reels', 'https://x.si', 'a b c d e f g h']) assert.ok(!A.looksLikeName(bad), bad);
});
