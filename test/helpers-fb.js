'use strict';
// Oprema za teste Facebookovih zgodb: sintetični fMP4 fixture-i (ffmpeg) in lažni FB CDN strežnik.
// Strežnik se vede kot opisano v težavi: URL z bytestart/byteend vrne SAMO ta razpon (Range se ignorira),
// URL brez teh parametrov vrne celotno datoteko (s podporo Range); potekel podpis (oe=EXPIRED) vrne 403.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const H = require('./helpers-hls.js');
const Mp4 = require('../src/lib/mp4.js');

const HOST = 'https://scontent.fbtest-1.fna.fbcdn.net';
const SIG = 'SECRETSIG123abc';      // v diagnostiki ga ne sme biti
const MOVFLAGS = 'frag_keyframe+empty_moov+default_base_moof+global_sidx';

function ff(args) { execFileSync('ffmpeg', ['-v', 'error', '-y'].concat(args), { stdio: ['ignore', 'ignore', 'inherit'] }); }
function mkVideo(file, w, h, dur) {
  ff(['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=25`, '-t', String(dur), '-c:v', 'libx264', '-preset', 'veryfast', '-g', '25', '-pix_fmt', 'yuv420p', '-an', '-movflags', MOVFLAGS, file]);
}
function mkAudio(file, dur, freq) {
  ff(['-f', 'lavfi', '-i', `sine=frequency=${freq || 440}:sample_rate=44100`, '-t', String(dur), '-c:a', 'aac', '-b:a', '64k', '-vn', '-movflags', MOVFLAGS, file]);
}

/** Vsaka »zgodba« ima ločeni video in zvočno datoteko (različni imeni = različni poti, kot pri Facebooku). */
function buildFbFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fb-'));
  mkVideo(path.join(dir, 's1v720.mp4'), 320, 180, 6);   // zgodba 1: visoka kakovost (320x180)
  mkVideo(path.join(dir, 's1v360.mp4'), 160, 90, 6);    //           nizka kakovost (160x90)
  mkAudio(path.join(dir, 's1a.mp4'), 6, 440);
  mkVideo(path.join(dir, 's2v.mp4'), 320, 180, 9);      // zgodba 2 (9 s)
  mkAudio(path.join(dir, 's2a.mp4'), 9, 523);
  mkVideo(path.join(dir, 's3v.mp4'), 320, 180, 4);      // zgodba 3 (4 s)
  mkAudio(path.join(dir, 's3a.mp4'), 4, 660);
  mkVideo(path.join(dir, 'd1v.mp4'), 320, 180, 6);      // dvojnik zgodbe 1 (enako trajanje, enaka višina) → dvoumnost
  mkAudio(path.join(dir, 'd1a.mp4'), 6, 880);
  // delček brez začetnega dela (moof+mdat…), kot ga je Joshua dobil iz Facebooka
  const all = fs.readFileSync(path.join(dir, 's1v720.mp4'));
  const first = Mp4.boxes(new Uint8Array(all)).find((b) => b.type === 'moof');
  fs.writeFileSync(path.join(dir, 'frag.mp4'), all.subarray(first.start));
  return dir;
}

function efg(tag, dur) { return Buffer.from(JSON.stringify({ vencode_tag: tag, duration_s: dur, video_id: '123456789', xpv_asset_id: 987 })).toString('base64url'); }

/** URL kot ga zahteva predvajalnik; chunk = [bytestart, byteend] doda parametra kosa; oe = vrednost poteka. */
function fbUrl(name, o) {
  o = o || {};
  let q = `_nc_cat=100&ccb=1-7&_nc_sid=5e9851&efg=${efg(o.tag || 'dash_h264-basic-gen2_720p', o.dur || 6)}&_nc_ohc=zzTOKEN&_nc_ht=scontent.fbtest-1.fna&oh=${SIG}&oe=${o.oe || '6573AAAA'}`;
  if (o.chunk) q += `&bytestart=${o.chunk[0]}&byteend=${o.chunk[1]}`;
  return `${HOST}/v/t42.1790-2/${name}.mp4?${q}`;
}

function fragmentOf(data) {
  const first = Mp4.boxes(new Uint8Array(data)).find((b) => b.type === 'moof');
  return data.subarray(first.start);
}

/**
 * Lažni strežnik. o.fragmentAfterFirst: po prvi zahtevi za datoteko vrača samo delček (podpis potekel sredi prenosa).
 * Vrne f(url, {range}) → {status, retryAfter, contentRange, buffer}; f.log = seznam zahtev.
 */
function fbServer(dir, o) {
  o = o || {};
  const log = [];
  const seen = new Map();
  const ab = (d) => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
  const f = async (url, opts) => {
    log.push({ url, range: opts && opts.range });
    const u = new URL(url);
    if (!/(^|\.)fbcdn\.net$/.test(u.hostname)) return { status: 404, retryAfter: null, buffer: null };
    if (u.searchParams.get('oe') === 'EXPIRED') return { status: 403, retryAfter: null, buffer: null };
    const name = decodeURIComponent(u.pathname.split('/').pop());
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) return { status: 404, retryAfter: null, buffer: null };
    let data = fs.readFileSync(file);
    const n = (seen.get(name) || 0) + 1; seen.set(name, n);
    if (o.fragmentAfterFirst && n > 1) data = fragmentOf(data);
    const bs = u.searchParams.get('bytestart'), be = u.searchParams.get('byteend');
    if (bs !== null || be !== null) { // samo ta razpon, Range se ne upošteva
      const part = data.subarray(Number(bs || 0), Math.min(data.length, Number(be === null ? data.length - 1 : be) + 1));
      return { status: 200, retryAfter: null, buffer: ab(part) };
    }
    if (opts && opts.range) {
      const [a, b] = opts.range.split('-').map(Number);
      const end = Math.min(b, data.length - 1);
      return { status: 206, retryAfter: null, contentRange: `bytes ${a}-${end}/${data.length}`, buffer: ab(data.subarray(a, end + 1)) };
    }
    return { status: 200, retryAfter: null, buffer: ab(data) };
  };
  f.log = log;
  return f;
}

module.exports = { HOST, SIG, buildFbFixtures, fbUrl, fbServer, efg, hasFfmpeg: H.hasFfmpeg, probe: H.probe, decodeErrors: H.decodeErrors };
