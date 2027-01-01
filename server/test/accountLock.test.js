'use strict';

process.env.DB_SKIP_INIT = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const { workingMs } = require('../services/accountLockService');

const hours = (from, to, off) => workingMs(new Date(from), new Date(to), off) / 3600000;

test('inactivity clock counts plain hours on working days', () => {
  assert.equal(hours('2026-12-28T10:00:00+05:30', '2026-12-30T10:00:00+05:30'), 48);
  assert.equal(hours('2026-12-30T10:00:00+05:30', '2026-12-28T10:00:00+05:30'), 0);
});

test('inactivity clock skips Sunday (IST)', () => {
  // Saturday 13:00 -> Monday 13:00: 11 h Saturday + 13 h Monday.
  assert.equal(hours('2026-12-26T13:00:00+05:30', '2026-12-28T13:00:00+05:30'), 24);
  // All of it on Sunday.
  assert.equal(hours('2026-12-27T00:00:00+05:30', '2026-12-28T00:00:00+05:30'), 0);
});

test('inactivity clock skips leave and holidays', () => {
  const off = new Set(['2026-12-29']);
  assert.equal(hours('2026-12-28T10:00:00+05:30', '2026-12-30T10:00:00+05:30', off), 24);
});
