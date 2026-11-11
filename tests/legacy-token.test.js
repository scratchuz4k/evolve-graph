// Tokens saved under git-graph's app data, read with that folder's "Local State" key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import legacy from '../desktop/legacy-token.js';

const { localStateKey, decryptV10, legacyDecryptor } = legacy;

const key = crypto.randomBytes(32);
// a stand-in for DPAPI: "protected" bytes are the key reversed
const protect = b => Buffer.from(b).reverse();
const unprotect = b => Buffer.from(b).reverse();
const localState = JSON.stringify({ os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), protect(key)]).toString('base64') } });

function encryptV10(k, text) {
  const nonce = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, nonce);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from('v10'), nonce, body, c.getAuthTag()]).toString('base64');
}

test('reads the key from Local State', () => {
  assert.deepStrictEqual(localStateKey(localState, unprotect), key);
  assert.throws(() => localStateKey(JSON.stringify({ os_crypt: { encrypted_key: Buffer.from('XXXXXabc').toString('base64') } }), unprotect));
});

test('decrypts a v10 token, refuses a wrong key or a tampered one', () => {
  const tok = encryptV10(key, 'ATATT3x-secret');
  assert.strictEqual(decryptV10(key, tok), 'ATATT3x-secret');
  assert.throws(() => decryptV10(crypto.randomBytes(32), tok));
  const bad = Buffer.from(tok, 'base64'); bad[20] ^= 1;
  assert.throws(() => decryptV10(key, bad.toString('base64')));
  assert.throws(() => decryptV10(key, Buffer.from('v11xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx').toString('base64')));
});

test('legacyDecryptor: null without a Local State, null for tokens it cannot read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-ls-'));
  const file = path.join(dir, 'Local State');
  assert.strictEqual(legacyDecryptor(file, unprotect), null);
  fs.writeFileSync(file, localState);
  const dec = legacyDecryptor(file, unprotect);
  assert.strictEqual(dec(encryptV10(key, 'ghp_token')), 'ghp_token');
  assert.strictEqual(dec(encryptV10(crypto.randomBytes(32), 'x')), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
