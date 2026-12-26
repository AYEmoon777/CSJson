import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';
import {
  createCapacitorHlsLoaderClass,
  unwrapBmpDisguisedTs,
  type NativeHttpClient,
  type WebViewRelayFetchFn,
} from './hlsNativeBridge.ts';

function runLoader(
  LoaderClass: ReturnType<typeof createCapacitorHlsLoaderClass>,
  url: string,
  responseType: 'text' | 'arraybuffer' = 'text'
): Promise<{
  ok: boolean;
  data?: unknown;
  code?: number;
  errorText?: string;
}> {
  return new Promise((resolve) => {
    const loader = new LoaderClass({});
    const context = {
      url,
      responseType,
    } as unknown as LoaderContext;
    const config = { timeout: 5000 } as unknown as LoaderConfiguration;
    const callbacks: LoaderCallbacks<LoaderContext> = {
      onSuccess(response) {
        resolve({ ok: true, data: response.data, code: response.code });
      },
      onError(error) {
        resolve({ ok: false, code: error.code, errorText: error.text });
      },
      onTimeout() {
        resolve({ ok: false, code: 408, errorText: 'timeout' });
      },
    };
    loader.load(context, config, callbacks);
  });
}

describe('hlsNativeBridge WebView relay escalation', () => {
  it('escalates Cloudflare HTTP 403 to Chromium WebView relay and caches the host for subsequent segments', async () => {
    let httpCalls = 0;
    const relayCalls: Array<{ url: string; baseUrl?: string; responseType?: string }> = [];
    let relayActivatedCount = 0;

    const fakeHttp: NativeHttpClient = {
      async get() {
        httpCalls += 1;
        return {
          status: 403,
          data: '<html><title>Just a moment...</title></html>',
          headers: { 'content-type': 'text/html' },
        };
      },
    };

    const fakeTsPayload = new Uint8Array(400);
    // Fake JPEG header prefix + two valid 188-byte MPEG-TS packets starting at offset 20
    fakeTsPayload[0] = 0xff;
    fakeTsPayload[1] = 0xd8;
    fakeTsPayload[2] = 0xff;
    fakeTsPayload[20] = 0x47;
    fakeTsPayload[20 + 188] = 0x47;
    const fakeTsB64 = Buffer.from(fakeTsPayload).toString('base64');

    const fakeRelay: WebViewRelayFetchFn = async (opts) => {
      relayCalls.push({
        url: opts.url,
        baseUrl: opts.baseUrl,
        responseType: opts.responseType,
      });
      if (opts.responseType === 'arraybuffer') {
        return {
          status: 200,
          url: opts.url,
          contentType: 'image/jpeg',
          data: fakeTsB64,
        };
      }
      return {
        status: 200,
        url: opts.url,
        contentType: 'application/vnd.apple.mpegurl',
        data: '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nvideo0.jpeg\n#EXT-X-ENDLIST\n',
      };
    };

    const LoaderClass = createCapacitorHlsLoaderClass(
      {
        referer: 'https://missav.ws/en/start-686-uncensored-leak',
        origin: 'https://missav.ws',
      },
      fakeHttp,
      {
        webViewFetchOverride: fakeRelay,
        onRelayActivated: () => {
          relayActivatedCount += 1;
        },
      }
    );

    const m3u8Res = await runLoader(
      LoaderClass,
      'https://c.surrit.com/abc/360p/video.m3u8',
      'text'
    );
    assert.equal(m3u8Res.ok, true);
    assert.equal(m3u8Res.code, 200);
    assert.match(String(m3u8Res.data), /#EXTM3U/);
    assert.equal(httpCalls, 2); // initial with Referer + stripped retry before relay escalation
    assert.equal(relayCalls.length, 1);
    assert.equal(relayCalls[0].baseUrl, 'https://missav.ws/en/start-686-uncensored-leak');
    assert.equal(relayActivatedCount, 1);

    // Second request to the SAME CDN host should skip CapacitorHttp completely (fast path)
    const segRes = await runLoader(
      LoaderClass,
      'https://c.surrit.com/abc/360p/video0.jpeg',
      'arraybuffer'
    );
    assert.equal(segRes.ok, true);
    assert.equal(httpCalls, 2);
    assert.equal(relayCalls.length, 2);
    assert.ok(segRes.data instanceof ArrayBuffer);
    const bytes = new Uint8Array(segRes.data as ArrayBuffer);
    assert.equal(bytes[0], 0x47);
    assert.equal(bytes[188], 0x47);
    assert.equal(bytes.byteLength, 380);
  });

  it('unwraps fake JPEG/PNG/BMP disguised MPEG-TS segments cleanly', () => {
    const pngWrapped = new Uint8Array(420);
    pngWrapped[0] = 0x89;
    pngWrapped[1] = 0x50;
    pngWrapped[2] = 0x4e;
    pngWrapped[3] = 0x47;
    pngWrapped[32] = 0x47;
    pngWrapped[32 + 188] = 0x47;
    const unwrapped = unwrapBmpDisguisedTs(pngWrapped);
    assert.equal(unwrapped[0], 0x47);
    assert.equal(unwrapped.byteLength, 420 - 32);
  });

  it('probes ambiguous manifest URLs with a 64KB Range header and fails fast on binary video responses', async () => {
    const capturedHeaders: Array<Record<string, string> | undefined> = [];
    const LoaderClass = createCapacitorHlsLoaderClass(
      { referer: 'https://example.com/' },
      {
        get: async (opts) => {
          capturedHeaders.push(opts.headers);
          return {
            status: 206,
            url: opts.url,
            headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-65535/75497480' },
            data: 'ftypisom',
          };
        },
      }
    );
    const loader = new LoaderClass({});
    const errText = await new Promise<string>((resolve) => {
      loader.load(
        {
          url: 'https://cdn.example.com/download/?fid=abc123',
          responseType: 'text',
        } as unknown as Parameters<typeof loader.load>[0],
        {} as Parameters<typeof loader.load>[1],
        {
          onSuccess: () => resolve('UNEXPECTED_SUCCESS'),
          onError: (err) => resolve(err.text),
          onTimeout: () => resolve('TIMEOUT'),
          onAbort: () => resolve('ABORT'),
        }
      );
    });
    assert.equal(capturedHeaders[0]?.['Range'], 'bytes=0-65535');
    assert.equal(errText, 'NON_HLS_PROGRESSIVE_STREAM');
  });
});
