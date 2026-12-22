export interface ExternalPlayerApp {
  packageName: string;
  label: string;
  installed?: boolean;
  isChooser?: boolean;
}

export const SYSTEM_PLAYER_CHOOSER_PKG = '__system_chooser__';
export const DEFAULT_EXTERNAL_PLAYER_STORAGE_KEY = 'cs_default_external_player_v1';

export const PRESET_EXTERNAL_PLAYERS: ExternalPlayerApp[] = [
  { packageName: 'com.lagradost.cloudstream3', label: 'CloudStream' },
  { packageName: 'com.lagradost.cloudstream3.prerelease', label: 'CloudStream Beta' },
  { packageName: 'com.mxtech.videoplayer.ad', label: 'MX Player' },
  { packageName: 'com.mxtech.videoplayer.pro', label: 'MX Player Pro' },
  { packageName: 'org.videolan.vlc', label: 'VLC' },
  { packageName: 'is.xyz.mpv', label: 'mpv-android' },
  { packageName: 'com.brouken.player', label: 'Just Player' },
  { packageName: 'dev.anilbeesetti.nextplayer', label: 'Next Player' },
  { packageName: 'com.newin.nplayer.pro', label: 'nPlayer' },
  { packageName: 'org.xbmc.kodi', label: 'Kodi' },
  { packageName: SYSTEM_PLAYER_CHOOSER_PKG, label: '系统弹窗选择播放器', isChooser: true },
];

export function mergeDiscoveredExternalPlayers(
  nativePlayers: Array<{ packageName: string; label: string }>
): ExternalPlayerApp[] {
  const result: ExternalPlayerApp[] = [];
  const seen = new Set<string>();

  for (const item of nativePlayers) {
    const pkg = (item.packageName || '').trim();
    const label = (item.label || '').trim();
    if (!pkg || pkg === SYSTEM_PLAYER_CHOOSER_PKG || seen.has(pkg)) continue;
    seen.add(pkg);
    result.push({ packageName: pkg, label: label || pkg, installed: true });
  }

  for (const preset of PRESET_EXTERNAL_PLAYERS) {
    if (seen.has(preset.packageName)) continue;
    seen.add(preset.packageName);
    result.push({
      ...preset,
      installed: preset.isChooser ? true : undefined,
    });
  }

  return result;
}

export function loadDefaultExternalPlayer(
  storage: Pick<Storage, 'getItem'> | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): ExternalPlayerApp | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(DEFAULT_EXTERNAL_PLAYER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ExternalPlayerApp>;
    const pkg = typeof parsed.packageName === 'string' ? parsed.packageName.trim() : '';
    const label = typeof parsed.label === 'string' ? parsed.label.trim() : '';
    if (!pkg || !label) return null;
    return {
      packageName: pkg,
      label,
      ...(parsed.isChooser ? { isChooser: true } : {}),
    };
  } catch {
    return null;
  }
}

export function saveDefaultExternalPlayer(
  player: ExternalPlayerApp,
  storage: Pick<Storage, 'setItem'> | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): ExternalPlayerApp {
  const normalized: ExternalPlayerApp = {
    packageName: player.packageName.trim(),
    label: player.label.trim(),
    ...(player.isChooser ? { isChooser: true } : {}),
  };
  if (storage) {
    try {
      storage.setItem(DEFAULT_EXTERNAL_PLAYER_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // ignore storage quota errors
    }
  }
  return normalized;
}

export function clearDefaultExternalPlayer(
  storage: Pick<Storage, 'removeItem'> | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): void {
  if (!storage) return;
  try {
    storage.removeItem(DEFAULT_EXTERNAL_PLAYER_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}
