export type TvType =
  | 'Movie'
  | 'TvSeries'
  | 'Anime'
  | 'AsianDrama'
  | 'Documentary'
  | 'Live'
  | 'Cartoon'
  | 'Others';

export const ALL_TV_TYPES: { value: TvType; label: string }[] = [
  { value: 'Movie', label: '电影 (Movie)' },
  { value: 'TvSeries', label: '剧集 (TvSeries)' },
  { value: 'Anime', label: '动漫 (Anime)' },
  { value: 'AsianDrama', label: '亚洲剧 (AsianDrama)' },
  { value: 'Documentary', label: '纪录片 (Documentary)' },
  { value: 'Cartoon', label: '动画 (Cartoon)' },
  { value: 'Live', label: '直播 (Live)' },
  { value: 'Others', label: '其他 (Others)' },
];

export interface ExtractedSelectors {
  listItem: string;
  title: string;
  link: string;
  poster: string;
  posterAttr: string;
  badge: string;
  episodeItem: string;
  playerIframe: string;
}

export interface CategoryEntry {
  name: string;
  path: string;
  tvType: TvType;
}

export interface SampleVideoItem {
  title: string;
  url: string;
  posterUrl: string;
  badge: string;
}

export interface StreamHints {
  hasM3u8: boolean;
  hasMp4: boolean;
  iframeHosts: string[];
  playerPattern: string;
}

export interface SearchRuleConfig {
  method: 'GET' | 'POST';
  paramName?: string;
  listItemSelector?: string;
  titleSelector?: string;
  linkSelector?: string;
  posterSelector?: string;
  responseType: 'html' | 'json';
  verified: boolean;
  verifiedQuery?: string;
  verifiedCount?: number;
  detailUrlPattern?: string;
  fallbackTemplates?: string[];
  mode?: 'standard' | 'slug-direct' | 'rss' | 'proxy-api' | 'page-catalog';
  slugDetailPattern?: string;
  rssFeedPath?: string;
  autoCookie?: string;
  idField?: string;
  slugNormalize?: boolean;
}

export interface DynamicPlayerConfig {
  endpoint: string;
  method: 'POST' | 'GET';
  tokenVar?: string;
  tokenParam?: string;
  keyVar?: string;
  filmIdParam?: string;
  episodeParam?: string;
  filmIdAttr?: string;
  episodeAttr?: string;
  encField?: string;
  nextTokenField?: string;
  nextKeyField?: string;
  encryption: 'base64-xor' | 'base64' | 'plain' | 'aes-cbc';
  serverButtonSelector?: string;
  embedApiAttr?: string;
  embedHostHint?: string;
  embedNeedsAbZero?: boolean;
  sourceScriptUrls?: string[];
  sourceMode?: 'inline' | 'script' | 'fallback';
}

export type PlaybackVerificationStatus = 'playable' | 'partial' | 'failed' | 'untested';

export type SegmentMagicKind =
  | 'ts-clean'
  | 'ts-disguised-mime'
  | 'ts-bmp-wrapped'
  | 'fmp4'
  | 'hls-aes128'
  | 'mp4'
  | 'webm'
  | 'unknown'
  | 'html-error';

export interface CapturedStreamHeaders {
  referer?: string;
  origin?: string;
  userAgent?: string;
  cookie?: string;
}

export interface CapturedDecryptKeys {
  pt?: string;
  pk?: string;
  hlsKeyUri?: string;
  hlsKeyMethod?: string;
  aesKey?: string;
}

export interface VideoQualityVariant {
  label: string;
  width?: number;
  height?: number;
  bandwidthBps?: number;
  frameRate?: number;
  codecs?: string;
  codecLabel?: string;
  videoRange?: string;
  url?: string;
}

export interface VideoSpecInfo {
  qualityLabel: string;
  width?: number;
  height?: number;
  bandwidthBps?: number;
  frameRate?: number;
  codecs?: string;
  codecLabel?: string;
  videoRange?: string;
  source: 'hls-master' | 'dash-mpd' | 'mp4-header' | 'hint';
  variants?: VideoQualityVariant[];
  fileSizeBytes?: number;
}

export interface VerifiedStreamRoute {
  serverLabel: string;
  embedUrl?: string;
  streamUrl: string;
  streamType: 'hls' | 'mp4' | 'dash';
  decryptionChain: string[];
  capturedHeaders: CapturedStreamHeaders;
  capturedKeys?: CapturedDecryptKeys;
  playable: boolean;
  statusText: string;
  playlistStatus?: number;
  subPlaylistUrl?: string;
  segmentUrl?: string;
  segmentStatus?: number;
  segmentContentType?: string;
  segmentMagic?: SegmentMagicKind;
  requiresReferer?: boolean;
  durationSeconds?: number;
  segmentCount?: number;
  isShortClip?: boolean;
  isAdSuspect?: boolean;
  isLiveStream?: boolean;
  decryptLatencyMs?: number;
  responseLatencyMs?: number;
  lastProbedAt?: number;
  videoSpec?: VideoSpecInfo;
  errorReason?: string;
  source: 'http-decrypt' | 'browser-sniff';
}

export interface VideoDetailMetadata {
  posterUrl?: string;
  posterFallbacks?: string[];
  code?: string;
  releaseDate?: string;
  duration?: string;
  director?: string;
  actors?: string[];
  studio?: string;
  label?: string;
  series?: string;
  genres?: string[];
  description?: string;
  rating?: string;
}

export interface SeriesEpisodeItem {
  label: string;
  rawLabel?: string;
  url: string;
  episodeNumber?: number;
  isSpecial?: boolean;
  isPreview?: boolean;
}

export interface SeriesSourceGroup {
  id: string;
  label: string;
  episodes: SeriesEpisodeItem[];
}

export interface SeriesCatalog {
  sourceCount: number;
  totalEpisodes: number;
  isSeries: boolean;
  template: 'maccms' | 'dooplay' | 'json-api' | 'generic';
  sources: SeriesSourceGroup[];
  activeSourceId?: string;
  activeEpisodeUrl?: string;
}

export interface PlaybackVerificationSummary {
  verifiedAt: string;
  status: PlaybackVerificationStatus;
  testedTitle?: string;
  testedDetailUrl?: string;
  testedMetadata?: VideoDetailMetadata;
  playableCount: number;
  totalRoutesTested: number;
  bestStreamUrl?: string;
  bestStreamType?: 'hls' | 'mp4' | 'dash';
  bestHeaders?: CapturedStreamHeaders;
  bestVideoSpec?: VideoSpecInfo;
  decryptionMethods: string[];
  capturedCookies?: string;
  usedBrowserSniff?: boolean;
  challengeExpired?: boolean;
  adblockBlocked?: boolean;
  learnedScripts?: string[];
  scriptCacheStatus?: 'memory-hit' | 'learned-new' | 'inline-hit' | 'fallback-relearned';
  summaryText: string;
  totalDecryptMs?: number;
  routes: VerifiedStreamRoute[];
  seriesCatalog?: SeriesCatalog;
  suggestedSitePatch?: {
    autoCookie?: string;
    dynamicPlayer?: DynamicPlayerConfig;
    streamHints?: Partial<StreamHints>;
    requiresWebView?: boolean;
  };
}

export interface ExtractionToolStep {
  id: string;
  tool: string;
  status: 'success' | 'partial' | 'skipped' | 'failed';
  detail: string;
}

export type SearchCandidateSource =
  | 'current'
  | 'html-form'
  | 'html-link'
  | 'script'
  | 'cms-preset'
  | 'universal'
  | 'slug-direct'
  | 'rss';

export interface SearchDirectoryProbeAttempt {
  template: string;
  method: 'GET' | 'POST';
  paramName?: string;
  kind: 'html' | 'json';
  source: SearchCandidateSource;
  label: string;
  status: 'verified' | 'partial' | 'empty' | 'failed';
  directMatchCount: number;
  totalCount: number;
  matchedSelector?: string;
  detailUrlPattern?: string;
  responseType: 'html' | 'json';
  sampleItems: SampleVideoItem[];
  discoveredConfig?: SearchRuleConfig;
  discoveredApiEndpoint?: string;
  captchaBlocked?: boolean;
  reason?: string;
  durationMs: number;
}

export interface SniffSearchDirectoriesResult {
  query: string;
  queryAutoPicked: boolean;
  sniffedCount: number;
  testedCount: number;
  verifiedCount: number;
  captchaDetected?: boolean;
  slugBypassUsed?: boolean;
  autoCookie?: string;
  bestAttempt?: SearchDirectoryProbeAttempt;
  attempts: SearchDirectoryProbeAttempt[];
  trace: string[];
}

export interface ExtractedSiteProfile {
  id: string;
  enabled: boolean;
  sourceMode: 'live' | 'html' | 'sample';
  name: string;
  internalName: string;
  mainUrl: string;
  description: string;
  language: string;
  iconUrl: string;
  tvTypes: TvType[];
  cmsType: string;
  searchUrlTemplate: string;
  selectors: ExtractedSelectors;
  categories: CategoryEntry[];
  streamHints: StreamHints;
  sampleItems: SampleVideoItem[];
  matchedCardCount: number;
  version: number;
  status: 0 | 1 | 2 | 3;
  warnings: string[];
  extractedAt: string;
  apiEndpoint?: string;
  extractionStrategy?: string;
  fallbackTrace?: string[];
  toolSteps?: ExtractionToolStep[];
  savedSniffResult?: SniffSearchDirectoriesResult;
  playbackVerification?: PlaybackVerificationSummary;
  requiresWebView?: boolean;
  searchConfig?: SearchRuleConfig;
  /** Optional non-root homepage URL used for home extraction & CloudStream mainPage (e.g. https://site.com/cn/) */
  homePageUrl?: string;
  /** When true, locks searchUrlTemplate so keyword changes, re-sniffing, and memory/auto-pipeline never overwrite it */
  searchTemplateLocked?: boolean;
  /** Whether this site routes through the global SOCKS5 proxy when global proxy is ON (defaults to true) */
  useProxy?: boolean;
  dynamicPlayer?: DynamicPlayerConfig;
}

export interface RepoConfig {
  name: string;
  description: string;
  author: string;
  repositoryUrl: string;
  baseRawUrl: string;
  manifestVersion: 1;
  apiVersion: 1;
}

export interface CloudStreamRepoJson {
  name: string;
  description: string;
  manifestVersion: number;
  pluginLists: string[];
}

export interface CloudStreamPluginEntry {
  iconUrl: string;
  apiVersion: number;
  repositoryUrl: string;
  fileSize: number;
  status: number;
  language: string;
  authors: string[];
  tvTypes: TvType[];
  version: number;
  internalName: string;
  description: string;
  url: string;
  name: string;
}

export interface CloudStreamSourceRule {
  name: string;
  internalName: string;
  mainUrl: string;
  language: string;
  cmsType: string;
  tvTypes: TvType[];
  searchUrlTemplate: string;
  categories: CategoryEntry[];
  selectors: ExtractedSelectors;
  streamHints: StreamHints;
  apiEndpoint?: string;
  requiresWebView?: boolean;
  extractionStrategy?: string;
  searchConfig?: SearchRuleConfig;
  homePageUrl?: string;
  searchTemplateLocked?: boolean;
  useProxy?: boolean;
  dynamicPlayer?: DynamicPlayerConfig;
  verifiedPlayable?: boolean;
  playbackSummary?: string;
}

export interface CloudStreamSourcesJson {
  schemaVersion: 1;
  generatedAt: string;
  repository: {
    name: string;
    description: string;
    author: string;
  };
  sources: CloudStreamSourceRule[];
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  field: string;
  message: string;
}

export interface HostedRepoResult {
  id: string;
  repoJsonUrl: string;
  pluginsJsonUrl: string;
  sourcesJsonUrl: string;
  deepLink: string;
  createdAt: string;
}

export interface ExtractionErrorItem {
  url: string;
  error: string;
}

export interface BatchExtractResponse {
  sites: ExtractedSiteProfile[];
  errors: ExtractionErrorItem[];
}

export interface GitHubUserInfo {
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
}

export interface GitHubAuthStatus {
  configured: boolean;
  connected: boolean;
  user?: GitHubUserInfo;
  callbackUrl: string;
  clientId?: string;
}

export interface ModuleHashesManifest {
  schemaVersion: 1;
  rootHash: string;
  modules: Record<string, string>;
  /** Deterministic SHA-256 over the full normalized sync snapshot (excluding volatile timestamps) to prevent duplicate commits & Actions builds */
  syncHash?: string;
}

export interface GitHubSyncResult {
  owner: string;
  repoName: string;
  branch: string;
  createdNewRepo: boolean;
  repoUrl: string;
  actionsUrl?: string;
  repoJsonUrl: string;
  pluginsJsonUrl: string;
  sourcesJsonUrl: string;
  deepLink: string;
  syncedFiles: string[];
  syncedAt: string;
  changedModules?: string[];
  unchangedModules?: string[];
  /** True when remote branch already matches the exact synced snapshot and commit was skipped to avoid queuing a duplicate Actions build */
  skippedNoChanges?: boolean;
}

export interface GitHubBuildStatus {
  found: boolean;
  runId?: number;
  runNumber?: number;
  status: 'none' | 'queued' | 'in_progress' | 'completed';
  conclusion?:
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'skipped'
    | 'timed_out'
    | 'action_required'
    | null;
  htmlUrl?: string;
  createdAt?: string;
  startedAt?: string;
  updatedAt?: string;
  durationSec?: number;
  stepName?: string;
  commitMessage?: string;
  checkedAt: string;
}

export interface RepoWorkspace {
  id: string;
  label: string;
  category: string;
  githubRepoName: string;
  config: RepoConfig;
  sites: ExtractedSiteProfile[];
  hostedResult: HostedRepoResult | null;
  githubSyncResult: GitHubSyncResult | null;
  createdAt: string;
}

export interface SiteMemoryRecord {
  id: string;
  /** Exact lowercase hostname (e.g. "javgg.net" or "www.example.com") */
  domain: string;
  /** Registrable root domain for mirror/subdomain fallback (e.g. "example.com") */
  rootDomain: string;
  mainUrl: string;
  name: string;
  internalName: string;
  description: string;
  language: string;
  iconUrl: string;
  cmsType: string;
  tvTypes: TvType[];
  extractionStrategy?: string;
  requiresWebView?: boolean;
  usedBrowserSniff?: boolean;
  apiEndpoint?: string;
  searchUrlTemplate: string;
  searchConfig?: SearchRuleConfig;
  homePageUrl?: string;
  searchTemplateLocked?: boolean;
  useProxy?: boolean;
  selectors: ExtractedSelectors;
  categories: CategoryEntry[];
  streamHints: StreamHints;
  dynamicPlayer?: DynamicPlayerConfig;
  decryptionMethods: string[];
  learnedScripts?: string[];
  /** Site-specific non-universal bad/preview stream hosts learned during verification */
  ignoredStreamHosts?: string[];
  bestStreamType?: 'hls' | 'mp4' | 'dash';
  requiresReferer?: boolean;
  /** Concise plain-language summary of the winning tool/method combination */
  solutionSummary: string;
  testedTitle?: string;
  testedDetailUrl?: string;
  playableCount: number;
  totalRoutesTested: number;
  /** Whether a usable search directory has been sniffed & verified for this site */
  searchVerified: boolean;
  /** Whether a real full-length playable stream has been decrypted & verified for this site */
  playbackVerified: boolean;
  summaryText: string;
  firstMemorizedAt: string;
  lastVerifiedAt: string;
  successCount: number;
  notes?: string;
}

export interface SiteMemoryExportBundle {
  schemaVersion: 1;
  app: 'CloudStreamForge';
  exportedAt: string;
  count: number;
  records: SiteMemoryRecord[];
}

export type AutoPipelineStepId = 'memory' | 'extract' | 'search' | 'decrypt' | 'memorize';

export type AutoPipelineStepStatus =
  | 'pending'
  | 'running'
  | 'success'
  | 'warning'
  | 'needs_human'
  | 'failed';

export interface AutoPipelineStepState {
  id: AutoPipelineStepId;
  label: string;
  status: AutoPipelineStepStatus;
  detail: string;
  durationMs?: number;
}

export interface AutoPipelineHumanAction {
  kind: 'verify_site' | 'verify_playback';
  url: string;
  title: string;
  reason: string;
  /** Hint for Single-Site Turbo mode to automatically pop the built-in browser */
  autoTriggerBrowser?: boolean;
}

export interface AutoPipelineBrainProfile {
  cmsFamily: string;
  transportPolicy: 'http-race' | 'webview-first';
  winningChannel?: string;
  transferMatch?: {
    domain: string;
    name: string;
    score: number;
    traits: string[];
  };
  decisions: string[];
}

export interface AutoPipelineSnapshot {
  status: 'idle' | 'running' | 'needs_human' | 'success' | 'partial' | 'failed';
  targetUrl: string;
  query: string;
  steps: AutoPipelineStepState[];
  matchedMemory?: {
    id: string;
    name: string;
    domain: string;
    matchType: 'exact' | 'root-domain';
    solutionSummary: string;
  };
  brainProfile?: AutoPipelineBrainProfile;
  site?: ExtractedSiteProfile;
  humanAction?: AutoPipelineHumanAction;
  memorizedRecord?: SiteMemoryRecord;
  mediaProxyToken?: string;
  logs: string[];
  startedAt: number;
  finishedAt?: number;
}

