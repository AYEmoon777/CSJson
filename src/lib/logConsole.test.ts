import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyLogLevel,
  countLogLevels,
  filterLogEntries,
  formatDebugLogExport,
  parseLogEntries,
  tokenizeLogLine,
} from './logConsole';

test('classifyLogLevel distinguishes info, warn, error, and recovered notices', () => {
  assert.equal(classifyLogLevel('已获取详情页 (200)，长度 18420 字符'), 'info');
  assert.equal(classifyLogLevel('[大脑决策] 直接套用历史记忆库模板'), 'info');
  assert.equal(classifyLogLevel('检测到搜索验证码：/search/?q={query}，已跳过'), 'warn');
  assert.equal(classifyLogLevel('检测到反广告拦截检查 (E_ADBLOCK)，正在静默预热会话'), 'warn');
  assert.equal(classifyLogLevel('原详情页返回 HTTP 404，已自动修正路径 → https://example.com/v/1 (200)'), 'warn');
  assert.equal(classifyLogLevel('Proxy 详情 API 请求失败：timeout'), 'error');
  assert.equal(classifyLogLevel('动态线路 [线路1] 返回空内容'), 'error');
  assert.equal(classifyLogLevel('动态线路 [线路2] 请求返回 HTTP 500 (Internal Error)'), 'error');
  assert.equal(classifyLogLevel('[ERROR] 网络异常'), 'error');
  assert.equal(classifyLogLevel('[WARN] 低速线路'), 'warn');
});

test('parseLogEntries, countLogLevels, and filterLogEntries filter accurately', () => {
  const raw = [
    '已抓取首页源码 (https://demo.example.org/)',
    '检测到搜索验证码，已跳过',
    '动态线路 [线路1] 返回空内容',
    '命中 MacCMS (/vodsearch/{query}.html)：精确匹配 5 条',
  ];
  const entries = parseLogEntries(raw);
  assert.deepEqual(countLogLevels(entries), { all: 4, info: 2, warn: 1, error: 1 });

  assert.equal(filterLogEntries(entries, { level: 'error' }).length, 1);
  assert.equal(filterLogEntries(entries, { level: 'warn' }).length, 1);
  assert.equal(filterLogEntries(entries, { level: 'info' }).length, 2);
  assert.equal(filterLogEntries(entries, { level: 'all', query: 'maccms' }).length, 1);
  assert.equal(filterLogEntries(entries, { level: 'warn', query: 'maccms' }).length, 0);
});

test('tokenizeLogLine highlights URLs, HTTP codes, tags, keywords, status words, and search query', () => {
  const line = '[大脑决策] 请求 https://demo.example.org/api/proxy.php 返回 HTTP 403，已跳过';
  const tokens = tokenizeLogLine(line);
  assert.ok(tokens.some((t) => t.kind === 'tag' && t.text === '[大脑决策]'));
  assert.ok(tokens.some((t) => t.kind === 'url' && t.text === 'https://demo.example.org/api/proxy.php'));
  assert.ok(tokens.some((t) => t.kind === 'http' && t.text === 'HTTP 403'));
  assert.ok(tokens.some((t) => t.kind === 'warn' && t.text === '跳过'));

  const searched = tokenizeLogLine(line, 'proxy.php');
  assert.ok(searched.some((t) => t.kind === 'search' && t.text === 'proxy.php'));
  assert.equal(searched.map((t) => t.text).join(''), line);
});

test('formatDebugLogExport outputs structured report with metadata, counts, and level labels', () => {
  const entries = parseLogEntries([
    '已获取详情页 (200)',
    '检测到 E_ADBLOCK，正在重试',
    '解析失败：未知格式',
  ]);
  const text = formatDebugLogExport(entries, {
    title: '实测解密与抓流日志',
    siteName: 'DemoSite',
    siteUrl: 'https://demo.example.org',
    exportedAt: new Date('2026-12-24T08:00:00.000Z'),
  });
  assert.ok(text.includes('=== 实测解密与抓流日志 ==='));
  assert.ok(text.includes('站点名称: DemoSite'));
  assert.ok(text.includes('站点地址: https://demo.example.org'));
  assert.ok(text.includes('共 3 条 (INFO: 1 | WARN: 1 | ERROR: 1)'));
  assert.ok(text.includes('01 [INFO] 已获取详情页 (200)'));
  assert.ok(text.includes('02 [WARN] 检测到 E_ADBLOCK，正在重试'));
  assert.ok(text.includes('03 [ERROR] 解析失败：未知格式'));
});
