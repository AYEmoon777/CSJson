import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  generateAndroidKeystore,
  generateStrongKeystorePassword,
} from './keystoreGenerator.ts';

test('generateStrongKeystorePassword produces random shell-safe alphanumeric passwords', () => {
  const p1 = generateStrongKeystorePassword(20);
  const p2 = generateStrongKeystorePassword(20);
  assert.equal(p1.length, 20);
  assert.notEqual(p1, p2);
  assert.match(p1, /^[A-Za-z0-9]+$/);
});

test('generateAndroidKeystore produces a valid RSA-2048 PKCS#12 keystore readable by OpenSSL 3', async () => {
  const ks = await generateAndroidKeystore({
    alias: 'Test_Alias',
    password: 'MyStrongPassword123',
    validityDays: 3650,
  });
  assert.equal(ks.alias, 'test_alias');
  assert.equal(ks.filename, 'test_alias-release.p12');
  assert.match(ks.sha256Fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.equal(ks.base64.includes('\n'), false);

  const decoded = Buffer.from(ks.base64, 'base64');
  assert.equal(decoded.length, ks.bytes.length);
  assert.deepEqual(new Uint8Array(decoded), ks.bytes);

  const tmpPath = path.join(os.tmpdir(), `ks-verify-${Date.now()}.p12`);
  try {
    fs.writeFileSync(tmpPath, decoded);
    const out = execFileSync(
      'openssl',
      ['pkcs12', '-in', tmpPath, '-passin', `pass:${ks.password}`, '-info', '-noout'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    );
    assert.ok(out !== undefined);
  } finally {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  }
});
