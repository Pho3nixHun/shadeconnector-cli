'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { LanController } = require('../src/lan');

function encryptWithJavaStyle(mainToken, keyString) {
  const key = Buffer.from(keyString.substring(0, 16), 'utf8');
  const source = Buffer.from(mainToken, 'utf8');
  const blockSize = 16;
  const padded = Buffer.alloc(Math.ceil(source.length / blockSize) * blockSize);
  source.copy(padded);
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return encrypted.toString('hex').toUpperCase();
}

test('LanController.generateAccessToken matches Android AES implementation', () => {
  const accessToken = 'd4df501a-5dea-4f87-9759-f181a070836407dcfa9b-2df6-4508';
  const controller = new LanController({ accessToken });
  const mainToken = 'hub-token-123456789';

  const expected = encryptWithJavaStyle(mainToken, accessToken.substring(0, 16));
  const actual = controller.generateAccessToken(mainToken);

  assert.equal(actual, expected);
});

test('LanController persists captured tokens in getPersistentState', () => {
  const controller = new LanController({ accessToken: 'abcdefghijklmnop1234567890' });
  controller.captureMainToken('AA:BB:CC:DD:EE:FF', 'token123', 'Heartbeat');
  controller.captureMainToken('aa:bb:cc:dd:ee:11', 'token456', 'GetDeviceListAck');

  const state = controller.getPersistentState();

  assert.ok(state.mainTokens['AA:BB:CC:DD:EE:FF']);
  assert.ok(state.mainTokens['AA:BB:CC:DD:EE:11']);
  assert.equal(state.mainTokens['AA:BB:CC:DD:EE:FF'].token, 'token123');
  assert.equal(state.mainTokens['AA:BB:CC:DD:EE:11'].token, 'token456');
});
