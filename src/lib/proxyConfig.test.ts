import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import {
  DEFAULT_PROXY_CONFIG,
  PROXY_REQUEST_HEADER,
  buildProxyRequestHeaders,
  collectDirectHostList,
  encodeProxyHeaderValue,
  isSiteProxyEnabled,
  normalizeProxyConfig,
  setActiveProxyConfig,
  shouldUseProxyForRequest,
  shouldUseProxyForSite,
  validateProxyHostPort,
} from './proxyConfig.ts';
import {
  fetchWithOptionalSocks5,
  parseProxyConfigFromHeader,
  testSocks5Connectivity,
} from './socks5Fetch.ts';

test('validateProxyHostPort validates hosts, ports, and blocks metadata endpoints', () => {
  assert.equal(validateProxyHostPort('127.0.0.1', 10808).ok, true);
  assert.equal(validateProxyHostPort('localhost', 7890).ok, true);
  assert.equal(validateProxyHostPort('192.168.1.10', 1080).ok, true);
  const ipv6Check = validateProxyHostPort('[::1]', 10808);
  assert.equal(ipv6Check.ok, true);
  if (ipv6Check.ok) {
    assert.equal(ipv6Check.host, '::1');
  }
  assert.equal(validateProxyHostPort('proxy.example.com', 1080).ok, true);

  assert.equal(validateProxyHostPort('', 10808).ok, false);
  assert.equal(validateProxyHostPort('socks5://127.0.0.1', 10808).ok, false);
  assert.equal(validateProxyHostPort('127.0.0.1', 0).ok, false);
  assert.equal(validateProxyHostPort('127.0.0.1', 70000).ok, false);
  assert.equal(validateProxyHostPort('169.254.169.254', 1080).ok, false);
  assert.equal(validateProxyHostPort('metadata.google.internal', 1080).ok, false);
});

test('per-site split routing helpers honor global switch and default-on per-site semantics', () => {
  assert.equal(isSiteProxyEnabled(undefined), true);
  assert.equal(isSiteProxyEnabled({}), true);
  assert.equal(isSiteProxyEnabled({ useProxy: true }), true);
  assert.equal(isSiteProxyEnabled({ useProxy: false }), false);

  // Global switch OFF -> never routes through proxy and emits no proxy header
  const disabled = setActiveProxyConfig({ ...DEFAULT_PROXY_CONFIG, enabled: false });
  assert.equal(shouldUseProxyForRequest(true, disabled), false);
  assert.equal(shouldUseProxyForSite({ useProxy: true }, disabled), false);
  assert.deepEqual(buildProxyRequestHeaders(true, disabled), {});

  // Global switch ON -> sites with useProxy !== false route via proxy; useProxy === false stays direct
  const enabled = setActiveProxyConfig({
    enabled: true,
    host: '127.0.0.1',
    port: 10808,
    username: 'alice',
    password: 'secret',
  });
  assert.equal(shouldUseProxyForRequest(true, enabled), true);
  assert.equal(shouldUseProxyForRequest(false, enabled), false);
  assert.equal(shouldUseProxyForSite({ useProxy: undefined }, enabled), true);
  assert.equal(shouldUseProxyForSite({ useProxy: true }, enabled), true);
  assert.equal(shouldUseProxyForSite({ useProxy: false }, enabled), false);

  const proxyHeaders = buildProxyRequestHeaders(true, enabled);
  assert.ok(proxyHeaders[PROXY_REQUEST_HEADER]);
  const parsed = parseProxyConfigFromHeader(proxyHeaders[PROXY_REQUEST_HEADER]);
  assert.deepEqual(parsed, {
    enabled: true,
    host: '127.0.0.1',
    port: 10808,
    username: 'alice',
    password: 'secret',
  });

  // Direct site emits no proxy header
  assert.deepEqual(buildProxyRequestHeaders(false, enabled), {});

  // Header encoding round-trip without credentials
  const noAuth = normalizeProxyConfig({ enabled: true, host: '127.0.0.1', port: 7890 });
  const parsedNoAuth = parseProxyConfigFromHeader(encodeProxyHeaderValue(noAuth));
  assert.deepEqual(parsedNoAuth, {
    enabled: true,
    host: '127.0.0.1',
    port: 7890,
  });

  // Reset global state cleanly
  setActiveProxyConfig(DEFAULT_PROXY_CONFIG);
});

test('collectDirectHostList extracts unique lowercase hostnames only for direct sites', () => {
  const hosts = collectDirectHostList([
    {
      sites: [
        { mainUrl: 'https://Direct-One.example/path', useProxy: false },
        { mainUrl: 'https://proxy-default.example', useProxy: undefined },
        { mainUrl: 'https://proxy-explicit.example', useProxy: true },
        { mainUrl: 'https://direct-one.example/other', useProxy: false },
      ],
    },
    {
      sites: [{ mainUrl: 'http://Direct-Two.test:8080/videos', useProxy: false }],
    },
  ]);

  assert.deepEqual(hosts, ['direct-one.example', 'direct-two.test']);
});

interface MockSocks5Server {
  port: number;
  getConnectCount: () => number;
  close: () => Promise<void>;
}

/**
 * Minimal RFC 1928 / RFC 1929 SOCKS5 server for real end-to-end tunnel testing.
 */
async function startMockSocks5Server(auth?: {
  username: string;
  password: string;
}): Promise<MockSocks5Server> {
  let connectCount = 0;
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((clientSocket) => {
    activeSockets.add(clientSocket);
    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    let stage: 'greeting' | 'auth' | 'request' | 'tunnel' = 'greeting';
    let upstream: net.Socket | null = null;
    let buf = Buffer.alloc(0);

    clientSocket.on('data', (chunk) => {
      if (stage === 'tunnel') {
        upstream?.write(chunk);
        return;
      }
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);

        const required = auth ? 0x02 : 0x00;
        if (!methods.includes(required)) {
          clientSocket.write(Buffer.from([0x05, 0xff]));
          clientSocket.end();
          return;
        }
        clientSocket.write(Buffer.from([0x05, required]));
        stage = auth ? 'auth' : 'request';
        if (buf.length === 0) return;
      }

      if (stage === 'auth') {
        if (buf.length < 2) return;
        const uLen = buf[1];
        if (buf.length < 2 + uLen + 1) return;
        const user = buf.subarray(2, 2 + uLen).toString('utf8');
        const pLen = buf[2 + uLen];
        if (buf.length < 2 + uLen + 1 + pLen) return;
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
        buf = buf.subarray(3 + uLen + pLen);

        if (!auth || user !== auth.username || pass !== auth.password) {
          clientSocket.write(Buffer.from([0x01, 0x01]));
          clientSocket.end();
          return;
        }
        clientSocket.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
        if (buf.length === 0) return;
      }

      if (stage === 'request') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host = '';
        let portOffset = 4;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          portOffset = 8;
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString('utf8');
          portOffset = 5 + len;
        } else {
          clientSocket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          clientSocket.end();
          return;
        }
        const targetPort = buf.readUInt16BE(portOffset);
        const remaining = buf.subarray(portOffset + 2);
        buf = Buffer.alloc(0);

        connectCount += 1;
        upstream = net.createConnection({ host, port: targetPort }, () => {
          stage = 'tunnel';
          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (remaining.length > 0) upstream?.write(remaining);
        });
        activeSockets.add(upstream);
        upstream.on('close', () => {
          if (upstream) activeSockets.delete(upstream);
        });
        upstream.on('data', (d) => clientSocket.write(d));
        upstream.on('end', () => clientSocket.end());
        upstream.on('error', () => clientSocket.destroy());
      }
    });

    clientSocket.on('end', () => upstream?.end());
    clientSocket.on('error', () => upstream?.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    getConnectCount: () => connectCount,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of activeSockets) {
          s.destroy();
        }
        activeSockets.clear();
        server.close(() => resolve());
      }),
  };
}

test('SOCKS5 connectivity test & HTTP tunneling work end-to-end (no-auth and user/pass)', async () => {
  // Start a local HTTP target server
  const httpServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ ok: true, path: req.url, headerCheck: req.headers['x-test'] || null }));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = (httpServer.address() as net.AddressInfo).port;

  const noAuthSocks = await startMockSocks5Server();
  const authSocks = await startMockSocks5Server({ username: 'sfuser', password: 'sfpassword' });

  try {
    // 1. Connectivity test (no auth)
    const connNoAuth = await testSocks5Connectivity(
      { enabled: true, host: '127.0.0.1', port: noAuthSocks.port },
      3000
    );
    assert.equal(connNoAuth.ok, true);
    assert.equal(typeof connNoAuth.latencyMs, 'number');

    // 2. Connectivity test (valid auth)
    const connAuthOk = await testSocks5Connectivity(
      {
        enabled: true,
        host: '127.0.0.1',
        port: authSocks.port,
        username: 'sfuser',
        password: 'sfpassword',
      },
      3000
    );
    assert.equal(connAuthOk.ok, true);

    // 3. Connectivity test (wrong password must fail)
    const connAuthBad = await testSocks5Connectivity(
      {
        enabled: true,
        host: '127.0.0.1',
        port: authSocks.port,
        username: 'sfuser',
        password: 'wrong-password',
      },
      3000
    );
    assert.equal(connAuthBad.ok, false);

    // 4. End-to-end HTTP GET tunneled through authenticated SOCKS5 server
    const resp = await fetchWithOptionalSocks5(
      `http://127.0.0.1:${httpPort}/hello?x=1`,
      { headers: { 'X-Test': 'split-route' } },
      {
        enabled: true,
        host: '127.0.0.1',
        port: authSocks.port,
        username: 'sfuser',
        password: 'sfpassword',
      }
    );
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as { ok: boolean; path: string; headerCheck: string };
    assert.deepEqual(body, { ok: true, path: '/hello?x=1', headerCheck: 'split-route' });
    assert.equal(authSocks.getConnectCount(), 1);
  } finally {
    await noAuthSocks.close();
    await authSocks.close();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
