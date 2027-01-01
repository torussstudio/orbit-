'use strict';

process.env.DB_SKIP_INIT = 'true';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { loggedPath } = require('../middleware/requestLogger');
const rules = require('../utils/accountRules');

test('request log never holds an invitation token or a query string', () => {
  assert.equal(loggedPath('/api/members/invitation/secret-token'), '/api/members/invitation/[token]');
  assert.equal(loggedPath('/API/Members/Invitation/secret-token/accept'), '/API/Members/Invitation/[token]/accept');
  assert.equal(loggedPath('/api/members/invitations/pending'), '/api/members/invitations/pending');
  assert.equal(loggedPath('/api/search?q=private'), '/api/search');
});

test('member names are one line of text', () => {
  assert.equal(rules.cleanMemberName(' Ann\r\nUnlock: http://x '), 'Ann Unlock: http://x');
  assert.equal(rules.cleanMemberName('അഞ്ജു'), 'അഞ്ജു');
  for (const bad of ['', ' \n ', null, {}, 'x'.repeat(256)]) {
    assert.throws(() => rules.cleanMemberName(bad), { status: 400 });
  }
});

test('only known roles are accepted', () => {
  rules.assertRole('member');
  rules.assertRole('manager');
  for (const bad of ['admin', undefined, ['manager']]) {
    assert.throws(() => rules.assertRole(bad), { status: 400 });
  }
});

test('new password hashes use the shared cost', async () => {
  assert.equal(bcrypt.getRounds(await rules.hashPassword('password1')), rules.PASSWORD_HASH_ROUNDS);
});
