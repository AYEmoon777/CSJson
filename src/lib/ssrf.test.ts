import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, validatePublicUrl } from './ssrf';

test('isPrivateIp blocks loopback, RFC1918, metadata, and IPv6 local addresses', () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('172.16.4.1'), true);
  assert.equal(isPrivateIp('192.168.1.100'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('fc00::1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
});

test('isPrivateIp permits public IPv4 and IPv6 addresses', () => {
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('1.1.1.1'), false);
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
});

test('validatePublicUrl rejects non-http schemes, localhost, credentials, and private IPs', () => {
  assert.equal(validatePublicUrl('file:///etc/passwd').ok, false);
  assert.equal(validatePublicUrl('javascript:alert(1)').ok, false);
  assert.equal(validatePublicUrl('http://localhost:3000').ok, false);
  assert.equal(validatePublicUrl('http://127.0.0.1/test').ok, false);
  assert.equal(validatePublicUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validatePublicUrl('https://user:pass@example.com').ok, false);
  assert.equal(validatePublicUrl('https://internal.local').ok, false);
});

test('validatePublicUrl accepts clean public https URLs', () => {
  const res = validatePublicUrl('https://example.org/movies');
  assert.equal(res.ok, true);
  assert.equal(res.url?.hostname, 'example.org');
});
