/*
 * Stream Saver – branje avtorja Facebookove zgodbe/objave iz strani (best effort, krhko, vse na enem mestu).
 * readAuthor(doc, videoEl) vrne {name, src} ali null; NIKOLI ne ugiba:
 *   - več različnih kandidatov v vsebniku → null
 *   - besedilo, ki ni videti kot ime (dolgo, številke, Stories/Zgodbe/Facebook …) → null
 * src: 'dom-article' (povezava z imenom v vsebniku objave/zgodbe) | 'title' (naslov strani brez obvestil in »Facebook«).
 * Velja samo za facebook.com in instagram.com; drugje vedno null.
 * Izvoz: globalThis.SSFbAuthor oz. module.exports.
 */
(function (root) {
  'use strict';

  const HOST_RE = /(^|\.)(facebook\.com|instagram\.com)$/i;
  const BAD_WORD = /(^|[^\p{L}])(stories|story|zgodbe|zgodba|zgodb|facebook|instagram|reels?|watch|videos?|messenger|notifications?|obvestila|sponsored)([^\p{L}]|$)/iu;
  const BAD_HREF = /\/(stories|photo|photos|watch|videos|reel|reels|hashtag|share|sharer|l\.php)(\/|\?|$)|[?&]story_fbid=|^https?:\/\/l\.facebook\.com/i;
  const CONTAINER_SEL = ['[role="article"]', '[data-pagelet*="Stories"]', '[data-pagelet*="stories"]', '[data-pagelet*="Story"]'];
  const HEADER_SEL = 'h2, h3, h4, strong';

  /** Ali je besedilo videti kot ime osebe/strani (ne kot številka, naslov razdelka ali stavek). */
  function looksLikeName(t) {
    if (typeof t !== 'string') return false;
    t = t.replace(/\s+/g, ' ').trim();
    if (t.length < 2 || t.length > 60) return false;
    if (!/\p{L}/u.test(t)) return false;
    if (/^\d/.test(t)) return false;
    if (/[\/\\@#<>{}]|https?:|www\./.test(t)) return false;
    if (BAD_WORD.test(t)) return false;
    if (t.split(' ').length > 6) return false;
    return true;
  }

  function hrefOk(a) {
    const h = a.getAttribute('href');
    if (!h || h === '#' || /^javascript:/i.test(h)) return false;
    return !BAD_HREF.test(h);
  }
  function textOf(a) { return (a.textContent || '').replace(/\s+/g, ' ').trim(); }

  function findContainer(videoEl) {
    if (!videoEl || !videoEl.closest) return null;
    for (const sel of CONTAINER_SEL) { const c = videoEl.closest(sel); if (c) return c; }
    return null;
  }

  function fromContainer(c) {
    const names = (anchors) => Array.from(new Set(anchors.filter(hrefOk).map(textOf).filter(looksLikeName)));
    const head = [];
    c.querySelectorAll(HEADER_SEL).forEach((h) => { h.querySelectorAll('a[href]').forEach((a) => head.push(a)); if (h.tagName === 'A') head.push(h); });
    let list = names(head);
    if (!list.length) list = names(Array.from(c.querySelectorAll('a[href]')));
    if (list.length === 1) return { result: { name: list[0], src: 'dom-article' } };
    if (list.length > 1) return { ambiguous: true };
    return {};
  }

  function fromTitle(doc) {
    let t = String((doc && doc.title) || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/^\(\s*\d+\+?\s*\)\s*/, '').replace(/^\d+\+?\s+(?=\p{L})/u, '');
    t = t.replace(/\s*[|–—-]\s*(Facebook|Instagram)\s*$/i, '').trim();
    return looksLikeName(t) ? { name: t, src: 'title' } : null;
  }

  function readAuthor(doc, videoEl) {
    try {
      if (!doc) return null;
      const host = (doc.location && doc.location.hostname) || '';
      if (!HOST_RE.test(host)) return null;
      const c = findContainer(videoEl);
      if (c) {
        const r = fromContainer(c);
        if (r.result) return r.result;
        if (r.ambiguous) return null; // več kandidatov: ne ugibaj (naslov strani bi bil nepovezan z videom)
      }
      return fromTitle(doc);
    } catch (e) { return null; }
  }

  const api = { readAuthor, looksLikeName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SSFbAuthor = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
