import type {
  ExtractedSiteProfile,
  RepoConfig,
  RepoWorkspace,
  SiteMemoryRecord,
} from '../types/cloudstream.ts';
import {
  MAX_REPO_ZIP_BYTES,
  applyImportedRepoToWorkspaces,
  buildWorkspaceBackupPayload,
  makeImportedSiteId,
  parseRepositoryZip,
  safeHttpUrl,
  safeString,
  sanitizeImportedSite,
  stripDangerousKeys,
  type ParsedRepoImport,
  type RepoImportMode,
} from './repoImporter.ts';
import {
  exportSiteMemoryBundle,
  mergeSiteMemoryRecords,
  parseAndValidateMemoryImport,
  sanitizeImportedRecord,
} from './siteMemory.ts';
import {
  DEFAULT_REPO_CONFIG,
  createWorkspace,
  suggestGithubRepoName,
} from './workspaces.ts';

export const FULL_BACKUP_SCHEMA_VERSION = 2 as const;
export const FULL_BACKUP_FORMAT = 'full-backup' as const;
export const MAX_FULL_BACKUP_JSON_BYTES = 15 * 1024 * 1024;

export interface FullBackupWorkspaceEntry {
  label: string;
  category: string;
  githubRepoName: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
}

export interface FullBackupFile {
  schemaVersion: 2;
  app: 'CloudStreamForge';
  format: 'full-backup';
  exportedAt: string;
  activeWorkspaceGithubRepoName?: string;
  summary: {
    repoCount: number;
    siteCount: number;
    memoryCount: number;
  };
  workspaces: FullBackupWorkspaceEntry[];
  memoryRecords: SiteMemoryRecord[];
}

export type ParsedUnifiedBackup =
  | {
      kind: 'full-backup';
      exportedAt?: string;
      activeWorkspaceGithubRepoName?: string;
      workspaces: FullBackupWorkspaceEntry[];
      memoryRecords: SiteMemoryRecord[];
      warnings: string[];
    }
  | {
      kind: 'memory-only';
      exportedAt?: string;
      memoryRecords: SiteMemoryRecord[];
      skippedCount: number;
      warnings: string[];
    }
  | {
      kind: 'legacy-repo-zip';
      repo: ParsedRepoImport;
    };

export type ParseUnifiedBackupResult =
  | { ok: true; data: ParsedUnifiedBackup }
  | { ok: false; error: string };

export type UnifiedRestoreMode = 'merge' | 'replace';

export function getNonEmptyWorkspaces(workspaces: RepoWorkspace[]): RepoWorkspace[] {
  return workspaces.filter((ws) => ws.sites.length > 0);
}

/**
 * Builds a single lossless, cookie-free backup containing ALL non-empty repositories
 * plus the entire site memory library.
 */
export function buildFullBackupPayload(params: {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
}): FullBackupFile {
  const nonEmpty = getNonEmptyWorkspaces(params.workspaces);
  const activeWs = nonEmpty.find((w) => w.id === params.activeWorkspaceId);

  const sanitizedWorkspaces: FullBackupWorkspaceEntry[] = nonEmpty.map((ws) => {
    const clean = buildWorkspaceBackupPayload({
      label: ws.label,
      category: ws.category,
      githubRepoName: ws.githubRepoName,
      config: ws.config,
      sites: ws.sites,
    });
    return clean.workspace;
  });

  // Reuse site memory exporter sanitizer so ephemeral anti-bot cookies are never persisted
  const memoryBundle = JSON.parse(exportSiteMemoryBundle(params.memoryRecords)) as {
    records?: SiteMemoryRecord[];
  };
  const sanitizedMemory = Array.isArray(memoryBundle.records) ? memoryBundle.records : [];

  const totalSites = sanitizedWorkspaces.reduce((acc, ws) => acc + ws.sites.length, 0);

  return {
    schemaVersion: FULL_BACKUP_SCHEMA_VERSION,
    app: 'CloudStreamForge',
    format: FULL_BACKUP_FORMAT,
    exportedAt: new Date().toISOString(),
    ...(activeWs?.githubRepoName
      ? { activeWorkspaceGithubRepoName: activeWs.githubRepoName }
      : {}),
    summary: {
      repoCount: sanitizedWorkspaces.length,
      siteCount: totalSites,
      memoryCount: sanitizedMemory.length,
    },
    workspaces: sanitizedWorkspaces,
    memoryRecords: sanitizedMemory,
  };
}

export function serializeFullBackup(payload: FullBackupFile): string {
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function buildFullBackupFilename(date = new Date()): string {
  const stamp = date.toISOString().slice(0, 10);
  return `cloudstream-backup-${stamp}.json`;
}

function sanitizeBackupWorkspaceEntry(
  raw: unknown,
  fallbackIndex: number,
  usedRepoNames: string[]
): { entry: FullBackupWorkspaceEntry | null; skippedSites: number } {
  if (!raw || typeof raw !== 'object') return { entry: null, skippedSites: 0 };
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.sites)) return { entry: null, skippedSites: 0 };

  const rawConfig =
    obj.config && typeof obj.config === 'object' ? (obj.config as Partial<RepoConfig>) : {};
  const label = safeString(obj.label || rawConfig.name, `导入仓库 ${fallbackIndex + 1}`, 100);
  const category = safeString(obj.category, '综合影视', 40);
  const config: RepoConfig = {
    name: safeString(rawConfig.name || label, DEFAULT_REPO_CONFIG.name, 120),
    description: safeString(rawConfig.description, DEFAULT_REPO_CONFIG.description, 400),
    author: safeString(rawConfig.author, DEFAULT_REPO_CONFIG.author, 80),
    repositoryUrl: safeHttpUrl(rawConfig.repositoryUrl, DEFAULT_REPO_CONFIG.repositoryUrl),
    baseRawUrl: safeHttpUrl(rawConfig.baseRawUrl, DEFAULT_REPO_CONFIG.baseRawUrl),
    manifestVersion: 1,
    apiVersion: 1,
  };

  const sites = obj.sites
    .map((item, idx) => sanitizeImportedSite(item, idx))
    .filter((s): s is ExtractedSiteProfile => Boolean(s));
  const skippedSites = obj.sites.length - sites.length;

  // Exclude empty repositories from backup restoration as well
  if (sites.length === 0) {
    return { entry: null, skippedSites };
  }

  const desiredRepo = safeString(obj.githubRepoName, '', 80);
  const isTaken =
    !desiredRepo || usedRepoNames.some((n) => n.toLowerCase() === desiredRepo.toLowerCase());
  const githubRepoName = isTaken
    ? suggestGithubRepoName(label, category, usedRepoNames)
    : desiredRepo;
  usedRepoNames.push(githubRepoName);

  return {
    entry: {
      label,
      category,
      githubRepoName,
      config,
      sites,
    },
    skippedSites,
  };
}

/**
 * Parses a JSON backup string supporting:
 * 1. Unified full-backup JSON (schemaVersion: 2, all non-empty repos + memory library)
 * 2. Legacy single workspace-backup.json
 * 3. Legacy memory-only JSON (records array or raw array)
 */
export function parseUnifiedBackupJson(jsonText: string): ParseUnifiedBackupResult {
  if (!jsonText || !jsonText.trim()) {
    return { ok: false, error: '所选备份文件内容为空' };
  }
  if (jsonText.length > MAX_FULL_BACKUP_JSON_BYTES) {
    return { ok: false, error: '备份文件超过 15MB 大小限制，已拒绝解析' };
  }

  let rawParsed: unknown;
  try {
    rawParsed = stripDangerousKeys(JSON.parse(jsonText));
  } catch {
    return { ok: false, error: '文件不是有效的 JSON 备份格式（旧版仓库包请选择 .zip）' };
  }

  // Case A: Raw array => legacy memory records array
  if (Array.isArray(rawParsed)) {
    const memRes = parseAndValidateMemoryImport(jsonText);
    if (!memRes.ok || memRes.records.length === 0) {
      return { ok: false, error: memRes.error || '备份文件中没有找到有效的站点记忆记录' };
    }
    const warnings: string[] = [];
    if (memRes.skippedCount > 0) {
      warnings.push(`已跳过 ${memRes.skippedCount} 条无效的历史记忆条目`);
    }
    warnings.push('已识别为旧版历史记忆库备份，仅恢复记忆库（不影响现有仓库）。');
    return {
      ok: true,
      data: {
        kind: 'memory-only',
        memoryRecords: memRes.records,
        skippedCount: memRes.skippedCount,
        warnings,
      },
    };
  }

  if (!rawParsed || typeof rawParsed !== 'object') {
    return { ok: false, error: '未识别的备份文件结构' };
  }

  const obj = rawParsed as Record<string, unknown>;
  const warnings: string[] = [];

  // Case B: Unified full-backup (format: 'full-backup' or has workspaces array)
  if (obj.format === FULL_BACKUP_FORMAT || Array.isArray(obj.workspaces)) {
    const rawWorkspaces = Array.isArray(obj.workspaces) ? obj.workspaces : [];
    const usedRepoNames: string[] = [];
    const validWorkspaces: FullBackupWorkspaceEntry[] = [];
    let skippedSitesTotal = 0;
    let skippedEmptyRepos = 0;

    rawWorkspaces.forEach((entry, idx) => {
      const { entry: clean, skippedSites } = sanitizeBackupWorkspaceEntry(
        entry,
        idx,
        usedRepoNames
      );
      skippedSitesTotal += skippedSites;
      if (clean) {
        validWorkspaces.push(clean);
      } else {
        skippedEmptyRepos += 1;
      }
    });

    if (skippedEmptyRepos > 0) {
      warnings.push(`已跳过 ${skippedEmptyRepos} 个空仓库或无效仓库条目`);
    }
    if (skippedSitesTotal > 0) {
      warnings.push(`已跳过 ${skippedSitesTotal} 条网址无效或缺失的站点记录`);
    }

    const rawMemory = Array.isArray(obj.memoryRecords)
      ? obj.memoryRecords
      : Array.isArray(obj.records)
        ? obj.records
        : [];
    const memByDomain = new Map<string, SiteMemoryRecord>();
    let skippedMemory = 0;
    for (const item of rawMemory.slice(0, 2000)) {
      const clean = sanitizeImportedRecord(item);
      if (!clean) {
        skippedMemory += 1;
        continue;
      }
      memByDomain.set(clean.domain, clean);
    }
    if (skippedMemory > 0) {
      warnings.push(`已跳过 ${skippedMemory} 条无效的历史记忆条目`);
    }

    const memoryRecords = Array.from(memByDomain.values());
    if (validWorkspaces.length === 0 && memoryRecords.length === 0) {
      return { ok: false, error: '备份文件中未包含任何非空仓库或历史记忆记录' };
    }

    return {
      ok: true,
      data: {
        kind: 'full-backup',
        exportedAt: safeString(obj.exportedAt, '', 64) || undefined,
        activeWorkspaceGithubRepoName:
          safeString(obj.activeWorkspaceGithubRepoName, '', 80) || undefined,
        workspaces: validWorkspaces,
        memoryRecords,
        warnings,
      },
    };
  }

  // Case C: Legacy single workspace-backup.json
  if (obj.workspace && typeof obj.workspace === 'object') {
    const usedRepoNames: string[] = [];
    const { entry, skippedSites } = sanitizeBackupWorkspaceEntry(obj.workspace, 0, usedRepoNames);
    if (!entry) {
      return { ok: false, error: '单库备份文件中未找到有效站点' };
    }
    if (skippedSites > 0) {
      warnings.push(`已跳过 ${skippedSites} 条网址无效的站点记录`);
    }
    warnings.push('已识别为旧版单仓库备份文件，不含历史记忆库。');
    return {
      ok: true,
      data: {
        kind: 'full-backup',
        exportedAt: safeString(obj.exportedAt, '', 64) || undefined,
        activeWorkspaceGithubRepoName: entry.githubRepoName,
        workspaces: [entry],
        memoryRecords: [],
        warnings,
      },
    };
  }

  // Case D: Legacy memory-only JSON bundle ({ records: [...] })
  if (Array.isArray(obj.records)) {
    const memRes = parseAndValidateMemoryImport(jsonText);
    if (!memRes.ok || memRes.records.length === 0) {
      return { ok: false, error: memRes.error || '备份文件中没有找到有效的站点记忆记录' };
    }
    if (memRes.skippedCount > 0) {
      warnings.push(`已跳过 ${memRes.skippedCount} 条无效的历史记忆条目`);
    }
    warnings.push('已识别为旧版历史记忆库备份，仅恢复记忆库（不影响现有仓库）。');
    return {
      ok: true,
      data: {
        kind: 'memory-only',
        exportedAt: safeString(obj.exportedAt, '', 64) || undefined,
        memoryRecords: memRes.records,
        skippedCount: memRes.skippedCount,
        warnings,
      },
    };
  }

  return {
    ok: false,
    error: '未识别的备份文件格式，请选择一键备份 .json 或旧版仓库 .zip',
  };
}

/**
 * Parses either a unified `.json` backup file, a legacy memory `.json`, or a legacy repo `.zip`.
 */
export async function parseUnifiedBackupFile(file: File): Promise<ParseUnifiedBackupResult> {
  const lowerName = file.name.toLowerCase();
  const isZip =
    lowerName.endsWith('.zip') ||
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed';

  if (isZip) {
    if (file.size > MAX_REPO_ZIP_BYTES) {
      return { ok: false, error: '压缩包超过 25MB 大小限制，已拒绝解析' };
    }
    const buffer = await file.arrayBuffer();
    const res = await parseRepositoryZip(buffer);
    if (!res.ok) return res;
    return {
      ok: true,
      data: {
        kind: 'legacy-repo-zip',
        repo: res.data,
      },
    };
  }

  if (file.size > MAX_FULL_BACKUP_JSON_BYTES) {
    return { ok: false, error: '备份文件超过 15MB 大小限制，已拒绝解析' };
  }

  const text = await file.text();
  return parseUnifiedBackupJson(text);
}

function makeWorkspaceFromEntry(
  entry: FullBackupWorkspaceEntry,
  existingWorkspaces: RepoWorkspace[]
): RepoWorkspace {
  const existingNames = existingWorkspaces.map((w) => w.githubRepoName);
  const desiredRepo = entry.githubRepoName.trim();
  const isTaken =
    !desiredRepo || existingNames.some((n) => n.toLowerCase() === desiredRepo.toLowerCase());
  const finalRepoName = isTaken
    ? suggestGithubRepoName(entry.label, entry.category, existingNames)
    : desiredRepo;

  const created = createWorkspace({
    label: entry.label,
    category: entry.category,
    githubRepoName: finalRepoName,
    author: entry.config.author,
    existingWorkspaces,
  });

  return {
    ...created,
    config: {
      ...entry.config,
      name: entry.label,
    },
    sites: entry.sites.map((site, idx) => ({
      ...site,
      id: makeImportedSiteId(site.internalName, idx),
    })),
    hostedResult: null,
    githubSyncResult: null,
  };
}

function mergeSitesByOrigin(
  existingSites: ExtractedSiteProfile[],
  incomingSites: ExtractedSiteProfile[]
): { sites: ExtractedSiteProfile[]; updatedCount: number; addedCount: number } {
  const byOrigin = new Map<string, ExtractedSiteProfile>();
  for (const s of existingSites) {
    byOrigin.set(s.mainUrl.replace(/\/+$/, '').toLowerCase(), s);
  }
  let updatedCount = 0;
  let addedCount = 0;
  incomingSites.forEach((s, idx) => {
    const key = s.mainUrl.replace(/\/+$/, '').toLowerCase();
    const prev = byOrigin.get(key);
    if (prev) {
      updatedCount += 1;
      byOrigin.set(key, { ...s, id: prev.id });
    } else {
      addedCount += 1;
      byOrigin.set(key, { ...s, id: makeImportedSiteId(s.internalName, idx) });
    }
  });
  return {
    sites: Array.from(byOrigin.values()),
    updatedCount,
    addedCount,
  };
}

export function applyFullBackupRestore(params: {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
  parsed: ParsedUnifiedBackup;
  mode: UnifiedRestoreMode;
  selectedRepoKeys?: string[];
  includeMemory?: boolean;
  legacyRepoMode?: RepoImportMode;
  legacyOverrideLabel?: string;
  legacyOverrideRepoName?: string;
}): {
  workspaces: RepoWorkspace[];
  activeWorkspaceId: string;
  memoryRecords: SiteMemoryRecord[];
  summary: {
    restoredRepoCount: number;
    createdRepoCount: number;
    mergedRepoCount: number;
    restoredSiteCount: number;
    restoredMemoryCount: number;
    legacyMergedSiteCount?: number;
    createdWorkspaceLabel?: string;
  };
} {
  const { workspaces, activeWorkspaceId, memoryRecords, parsed, mode } = params;

  if (parsed.kind === 'legacy-repo-zip') {
    const applied = applyImportedRepoToWorkspaces({
      workspaces,
      activeWorkspaceId,
      imported: parsed.repo,
      mode: params.legacyRepoMode || 'new',
      overrideLabel: params.legacyOverrideLabel,
      overrideRepoName: params.legacyOverrideRepoName,
    });
    return {
      workspaces: applied.workspaces,
      activeWorkspaceId: applied.activeWorkspaceId,
      memoryRecords,
      summary: {
        restoredRepoCount: 1,
        createdRepoCount: (params.legacyRepoMode || 'new') === 'new' ? 1 : 0,
        mergedRepoCount: (params.legacyRepoMode || 'new') === 'merge' ? 1 : 0,
        restoredSiteCount: applied.importedSiteCount,
        restoredMemoryCount: 0,
        legacyMergedSiteCount: applied.mergedCount,
        createdWorkspaceLabel: applied.createdWorkspaceLabel,
      },
    };
  }

  if (parsed.kind === 'memory-only') {
    const nextMemory = mergeSiteMemoryRecords(memoryRecords, parsed.memoryRecords, mode);
    return {
      workspaces,
      activeWorkspaceId,
      memoryRecords: nextMemory,
      summary: {
        restoredRepoCount: 0,
        createdRepoCount: 0,
        mergedRepoCount: 0,
        restoredSiteCount: 0,
        restoredMemoryCount: parsed.memoryRecords.length,
      },
    };
  }

  // kind === 'full-backup'
  const selectedKeys = params.selectedRepoKeys
    ? new Set(params.selectedRepoKeys.map((k) => k.toLowerCase()))
    : null;
  const chosenEntries = selectedKeys
    ? parsed.workspaces.filter((w) => selectedKeys.has(w.githubRepoName.toLowerCase()))
    : parsed.workspaces;
  const includeMemory = params.includeMemory !== false;

  const nextMemory =
    includeMemory && parsed.memoryRecords.length > 0
      ? mergeSiteMemoryRecords(memoryRecords, parsed.memoryRecords, mode)
      : includeMemory && mode === 'replace'
        ? []
        : memoryRecords;

  const restoredMemoryCount = includeMemory ? parsed.memoryRecords.length : 0;
  const restoredSiteCount = chosenEntries.reduce((acc, w) => acc + w.sites.length, 0);

  if (chosenEntries.length === 0) {
    return {
      workspaces,
      activeWorkspaceId,
      memoryRecords: nextMemory,
      summary: {
        restoredRepoCount: 0,
        createdRepoCount: 0,
        mergedRepoCount: 0,
        restoredSiteCount: 0,
        restoredMemoryCount,
      },
    };
  }

  if (mode === 'replace') {
    const nextWorkspaces: RepoWorkspace[] = [];
    for (const entry of chosenEntries) {
      nextWorkspaces.push(makeWorkspaceFromEntry(entry, nextWorkspaces));
    }
    const targetActive =
      (parsed.activeWorkspaceGithubRepoName &&
        nextWorkspaces.find(
          (w) =>
            w.githubRepoName.toLowerCase() ===
            parsed.activeWorkspaceGithubRepoName!.toLowerCase()
        )) ||
      nextWorkspaces[0];
    return {
      workspaces: nextWorkspaces,
      activeWorkspaceId: targetActive.id,
      memoryRecords: nextMemory,
      summary: {
        restoredRepoCount: nextWorkspaces.length,
        createdRepoCount: nextWorkspaces.length,
        mergedRepoCount: 0,
        restoredSiteCount,
        restoredMemoryCount,
      },
    };
  }

  // Merge mode: match existing repos by githubRepoName (case-insensitive)
  const nextWorkspaces = workspaces.map((w) => ({ ...w }));
  let createdRepoCount = 0;
  let mergedRepoCount = 0;
  let firstTouchedId: string | null = null;

  for (const entry of chosenEntries) {
    const matchIdx = nextWorkspaces.findIndex(
      (w) => w.githubRepoName.toLowerCase() === entry.githubRepoName.toLowerCase()
    );
    if (matchIdx >= 0) {
      const existing = nextWorkspaces[matchIdx];
      const merged = mergeSitesByOrigin(existing.sites, entry.sites);
      nextWorkspaces[matchIdx] = {
        ...existing,
        sites: merged.sites,
      };
      mergedRepoCount += 1;
      if (!firstTouchedId) firstTouchedId = existing.id;
    } else {
      const created = makeWorkspaceFromEntry(entry, nextWorkspaces);
      nextWorkspaces.push(created);
      createdRepoCount += 1;
      if (!firstTouchedId) firstTouchedId = created.id;
    }
  }

  // Switch active workspace if current one is empty and we restored non-empty repos
  const currentWs = nextWorkspaces.find((w) => w.id === activeWorkspaceId);
  const nextActiveId =
    currentWs && currentWs.sites.length > 0
      ? currentWs.id
      : firstTouchedId || nextWorkspaces[0].id;

  return {
    workspaces: nextWorkspaces,
    activeWorkspaceId: nextActiveId,
    memoryRecords: nextMemory,
    summary: {
      restoredRepoCount: chosenEntries.length,
      createdRepoCount,
      mergedRepoCount,
      restoredSiteCount,
      restoredMemoryCount,
    },
  };
}
