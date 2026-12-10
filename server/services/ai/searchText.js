'use strict';

/*
 * Orbit AI: text helpers for the Knowledge search. No database in here, so
 * they can be tested on their own (server/test/aiSearch.test.js).
 *
 *   terms(query)             the words worth searching for
 *   expandTerms(words)       each word with its spelling variants / plural
 *                            ("colours" -> colour, color, colors ...)
 *   rankDocs(docs, groups)   BM25-style ranking of candidate documents:
 *                            rare words count more, a word in the title
 *                            counts more, long documents are not favoured
 *   passages(text, groups)   the best 1-3 windows of a long text for the
 *                            question, not just the first match
 *   scrub(text)              masks anything that looks like a secret
 */

// Words that never help a search ("what is the brand colour of moksha").
const STOP = new Set(`a an the of for in on at to is are was be by and or with about from what whats which who how
do does did we our us me my i you your it its this that these those any some give show tell find search look list
please pls can could should would there here all project projects knowledge base board note notes file files doc docs
details detail info information about enthaa entha enthanu evide aanu und undo ille illa onnu ennu`.split(/\s+/));

const text = (value, max = 120) => String(value ?? '').trim().slice(0, max);

function terms(query) {
  const words = String(query || '').toLowerCase().split(/[^\p{L}\p{N}#@._-]+/u)
    .map((w) => w.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((w) => w.length >= 2 && !STOP.has(w));
  const unique = [...new Set(words)].slice(0, 8);
  if (unique.length) return unique;
  const whole = text(query, 80).toLowerCase();
  return whole.length >= 2 ? [whole] : [];
}

/* ---------- Spelling variants ---------- */

// British / American spellings and the usual "ise / ize" pairs.
const VARIANTS = [
  ['colour', 'color'], ['grey', 'gray'], ['centre', 'center'], ['favourite', 'favorite'],
  ['behaviour', 'behavior'], ['organisation', 'organization'], ['optimise', 'optimize'],
  ['catalogue', 'catalog'], ['licence', 'license'], ['analyse', 'analyze'], ['customise', 'customize'],
  ['typeface', 'font'], ['e-mail', 'email'],
];
const VARIANT_OF = new Map();
for (const [a, b] of VARIANTS) {
  VARIANT_OF.set(a, [b]);
  VARIANT_OF.set(b, [a]);
}

function stems(word) {
  const out = new Set();
  if (word.length >= 5 && word.endsWith('ies')) out.add(`${word.slice(0, -3)}y`);
  if (word.length >= 5 && word.endsWith('es')) out.add(word.slice(0, -2));
  if (word.length >= 4 && word.endsWith('s') && !word.endsWith('ss')) out.add(word.slice(0, -1));
  if (word.length >= 4 && !word.endsWith('s')) out.add(`${word}s`);
  return [...out];
}

/*
 * [{ word, alts: [word, ...variants] }]. Matching any alternative counts as
 * the word being present, so "colours" finds "color".
 */
function expandTerms(words) {
  return words.map((word) => {
    const alts = new Set([word]);
    const base = [word, ...stems(word)];
    for (const b of base) {
      alts.add(b);
      for (const v of VARIANT_OF.get(b) || []) {
        alts.add(v);
        stems(v).forEach((s) => alts.add(s));
      }
    }
    return { word, alts: [...alts].filter((a) => a.length >= 2).slice(0, 8) };
  });
}

// Every alternative of every word, once (for the SQL candidate search).
const flatAlts = (groups) => [...new Set(groups.flatMap((g) => g.alts))];

/* ---------- Secrets ---------- */

// Never pass anything that looks like a secret to the model.
function scrub(value) {
  return String(value || '')
    // \b so "compass:" / "bypass -" are not caught; "design token: x" is a design term, not a secret.
    .replace(/\b(?<!design\s)(password|passwd|pwd|pass|api[_ -]?key|secret|token|otp|pin)(\s*[:=]\s*|\s+-\s+|\s+is\s+)\S+/gi, '$1$2[hidden]')
    .replace(/\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{8,}\b/g, '[hidden]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[hidden]');
}

/* ---------- Matching ---------- */

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const reCache = new Map();

// A word counts where it STARTS a word: "art" matches "artwork", not "start".
function startOfWord(alt) {
  let re = reCache.get(alt);
  if (!re) {
    re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(alt)}`, 'giu');
    if (reCache.size > 500) reCache.clear();
    reCache.set(alt, re);
  }
  re.lastIndex = 0;
  return re;
}

// How many times any alternative of the group starts a word in `body`.
function countGroup(body, group) {
  let n = 0;
  for (const alt of group.alts) {
    const re = startOfWord(alt);
    while (re.exec(body)) {
      n += 1;
      if (n >= 50) return n;
    }
  }
  return n;
}

/*
 * docs: [{ title, content, ...anything }]. Returns the same objects with a
 * `score` (0 = no word found), best first. BM25 with a title boost.
 */
function rankDocs(docs, groups, { titleBoost = 3 } = {}) {
  if (!docs.length || !groups.length) return [];
  const K1 = 1.2;
  const B = 0.75;
  const stats = docs.map((d) => {
    const body = scrub(d.content || '').toLowerCase();
    const title = String(d.title || '').toLowerCase();
    return {
      d,
      len: Math.max(1, Math.ceil(body.length / 6)),
      body: groups.map((g) => countGroup(body, g)),
      title: groups.map((g) => countGroup(title, g)),
    };
  });
  const avg = stats.reduce((s, x) => s + x.len, 0) / stats.length;
  const N = docs.length;
  const idf = groups.map((_, i) => {
    const df = stats.filter((x) => x.body[i] > 0 || x.title[i] > 0).length;
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  });
  return stats
    .map((x) => {
      let score = 0;
      groups.forEach((_, i) => {
        const tf = x.body[i];
        if (tf > 0) score += idf[i] * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * x.len) / avg)));
        if (x.title[i] > 0) score += idf[i] * titleBoost;
      });
      return { ...x.d, score };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score);
}

/* ---------- Passages ---------- */

// Moves a cut point back (or forward) to a nearby sentence / word edge.
function snap(body, at, dir) {
  const limit = 80;
  if (dir < 0) {
    for (let i = at; i > Math.max(0, at - limit); i -= 1) {
      if (body[i] === '\n' || (body[i] === ' ' && /[.!?:]/.test(body[i - 1] || ''))) return i + 1;
    }
    for (let i = at; i > Math.max(0, at - limit); i -= 1) if (body[i] === ' ') return i + 1;
    return at;
  }
  for (let i = at; i < Math.min(body.length, at + limit); i += 1) {
    if (body[i] === '\n' || (body[i] === ' ' && /[.!?]/.test(body[i - 1] || ''))) return i;
  }
  for (let i = at; i < Math.min(body.length, at + limit); i += 1) if (body[i] === ' ') return i;
  return at;
}

/*
 * The windows of `content` that best answer the words, in reading order.
 * Windows are scored like documents: a rare word counts more, several
 * different words in one window beat one word repeated.
 */
function passageList(content, groups, { size = 700, max = 2 } = {}) {
  const body = scrub(content);
  if (!body) return [];
  if (body.length <= size) return [{ start: 0, end: body.length, text: body }];
  const head = () => [{ start: 0, end: size, text: body.slice(0, size) }];
  if (!groups.length) return head();

  const lower = body.toLowerCase();
  const step = Math.max(40, Math.floor(size * 0.6));
  const wins = [];
  for (let start = 0; start < body.length; start += step) {
    const end = Math.min(body.length, start + size);
    const slice = lower.slice(start, end);
    wins.push({ start, end, counts: groups.map((g) => countGroup(slice, g)) });
    if (end >= body.length) break;
  }
  const N = wins.length;
  const idf = groups.map((_, i) => {
    const df = wins.filter((w) => w.counts[i] > 0).length;
    return df ? Math.log(1 + N / df) : 0;
  });
  for (const w of wins) {
    w.score = w.counts.reduce((s, c, i) => (c > 0 ? s + idf[i] * (1 + 0.25 * (Math.min(c, 4) - 1)) : s), 0);
  }
  const picked = [];
  for (const w of [...wins].sort((a, b) => b.score - a.score || a.start - b.start)) {
    if (w.score <= 0 || picked.length >= max) break;
    if (picked.some((p) => Math.abs(p.start - w.start) < size * 0.8)) continue;
    picked.push(w);
  }
  if (!picked.length) return head();
  return picked
    .sort((a, b) => a.start - b.start)
    .map((w) => {
      const start = w.start === 0 ? 0 : snap(body, w.start, -1);
      const end = w.end >= body.length ? body.length : snap(body, w.end, 1);
      return { start, end, text: body.slice(start, end).trim() };
    });
}

// The same, as one string with "…" where the text continues.
function excerpt(content, groups, opts = {}) {
  const body = scrub(content);
  const list = passageList(content, groups, opts);
  return list
    .map((p) => `${p.start > 0 ? '… ' : ''}${p.text}${p.end < body.length ? ' …' : ''}`)
    .join('\n');
}

module.exports = { STOP, terms, expandTerms, flatAlts, scrub, rankDocs, passageList, excerpt, countGroup };
