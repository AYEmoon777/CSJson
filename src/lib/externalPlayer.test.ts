import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearDefaultExternalPlayer,
  loadDefaultExternalPlayer,
  mergeDiscoveredExternalPlayers,
  saveDefaultExternalPlayer,
  SYSTEM_PLAYER_CHOOSER_PKG,
} from './externalPlayer';
import { launchExternalPlayer, listAvailableExternalPlayers } from './nativeBrowser';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
  };
}

test('default external player preference persists and clears cleanly', () => {
  const storage = createMemoryStorage();
  assert.equal(loadDefaultExternalPlayer(storage), null);

  const saved = saveDefaultExternalPlayer(
    { packageName: 'org.videolan.vlc', label: 'VLC' },
    storage
  );
  assert.equal(saved.packageName, 'org.videolan.vlc');
  assert.equal(saved.label, 'VLC');

  const loaded = loadDefaultExternalPlayer(storage);
  assert.deepEqual(loaded, { packageName: 'org.videolan.vlc', label: 'VLC' });

  clearDefaultExternalPlayer(storage);
  assert.equal(loadDefaultExternalPlayer(storage), null);
});

test('mergeDiscoveredExternalPlayers prioritizes installed native players without duplicates', () => {
  const merged = mergeDiscoveredExternalPlayers([
    { packageName: 'org.videolan.vlc', label: 'VLC Media Player' },
    { packageName: 'com.custom.player', label: 'Custom Player' },
    { packageName: 'org.videolan.vlc', label: 'Duplicate VLC' },
  ]);

  assert.equal(merged[0].packageName, 'org.videolan.vlc');
  assert.equal(merged[0].label, 'VLC Media Player');
  assert.equal(merged[0].installed, true);
  assert.equal(merged[1].packageName, 'com.custom.player');
  assert.equal(merged.filter((p) => p.packageName === 'org.videolan.vlc').length, 1);
  assert.ok(merged.some((p) => p.packageName === 'com.lagradost.cloudstream3' && p.label === 'CloudStream'));
  assert.ok(merged.some((p) => p.packageName === 'com.lagradost.cloudstream3.prerelease'));
  assert.ok(merged.some((p) => p.packageName === SYSTEM_PLAYER_CHOOSER_PKG && p.isChooser));
});

test('listAvailableExternalPlayers and launchExternalPlayer use native Capacitor plugin when present', async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  let launchedArgs: Record<string, unknown> | null = null;
  (globalThis as { window?: unknown }).window = {
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        NativeBrowser: {
          open: async () => null,
          listExternalPlayers: async () => ({
            players: [{ packageName: 'com.mxtech.videoplayer.pro', label: 'MX Player Pro' }],
          }),
          openExternalPlayer: async (opts: Record<string, unknown>) => {
            launchedArgs = opts;
            return { launched: true, packageName: String(opts.packageName), usedChooser: false };
          },
        },
      },
    },
  };

  try {
    const players = await listAvailableExternalPlayers();
    assert.equal(players[0].packageName, 'com.mxtech.videoplayer.pro');
    assert.equal(players[0].installed, true);

    const launchRes = await launchExternalPlayer({
      url: 'https://cdn.example.com/live/master.m3u8',
      packageName: 'com.mxtech.videoplayer.pro',
      title: 'Test Movie',
      referer: 'https://site.example.com/',
    });
    assert.equal(launchRes.launched, true);
    assert.equal(launchRes.usedChooser, false);
    assert.equal((launchedArgs as unknown as Record<string, unknown>)?.packageName, 'com.mxtech.videoplayer.pro');
    assert.equal((launchedArgs as unknown as Record<string, unknown>)?.url, 'https://cdn.example.com/live/master.m3u8');

    const badRes = await launchExternalPlayer({ url: 'javascript:alert(1)' });
    assert.equal(badRes.launched, false);
    assert.equal(badRes.reason, 'invalid_protocol');
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});
