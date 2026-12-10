'use strict';

// Orbit AI knowledge search helpers (services/ai/searchText.js): no database.
const test = require('node:test');
const assert = require('node:assert');
const { terms, expandTerms, flatAlts, rankDocs, passageList, excerpt, scrub } = require('../services/ai/searchText');

test('terms drops filler words and keeps the rest', () => {
  assert.deepEqual(terms('what is the brand colour of Moksha'), ['brand', 'colour', 'moksha']);
  assert.deepEqual(terms('the'), ['the']); // only filler: searched as typed
});

test('expandTerms adds spellings and plurals', () => {
  const [group] = expandTerms(['colours']);
  for (const w of ['colours', 'colour', 'color', 'colors']) assert.ok(group.alts.includes(w), w);
  assert.ok(flatAlts(expandTerms(['grey'])).includes('gray'));
});

test('a word matches where a word starts, not inside one', () => {
  const docs = [
    { title: 'Meeting', content: 'We started the project' },
    { title: 'Direction', content: 'The art direction is bold' },
  ];
  const ranked = rankDocs(docs, expandTerms(['art']));
  assert.deepEqual(ranked.map((d) => d.title), ['Direction']);
});

test('rare words and titles rank higher', () => {
  const docs = [
    { title: 'Misc', content: 'brand brand brand notes about many things and other things' },
    { title: 'Typography', content: 'We use Inter Tight for brand headings' },
  ];
  const ranked = rankDocs(docs, expandTerms(['typography', 'brand']));
  assert.equal(ranked[0].title, 'Typography');
});

test('passages pick the part of a long text that answers the question', () => {
  const body = `${'Intro text. '.repeat(400)}The secondary colour palette is navy and sand. ${'More text. '.repeat(400)}`;
  const text = excerpt(body, expandTerms(['palette', 'navy']), { size: 300, max: 1 });
  assert.match(text, /navy and sand/);
  assert.ok(text.length < 500);
  // short text comes back whole
  assert.equal(passageList('Short note.', expandTerms(['note']))[0].text, 'Short note.');
});

test('windows smaller than the step still cover the whole text', () => {
  const body = `${'filler '.repeat(100)}needle ${'filler '.repeat(100)}`;
  assert.match(excerpt(body, expandTerms(['needle']), { size: 80, max: 1 }), /needle/);
});

test('secrets are masked', () => {
  const out = scrub('Wifi password: abc123, token is XYZ, key AIzaSyA1234567890abcdefghijklmn');
  assert.ok(!/abc123|XYZ|AIzaSy/.test(out), out);
});
