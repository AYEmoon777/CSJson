import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import {
  PROXY_REQUEST_HEADER,
  validateProxyHostPort,
  type ProxyTestResult,
  type Socks5ProxyConfig,
} from './proxyConfig.ts';

const MAX_PROXY_REDIRECTS = 6;

const SOCKS5_REPLY_MESSAGES: Record<number, string> = {
  0x01: 'SOCKS5 代理服务器内部错误',
  0x02: 'SOCKS5 代理规则拒绝连接',
  0x03: '目标网络不可达',
  0x04: '目标主机不可达',
  0x05: '目标拒绝连接',
  0x06: 'TTL 过期',
  0x07: 'SOCKS5 不支持该命令',
  0x08: 'SOCKS5 不支持该地址类型',
};

export function parseProxyConfigFromHeader(
  rawHeader: string | string[] | undefined
): Socks5ProxyConfig | null {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 1024) return null;

  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;

    const validated = validateProxyHostPort(
      typeof parsed.host === 'string' ? parsed.host : '',
      typeof parsed.port === 'number' || typeof parsed.port === 'string' ? parsed.port : 0
    );
    if (!validated.ok) return null;

    const username =
      typeof parsed.username === 'string' ? parsed.username.trim().slice(0, 128) : '';
    const password =
      typeof parsed.password === 'string' ? parsed.password.slice(0, 128) : '';

    return {
      enabled: true,
      host: validated.host,
      port: validated.port,
      ...(username ? { username, password } : {}),
    };
  } catch {
    return null;
  }
}

export function extractProxyFromRequestHeaders(
  headers: Record<string, string | string[] | undefined>
): Socks5ProxyConfig | null {
  const lowerKey = PROXY_REQUEST_HEADER.toLowerCase();
  return parseProxyConfigFromHeader(headers[lowerKey] ?? headers[PROXY_REQUEST_HEADER]);
}

class SocketByteReader {
  private socket: net.Socket;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private ended = false;
  private error: Error | null = null;
  private waiter: (() => void) | null = null;

  private readonly onData = (chunk: Buffer) => {
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    this.notify();
  };

  private readonly onEnd = () => {
    this.ended = true;
    this.notify();
  };

  private readonly onError = (err: Error) => {
    this.error = err;
    this.notify();
  };

  private readonly onClose = () => {
    this.ended = true;
    this.notify();
  };

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private notify() {
    if (this.waiter) {
      const fn = this.waiter;
      this.waiter = null;
      fn();
    }
  }

  async readExact(count: number, timeoutMs: number): Promise<Buffer> {
    const deadline = Date.now() + timeoutMs;
    while (this.totalBytes < count) {
      if (this.error) throw this.error;
      if (this.ended) throw new Error('SOCKS5 代理连接意外关闭');
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('SOCKS5 代理握手超时');
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.waiter = null;
          reject(new Error('SOCKS5 代理握手超时'));
        }, remaining);
        this.waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }

    const merged = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.totalBytes);
    const result = merged.subarray(0, count);
    const leftover = merged.subarray(count);
    this.chunks = leftover.length > 0 ? [leftover] : [];
    this.totalBytes = leftover.length;
    return Buffer.from(result);
  }

  detach(): void {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    if (this.totalBytes > 0) {
      const leftover =
        this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.totalBytes);
      this.chunks = [];
      this.totalBytes = 0;
      this.socket.unshift(leftover);
    }
  }
}

function encodeSocks5Address(host: string): Buffer {
  const cleanHost = host.replace(/^\[|\]$/g, '');
  const ipVer = net.isIP(cleanHost);
  if (ipVer === 4) {
    const parts = cleanHost.split('.').map((p) => Number.parseInt(p, 10) & 0xff);
    return Buffer.from([0x01, ...parts]);
  }
  if (ipVer === 6) {
    const bytes = parseIpv6Bytes(cleanHost);
    if (bytes) {
      return Buffer.concat([Buffer.from([0x04]), bytes]);
    }
  }
  const hostBuf = Buffer.from(cleanHost, 'utf8');
  if (hostBuf.length === 0 || hostBuf.length > 255) {
    throw new Error('目标域名长度超出 SOCKS5 协议限制');
  }
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
}

function parseIpv6Bytes(ip: string): Buffer | null {
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i], 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
    buf.writeUInt16BE(val, i * 2);
  }
  return buf;
}

async function performSocks5GreetingAndAuth(
  socket: net.Socket,
  reader: SocketByteReader,
  proxy: Socks5ProxyConfig,
  timeoutMs: number
): Promise<'none' | 'userpass'> {
  const hasAuth = Boolean(proxy.username && proxy.username.length > 0);
  const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
  socket.write(greeting);

  const methodReply = await reader.readExact(2, timeoutMs);
  if (methodReply[0] !== 0x05) {
    throw new Error('目标端口不是有效的 SOCKS5 代理服务');
  }
  const chosenMethod = methodReply[1];
  if (chosenMethod === 0xff) {
    throw new Error('SOCKS5 代理拒绝认证方式（请检查是否需要用户名/密码）');
  }
  if (chosenMethod === 0x00) {
    return 'none';
  }
  if (chosenMethod === 0x02) {
    if (!hasAuth) {
      throw new Error('SOCKS5 代理要求用户名与密码认证');
    }
    const userBuf = Buffer.from(proxy.username || '', 'utf8');
    const passBuf = Buffer.from(proxy.password || '', 'utf8');
    if (userBuf.length > 255 || passBuf.length > 255) {
      throw new Error('SOCKS5 认证凭据超出协议长度限制');
    }
    const authPacket = Buffer.concat([
      Buffer.from([0x01, userBuf.length]),
      userBuf,
      Buffer.from([passBuf.length]),
      passBuf,
    ]);
    socket.write(authPacket);
    const authReply = await reader.readExact(2, timeoutMs);
    if (authReply[1] !== 0x00) {
      throw new Error('SOCKS5 代理用户名或密码认证失败');
    }
    return 'userpass';
  }

  throw new Error(`不支持的 SOCKS5 认证方式 (0x${chosenMethod.toString(16)})`);
}

function connectTcpWithTimeout(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`连接 SOCKS5 代理 ${host}:${port} 超时`));
      }
    }, timeoutMs);

    socket.once('connect', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(socket);
      }
    });
    socket.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`无法连接 SOCKS5 代理 ${host}:${port}：${err.message}`));
      }
    });
  });
}

export async function openSocks5Tunnel(
  proxy: Socks5ProxyConfig,
  targetHost: string,
  targetPort: number,
  timeoutMs = 10000
): Promise<net.Socket> {
  const validated = validateProxyHostPort(proxy.host, proxy.port);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const socket = await connectTcpWithTimeout(validated.host, validated.port, timeoutMs);
  const reader = new SocketByteReader(socket);
  try {
    await performSocks5GreetingAndAuth(socket, reader, proxy, timeoutMs);

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const reqBuf = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]);
    socket.write(reqBuf);

    const repHeader = await reader.readExact(4, timeoutMs);
    if (repHeader[0] !== 0x05) {
      throw new Error('SOCKS5 代理响应协议版本异常');
    }
    if (repHeader[1] !== 0x00) {
      const reason = SOCKS5_REPLY_MESSAGES[repHeader[1]] || `错误码 0x${repHeader[1].toString(16)}`;
      throw new Error(`SOCKS5 转发失败：${reason}`);
    }

    const atyp = repHeader[3];
    if (atyp === 0x01) {
      await reader.readExact(6, timeoutMs);
    } else if (atyp === 0x04) {
      await reader.readExact(18, timeoutMs);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1, timeoutMs);
      await reader.readExact(lenBuf[0] + 2, timeoutMs);
    } else {
      throw new Error('SOCKS5 绑定地址类型异常');
    }

    reader.detach();
    return socket;
  } catch (err) {
    reader.detach();
    socket.destroy();
    throw err;
  }
}

export async function testSocks5Connectivity(
  proxy: Socks5ProxyConfig,
  timeoutMs = 5000
): Promise<ProxyTestResult> {
  const validated = validateProxyHostPort(proxy.host, proxy.port);
  if (!validated.ok) {
    return { ok: false, message: validated.error };
  }
  const startedAt = Date.now();
  let socket: net.Socket | null = null;
  let reader: SocketByteReader | null = null;
  try {
    socket = await connectTcpWithTimeout(validated.host, validated.port, timeoutMs);
    reader = new SocketByteReader(socket);
    const authMethod = await performSocks5GreetingAndAuth(socket, reader, proxy, timeoutMs);
    const latencyMs = Math.max(1, Date.now() - startedAt);
    return {
      ok: true,
      latencyMs,
      authMethod,
      message: `SOCKS5 握手成功（${validated.host}:${validated.port} · ${latencyMs}ms）`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'SOCKS5 代理连通测试失败',
    };
  } finally {
    reader?.detach();
    socket?.destroy();
  }
}

function normalizeHeadersToRecord(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((val, key) => {
      out[key] = val;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

async function bodyInitToBuffer(body: BodyInit | null | undefined): Promise<Buffer | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  return Buffer.from(String(body), 'utf8');
}

function decompressBody(raw: Buffer, contentEncoding: string | undefined): Buffer {
  const enc = (contentEncoding || '').toLowerCase().trim();
  if (!enc || enc === 'identity' || raw.length === 0) return raw;
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(raw);
    if (enc.includes('br')) return zlib.brotliDecompressSync(raw);
    if (enc.includes('deflate')) {
      try {
        return zlib.inflateSync(raw);
      } catch {
        return zlib.inflateRawSync(raw);
      }
    }
  } catch {
    return raw;
  }
  return raw;
}

async function singleSocks5Request(
  urlStr: string,
  method: string,
  headers: Record<string, string>,
  bodyBuf: Buffer | null,
  proxy: Socks5ProxyConfig,
  timeoutMs: number,
  signal?: AbortSignal | null
): Promise<{
  status: number;
  statusText: string;
  headers: Headers;
  body: Buffer;
}> {
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }

  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const targetPort = parsed.port ? Number.parseInt(parsed.port, 10) : isHttps ? 443 : 80;
  const tunnelSocket = await openSocks5Tunnel(proxy, parsed.hostname, targetPort, timeoutMs);

  let transportSocket: net.Socket | tls.TLSSocket = tunnelSocket;
  if (isHttps) {
    transportSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const tlsSock = tls.connect({
        socket: tunnelSocket,
        servername: net.isIP(parsed.hostname) ? undefined : parsed.hostname,
        rejectUnauthorized: true,
      });
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          tlsSock.destroy();
          reject(new Error('通过 SOCKS5 建立 TLS 连接超时'));
        }
      }, timeoutMs);
      tlsSock.once('secureConnect', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(tlsSock);
        }
      });
      tlsSock.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          tlsSock.destroy();
          reject(err);
        }
      });
    });
  }

  const reqHeaders: Record<string, string> = {
    ...headers,
    Host: parsed.host,
    Connection: 'close',
  };
  if (bodyBuf && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
    reqHeaders['Content-Length'] = String(bodyBuf.length);
  }

  const transport = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      clearTimeout(timer);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      req?.destroy();
      transportSocket.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(new DOMException('The operation was aborted.', 'AbortError'));
    };

    const timer = setTimeout(() => {
      fail(new Error('SOCKS5 代理请求超时'));
    }, timeoutMs);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req = transport.request(
      {
        host: parsed.hostname,
        port: targetPort,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: reqHeaders,
        agent: false,
        createConnection: () => transportSocket,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          const rawBuf = chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0);
          const contentEncoding =
            typeof res.headers['content-encoding'] === 'string'
              ? res.headers['content-encoding']
              : undefined;
          const decodedBuf = method.toUpperCase() === 'HEAD' ? rawBuf : decompressBody(rawBuf, contentEncoding);

          const outHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            // Content was already decompressed, so strip stale content-encoding / content-length
            const lower = k.toLowerCase();
            if (
              contentEncoding &&
              (lower === 'content-encoding' || lower === 'content-length')
            ) {
              continue;
            }
            if (Array.isArray(v)) {
              for (const item of v) outHeaders.append(k, item);
            } else {
              outHeaders.set(k, v);
            }
          }

          resolve({
            status: res.statusCode || 200,
            statusText: res.statusMessage || '',
            headers: outHeaders,
            body: decodedBuf,
          });
        });
        res.on('error', fail);
      }
    );

    req.on('error', fail);
    if (bodyBuf && bodyBuf.length > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export interface Socks5FetchOptions {
  timeoutMs?: number;
  validateRedirectUrl?: (nextUrl: string) => void;
}

export async function fetchWithOptionalSocks5(
  url: string,
  init: RequestInit | undefined,
  proxy: Socks5ProxyConfig | null | undefined,
  options?: Socks5FetchOptions
): Promise<Response> {
  if (!proxy || !proxy.enabled) {
    return fetch(url, init);
  }

  const timeoutMs = options?.timeoutMs ?? 15000;
  const redirectMode = init?.redirect || 'follow';
  let currentUrl = url;
  let currentMethod = (init?.method || 'GET').toUpperCase();
  let currentHeaders = normalizeHeadersToRecord(init?.headers);
  let currentBody = await bodyInitToBuffer(init?.body);

  for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop += 1) {
    const res = await singleSocks5Request(
      currentUrl,
      currentMethod,
      currentHeaders,
      currentBody,
      proxy,
      timeoutMs,
      init?.signal
    );

    const isRedirect =
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308;

    const location = res.headers.get('location');
    if (isRedirect && location && redirectMode === 'follow' && hop < MAX_PROXY_REDIRECTS) {
      const prevOrigin = new URL(currentUrl).origin;
      const nextUrl = new URL(location, currentUrl).toString();
      options?.validateRedirectUrl?.(nextUrl);

      if (new URL(nextUrl).origin !== prevOrigin) {
        for (const key of Object.keys(currentHeaders)) {
          const lower = key.toLowerCase();
          if (lower === 'authorization' || lower === 'cookie') {
            delete currentHeaders[key];
          }
        }
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = null;
        for (const key of Object.keys(currentHeaders)) {
          const lower = key.toLowerCase();
          if (lower === 'content-type' || lower === 'content-length') {
            delete currentHeaders[key];
          }
        }
      }
      currentUrl = nextUrl;
      continue;
    }

    const bodyInit =
      res.status === 204 || res.status === 304 || currentMethod === 'HEAD'
        ? null
        : new Uint8Array(res.body);
    const response = new Response(bodyInit, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    Object.defineProperty(response, 'url', { value: currentUrl, configurable: true });
    return response;
  }

  throw new Error('SOCKS5 请求重定向次数过多');
}
