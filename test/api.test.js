const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { ConnectorClient } = require('../src/api');

test('encryptPassword produces bcrypt hash compatible with app logic', () => {
  const password = 'MyP@ssw0rd!';
  const seed = ConnectorClient.passwordSeed(password);
  const hashed = ConnectorClient.encryptPassword(password);

  assert.equal(typeof hashed, 'string');
  assert.match(hashed, /^\$2[aby]\$\d{2}\$/);
  assert.ok(bcrypt.compareSync(seed, hashed));
});

test('md5 helpers follow expected formatting', () => {
  const password = 'Connector123';
  const md5 = ConnectorClient.md5(password);
  const low16 = ConnectorClient.md5Low16(password);

  assert.equal(md5.length, 32);
  assert.equal(md5, md5.toUpperCase());
  assert.equal(low16.length, 16);
  assert.equal(low16, low16.toLowerCase());
});
