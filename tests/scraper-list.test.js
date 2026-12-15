const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getUmamusumeLinks, scrapeCharacters, fetchText } = require('../scraper');

const card = (name, href) => `<div class="icon-box"><div class="name-box overflow"><a href="${href}" title="${name}">${name}</a></div></div>`;
const expected = [
  { name: 'Special Week', href: '/Special_Week' },
  { name: 'Silence Suzuka', href: '/Silence_Suzuka' },
];

test('新版 MediaWiki 标题之后有简介时仍读取主角色，遇到下一分类即停止', () => {
  const html = `<div class="mw-parser-output">
    <div class="mw-heading mw-heading2"><h2 id="Umamusume">Umamusume</h2></div>
    <p>For game characters ordered by generation, see <a href="/Umamusume_by_Generation">generation</a>.</p>
    <div style="display:flex">${card('Special Week', '/Special_Week')}</div>
    <div>${card('Silence Suzuka', '/Silence_Suzuka')}${card('Special Week', '/Special_Week')}</div>
    <div class="mw-heading mw-heading2"><h2 id="Supporting">Supporting</h2></div>
    <div>${card('Happy Meek', '/Happy_Meek')}</div>
  </div>`;
  assert.deepEqual(getUmamusumeLinks(html), expected);
});

test('兼容旧版 span 锚点和没有包装的 h2，同时排除其他分类', () => {
  for (const heading of ['<h2><span id="Umamusume">Umamusume</span></h2>', '<h2 id="Umamusume">Umamusume</h2>']) {
    const html = `<div class="mw-parser-output">${heading}<p>Characters</p>
      <div>${card('Special Week', '/Special_Week')}${card('Silence Suzuka', '/Silence_Suzuka')}</div>
      <h2><span id="Supporting">Supporting</span></h2><div>${card('Happy Meek', '/Happy_Meek')}</div>
    </div>`;
    assert.deepEqual(getUmamusumeLinks(html), expected);
  }
});

test('缺失正确分类、验证页或无效卡片不能被当成有效角色列表', () => {
  for (const html of [
    '<html><title>Just a moment...</title><body>Verify access</body></html>',
    `<h2 id="Supporting">Supporting</h2><div>${card('Happy Meek', '/Happy_Meek')}</div>`,
    `<div id="Umamusume"></div><div>${card('Happy Meek', '/Happy_Meek')}</div>`,
    '<h2 id="Umamusume">Umamusume</h2><div><div class="name-box"><a href="/empty"></a><a>Missing link</a></div></div>',
  ]) assert.deepEqual(getUmamusumeLinks(html), []);
});

test('主列表为空时立即失败，不请求详情或 biligame，不返回可覆盖原名单的空数组', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, text: async () => '<h2 id="Umamusume">Umamusume</h2><p>No cards</p>' };
  };
  await assert.rejects(scrapeCharacters(), /角色列表为空/);
  assert.deepEqual(urls, ['https://umamusu.wiki/List_of_Characters']);
});

test('HTTP 限流及服务错误耗尽重试后抛出真实错误，不再抛 undefined 或额外等待', async () => {
  const statuses = [429, 514, 503];
  const delays = [];
  let requests = 0;
  await assert.rejects(fetchText('https://example.test/list', {
    retries: 3,
    fetchImpl: async () => ({ ok: false, status: statuses[requests++] }),
    retryDelay: async (delay) => { delays.push(delay); },
  }), (error) => error instanceof Error && /HTTP 503/.test(error.message));
  assert.equal(requests, 3);
  assert.deepEqual(delays, [2000, 4000]);
});

test('网络失败后可重试成功，最终网络错误及无效重试次数均有明确错误', async () => {
  const networkError = new Error('connection unavailable');
  let attempts = 0;
  const delays = [];
  const result = await fetchText('https://example.test/list', {
    fetchImpl: async () => {
      if (++attempts === 1) throw networkError;
      return { ok: true, status: 200, text: async () => 'successful HTML' };
    },
    retryDelay: async (delay) => { delays.push(delay); },
  });
  assert.equal(result, 'successful HTML');
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [2000]);
  await assert.rejects(fetchText('https://example.test/list', {
    retries: 1, fetchImpl: async () => { throw networkError; },
    retryDelay: async () => { assert.fail('最后一次失败不应继续等待'); },
  }), (error) => error === networkError);
  await assert.rejects(fetchText('https://example.test/list', { retries: 0 }), TypeError);
});
