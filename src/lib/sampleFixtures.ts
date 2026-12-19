export interface SampleSiteFixture {
  url: string;
  label: string;
  html: string;
  detailHtml: string;
}

export const SAMPLE_SITE_FIXTURES: SampleSiteFixture[] = [
  {
    url: 'https://cinehub-demo.example.org',
    label: '星辰影院 (MacCMS 影视站示例)',
    html: `<!doctype html>
<html lang="zh-CN">
<head>
  <title>星辰影院 - 在线高清电影与热播剧集</title>
  <meta property="og:site_name" content="星辰影院" />
  <meta name="description" content="聚合院线电影、国产剧集、日韩剧与热门动漫的免费高清影院示例站点。" />
  <link rel="icon" href="/assets/icon.png" />
</head>
<body>
  <header>
    <nav class="head-nav">
      <a href="/">首页</a>
      <a href="/vodtype/1.html">电影</a>
      <a href="/vodtype/2.html">电视剧</a>
      <a href="/vodtype/4.html">动漫</a>
      <a href="/vodtype/3.html">纪录片</a>
    </nav>
    <form action="/index.php/vod/search.html" method="get">
      <input type="search" name="wd" placeholder="搜索电影或剧集" />
    </form>
  </header>
  <main>
    <div class="module-items">
      <div class="module-item">
        <a href="/voddetail/1042.html" title="深海回响">
          <img data-original="https://cinehub-demo.example.org/posters/deep-echo.jpg" alt="深海回响" />
          <div class="module-item-note">HD中字</div>
          <div class="module-poster-item-title">深海回响</div>
        </a>
      </div>
      <div class="module-item">
        <a href="/voddetail/1043.html" title="长安夜行录">
          <img data-original="https://cinehub-demo.example.org/posters/changan.jpg" alt="长安夜行录" />
          <div class="module-item-note">更新至24集</div>
          <div class="module-poster-item-title">长安夜行录</div>
        </a>
      </div>
      <div class="module-item">
        <a href="/voddetail/1044.html" title="北纬三十度">
          <img data-original="https://cinehub-demo.example.org/posters/lat30.jpg" alt="北纬三十度" />
          <div class="module-item-note">全8集</div>
          <div class="module-poster-item-title">北纬三十度</div>
        </a>
      </div>
      <div class="module-item">
        <a href="/voddetail/1045.html" title="银翼列车 2049">
          <img data-original="https://cinehub-demo.example.org/posters/silver-train.jpg" alt="银翼列车 2049" />
          <div class="module-item-note">4K修复</div>
          <div class="module-poster-item-title">银翼列车 2049</div>
        </a>
      </div>
    </div>
  </main>
  <script>var player_aaaa={"flag":"play","url":"https://cdn.cinehub-demo.example.org/hls/1042/index.m3u8"};</script>
</body>
</html>`,
    detailHtml: `<div class="module-play-list">
      <a class="module-play-list-link" href="/vodplay/1042-1-1.html">第01集</a>
      <a class="module-play-list-link" href="/vodplay/1042-1-2.html">第02集</a>
    </div>`,
  },
  {
    url: 'https://anipulse-demo.example.org',
    label: '番剧次元社 (动漫番剧站示例)',
    html: `<!doctype html>
<html lang="zh-CN">
<head>
  <title>番剧次元社 - 新番连载与剧场版动漫</title>
  <meta property="og:site_name" content="番剧次元社" />
  <meta name="description" content="专注当季新番、完结动漫、OVA 与剧场版高清在线观看的动漫目录示例。" />
  <link rel="icon" href="/favicon.png" />
</head>
<body>
  <header>
    <nav class="navbar">
      <a href="/">首页</a>
      <a href="/category/anime">新番动漫</a>
      <a href="/category/movie">剧场版电影</a>
      <a href="/category/cartoon">国创动画</a>
    </nav>
    <form action="/search" method="get">
      <input type="search" name="keyword" placeholder="搜索番剧名称" />
    </form>
  </header>
  <main>
    <section class="anime-grid">
      <div class="anime-card">
        <a href="/anime/wind-chronicle" title="风之编年史">
          <img data-src="https://anipulse-demo.example.org/covers/wind.jpg" alt="风之编年史" />
          <span class="ep-badge">第12话</span>
          <h3 class="anime-title">风之编年史</h3>
        </a>
      </div>
      <div class="anime-card">
        <a href="/anime/star-alchemist" title="星轨炼金师">
          <img data-src="https://anipulse-demo.example.org/covers/star.jpg" alt="星轨炼金师" />
          <span class="ep-badge">完结</span>
          <h3 class="anime-title">星轨炼金师</h3>
        </a>
      </div>
      <div class="anime-card">
        <a href="/anime/cyber-harbor" title="霓虹港湾物语">
          <img data-src="https://anipulse-demo.example.org/covers/harbor.jpg" alt="霓虹港湾物语" />
          <span class="ep-badge">OVA</span>
          <h3 class="anime-title">霓虹港湾物语</h3>
        </a>
      </div>
    </section>
  </main>
  <iframe src="https://embed.anipulse-cdn.example.org/player/9901"></iframe>
</body>
</html>`,
    detailHtml: `<div class="ep-list">
      <a href="/watch/wind-chronicle-1">第1话</a>
      <a href="/watch/wind-chronicle-2">第2话</a>
    </div>`,
  },
  {
    url: 'https://nordicfilm-demo.example.org',
    label: 'NordicFilm Archive (WordPress DooPlay 示例)',
    html: `<!doctype html>
<html lang="en">
<head>
  <title>NordicFilm Archive - Independent Movies & Documentaries</title>
  <meta property="og:site_name" content="NordicFilm Archive" />
  <meta name="description" content="Curated independent films, European TV series, and documentary cinema." />
  <link rel="icon" href="/wp-content/themes/dooplay/icon.png" />
</head>
<body>
  <header>
    <nav class="menu">
      <a href="/movies/">Movies</a>
      <a href="/tvshows/">TV Series</a>
      <a href="/genre/documentary/">Documentary</a>
    </nav>
    <form action="/" method="get">
      <input type="search" name="s" placeholder="Search films..." />
    </form>
  </header>
  <main class="items">
    <article class="item">
      <a href="/movies/winter-fjord/">
        <img data-src="https://nordicfilm-demo.example.org/img/fjord.jpg" alt="Winter Fjord" />
        <span class="quality">1080p</span>
      </a>
      <div class="data"><h3><a href="/movies/winter-fjord/">Winter Fjord</a></h3></div>
    </article>
    <article class="item">
      <a href="/movies/northern-signal/">
        <img data-src="https://nordicfilm-demo.example.org/img/signal.jpg" alt="Northern Signal" />
        <span class="quality">4K</span>
      </a>
      <div class="data"><h3><a href="/movies/northern-signal/">Northern Signal</a></h3></div>
    </article>
    <article class="item">
      <a href="/tvshows/oslo-harbor/">
        <img data-src="https://nordicfilm-demo.example.org/img/oslo.jpg" alt="Oslo Harbor" />
        <span class="quality">S02E06</span>
      </a>
      <div class="data"><h3><a href="/tvshows/oslo-harbor/">Oslo Harbor</a></h3></div>
    </article>
  </main>
  <video><source src="https://media.nordicfilm-demo.example.org/streams/winter-fjord.mp4" type="video/mp4" /></video>
</body>
</html>`,
    detailHtml: `<ul class="episodios">
      <li><a href="/episodes/oslo-harbor-1x1/">Episode 1</a></li>
    </ul>`,
  },
];
