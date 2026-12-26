import * as cheerio from 'cheerio';
import type {
  CategoryEntry,
  DynamicPlayerConfig,
  ExtractedSelectors,
  ExtractedSiteProfile,
  SampleVideoItem,
  StreamHints,
  TvType,
} from '../types/cloudstream.ts';
import { sanitizeInternalName } from './cloudstream.ts';
import {
  extractHydratedCatalogFromHtml,
  shouldSearchPageCatalog,
} from './ssrHydrationCatalog.ts';

interface CandidatePattern {
  cmsHint: string;
  listItem: string;
  title: string;
  link: string;
  poster: string;
  posterAttr: string;
  badge: string;
}

const KNOWN_CARD_PATTERNS: CandidatePattern[] = [
  {
    cmsHint: 'MacCMS / 苹果CMS',
    listItem: '.module-item',
    title: '.module-poster-item-title, .module-card-item-title, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-original',
    badge: '.module-item-note',
  },
  {
    cmsHint: 'MacCMS / 苹果CMS',
    listItem: '.stui-vodlist__box, .myui-vodlist__box, .vodlist_item, .fed-list-item',
    title: '.title a, .stui-vodlist__title a, .myui-vodlist__title a, a[title]',
    link: 'a[href]',
    poster: '.lazyload, img',
    posterAttr: 'data-original',
    badge: '.pic-text, .pic-tag, .fed-list-remarks',
  },
  {
    cmsHint: 'MacCMS / 苹果CMS (海螺/首涂)',
    listItem: '.hl-list-item, .public-list-box, .pack-ykpack',
    title: '.hl-item-title a, .public-list-subtitle, .pack-title a, a[title]',
    link: 'a[href]',
    poster: '.hl-lazy, .lazy, img',
    posterAttr: 'data-original',
    badge: '.hl-pic-text, .public-list-prb, .pack-prb',
  },
  {
    cmsHint: 'WordPress / DooPlay',
    listItem: 'article.item, .items article, .ml-item, .film-item, .flw-item, .TPost, .TPostMv',
    title: '.data h3 a, .mli-info h2, .film-name a, .Title, h3 a, h2 a',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-src',
    badge: '.quality, .rating, .tick-item, .mli-eps, .Qlty',
  },
  {
    cmsHint: '动漫目录站',
    listItem: '.anime-card, .anime-item, .bangumi-item, .episode-card, .list-item',
    title: '.anime-title, .title, h3, h4, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-src',
    badge: '.ep-badge, .status, .episode, .badge',
  },
  {
    cmsHint: '通用视频站',
    listItem: '.video-card, .movie-card, .video-item, .movie-item, .media-card, .card',
    title: 'h3, h4, .title, .name, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'data-src',
    badge: '.duration, .quality, .badge, .meta, .tag',
  },
];

const SAFE_HTTP_RE = /^https?:\/\//i;
const VIDEO_PATH_RE = /\/(vod|video|movie|movies|film|watch|play|anime|bangumi|series|tv|drama|detail|show|v)\b/i;

export function normalizeSafeUrl(raw: string | undefined, baseUrl: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('javascript:') || trimmed.startsWith('data:')) {
    return '';
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return '';
    }
    return resolved.toString();
  } catch {
    return '';
  }
}

export function parseUrlBatch(rawInput: string): {
  validUrls: string[];
  invalidLines: string[];
} {
  const lines = rawInput
    .split(/[\n,;]+/)
    .map((line) => line.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const validUrls: string[] = [];
  const invalidLines: string[] = [];

  for (const line of lines) {
    const candidate = /^https?:\/\//i.test(line) ? line : `https://${line}`;
    try {
      const parsed = new URL(candidate);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        parsed.hostname.includes('.')
      ) {
        const normalized = parsed.toString().replace(/\/+$/, '');
        if (!seen.has(normalized)) {
          seen.add(normalized);
          validUrls.push(normalized);
        }
      } else {
        invalidLines.push(line);
      }
    } catch {
      invalidLines.push(line);
    }
  }

  return { validUrls, invalidLines };
}

function detectLanguage($: cheerio.CheerioAPI, textSample: string): string {
  const htmlLang = ($('html').attr('lang') || '').trim().toLowerCase();
  if (htmlLang.startsWith('zh')) return 'zh';
  if (htmlLang.startsWith('ja')) return 'ja';
  if (htmlLang.startsWith('ko')) return 'ko';
  if (htmlLang.startsWith('en')) return 'en';

  const cjkCount = (textSample.match(/[\u4e00-\u9fff]/g) || []).length;
  const kanaCount = (textSample.match(/[\u3040-\u30ff]/g) || []).length;
  const hangulCount = (textSample.match(/[\uac00-\ud7af]/g) || []).length;

  if (kanaCount > 8) return 'ja';
  if (hangulCount > 8) return 'ko';
  if (cjkCount > 8) return 'zh';
  return 'en';
}

const PINYIN_CATEGORY_MAP: Array<[RegExp, TvType]> = [
  [/\/(dongman|anime|fanju|manhua|acg|xin-?fan|guoman|riman)(\/|$|\?|[-_.])/i, 'Anime'],
  [/\/(donghua|shaoer|katong|cartoon|kids?|ertong)(\/|$|\?|[-_.])/i, 'Cartoon'],
  [/\/(jilupian|jishi|docu|documentary|documentaries)(\/|$|\?|[-_.])/i, 'Documentary'],
  [
    /\/(guocanju|neidiju|daluju|luju|huayuju|hanju|riju|taiju|gangju|gangtaiju|duanju|weiju|asiandrama|c-?drama|k-?drama|j-?drama|thai-?drama|korean-?drama|japanese-?drama|chinese-?drama)(\/|$|\?|[-_.])/i,
    'AsianDrama',
  ],
  [
    /\/(dianshiju|meiju|yingju|oumeiju|haiwaiju|juji|zongyi|tv|tvseries|tv-?series|tv-?show|series|drama|variety|showbiz|reality)(\/|$|\?|[-_.])/i,
    'TvSeries',
  ],
  [/\/(zhibo|live|iptv|tv-?live|channel-?live|cctv)(\/|$|\?|[-_.])/i, 'Live'],
  [
    /\/(dianying|movie|movies|film|films|yingpian|dongzuo|xiju|aiqing|kehuan|kongbu|jingsong|xuanyi|fanzui|zhanzheng|qihuan|maoxian|juqing|wuxia|guzhuang|zainan|gewu|lunli|weidianying)(\/|$|\?|[-_.])/i,
    'Movie',
  ],
];

export function classifyTvType(label: string, href = ''): TvType {
  const lowerLabel = (label || '').toLowerCase();
  const lowerHref = (href || '').toLowerCase();

  // Check label first with strong Chinese keywords & word-bounded English keywords
  if (
    /(动漫|番剧|新番|国漫|日漫|美漫|欧美漫|港漫|二次元|里番|ova|剧场版|漫画|声优)/i.test(lowerLabel) ||
    /\b(anime|dongman|bangumi|manga|hentai|ova)\b/i.test(lowerLabel)
  ) {
    return 'Anime';
  }
  if (
    /(动画片?|少儿|卡通|儿童|亲子|益智|早教)/.test(lowerLabel) ||
    /\b(cartoon|kids?|animation)\b/i.test(lowerLabel)
  ) {
    return 'Cartoon';
  }
  if (
    /(纪录片|记录片|纪实|探索|自然|人文|历史纪实)/.test(lowerLabel) ||
    /\b(documentary|documentaries|docu)\b/i.test(lowerLabel)
  ) {
    return 'Documentary';
  }
  if (
    /(国产剧|国产|大陆剧|内地剧|陆剧|华语剧|国剧|韩剧|韩国剧|日剧|日本剧|泰剧|泰国剧|港剧|香港剧|港台剧|台剧|台湾剧|新加坡剧|东南亚剧|短剧|微剧|爽剧|微短剧|竖屏剧|古装剧|仙侠剧|甜宠剧|言情剧|谍战剧|年代剧|家庭剧|悬疑剧|网剧|偶像剧|都市剧|军旅剧|宫斗剧|现代剧|乡村剧)/.test(
      lowerLabel
    ) ||
    /\b(asiandrama|asian\s*drama|c-?drama|k-?drama|j-?drama|thai-?drama|korean\s*drama|japanese\s*drama|chinese\s*drama|short\s*drama)\b/i.test(
      lowerLabel
    )
  ) {
    return 'AsianDrama';
  }
  if (
    /(美剧|欧美剧|英剧|俄剧|法剧|德剧|海外剧|电视剧|剧集|连续剧|新剧|热剧|综艺|大陆综艺|内地综艺|日韩综艺|欧美综艺|港台综艺|真人秀|脱口秀|访谈|晚会|演唱会|音乐综艺|情感综艺)/.test(
      lowerLabel
    ) ||
    /\b(tv\s*series|tv\s*shows?|series|drama|variety|reality|talk\s*show|western)\b/i.test(
      lowerLabel
    )
  ) {
    return 'TvSeries';
  }
  if (
    /(直播|电视台|电视频道|卫视频道|卫视|cctv|赛事直播|体育直播|电视直播|央视频道)/i.test(
      lowerLabel
    ) ||
    /\b(live|live\s*tv|iptv)\b/i.test(lowerLabel)
  ) {
    return 'Live';
  }
  if (
    /(电影|影片|大片|院线|动作片|喜剧片|爱情片|科幻片|恐怖片|惊悚片|悬疑片|犯罪片|战争片|奇幻片|冒险片|剧情片|武侠片|古装片|灾难片|歌舞片|伦理片|微电影|高分电影|豆瓣高分|4k电影|蓝光电影|新片|经典电影|热门电影|电影解说|预告片|记录电影|喜剧|动作|科幻|恐怖|惊悚|悬疑|犯罪|战争|奇幻|冒险|剧情|爱情|武侠|灾难|伦理|邵氏|港片|欧美大片|院线大片)/.test(
      lowerLabel
    ) ||
    /\b(movies?|films?|action|comedy|horror|thriller|sci-?fi|romance|fantasy|crime|mystery|war|adventure|western)\b/i.test(
      lowerLabel
    )
  ) {
    return 'Movie';
  }

  // Secondary check: URL path pinyin/English slugs
  for (const [re, type] of PINYIN_CATEGORY_MAP) {
    if (re.test(lowerHref)) return type;
  }

  return 'Others';
}

const MAX_AUTO_CATEGORIES = 40;

/**
 * Strong utility/non-category terms: if a label CONTAINS any of these, it is
 * rejected outright (prevents "观看历史", "APP下载", "我的收藏", "联系我们", etc.).
 */
const CATEGORY_NOISE_CONTAINS_RE =
  /(观看历史|播放历史|历史记录|观影记录|观影历史|最近观看|继续观看|观看记录|浏览记录|浏览历史|我的观看|我的收藏|我的追剧|我的订单|我的账户|我的主页|个人中心|用户中心|会员中心|会员充值|开通会员|购买会员|立即开通|升级会员|登录|登陆|注册|退出登录|注销账号|忘记密码|找回密码|下载|客户端|扫码|二维码|关注我们|联系我们|关于我们|意见反馈|问题反馈|在线客服|人工客服|帮助中心|常见问题|使用帮助|求片|留言板|免责声明|隐私政策|隐私条款|服务条款|使用条款|用户协议|版权声明|侵权投诉|友情链接|网站地图|站点地图|永久域名|最新域名|发布页|防迷路|收藏本站|设为主页|返回顶部|回到顶部|分享给|复制链接|切换语言|简体中文|繁体中文|夜间模式|深色模式|浅色模式|广告合作|商务合作|投放广告|赞助|打赏|招聘|加入我们|投屏|倍速|清晰度|全屏|换一换|加载更多|展开全部|收起|清空|清除历史|重置|取消|确认|确定|提交|搜索|\b(app|apk|ios|android|windows|macos|download|downloads|watch\s*history|play\s*history|continue\s*watching|recently\s*watched|login|sign\s*in|sign\s*up|register|logout|sign\s*out|privacy|terms|dmca|copyright|disclaimer|sitemap|feedback|contact\s*us|about\s*us|qr\s*code|vip\s*upgrade|recharge)\b)/i;

/**
 * Short or ambiguous words rejected only on EXACT match (after trimming decorations).
 */
const CATEGORY_NOISE_EXACT_RE =
  /^(首页|主页|网站首页|返回首页|推荐|今日推荐|精品推荐|全部|所有|全部影片|全部视频|全部剧集|更多|查看全部|查看更多|尾页|上一页|下一页|最新|最热|热门|排行|排行榜|热榜|榜单|评分|年份|地区|语言|类型|分类|排序|筛选|时间|人气|历史|记录|足迹|收藏|追剧|关注|订阅|消息|通知|设置|账户|账号|会员|充值|福利|活动|公告|资讯|新闻|动态|帮助|客服|关于|联系|反馈|版权|隐私|条款|协议|网址|分享|留言|首页推荐|正在热播|热播|更新|今日更新|本周更新|home|index|all|more|view\s*all|see\s*all|next|prev|previous|last|first|back|top|new|latest|hot|popular|trending|top\s*rated|ranking|rank|history|favorites?|favourites?|watchlist|bookmarks?|saved|collections?|account|profile|settings|member|vip|search|filter|sort|reset|clear|submit|cancel|ok|help|faq|support|contact|about|news|blog|notice|rss|feed|app|apk|pc|mac|hd|bd|4k|1080p|720p|fhd|uhd|(?:fenlei|leixing|pindao|lanmu|biaoqian|quyu|nianfen|zhuanti|type|cat|cate|sort|list|menu|nav|tab|item|vod|channel|show|slug|id)[_-]?\d*)$/i;

const EXTERNAL_SOCIAL_HOST_RE =
  /(?:^|\.)(?:t\.me|telegram\.me|telegram\.dog|discord\.gg|discord\.com|discordapp\.com|twitter\.com|x\.com|facebook\.com|fb\.com|instagram\.com|youtube\.com|youtu\.be|tiktok\.com|reddit\.com|theporndude\.com|patreon\.com|onlyfans\.com|fansly\.com|vk\.com|line\.me)$/i;

const EXTERNAL_SOCIAL_TITLE_RE =
  /^(?:telegram|discord|twitter|instagram|facebook|youtube|tiktok|follow\s*us|join\s*(?:our|us|telegram|discord)|官方群|电报群|交流群|联系我们)(?:\s*[([（【][^)\]）】]{1,20}[)\]）】])?$/i;

export function isExternalSocialOrPromoUrl(rawUrl: string, title?: string): boolean {
  const cleanUrl = (rawUrl || '').trim();
  if (title && EXTERNAL_SOCIAL_TITLE_RE.test(title.replace(/\s+/g, ' ').trim())) {
    return true;
  }
  if (!cleanUrl) return false;
  if (/^(?:mailto:|tg:|javascript:)/i.test(cleanUrl)) return true;
  try {
    const parsed = new URL(cleanUrl);
    if (EXTERNAL_SOCIAL_HOST_RE.test(parsed.hostname.toLowerCase())) return true;
  } catch {
    if (/(?:^|\/\/)(?:www\.)?(?:t\.me|telegram\.me|discord\.gg|twitter\.com|x\.com|facebook\.com|instagram\.com|youtube\.com|tiktok\.com|theporndude\.com)\b/i.test(cleanUrl)) {
      return true;
    }
  }
  return false;
}

/**
 * Strong non-category URL paths (auth, history, downloads, legal, detail/player pages, assets).
 */
const NON_CATEGORY_PATH_RE =
  /(\/(login|signin|sign-?in|signup|sign-?up|register|logout|signout|auth|oauth|account|user|member|profile|my|mine|center|ucenter|settings?|prefs?|preferences|history|watch-?history|play-?history|recent|continue|favorites?|favourites?|bookmark|collect|likes?|playlist|downloads?|app|apps|client|desktop|mobile|apk|ios|android|windows|mac|qrcode|qr|vip|pay|payment|checkout|order|recharge|subscribe|subscription|pricing|plan|billing|sponsor|donate|ad|ads|promo|help|faq|support|service|feedback|contact|about|privacy|policy|terms|tos|dmca|copyright|disclaimer|legal|sitemap|robots|rss|feed|news|blog|notice|announcement|gbook|guestbook|comment|message|msg|share|invite|referral|lang|language|search|vodsearch|voddetail|vodplay|detail|play|watch|video|episode|ep|player|embed|static|assets|api|cdn)(\/|$|\?|[-_.]|\.html)|^\/(?:categories|models|actress|actresses|actors|studios|labels|directors|tags|genres|stars|pornstars|cast|channels)\/?$|\.(m3u8|mp4|mpd|flv|mkv|avi|apk|exe|dmg|zip|rar|7z|pdf|jpg|jpeg|png|webp|gif|svg|css|js|ico|woff2?|ttf)(\?|$))/i;

const CATEGORY_URL_PATTERN_RE =
  /(\/(vodtype|vodshow|type|show|cat|category|genre|channel|list|label|tag|area|region|sort|class|frim|videos?|c|series|movies?|films?|tv|drama|anime|dongman|variety|documentary|short|dianying|dianshiju|zongyi|jilupian|duanju|guocanju|meiju|hanju|riju|gangju|taiju|oumeiju|korean|japanese|chinese|western|amateur|censored|uncensored|subtitle|subbed)(\/|$|\?|[-_]\d|\.html)|\/index\.php\/vod\/(type|show)\/)/i;

const CATEGORY_QUERY_PATTERN_RE =
  /[?&](t|type|type_id|tid|cat|category|genre|channel|class|area|cid|m=vod-type)=/i;

const EXTRA_CATEGORY_HINT_RE =
  /(奈飞|netflix|hbo|disney|迪士尼|漫威|marvel|dc|apple\s*tv|prime\s*video|豆瓣|高分|经典|冷门|合集|系列|剧场|午夜|热播剧|新番|里番|解说|体育|足球|篮球|音乐|演唱会|mv|搞笑|萌宠|美食|科技|游戏|财经|教育|公开课|有声|相声|小品|戏曲|曲艺|脱口秀|纪录|短片|微电影|4k专区|蓝光专区|欧美|日韩|港台|华语|内地|大陆|韩国|日本|泰国|美国|英国|香港|台湾|法国|德国|印度|\b(amateur|censored|uncensored|subtitle|subbed|english\s*sub|chinese\s*sub|asian|jav|vr)\b)/i;

const EXCLUDED_CATEGORY_ANCESTOR_RE =
  /(logo|brand|navbar-brand|site-logo|site-name|site-title|header-logo|user-menu|user-box|user-info|account|profile|avatar|login|auth|history|watch-?history|play-?history|download|app-?down|qrcode|footer|copyright|friend-?link|flink|social|share|comment|pagination|pager|breadcrumb|banner|swiper|carousel|notice|announcement|search-?box|search-?bar|lang-?switch|theme-?switch)/i;

export function cleanCategoryLabel(raw: string): string {
  return (raw || '')
    .replace(/\s+/g, ' ')
    .replace(/[\u200b-\u200f\ufeff]/g, '')
    // Strip trailing counters such as "(123)", "（88）", "[12]", "99+"
    .replace(/\s*[([（【]\s*\d+\+?\s*[)\]）】]\s*$/g, '')
    .replace(/\s+\d+\+\s*$/g, '')
    // Strip leading/trailing arrows, bullets, emojis & decorative symbols
    .replace(/^[\s>›»▸▶►→·•|｜—–\-+]+|[\s>›»▸▶►→·•|｜—–\-+]+$/g, '')
    .replace(/\s+(?:NEW|HOT)$/i, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    // Strip CMS/DOM slug prefixes & suffixes glued to CJK labels (e.g. "电影fenlei1", "fenlei1电影", "综艺type2", "动漫cat_3")
    .replace(
      /^\s*(?:fenlei|leixing|pindao|lanmu|biaoqian|quyu|nianfen|zhuanti|vodtype|vodshow|type|cat|category|class|sort|list|menu|nav|tab|item|vod|channel|show|cate|slug|id)[_-]?\d*\s*([\u4e00-\u9fff])/i,
      '$1'
    )
    .replace(
      /([\u4e00-\u9fff])\s*(?:fenlei|leixing|pindao|lanmu|biaoqian|quyu|nianfen|zhuanti|vodtype|vodshow|type|cat|category|class|sort|list|menu|nav|tab|item|vod|channel|show|cate|slug|id|sec|box|btn|col)[_-]?\d*\s*$/i,
      '$1'
    )
    // Strip generic trailing lowercase ASCII code + digits glued to CJK (e.g. "电影abc1", keeping 4K/3D/HD/HBO)
    .replace(/([\u4e00-\u9fff])\s*[a-z]{3,}[_-]?\d+\s*$/, '$1')
    // Strip trailing delimiter + numeric ID (e.g. "电影_1", "电影-2", "电影 1")
    .replace(/([\u4e00-\u9fff])[_-]\d+\s*$/, '$1')
    .replace(/([\u4e00-\u9fff])\s+\d{1,3}\s*$/, '$1')
    .trim();
}

function normalizeBrandToken(raw: string): string {
  return (raw || '')
    .toLowerCase()
    .replace(/[\s\-_|｜·•.。,，!！?？:：()（）[\]【】"'`]/g, '')
    .trim();
}

function buildSiteBrandTokens(
  $: cheerio.CheerioAPI,
  meta: {
    siteName?: string;
    ogSiteName?: string;
    cleanTitle?: string;
    domainHost?: string;
    domainSlug?: string;
  }
): Set<string> {
  const tokens = new Set<string>();
  const add = (val: string | undefined) => {
    if (!val) return;
    const norm = normalizeBrandToken(val);
    if (norm.length >= 2) tokens.add(norm);
    // Also strip trailing site descriptors ("官网", "首页", "在线观看") to catch variants like "星辰影院官网"
    const stripped = norm.replace(/(官方网站|官网|首页|在线观看|高清在线|免费看|最新地址|主站|备用站)$/g, '');
    if (stripped.length >= 2) tokens.add(stripped);
  };

  add(meta.siteName);
  add(meta.ogSiteName);
  add(meta.cleanTitle);
  add(meta.domainHost);
  add(meta.domainSlug);
  add($('meta[name="application-name"]').attr('content'));
  add($('meta[name="apple-mobile-web-app-title"]').attr('content'));
  $('header .logo, .navbar-brand, .site-logo, .site-title, .brand, header h1').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t && t.length <= 32) add(t);
  });

  // Never block core generic video category words even if a site literally names itself "电影"
  const protectedCore = [
    '电影',
    '电视剧',
    '剧集',
    '综艺',
    '动漫',
    '动画',
    '番剧',
    '短剧',
    '纪录片',
    '直播',
    '国产剧',
    '美剧',
    '韩剧',
    '日剧',
    '港剧',
    '台剧',
    '港台剧',
    '泰剧',
    '英剧',
    '国漫',
    '日漫',
    'movies',
    'movie',
    'tv',
    'series',
    'drama',
    'anime',
    'variety',
    'documentary',
    'live',
  ];
  for (const w of protectedCore) tokens.delete(w);

  return tokens;
}

function matchesSiteBrand(label: string, brandTokens: Set<string>): boolean {
  if (brandTokens.size === 0) return false;
  const norm = normalizeBrandToken(label);
  if (!norm) return false;
  if (brandTokens.has(norm)) return true;
  // Catch labels like "星辰影院APP" / "星辰影院-首页" / "ITalkBB TV 首页"
  for (const token of brandTokens) {
    if (token.length >= 3 && (norm === `${token}app` || norm === `${token}tv` || norm === `${token}hd`)) {
      return true;
    }
    if (token.length >= 4 && norm.includes(token) && norm.length <= token.length + 4) {
      return true;
    }
  }
  return false;
}

export function isNoiseCategoryLabel(
  rawText: string,
  options?: { brandTokens?: Set<string> }
): boolean {
  const text = cleanCategoryLabel(rawText);
  if (!text || text.length < 2 || text.length > 16) return true;
  if (/^\d+$/.test(text)) return true;
  if (/^(19|20)\d{2}s?年?$/.test(text)) return true;
  if (/^[a-zA-Z]$/.test(text)) return true;
  if (/https?:\/\/|\.(com|cn|net|org|tv|cc|io|xyz|vip|me|top|app)\b/i.test(text)) return true;
  if (/[|｜。！？?!]/.test(text)) return true;
  if (CATEGORY_NOISE_CONTAINS_RE.test(text)) return true;
  if (CATEGORY_NOISE_EXACT_RE.test(text)) return true;
  if (options?.brandTokens && matchesSiteBrand(text, options.brandTokens)) return true;
  return false;
}

export function proofreadCategories(
  categories: CategoryEntry[],
  siteInfo?: {
    name?: string;
    mainUrl?: string;
    extraBrandNames?: string[];
  }
): { categories: CategoryEntry[]; removedCount: number } {
  const brandTokens = new Set<string>();
  const addBrand = (val?: string) => {
    if (!val) return;
    const norm = normalizeBrandToken(val);
    if (norm.length >= 2) brandTokens.add(norm);
    const stripped = norm.replace(/(官方网站|官网|首页|在线观看|高清在线|免费看|最新地址|主站|备用站)$/g, '');
    if (stripped.length >= 2) brandTokens.add(stripped);
  };
  addBrand(siteInfo?.name);
  if (siteInfo?.mainUrl) {
    try {
      const host = new URL(siteInfo.mainUrl).hostname.replace(/^www\./, '');
      addBrand(host);
      addBrand(host.split('.')[0]);
    } catch {
      // ignore invalid url
    }
  }
  for (const extra of siteInfo?.extraBrandNames || []) addBrand(extra);

  const protectedCore = new Set([
    '电影',
    '电视剧',
    '剧集',
    '综艺',
    '动漫',
    '动画',
    '番剧',
    '短剧',
    '纪录片',
    '直播',
    '国产剧',
    '美剧',
    '韩剧',
    '日剧',
    '港剧',
    '台剧',
    '港台剧',
    '泰剧',
    '英剧',
    '国漫',
    '日漫',
    'movie',
    'movies',
    'tv',
    'series',
    'drama',
    'anime',
    'variety',
    'documentary',
    'live',
  ]);
  for (const core of protectedCore) brandTokens.delete(core);

  const seenLabels = new Set<string>();
  const seenPaths = new Set<string>();
  const cleaned: CategoryEntry[] = [];
  let removedCount = 0;

  for (const cat of categories) {
    const name = cleanCategoryLabel(cat.name);
    const path = (cat.path || '').trim() || '/';
    const isExplicitApiCategoryPath =
      /^\/(?:api\/)?proxy\.php\?action=home\b/i.test(path) ||
      /^\/api\.php\/provide\/vod\/?\?.*(?:ac=videolist|t=)/i.test(path);
    const invalidPath = path !== '/' && !isExplicitApiCategoryPath && NON_CATEGORY_PATH_RE.test(path);
    if (invalidPath || isNoiseCategoryLabel(name, { brandTokens })) {
      removedCount++;
      continue;
    }
    const labelKey = name.toLowerCase();
    if (seenLabels.has(labelKey) || (path !== '/' && seenPaths.has(path))) {
      removedCount++;
      continue;
    }
    seenLabels.add(labelKey);
    if (path !== '/') seenPaths.add(path);
    const tvType = classifyTvType(name, path);
    cleaned.push({
      name,
      path,
      tvType: tvType !== 'Others' ? tvType : cat.tvType,
    });
  }

  return { categories: cleaned.slice(0, MAX_AUTO_CATEGORIES), removedCount };
}

interface ScoredCategoryCandidate {
  name: string;
  path: string;
  tvType: TvType;
  score: number;
  tiers: Set<number>;
  order: number;
  isCleanTypeUrl: boolean;
}

function hasExcludedCategoryAncestor(el: cheerio.Cheerio<any>): boolean {
  if (el.attr('rel')?.toLowerCase().includes('home')) return true;
  let current: cheerio.Cheerio<any> = el;
  for (let depth = 0; depth < 6 && current.length > 0; depth++) {
    const tag = (current.get(0)?.tagName || '').toLowerCase();
    if (tag === 'footer') return true;
    const clsAndId = `${current.attr('class') || ''} ${current.attr('id') || ''}`;
    if (EXCLUDED_CATEGORY_ANCESTOR_RE.test(clsAndId)) return true;
    current = current.parent();
  }
  return false;
}

function extractCategoriesFromEmbeddedScripts(
  $: cheerio.CheerioAPI,
  baseUrl: string,
  register: (rawText: string, rawHref: string, tier: number, baseScore: number) => void
) {
  const origin = new URL(baseUrl).origin;
  const walkJson = (node: unknown, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 60)) walkJson(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    const listKeys = ['class', 'categories', 'categoryList', 'genres', 'channels', 'navList', 'menuList', 'typeList', 'tabs'];
    for (const key of listKeys) {
      const arr = rec[key];
      if (!Array.isArray(arr)) continue;
      for (const entry of arr.slice(0, 40)) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const label = String(e['type_name'] ?? e['name'] ?? e['title'] ?? e['label'] ?? '').trim();
        const urlVal = e['url'] ?? e['href'] ?? e['path'] ?? e['link'];
        const idVal = e['type_id'] ?? e['id'] ?? e['slug'];
        let href = '';
        if (typeof urlVal === 'string' && urlVal.trim()) {
          href = urlVal.trim();
        } else if (idVal !== undefined && idVal !== null && String(idVal).trim()) {
          href =
            key === 'class'
              ? `/index.php/vod/type/id/${encodeURIComponent(String(idVal))}.html`
              : `/?t=${encodeURIComponent(String(idVal))}`;
        }
        if (label && href) {
          const full = normalizeSafeUrl(href, baseUrl);
          if (full && full.startsWith(origin)) {
            register(label, full, 5, 45);
          }
        }
      }
    }
    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') walkJson(val, depth + 1);
    }
  };

  $('script#__NEXT_DATA__, script[type="application/json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw || raw.length > 500_000) return;
    try {
      walkJson(JSON.parse(raw));
    } catch {
      // ignore non-JSON scripts
    }
  });
}

function extractCategories(
  $: cheerio.CheerioAPI,
  baseUrl: string,
  meta?: {
    siteName?: string;
    ogSiteName?: string;
    cleanTitle?: string;
    domainHost?: string;
    domainSlug?: string;
  }
): CategoryEntry[] {
  const origin = new URL(baseUrl).origin;
  const brandTokens = buildSiteBrandTokens($, meta || {});
  const byLabel = new Map<string, ScoredCategoryCandidate>();
  const byPath = new Map<string, ScoredCategoryCandidate>();
  let orderCounter = 0;

  const registerCandidate = (
    rawText: string,
    rawHref: string,
    tier: number,
    baseScore: number,
    skipUrlCheck = false
  ) => {
    const text = cleanCategoryLabel(rawText);
    if (isNoiseCategoryLabel(text, { brandTokens })) return;

    const fullUrl = normalizeSafeUrl(rawHref, baseUrl);
    if (!fullUrl || !fullUrl.startsWith(origin)) return;

    const urlObj = new URL(fullUrl);
    const path = `${urlObj.pathname}${urlObj.search}`;
    if (path === '/' || path === '/index.html' || path === '/index.php') return;
    if (NON_CATEGORY_PATH_RE.test(path)) return;

    const matchesUrlPattern =
      CATEGORY_URL_PATTERN_RE.test(path) || CATEGORY_QUERY_PATTERN_RE.test(path);
    const tvType = classifyTvType(text, path);
    const hasSemanticHint = tvType !== 'Others' || EXTRA_CATEGORY_HINT_RE.test(text);

    if (skipUrlCheck && !matchesUrlPattern) return;
    if (!matchesUrlPattern && !hasSemanticHint) return;

    let score = baseScore;
    if (hasSemanticHint) score += 35;
    if (matchesUrlPattern) score += 25;
    const isCleanTypeUrl = /\/(vodtype|type|category|cat|channel|genre)\//i.test(path);
    if (isCleanTypeUrl) score += 5;

    if (score < 55) return;

    const labelKey = text.toLowerCase();
    const existingLabel = byLabel.get(labelKey);
    if (existingLabel) {
      existingLabel.tiers.add(tier);
      // Multi-tier confirmation bonus (e.g., appears in both nav and homepage section heading)
      existingLabel.score = Math.max(existingLabel.score, score) + (existingLabel.tiers.size > 1 ? 15 : 0);
      if (isCleanTypeUrl && !existingLabel.isCleanTypeUrl) {
        byPath.delete(existingLabel.path);
        existingLabel.path = path;
        existingLabel.isCleanTypeUrl = true;
        byPath.set(path, existingLabel);
      }
      if (existingLabel.tvType === 'Others' && tvType !== 'Others') {
        existingLabel.tvType = tvType;
      }
      return;
    }

    const existingPath = byPath.get(path);
    if (existingPath) {
      existingPath.tiers.add(tier);
      existingPath.score = Math.max(existingPath.score, score) + (existingPath.tiers.size > 1 ? 15 : 0);
      if (existingPath.tvType === 'Others' && tvType !== 'Others') {
        existingPath.tvType = tvType;
      }
      return;
    }

    const candidate: ScoredCategoryCandidate = {
      name: text,
      path,
      tvType,
      score,
      tiers: new Set([tier]),
      order: orderCounter++,
      isCleanTypeUrl,
    };
    byLabel.set(labelKey, candidate);
    byPath.set(path, candidate);
  };

  const registerAnchor = (el: cheerio.Cheerio<any>, tier: number, baseScore: number, requireUrlPattern: boolean) => {
    if (hasExcludedCategoryAncestor(el)) return;
    const cloned = el.clone();
    cloned
      .find(
        'sup, small, .badge, .count, .num, .icon, .iconfont, svg, i, [hidden], [aria-hidden="true"], .hidden, .hide, .sr-only, .visually-hidden, .sub, .sub-title, .en, .pinyin, .slug, .tips, .desc, .label-en, span[style*="display:none"], span[style*="display: none"]'
      )
      .remove();
    const text = cloned.text() || el.attr('aria-label') || el.attr('title') || '';
    const href = el.attr('href') || el.attr('data-href') || el.attr('data-url') || '';
    if (!href) return;
    registerCandidate(text, href, tier, baseScore, requireUrlPattern);
  };

  // Tier 1: Primary navigation & header menus
  const tier1 = $(
    'header nav a, nav a, .navbar a, .nav a, .menu a, .head-nav a, .nav-menu a, .nav-list a, .main-nav a, .top-nav a, .site-nav a, .pc-nav a, .mobile-nav a, .header-nav a, .header__nav a, .stui-header__menu a, .myui-header__menu a, .fed-navs-info a, [role="navigation"] a, [role="tablist"] [role="tab"], [role="tablist"] a'
  );
  tier1.each((_, el) => registerAnchor($(el), 1, 50, false));

  // Tier 1b: Dropdown nav toggles with href="#" paired with their first valid submenu link
  $('.header__nav-item, li.dropdown, .nav-item, .menu-item').each((_, liEl) => {
    const item = $(liEl);
    if (hasExcludedCategoryAncestor(item)) return;
    const toggle = item.children('a.dropdown-toggle, a[data-toggle="dropdown"], a[data-bs-toggle="dropdown"]').first();
    if (toggle.length === 0) return;
    const toggleHref = (toggle.attr('href') || '').trim();
    if (toggleHref && toggleHref !== '#' && !/^javascript:/i.test(toggleHref)) return;
    const cloned = toggle.clone();
    cloned.find('sup, small, .badge, .count, .icon, svg, i').remove();
    const label = cloned.text() || toggle.attr('aria-label') || toggle.attr('title') || '';
    const firstChildHref = item
      .find('.dropdown-menu a[href], .sub-menu a[href], ul a[href]')
      .toArray()
      .map((a) => ($(a).attr('href') || '').trim())
      .find((h) => h && h !== '#' && !/^javascript:/i.test(h));
    if (label && firstChildHref) {
      registerCandidate(label, firstChildHref, 1, 50, false);
    }
  });

  // Tier 2: Sub-nav, dropdowns, filter/sort/tag/channel bars & side menus
  const tier2 = $(
    '.sub-nav a, .subnav a, .dropdown-menu a, .category a, .category-list a, .cate a, .cate-list a, .filter a, .filter-list a, .module-tab a, .module-tab-item, .tabs a, .tab-list a, .sort a, .type-list a, .vod-type a, .tag-list a, .channel a, .channel-list a, .genre a, .genre-list a, .grid-items a, .stui-screen__list a, .myui-screen__list a, .fed-screen-list a, aside a'
  );
  tier2.each((_, el) => registerAnchor($(el), 2, 40, false));

  // Tier 3: Homepage section headings paired with "更多 / 查看全部" links
  const sectionHeads = $(
    '.module-heading, .box-head, .mod-head, .section-head, .section-title, .title-bar, .panel-head, .stui-pannel__head, .myui-panel__head, section h2, section h3'
  );
  sectionHeads.each((_, el) => {
    const head = $(el);
    if (hasExcludedCategoryAncestor(head)) return;
    const links = head.find('a[href]');
    if (links.length === 0) return;
    // Try direct named category links inside heading first
    links.each((__, linkEl) => registerAnchor($(linkEl), 3, 32, false));
    // If link text is "更多/全部", pair it with the heading title itself (e.g., <h2>国产剧 <a href="/vodtype/13.html">更多</a></h2>)
    const clonedHead = head.clone();
    clonedHead.find('a, sup, small, .badge, .count, .more, svg, i').remove();
    const headingLabel = cleanCategoryLabel(clonedHead.text());
    if (headingLabel && !isNoiseCategoryLabel(headingLabel, { brandTokens })) {
      const moreLink = links
        .toArray()
        .find((a) => /(更多|全部|more|all|view)/i.test($(a).text()));
      const href = moreLink ? $(moreLink).attr('href') || '' : links.first().attr('href') || '';
      if (href) {
        registerCandidate(headingLabel, href, 3, 34, false);
      }
    }
  });

  // Tier 4: Full-page scan for CMS / semantic category URLs (recovers non-standard layouts)
  $('a[href], [data-href], [data-url]').each((_, el) => registerAnchor($(el), 4, 25, true));

  // Tier 5: Embedded JSON payloads (__NEXT_DATA__ / application/json)
  extractCategoriesFromEmbeddedScripts($, baseUrl, (text, href, tier, baseScore) => {
    registerCandidate(text, href, tier, baseScore, false);
  });

  const ranked = Array.from(byLabel.values())
    .sort((a, b) => {
      // Keep Tier 1 primary nav order high, otherwise sort by confidence score
      const aPrimary = a.tiers.has(1) ? 1 : 0;
      const bPrimary = b.tiers.has(1) ? 1 : 0;
      if (aPrimary !== bPrimary) return bPrimary - aPrimary;
      if (b.score !== a.score) return b.score - a.score;
      return a.order - b.order;
    })
    .slice(0, MAX_AUTO_CATEGORIES)
    .map(({ name, path, tvType }) => ({ name, path, tvType }));

  if (ranked.length === 0) {
    ranked.push({ name: '最新更新', path: '/', tvType: 'Movie' });
  }

  return ranked;
}

interface DetectedSearchInfo {
  template: string;
  method: 'GET' | 'POST';
  paramName?: string;
}

function detectSearchInfo($: cheerio.CheerioAPI, baseUrl: string): DetectedSearchInfo {
  const forms = $('form');
  for (let i = 0; i < forms.length; i++) {
    const form = forms.eq(i);
    const input = form
      .find(
        'input[type="search"], input[name="wd"], input[name="searchword"], input[name="keyword"], input[name="keywords"], input[name="kw"], input[name="s"], input[name="q"], input[name="k"], input[name="key"], input[name="search"], input[name="query"], input[name="title"], input[name="name"], input[placeholder*="搜索"], input[placeholder*="片名"], input[placeholder*="影片"], input[placeholder*="关键词"], input[placeholder*="电影"], input[placeholder*="剧"], input[placeholder*="Search" i], input[placeholder*="keyword" i], input[placeholder*="movie" i]'
      )
      .first();

    if (input.length > 0) {
      const paramName = (input.attr('name') || 'q').trim();
      const rawMethod = (form.attr('method') || 'GET').trim().toUpperCase();
      const method: 'GET' | 'POST' = rawMethod === 'POST' ? 'POST' : 'GET';
      const actionRaw = (form.attr('action') || '').trim();
      if (!actionRaw || actionRaw === '#' || actionRaw.startsWith('javascript:')) {
        if (/searchword/i.test(paramName)) {
          return { template: `/search.php?searchword={query}`, method, paramName };
        }
        if (/^wd$/i.test(paramName)) {
          return { template: `/index.php/vod/search.html?wd={query}`, method, paramName };
        }
        return { template: `/search?${paramName}={query}`, method, paramName };
      }
      const resolved = normalizeSafeUrl(actionRaw, baseUrl);
      if (resolved) {
        const parsed = new URL(resolved);
        // Handle MacCMS rewrite forms such as action="/search/-------------.html" or action="/vodsearch/-------------.html"
        const dashActionMatch = parsed.pathname.match(/^(\/(?:vodsearch|vsearch|search|so)\/)(-{5,}\.html)$/i);
        if (dashActionMatch && method === 'GET') {
          return {
            template: `${dashActionMatch[1]}{query}${dashActionMatch[2]}`,
            method: 'GET',
            paramName,
          };
        }
        const sep = parsed.search ? '&' : '?';
        return {
          template: `${parsed.pathname}${parsed.search}${sep}${paramName}={query}`,
          method,
          paramName,
        };
      }
      return { template: `/?${paramName}={query}`, method, paramName };
    }
  }

  // Fallback heuristics for common CMS search patterns in HTML / scripts / links
  const html = $.html();
  const vodSearchJsRe = /['"](\/(?:vodsearch|vsearch|search|so)\/)['"]\s*\+\s*[^+;\n]+\+\s*['"](-+[^'"]*\.html)['"]/i;
  const jsMatch = html.match(vodSearchJsRe);
  if (jsMatch?.[1] && jsMatch?.[2]) {
    return { template: `${jsMatch[1]}{query}${jsMatch[2]}`, method: 'GET', paramName: 'wd' };
  }
  if (/\/(?:vodsearch|vsearch|search)\/-{5,}\.html/i.test(html)) {
    const m = html.match(/(\/(?:vodsearch|vsearch|search)\/(-{5,}\.html))/i);
    if (m?.[1] && m?.[2]) {
      const prefix = m[1].slice(0, m[1].length - m[2].length);
      return { template: `${prefix}{query}${m[2]}`, method: 'GET', paramName: 'wd' };
    }
  }
  if (/\/index\.php\/vod\/search\/wd\//i.test(html)) {
    return { template: '/index.php/vod/search/wd/{query}.html', method: 'GET', paramName: 'wd' };
  }
  if (/\/vod\/search|vodsearch|index\.php\/vod|player_aaaa|stui-vodlist|module-item|hl-list-item|public-list-box/i.test(html)) {
    return { template: '/index.php/vod/search.html?wd={query}', method: 'GET', paramName: 'wd' };
  }
  if (/search\.php\?searchword=|seacms/i.test(html)) {
    return { template: '/search.php?searchword={query}', method: 'GET', paramName: 'searchword' };
  }
  if (/wp-content|dooplay/i.test(html)) {
    return { template: '/?s={query}', method: 'GET', paramName: 's' };
  }
  const searchLink = $('a[href*="search" i]').first().attr('href') || '';
  if (searchLink) {
    const resolved = normalizeSafeUrl(searchLink, baseUrl);
    if (resolved) {
      const parsed = new URL(resolved);
      if (parsed.pathname && parsed.pathname !== '/') {
        const sep = parsed.search ? '&' : '?';
        return { template: `${parsed.pathname}${parsed.search}${sep}q={query}`, method: 'GET', paramName: 'q' };
      }
    }
  }
  return { template: '/search?q={query}', method: 'GET', paramName: 'q' };
}

const PLACEHOLDER_IMG_RE = /(?:default[-_]?(?:cover|poster|thumb|image|img)|no[-_]?(?:image|cover|poster)|placeholder|loading\.(?:gif|png|jpg)|blank\.(?:gif|png))/i;

function extractImageFromNode($: cheerio.CheerioAPI, imgEl: cheerio.Cheerio<any>, baseUrl: string): {
  url: string;
  attr: string;
} {
  const attrs = ['data-original', 'data-src', 'data-lazy-src', 'src'];
  let fallback: { url: string; attr: string } | null = null;
  for (const attr of attrs) {
    const val = imgEl.attr(attr);
    const safe = normalizeSafeUrl(val, baseUrl);
    if (safe) {
      if (PLACEHOLDER_IMG_RE.test(safe)) {
        if (!fallback) fallback = { url: safe, attr };
        continue;
      }
      return { url: safe, attr };
    }
  }
  const style = imgEl.attr('style') || '';
  const bgMatch = style.match(/url\(['"]?([^'")]+)['"]?\)/i);
  if (bgMatch?.[1]) {
    const safe = normalizeSafeUrl(bgMatch[1], baseUrl);
    if (safe && !PLACEHOLDER_IMG_RE.test(safe)) return { url: safe, attr: 'style' };
  }
  return fallback || { url: '', attr: 'src' };
}

// Exact single-phrase UI chrome / nav / action labels (anchored so titles like "Cancel My Wedding" stay safe)
const CARD_TITLE_NOISE_RE =
  /^(?:trailer|teaser|play|play\s*now|watch|watch\s*(?:now|the\s*trailer|online|free)|preview|more|read\s*more|load\s*more|show\s*more|show\s*less|view\s*all|see\s*all|details?|view\s*details?|download|upload|share|save|delete|edit|apply|reset|filter|sort|submit|cancel|confirm|dismiss|close|ok|okay|yes|no|retry|continue|back|go\s*back|next|prev|previous|next\s*page|previous\s*page|loading\.{0,3}|please\s*wait\.{0,3}|skip(?:\s*ad)?|advertisement|sponsored|promoted|register|registration|login|log\s*in|sign\s*in|sign\s*up|logout|log\s*out|sign\s*out|password|username|email|account|my\s*account|profile|settings|preferences|notifications?|inbox|messages?|bookmarks?|favorites?|favourites?|history|watchlist|subscribe|unsubscribe|premium|vip|upgrade|pricing|billing|checkout|donate|donation|home|menu|search|categories|tags?|actors?|models?|genres?|studios?|labels?|series|rankings?|popular|trending|latest|newest|featured|recommended|random|about|contact|help|faq|support|feedback|report|abuse|legal|privacy|terms|policy|cookies?|disclaimer|copyright|dmca|sitemap|rss|feed|blog|news|press|careers?|partners?|affiliates?|advertise|advertising|webmasters?|developers?|api|language|languages|english|japanese|chinese|korean|thai|vietnamese|indonesian|malay|german|french|spanish|portuguese|russian|español|français|deutsch|日本語|한국어|中文|简体中文|繁體中文|英文|英语|日文|日语|韩文|韩语|字幕|中字|无码|有码|预告|预告片|播放|立即播放|观看|马上观看|详情|查看|查看详情|更多|加载更多|展开|收起|收藏|下载|分享|提交|取消|确定|确认|关闭|返回|重试|继续|上一页|下一页|跳过|跳过广告|广告|推广|登录|登入|登出|退出|注册|密码|账号|账户|设置|关于|联系|帮助|客服|反馈|举报|投诉|版权|声明|隐私|条款|协议|首页|菜单|搜索|分类|标签|排行|最新|热门|推荐|历史|订阅|会员|赞助|友链)$/i;

// Unambiguous auth/account/legal/copyright/footer/age-gate/anti-bot/UI phrases matched anywhere
const UI_OR_ACCOUNT_NOISE_RE =
  /(?:\blogin\s+to\s+(?:your\s+)?account\b|\blog\s*in\s+to\b|\bsign\s*in\s+to\b|\bsign\s*up\s+(?:for|now|free)\b|\bcreate\s+(?:an?\s+)?account\b|\bregister\s+(?:an?\s+account|now|for\s+free)\b|\bforgot\s+(?:your\s+)?password\b|\breset\s+(?:your\s+)?password\b|\bchange\s+(?:your\s+)?password\b|\bconfirm\s+(?:your\s+)?password\b|\benter\s+(?:your\s+)?password\b|\bpassword\s+(?:required|reset|recovery|incorrect|mismatch)\b|\bremember\s+me\b|\bkeep\s+me\s+(?:logged|signed)\s+in\b|\bmy\s+account\b|\baccount\s+(?:settings?|verification|recovery|center|suspended|locked)\b|\bmanage\s+(?:your\s+)?account\b|\buser\s+(?:center|profile|panel|dashboard|agreement)\b|\bmember(?:s)?\s+(?:login|area|center|only|access)\b|\bnot\s+a\s+member\b|\balready\s+have\s+an\s+account\b|\bdon['’]?t\s+have\s+an\s+account\b|\bcontinue\s+with\s+(?:google|apple|facebook|twitter|github)\b|\bverification\s+code\b|\btwo[- ]factor\b|\bemail\s+address\b|\bcopyright\b|©|\ball\s+rights\s+reserved\b|\b18\s*u\.?\s*s\.?\s*c\.?\b|\b2257\s+(?:compliance|statement|record)\b|\bcompliance\s+statement\b|\bprivacy\s+(?:policy|notice|statement|settings?)\b|\bterms\s+(?:of\s+(?:service|use)|and\s+conditions|&\s*conditions)\b|\bend[- ]user\s+license\b|\beula\b|\blegal\s+(?:notice|disclaimer|information)\b|\bdisclaimer\b|\bdmca\b|\btakedown\s+(?:notice|request)\b|\breport\s+(?:abuse|content|violation|issue|bug|error)\b|\bcookie\s+(?:settings?|policy|consent|preferences?|notice|banner)\b|\baccept\s+(?:all\s+)?cookies?\b|\bmanage\s+cookies?\b|\bgdpr\b|\bsite\s*map\b|\brss\s+feed\b|\bcontact\s+us\b|\babout\s+us\b|\bhelp\s+center\b|\bsupport\s+center\b|\bcustomer\s+(?:support|service)\b|\bfrequently\s+asked\s+questions\b|\bsubmit\s+feedback\b|\badvertise\s+(?:on|with\s+us)\b|\byour\s+banner\s+here\b|\bplace\s+your\s+ad\b|\bbuy\s+ads?\b|\bmedia\s+kit\b|\bwork\s+with\s+us\b|\bpartner\s+program\b|\baffiliate\s+program\b|\bfollow\s+us\s+on\b|\bjoin\s+our\s+(?:telegram|discord|group|channel)\b|\bbookmark\s+us\b|\badd\s+to\s+bookmarks\b|\b(?:download|install|get)\s+(?:the|our)\s+app\b|\bmobile\s+app\b|\bage\s+verification\b|\bverify\s+(?:your\s+age|you\s+are\s+(?:human|18))\b|\bare\s+you\s+(?:over\s+|at\s+least\s+)?18\b|\bi\s+am\s+(?:over\s+|at\s+least\s+)?18\b|\b18\+\s*only\b|\badults?\s+only\b|\bparental\s+control\b|\benable\s+(?:javascript|cookies)\b|\bjavascript\s+(?:is\s+)?required\b|\bbrowser\s+(?:is\s+)?not\s+supported\b|\bchecking\s+your\s+browser\b|\bjust\s+a\s+moment\b|\bsecurity\s+(?:check|verification)\b|\bcloudflare\b|\bddos\s+protection\b|\baccess\s+denied\b|\bpage\s+not\s+found\b|\b404\s+not\s+found\b|\b50[023]\s+(?:internal|bad|service)\b|\bno\s+results?\s+found\b|\bnothing\s+found\b|\bsomething\s+went\s+wrong\b|\berror\s+occurred\b|\bplease\s+try\s+again\b|\bback\s+to\s+top\b|\bscroll\s+to\s+top\b|\bskip\s+this\s+ad\b|\bsponsored\s+content\b|\bnewsletter\s+signup\b|\bsubscribe\s+to\s+(?:our|updates|newsletter)\b|\bpassword\b|\bregister\s+account\b|登录(?:账号|账户|您的账号|会员)?|立即登录|会员登录|免费注册|注册账号|用户注册|会员注册|忘记密码|找回密码|重置密码|修改密码|记住我|验证码|退出登录|注销账号|我的账号|会员中心|个人中心|账户设置|账号设置|版权所有|版权声明|保留所有权利|免责声明|隐私政策|隐私条款|隐私声明|服务条款|使用条款|用户协议|法律声明|站点地图|网站地图|联系我们|关于我们|帮助中心|常见问题|意见反馈|侵权投诉|年龄验证|未满\s*18\s*岁|已满\s*18\s*岁|安全验证|人机验证|请开启\s*javascript|访问被拒绝|页面不存在|暂无相关?内容|没有找到|返回顶部|广告投放|广告合作|商务合作|广告位|友情链接|下载\s*app|客户端下载|官方频道|ログイン|ログアウト|新規登録|会員登録|パスワード|プライバシーポリシー|利用規約|著作権)/i;

const NON_VIDEO_CARD_PATH_RE =
  /\/(?:login|signin|sign-?in|signup|sign-?up|register|registration|logout|signout|sign-?out|auth|oauth|account|accounts|password|forgot-?password|reset-?password|change-?password|verify|verification|otp|2fa|age-?verify|privacy|terms|policy|legal|copyright|2257|dmca|disclaimer|takedown|sitemap|contact|about|help|faq|support|feedback|report|abuse|advertise|advertising|banner|sponsor|sponsored|affiliate|affiliates|partner|partners|careers|press|donate|donation|vip|pricing|subscribe|unsubscribe|upgrade|billing|checkout|cookie|cookies|gdpr|settings|preferences|profile|notifications?|messages?|inbox|bookmarks?|watchlist|history|rss|feed|download-?app|mobile-?app|cdn-cgi)(?:\/|$|\?|[-_.]|\.html?)/i;

/**
 * Returns true if a URL path clearly belongs to auth, legal, account, footer, or utility pages rather than a video.
 */
export function isNonVideoCardUrl(rawUrl: string): boolean {
  if (!rawUrl) return false;
  try {
    if (/^https?:\/\//i.test(rawUrl)) {
      return NON_VIDEO_CARD_PATH_RE.test(new URL(rawUrl).pathname);
    }
  } catch {
    // fall through to raw check
  }
  return NON_VIDEO_CARD_PATH_RE.test(rawUrl);
}

/**
 * Returns true if a card title is UI chrome, action button, auth prompt, copyright/legal notice,
 * or ad/footer copy (e.g. "Login to your account", "Copyright", "Password", "Register") rather than a video title.
 */
export function isUiOrAccountNoiseTitle(title: string): boolean {
  const clean = (title || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  // Pure symbols, punctuation, copyright year stamps like "© 2026", or bare numbers
  if (/^[\s©®™℗\d.,:/\\|•·\-–—_()[\]{}!?]+$/i.test(clean)) return true;
  return CARD_TITLE_NOISE_RE.test(clean) || UI_OR_ACCOUNT_NOISE_RE.test(clean);
}

function pickBestCardTitle(
  item: cheerio.Cheerio<any>,
  selectorStr: string,
  linkEl: cheerio.Cheerio<any>,
  imgEl: cheerio.Cheerio<any>
): string {
  const clean = (s?: string) => (s || '').replace(/\s+/g, ' ').trim();
  const isUsable = (s: string) => s.length >= 2 && !isUiOrAccountNoiseTitle(s);

  // 1. Prefer heading/title class nodes before generic a[title] (avoids matching hover trailer buttons)
  const headingNodes = item.find('.card__title, .module-poster-item-title, .module-card-item-title, .hl-item-title, .title, .name, h1, h2, h3, h4');
  for (let i = 0; i < headingNodes.length; i++) {
    const el = headingNodes.eq(i);
    const t = clean(el.text()) || clean(el.attr('title'));
    if (isUsable(t)) return t;
  }

  // 2. Try pattern-configured title selector nodes while skipping trailer/action links
  try {
    const matched = item.find(selectorStr);
    for (let i = 0; i < matched.length; i++) {
      const el = matched.eq(i);
      const cls = el.attr('class') || '';
      if (/trailer|share|bookmark|fav|like|vote|play-btn|login|auth|modal/i.test(cls) || el.attr('data-trailer')) continue;
      const t = clean(el.attr('title')) || clean(el.text());
      if (isUsable(t)) return t;
    }
  } catch {
    // ignore invalid selector
  }

  // 3. Fallback to primary detail link or poster alt
  for (const cand of [
    clean(linkEl.attr('title')),
    clean(imgEl.attr('alt')),
    clean(linkEl.text()),
  ]) {
    if (isUsable(cand)) return cand;
  }
  return '';
}

function pickBestCardLink(
  $: cheerio.CheerioAPI,
  item: cheerio.Cheerio<any>,
  linkSelector: string,
  baseUrl: string
): { el: cheerio.Cheerio<any>; href: string } {
  if (item.is('a')) {
    const selfHref = normalizeSafeUrl(item.attr('href'), baseUrl);
    if (isExternalSocialOrPromoUrl(selfHref) || NON_VIDEO_CARD_PATH_RE.test(selfHref)) {
      return { el: item, href: '' };
    }
    return { el: item, href: selfHref };
  }
  const links = item.find(linkSelector);
  for (let i = 0; i < links.length; i++) {
    const el = links.eq(i);
    const rawHref = (el.attr('href') || '').trim();
    const cls = el.attr('class') || '';
    if (!rawHref || rawHref === '#' || /^javascript:/i.test(rawHref)) continue;
    if (/trailer|share|bookmark|fav|like|vote|login|auth/i.test(cls) || el.attr('data-trailer')) continue;
    if (NON_VIDEO_CARD_PATH_RE.test(rawHref)) continue;
    const href = normalizeSafeUrl(rawHref, baseUrl);
    if (href && !isExternalSocialOrPromoUrl(href) && !NON_VIDEO_CARD_PATH_RE.test(href)) {
      return { el, href };
    }
  }
  const first = links.first();
  const fallbackHref = normalizeSafeUrl(first.attr('href'), baseUrl);
  if (isExternalSocialOrPromoUrl(fallbackHref) || NON_VIDEO_CARD_PATH_RE.test(fallbackHref)) {
    return { el: first, href: '' };
  }
  return { el: first, href: fallbackHref };
}

function detectCardsAndSelectors(
  $: cheerio.CheerioAPI,
  baseUrl: string
): {
  cmsType: string;
  selectors: ExtractedSelectors;
  sampleItems: SampleVideoItem[];
  matchedCardCount: number;
} {
  const htmlRaw = $.html();
  let bestScore = -1;
  let bestCms = '通用视频站';
  let bestSelectors: ExtractedSelectors = {
    listItem: 'article, .video-item, .movie-card',
    title: 'h3, h2, .title, a[title]',
    link: 'a[href]',
    poster: 'img',
    posterAttr: 'src',
    badge: '.badge, .quality, .note',
    episodeItem: '.episode-list a, .module-play-list a, ul.episodes li a',
    playerIframe: 'iframe[src*="player"], iframe[src*="embed"], video source',
  };
  let bestSamples: SampleVideoItem[] = [];
  let bestCount = 0;

  for (const pattern of KNOWN_CARD_PATTERNS) {
    const nodes = $(pattern.listItem);
    if (nodes.length < 2) continue;

    let withTitle = 0;
    let withLink = 0;
    let withPoster = 0;
    let videoHrefHits = 0;
    let detectedAttr = pattern.posterAttr;
    const samples: SampleVideoItem[] = [];

    nodes.each((idx, node) => {
      const item = $(node);
      const { el: linkEl, href } = pickBestCardLink($, item, pattern.link, baseUrl);
      const imgEl = item.find(pattern.poster).first();
      const rawTitle = pickBestCardTitle(item, pattern.title, linkEl, imgEl);
      const imgInfo = extractImageFromNode($, imgEl, baseUrl);
      const badgeText = item.find(pattern.badge).first().text().replace(/\s+/g, ' ').trim();

      if (rawTitle) withTitle++;
      if (href) {
        withLink++;
        if (VIDEO_PATH_RE.test(href)) videoHrefHits++;
      }
      if (imgInfo.url) {
        withPoster++;
        detectedAttr = imgInfo.attr;
      }

      if (
        idx < 24 &&
        samples.length < 8 &&
        rawTitle &&
        href &&
        !isUiOrAccountNoiseTitle(rawTitle) &&
        !NON_VIDEO_CARD_PATH_RE.test(href) &&
        !isExternalSocialOrPromoUrl(href, rawTitle)
      ) {
        samples.push({
          title: rawTitle.slice(0, 80),
          url: href,
          posterUrl: imgInfo.url,
          badge: badgeText.slice(0, 28),
        });
      }
    });

    const score =
      Math.min(nodes.length, 30) * 2 +
      withTitle * 3 +
      withLink * 3 +
      withPoster * 4 +
      videoHrefHits * 2;

    if (score > bestScore && samples.length > 0) {
      bestScore = score;
      bestCms = pattern.cmsHint;
      bestCount = nodes.length;
      bestSamples = samples;
      bestSelectors = {
        listItem: pattern.listItem,
        title: pattern.title,
        link: pattern.link,
        poster: pattern.poster,
        posterAttr: detectedAttr,
        badge: pattern.badge,
        episodeItem:
          pattern.cmsHint === 'MacCMS / 苹果CMS'
            ? '.module-play-list-link, .stui-content__playlist a, .myui-content__list a'
            : '.episodios a, .episode-list a, .ep-list a',
        playerIframe: 'iframe[src], video source[src]',
      };
    }
  }

  // Generic structural fallback: scan repeating <li> or <article> or <div> elements containing both <a> and <img>
  if (bestSamples.length === 0) {
    const EXCLUDED_CLASS_RE = /(banner|slider|swiper|carousel|hero|slick|owl|nav|menu|header|footer|sidebar|breadcrumb|logo|avatar|icon|share|social|comment|ad-|ads|promo|sponsor|modal|popup|dialog|tab-)/i;
    const classCounts = new Map<string, number>();
    $('li, article, div').each((_, el) => {
      const node = $(el);
      if (node.closest('header, nav, footer').length > 0) return;
      if (node.find('a[href]').length === 0 || node.find('img').length === 0) return;
      if (node.find('img').length > 3) return;
      const rawClass = node.attr('class') || '';
      if (EXCLUDED_CLASS_RE.test(rawClass)) return;
      const cls = rawClass
        .trim()
        .split(/\s+/)
        .filter((c) => c && !/^(col-|grid|flex|w-|h-|p-|m-|bg-|text-|row|container)/.test(c))[0];
      const key = cls ? `${el.tagName.toLowerCase()}.${cls}` : el.tagName.toLowerCase();
      classCounts.set(key, (classCounts.get(key) || 0) + 1);
    });

    let topSelector = '';
    let topCount = 0;
    for (const [sel, count] of classCounts.entries()) {
      if (count > topCount && count >= 2) {
        topSelector = sel;
        topCount = count;
      }
    }

    if (topSelector) {
      const samples: SampleVideoItem[] = [];
      let detectedAttr = 'src';
      $(topSelector).each((idx, el) => {
        if (samples.length >= 8) return;
        const item = $(el);
        const linkEl = item.find('a[href]').first();
        const href = normalizeSafeUrl(linkEl.attr('href'), baseUrl);
        const title = (
          item.find('h1, h2, h3, h4, .title').first().text() ||
          linkEl.attr('title') ||
          item.find('img').first().attr('alt') ||
          linkEl.text() ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim();
        const imgInfo = extractImageFromNode($, item.find('img').first(), baseUrl);
        if (imgInfo.url) detectedAttr = imgInfo.attr;

        if (
          title &&
          href &&
          !isUiOrAccountNoiseTitle(title) &&
          !NON_VIDEO_CARD_PATH_RE.test(href) &&
          !isExternalSocialOrPromoUrl(href, title)
        ) {
          samples.push({
            title: title.slice(0, 80),
            url: href,
            posterUrl: imgInfo.url,
            badge: '',
          });
        }
      });

      if (samples.length > 0) {
        bestCount = topCount;
        bestSamples = samples;
        bestSelectors = {
          ...bestSelectors,
          listItem: topSelector,
          posterAttr: detectedAttr,
        };
      }
    }
  }

  // Enhance CMS fingerprint detection from raw HTML signatures
  if (/maccms|player_aaaa|mac_url|stui-vodlist|module-item/i.test(htmlRaw)) {
    bestCms = 'MacCMS / 苹果CMS';
  } else if (/dooplay|wp-content\/themes\/dooplay/i.test(htmlRaw)) {
    bestCms = 'WordPress / DooPlay';
  } else if (/__NEXT_DATA__|next\/static/i.test(htmlRaw)) {
    bestCms = 'Next.js 动态站点';
  }

  return {
    cmsType: bestCms,
    selectors: bestSelectors,
    sampleItems: bestSamples,
    matchedCardCount: bestCount,
  };
}

function detectStreamHints($: cheerio.CheerioAPI, rawHtml: string, baseUrl: string): StreamHints {
  const hasM3u8 = /\.m3u8\b|application\/x-mpegurl|hls\.js/i.test(rawHtml);
  const hasMp4 = /\.mp4\b|<video\b/i.test(rawHtml);
  const iframeHosts = new Set<string>();

  $('iframe[src], iframe[data-src]').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || '';
    const resolved = normalizeSafeUrl(src, baseUrl);
    if (resolved) {
      try {
        iframeHosts.add(new URL(resolved).hostname);
      } catch {
        // ignore invalid iframe host
      }
    }
  });

  let playerPattern = '播放页五级自动解析（player_aaaa / <video> / .m3u8 / iframe / WebView）';
  if (/player_aaaa\s*=/.test(rawHtml)) {
    playerPattern = 'MacCMS player_aaaa JSON 变量解析';
  } else if (hasM3u8) {
    playerPattern = 'HLS (.m3u8) 直链正则提取';
  } else if (iframeHosts.size > 0) {
    playerPattern = `Iframe 嵌套播放器 (${Array.from(iframeHosts).slice(0, 2).join(', ')})`;
  } else if (hasMp4) {
    playerPattern = 'HTML5 <video> MP4 源标签提取';
  }

  return {
    hasM3u8,
    hasMp4,
    iframeHosts: Array.from(iframeHosts).slice(0, 5),
    playerPattern,
  };
}

function detectEpisodeSelector($: cheerio.CheerioAPI): string | null {
  const candidates = [
    '.module-play-list-link',
    '.hl-plays-list a',
    '.anthology-list-play a',
    '.stui-content__playlist a',
    '.myui-content__list a',
    '.fed-play-item a',
    '.episodios a',
    '.episode-list a',
    '.ep-list a',
    '.play-list a',
    'a[href*="/vodplay/"]',
    'a[href*="/player/"]',
    'a[href*="/play/"]',
  ];
  for (const sel of candidates) {
    if ($(sel).length >= 1) {
      return sel;
    }
  }
  return null;
}

/**
 * Decodes a Base64 + cycling-key XOR obfuscated HTML/JSON payload commonly used by
 * AJAX video player endpoints (e.g. `{ player_enc, next_pt, next_pk }` + `window.__pk`).
 */
export function xorDecryptBase64(encoded: string, key = ''): string {
  if (!encoded) return '';
  try {
    const binary =
      typeof Buffer !== 'undefined'
        ? Buffer.from(encoded, 'base64').toString('binary')
        : atob(encoded);
    if (!key) return binary;
    let out = '';
    for (let i = 0; i < binary.length; i++) {
      out += String.fromCharCode(binary.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    }
    return out;
  } catch {
    return '';
  }
}

/**
 * Detects generic dynamic AJAX player loaders + optional token rotation & base64-XOR encryption
 * from detail page HTML and same-origin player/main scripts.
 */
export function detectDynamicPlayerConfig(
  detailHtml: string,
  extraScriptText = ''
): DynamicPlayerConfig | undefined {
  if (!detailHtml && !extraScriptText) return undefined;
  const combined = `${detailHtml}\n${extraScriptText}`;

  // 1. Match dynamic player API endpoint (e.g. `url: '/ajax/player'`, `'/api/embed'`, `'/ajax/source'`, `'/ajax/episode'`, `data-url="/ajax/player"`)
  const endpointMatch =
    combined.match(
      /(?:url\s*:\s*|fetch\s*\(\s*|\$\.(?:post|ajax|get)\s*\(\s*|(?:var|let|const)\s+[a-zA-Z0-9_]*(?:url|api|endpoint)[a-zA-Z0-9_]*\s*=\s*|data-(?:url|api|endpoint)\s*=\s*)['"](\/(?:ajax|api|player)\/(?:v\d+\/)?(?:(?:get|new|load|fetch|show|switch|v\d+)[_-]?)?(?:player|play|episode|episodes|server|servers|source|sources|video|embed|stream|link|links)[a-z0-9/_-]*)['"]/i
    );
  if (!endpointMatch?.[1]) return undefined;

  const endpoint = endpointMatch[1];
  const ctxStart = Math.max(0, (endpointMatch.index || 0) - 200);
  const ctx = combined.slice(ctxStart, (endpointMatch.index || 0) + 900);
  const method: 'POST' | 'GET' =
    /\b(?:type|method)\s*:\s*['"]GET['"]/i.test(ctx) ? 'GET' : 'POST';

  // 2. Detect rotating page token variable (e.g. `window.__pt = "..."` or `var __pt = "..."`) and param name
  const tokenParamMatch =
    ctx.match(/([a-zA-Z0-9_]+)\s*:\s*window\.([a-zA-Z0-9_]+)/) ||
    ctx.match(/\b(pt|token|csrf|_token|t)\s*:\s*([a-zA-Z_$][a-zA-Z0-9_$]*)/i);
  const htmlTokenVarMatch = detailHtml.match(
    /(?:window\.|var\s+|let\s+|const\s+)(__[a-zA-Z0-9_]*pt|__token|__player_token|_pt)\s*=\s*['"][^'"]+['"]/
  );
  const tokenVar = tokenParamMatch?.[2] || htmlTokenVarMatch?.[1];
  const tokenParam = tokenParamMatch?.[1] || (tokenVar ? 'pt' : undefined);

  // 3. Detect XOR decryption key variable & encrypted response field
  const usesXor =
    /xorDecrypt|charCodeAt\s*\([^)]+\)\s*\^/i.test(combined) &&
    /atob\s*\(/i.test(combined);
  const usesBase64 = !usesXor && /atob\s*\(/i.test(ctx);
  const encFieldMatch = ctx.match(
    /\b(?:item|res|data|resp|json)\.([a-zA-Z0-9_]*enc[a-zA-Z0-9_]*|player_html|embed_html|iframe_url|player_url|embed_url|player|html|embed|iframe|video|src|url|link|source|content|result|data)\b/i
  );
  const encField = encFieldMatch?.[1] || (usesXor ? 'player_enc' : 'html');

  const keyVarMatch =
    ctx.match(/window\.([a-zA-Z0-9_]*pk|__key|__player_key|_pk)\b/) ||
    detailHtml.match(
      /(?:window\.|var\s+|let\s+|const\s+)(__[a-zA-Z0-9_]*pk|__key|__player_key|_pk)\s*=\s*['"][^'"]+['"]/
    );
  const keyVar = keyVarMatch?.[1];

  const nextTokenMatch = ctx.match(
    /\b(?:item|res|data|resp|json)\.(next_?pt|nextPt|next_?token|nextToken)\b/i
  );
  const nextKeyMatch = ctx.match(
    /\b(?:item|res|data|resp|json)\.(next_?pk|nextPk|next_?key|nextKey)\b/i
  );

  // 4. Detect film/source ID & episode ID attributes on detail page
  const hasDataSource = /data-source\s*=\s*["'][^"']+["']/i.test(detailHtml);
  const hasDataFilm = /data-film\s*=\s*["'][^"']+["']/i.test(detailHtml);
  const hasDataMovie = /data-movie\s*=\s*["'][^"']+["']/i.test(detailHtml);
  const hasDataVideo = /data-video\s*=\s*["'][^"']+["']/i.test(detailHtml);
  const filmIdParamMatch = ctx.match(/\b(filmId|film_id|videoId|video_id|movieId|movie_id|sourceId|id|key)\s*:/);
  const episodeParamMatch = ctx.match(/\b(episode|ep|epId|episode_id|server|player)\s*:/);
  const hasSwitchSource = /class=["'][^"']*switch-source[^"']*["']/i.test(detailHtml);
  const hasBtnPlayer = /class=["'][^"']*(?:btn-player|episode-item|server-item)[^"']*["']/i.test(detailHtml);
  const hasTabServer = /class=["'][^"']*tab-server[^"']*["']/i.test(detailHtml);
  const hasDataEpisode = /data-episode\s*=\s*["']/i.test(detailHtml);
  const hasDataEp = /data-ep\s*=\s*["']/i.test(detailHtml);
  const hasDataServer = /data-server\s*=\s*["']/i.test(detailHtml);
  const hasDataPlayer = /data-player\s*=\s*["']/i.test(detailHtml);
  const hasDataKey = /data-key\s*=\s*["']/i.test(detailHtml);
  const hasDataId = /data-id\s*=\s*["']-?\d+["']/i.test(detailHtml);

  const filmIdAttr = hasDataSource
    ? 'data-source'
    : hasDataFilm
      ? 'data-film'
      : hasDataMovie
        ? 'data-movie'
        : hasDataVideo
          ? 'data-video'
          : hasDataKey
            ? 'data-key'
            : 'data-id';

  const episodeAttr = hasDataEpisode
    ? 'data-episode'
    : hasDataEp
      ? 'data-ep'
      : hasDataServer
        ? 'data-server'
        : hasDataPlayer
          ? 'data-player'
          : 'data-id';

  const serverButtonSelector = hasSwitchSource
    ? '.switch-source[data-source]'
    : hasBtnPlayer
      ? '.btn-player, .episode-item, .server-item'
      : hasTabServer
        ? '.tab-server a'
        : hasDataSource && (hasDataEpisode || hasDataId)
          ? 'button[data-source], a[data-source]'
          : hasDataFilm || hasDataMovie || hasDataVideo || hasDataKey
            ? `[${filmIdAttr}]`
            : undefined;

  return {
    endpoint,
    method,
    ...(tokenVar ? { tokenVar } : {}),
    ...(tokenParam ? { tokenParam } : {}),
    ...(keyVar ? { keyVar } : {}),
    filmIdParam: filmIdParamMatch?.[1] || 'filmId',
    episodeParam: episodeParamMatch?.[1] || 'episode',
    filmIdAttr,
    episodeAttr,
    encField,
    ...(nextTokenMatch?.[1] ? { nextTokenField: nextTokenMatch[1] } : {}),
    ...(nextKeyMatch?.[1] ? { nextKeyField: nextKeyMatch[1] } : {}),
    encryption: usesXor ? 'base64-xor' : usesBase64 ? 'base64' : 'plain',
    ...(serverButtonSelector ? { serverButtonSelector } : {}),
  };
}

/**
 * Pure automated DOM extraction engine.
 * Parses HTML from a video website (and optional detail page HTML) to infer
 * CloudStream provider metadata, CSS selectors, categories, search URL, and sample items.
 */
/**
 * Normalizes a custom non-root homepage entry URL or sub-path (e.g. `/cn/`, `vod/home.html`,
 * or `https://example.com/cn/`) against `mainUrl`. Returns `''` if empty, unsafe, or equivalent to root `/`.
 */
export function normalizeHomePageUrl(raw: string | undefined | null, mainUrl: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (/^(?:javascript|data|vbscript|file):/i.test(trimmed)) return '';
  const baseSafe = SAFE_HTTP_RE.test(mainUrl) ? mainUrl : `https://${mainUrl}`;
  let baseParsed: URL;
  try {
    baseParsed = new URL(baseSafe);
  } catch {
    return '';
  }
  const candidate = SAFE_HTTP_RE.test(trimmed)
    ? trimmed
    : trimmed.startsWith('//')
      ? `${baseParsed.protocol}${trimmed}`
      : trimmed.startsWith('/')
        ? `${baseParsed.origin}${trimmed}`
        : `${baseParsed.origin}/${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    const isSameOrigin = parsed.origin === baseParsed.origin;
    const isRoot = (parsed.pathname === '/' || parsed.pathname === '') && !parsed.search;
    if (isSameOrigin && isRoot) return '';
    return `${parsed.origin}${parsed.pathname || '/'}${parsed.search}`;
  } catch {
    return '';
  }
}

export function resolveSiteHomeUrl(
  site: Pick<ExtractedSiteProfile, 'mainUrl' | 'homePageUrl'>
): string {
  const custom = normalizeHomePageUrl(site.homePageUrl, site.mainUrl);
  return custom || site.mainUrl;
}

export function analyzeHtmlDocument(
  html: string,
  sourceUrl: string,
  options?: {
    sourceMode?: 'live' | 'html' | 'sample';
    detailHtml?: string;
    id?: string;
  }
): ExtractedSiteProfile {
  const safeBase = SAFE_HTTP_RE.test(sourceUrl) ? sourceUrl : `https://${sourceUrl}`;
  const parsedUrl = new URL(safeBase);
  const mainUrl = parsedUrl.origin;
  const homePageUrl = normalizeHomePageUrl(
    `${parsedUrl.origin}${parsedUrl.pathname || '/'}${parsedUrl.search}`,
    mainUrl
  );

  const $ = cheerio.load(html);

  const ogSiteName = $('meta[property="og:site_name"]').attr('content')?.trim() || '';
  const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim();
  const cleanTitle = pageTitle.split(/[-_|｜—–·•:：]/)[0]?.trim() || '';
  const domainHost = parsedUrl.hostname.replace(/^www\./, '');
  const domainSlug = domainHost.split('.')[0] || 'CustomSite';
  const isGenericSeoTitle =
    /^(?:watch\s+(?:online|free)|free\s+(?:online|hd|jav|movies?|videos?)|stream\s+(?:online|free)|download\s+free)/i.test(cleanTitle) ||
    cleanTitle.split(/\s+/).length >= 5;
  const preferredTitle = ogSiteName || (!isGenericSeoTitle ? cleanTitle : '') || domainHost;
  const displayName = preferredTitle.slice(0, 40);

  const description = (
    $('meta[name="description"]').attr('content') ||
    $('meta[property="og:description"]').attr('content') ||
    `${displayName} 自动提取影视源配置`
  )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);

  const iconHref =
    $('link[rel="apple-touch-icon"]').attr('href') ||
    $('link[rel="icon"]').attr('href') ||
    $('link[rel="shortcut icon"]').attr('href') ||
    '/favicon.ico';
  const iconUrl = normalizeSafeUrl(iconHref, mainUrl) || `${mainUrl}/favicon.ico`;

  const bodyTextSample = $('body').text().slice(0, 1200);
  const language = detectLanguage($, `${pageTitle} ${description} ${bodyTextSample}`);
  const categories = extractCategories($, mainUrl, {
    siteName: displayName,
    ogSiteName,
    cleanTitle,
    domainHost,
    domainSlug,
  });
  const searchInfo = detectSearchInfo($, mainUrl);
  let searchUrlTemplate = searchInfo.template;
  let searchMode: 'standard' | 'page-catalog' = 'standard';
  const cardResult = detectCardsAndSelectors($, mainUrl);
  const hydratedCatalog =
    cardResult.matchedCardCount === 0
      ? extractHydratedCatalogFromHtml(html, homePageUrl || safeBase)
      : null;
  const hasRealSearchForm =
    $('form input[type="search"], form input[name="wd"], form input[name="q"], form input[name="s"], form input[name="keyword"], form input[name="searchword"], form input[name="search"]').length > 0;
  if (hydratedCatalog && hydratedCatalog.items.length > 0) {
    cardResult.sampleItems = hydratedCatalog.items.slice(0, 24);
    cardResult.matchedCardCount = hydratedCatalog.items.length;
    if (!hasRealSearchForm && shouldSearchPageCatalog(homePageUrl, mainUrl)) {
      searchUrlTemplate = `${parsedUrl.pathname || '/'}${parsedUrl.search}`;
      searchMode = 'page-catalog';
    }
    if (
      cardResult.cmsType === 'Generic HTML' ||
      cardResult.cmsType === '通用视频站' ||
      !cardResult.cmsType
    ) {
      cardResult.cmsType =
        hydratedCatalog.sourceKind === 'nuxt-data'
          ? 'Nuxt SSR / SPA 目录页'
          : hydratedCatalog.sourceKind === 'next-data'
            ? 'Next.js SSR / SPA 目录页'
            : hydratedCatalog.sourceKind === 'json-ld'
              ? 'JSON-LD 结构化目录页'
              : 'SPA / 前端数据目录页';
    }
  }
  const combinedHtml = options?.detailHtml ? `${html}\n${options.detailHtml}` : html;
  const streamHints = detectStreamHints(
    options?.detailHtml ? cheerio.load(combinedHtml) : $,
    combinedHtml,
    mainUrl
  );

  if (options?.detailHtml) {
    const $detail = cheerio.load(options.detailHtml);
    const epSel = detectEpisodeSelector($detail);
    if (epSel) {
      cardResult.selectors.episodeItem = epSel;
    }
  }

  const inferredTvTypes = new Set<TvType>(
    categories.map((c) => c.tvType).filter((t) => t !== 'Others')
  );
  // If nav extraction returned only the fallback root category, infer types from title & description
  if (categories.length === 1 && categories[0].path === '/') {
    const metaText = `${pageTitle} ${description}`.toLowerCase();
    inferredTvTypes.clear();
    if (/(电视剧|剧集|连续剧|韩剧|美剧|短剧|综艺|series|tv\s*show)/.test(metaText)) {
      inferredTvTypes.add('TvSeries');
    }
    if (/(电影|影片|院线|大片|movie|film)/.test(metaText)) {
      inferredTvTypes.add('Movie');
    }
    if (/(动漫|番剧|anime|二次元)/.test(metaText)) {
      inferredTvTypes.add('Anime');
    }
    if (/(动画|少儿|卡通|cartoon)/.test(metaText)) {
      inferredTvTypes.add('Cartoon');
    }
    if (/(纪录片|纪实|documentary)/.test(metaText)) {
      inferredTvTypes.add('Documentary');
    }
    if (/(直播|电视台|电视频道|live\s*tv|iptv)/.test(metaText)) {
      inferredTvTypes.add('Live');
    }
  }
  // Ensure core Movie / TvSeries types come first so CloudStream search filters don't hide results under AsianDrama-only defaults
  const rawTvTypes: TvType[] =
    inferredTvTypes.size > 0 ? Array.from(inferredTvTypes) : ['Movie', 'TvSeries'];
  const priorityOrder: TvType[] = ['Movie', 'TvSeries', 'Anime', 'AsianDrama', 'Documentary', 'Cartoon', 'Live', 'Others'];
  const tvTypes = rawTvTypes.sort((a, b) => priorityOrder.indexOf(a) - priorityOrder.indexOf(b));

  const warnings: string[] = [];
  const hasStrongChallenge =
    /cf-browser-verification|<title>[^<]*(?:just a moment|checking (?:your )?browser)|attention required!\s*\|\s*cloudflare|checking (?:your )?browser before accessing|performing security verification|verify you are human|\/TSPD\/|bobcmn|__?cf_chl_opt|__cf_chl_tk|__cf_chl_rt_tk|_abck|incapsula|cf-error-details|enable javascript and cookies to continue/i.test(
      html
    );
  const strippedCf = html
    .replace(/\/cdn-cgi\/challenge-platform\/scripts\/jsd\/[^\s'"<>]*/gi, '')
    .replace(/cf-turnstile-lazy/gi, '');
  const hasBlockingTurnstile =
    cardResult.matchedCardCount === 0 &&
    /\/cdn-cgi\/challenge-platform\/|class=["'][^"']*cf-turnstile[^"']*["']/i.test(strippedCf);
  const isAntiBotChallenge = hasStrongChallenge || hasBlockingTurnstile;
  if (isAntiBotChallenge) {
    warnings.push(
      '检测到目标站点启用了反爬虫人机验证（如 Cloudflare / F5 TSPD），直接抓取无法拿到真实影视列表。请在浏览器打开该网站后复制渲染后的完整 HTML，改用“源码提取”模式粘贴提取。'
    );
  }
  if (hydratedCatalog && hydratedCatalog.items.length > 0) {
    const countHint =
      hydratedCatalog.totalCount && hydratedCatalog.totalCount > hydratedCatalog.items.length
        ? `（原目录共约 ${hydratedCatalog.totalCount} 条，当前页索引前 ${hydratedCatalog.items.length} 条）`
        : '';
    const previewHint = hydratedCatalog.previewLimitSeconds
      ? ` 原页标注未登录试看上限约 ${hydratedCatalog.previewLimitSeconds} 秒，无需登录可直接浏览/试看。`
      : '';
    warnings.push(
      `已通过通用前端数据解析从当前页面提取 ${hydratedCatalog.items.length} 条目录条目${countHint}；搜索框支持关键词筛选或输入「全部」浏览本页。${previewHint}`
    );
  } else if (cardResult.matchedCardCount === 0) {
    warnings.push('未能自动匹配到重复视频卡片，该站点可能依赖前端 JS 动态渲染，请手动微调 CSS 选择器。');
  }

  // Prefer domain slug when displayName is mostly CJK/non-ASCII so we don't produce random fragments like "AppProvider"
  const cjkChars = (displayName.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const asciiLetters = (displayName.match(/[a-zA-Z]/g) || []).length;
  const internalSource =
    cjkChars > 0 && asciiLetters <= 4 ? domainSlug : displayName;
  const internalBase = sanitizeInternalName(internalSource, domainSlug);

  // Sniff embedded MacCMS API path if present in inline scripts
  const apiMatch = html.match(/(\/api\.php\/provide\/vod\/?[^\s"'<>]*)/i);
  const detectedApiEndpoint = apiMatch?.[1] ? apiMatch[1].split('?')[0] : undefined;

  // Infer detail URL pattern only when sample items share a consistent prefix.
  // Sites with dynamic shard/mirror prefixes (e.g. `/dm43/en/club-176` vs `/en/dldss-588`)
  // MUST keep per-item hrefs instead of freezing a single wrong prefix.
  let detailUrlPattern: string | undefined;
  const inferredPatterns = new Set<string>();
  for (const sItem of cardResult.sampleItems) {
    try {
      const p = new URL(sItem.url).pathname;
      const dm = p.match(/^(\/[a-z0-9/_-]*?(?:voddetail|vod\/detail\/id|detail|video|movie|vod|v)\/)(\d+)(\.html?)?$/i);
      if (dm) {
        inferredPatterns.add(`${dm[1]}{id}${dm[3] || ''}`);
        continue;
      }
      const slugDm = p.match(/^(\/(?:v|video|watch|movie)\/)([a-z0-9][a-z0-9_-]{2,})(\.html?)?$/i);
      if (slugDm) {
        inferredPatterns.add(`${slugDm[1]}{id}${slugDm[3] || ''}`);
        continue;
      }
      // Sharded / locale-prefixed code slugs (e.g. `/dm43/en/club-176` or `/en/dldss-588`)
      const shardedCode = p.match(/^(\/(?:[a-z0-9]{1,8}\/){1,3})([a-z]{2,8}-\d{2,6}(?:-[a-z0-9-]+)?)(\.html?)?\/?$/i);
      if (shardedCode) {
        inferredPatterns.add(`${shardedCode[1]}{id}${shardedCode[3] || ''}`);
        continue;
      }
    } catch {
      // ignore
    }
  }
  if (inferredPatterns.size === 1) {
    detailUrlPattern = Array.from(inferredPatterns)[0];
  }

  const dynamicPlayer = options?.detailHtml
    ? detectDynamicPlayerConfig(options.detailHtml)
    : undefined;

  return {
    id: options?.id || `site_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    enabled: true,
    sourceMode: options?.sourceMode || 'live',
    name: displayName,
    internalName: internalBase.endsWith('Provider') ? internalBase : `${internalBase}Provider`,
    mainUrl,
    ...(homePageUrl ? { homePageUrl } : {}),
    description,
    language,
    iconUrl,
    tvTypes,
    cmsType: cardResult.cmsType,
    searchUrlTemplate,
    selectors: cardResult.selectors,
    categories,
    streamHints,
    sampleItems: cardResult.sampleItems,
    matchedCardCount: cardResult.matchedCardCount,
    version: 1,
    status: cardResult.matchedCardCount > 0 ? 1 : 3,
    warnings,
    extractedAt: new Date().toISOString(),
    ...(detectedApiEndpoint ? { apiEndpoint: detectedApiEndpoint } : {}),
    ...(dynamicPlayer ? { dynamicPlayer } : {}),
    searchConfig: {
      method: searchMode === 'page-catalog' ? 'GET' : searchInfo.method,
      paramName: searchMode === 'page-catalog' ? undefined : searchInfo.paramName,
      responseType:
        searchMode === 'page-catalog' ||
        /api\.php\/provide\/vod|ajax\/suggest|wp-json/i.test(searchUrlTemplate)
          ? 'json'
          : 'html',
      verified: searchMode === 'page-catalog',
      ...(searchMode === 'page-catalog'
        ? {
            mode: 'page-catalog' as const,
            verifiedCount: hydratedCatalog?.items.length || 0,
          }
        : {}),
      ...(detailUrlPattern ? { detailUrlPattern } : {}),
    },
  };
}
