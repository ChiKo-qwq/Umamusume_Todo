const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { buildCharacterSvg, buildEventSvg, renderPng, renderPngAsync } = require('../bot-images');

const now = new Date('2026-12-09T04:25:00Z');
const character = (id, name, status = 'none', english = '') => ({ id, chineseSimplified: name, status, english });
const event = (name, startDate, overrides = {}) => ({ name, startDate, endDate: '', booth: '', ...overrides });
const characterIds = (svg) => [...svg.matchAll(/data-character-id="([^"]*)"/g)].map((match) => match[1]);
const eventGroups = (svg) => [...svg.matchAll(/<g data-event-index="\d+" data-status="(\w+)" data-start-date="([^"]+)">(.*?)<\/g>/g)].map((match) => ({ status: match[1], date: match[2], body: match[3] }));

test('中文名按完整拼音 A–Z 连续排序，无可见表头和首字母目录，保留所有角色及原对象', () => {
  const items = [
    character('zhong', '中山庆典'), character('huang', '黄金船'), character('weave', '爱慕织姬'),
    character('tachyon', '爱丽速子'), character('groove', '爱慕律动'), character('caizhu', '采珠'),
    character('chuan', '川上公主'),
  ];
  const before = structuredClone(items);
  const svg = buildCharacterSvg(items, { now });
  assert.deepEqual(characterIds(svg), ['tachyon', 'groove', 'weave', 'caizhu', 'chuan', 'huang', 'zhong']);
  assert.equal((svg.match(/data-character-id=/g) || []).length, items.length);
  assert.doesNotMatch(svg, /data-initial=/);
  const visibleText = [...svg.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map((match) => match[1]);
  assert.ok(!visibleText.some((value) => /OMAMORI|御守角色清单|按中文名拼音|共 7 位角色|灰色：|绿色：|黄色：/.test(value)));
  assert.ok(!visibleText.includes('A') && !visibleText.includes('Z'));
  assert.deepEqual(items, before);
});

test('已制作绿色、未制作灰色、制作中黄色；制作状态不从库存推断', () => {
  const items = [
    { ...character('done', '黄金船', 'done'), quantity: 0 },
    { ...character('none', '特别周'), quantity: 99 },
    character('doing', '小栗帽', 'doing'),
  ];
  const svg = buildCharacterSvg(items, { now });
  const groups = [...svg.matchAll(/<g data-character-id="([^"]+)".*?>(.*?)<\/g>/g)];
  const byId = Object.fromEntries(groups.map((match) => [match[1], match[2]]));
  assert.match(byId.done, /fill="#E4F1E7"/);
  assert.match(byId.done, />已制作</);
  assert.match(byId.none, /fill="#ECEFED"/);
  assert.match(byId.none, />未制作</);
  assert.match(byId.doing, /fill="#FFF4C7"/);
  assert.match(byId.doing, />制作中</);
  assert.doesNotMatch(byId.doing, /fill="#FFFFFF"/);
});

test('角色和计划文字全部转义，长名称换行而不是截断', () => {
  const longName = '很长的马娘名字'.repeat(10);
  const characters = buildCharacterSvg([character('unsafe"<&', '<script>alert(1)</script>'), character('long', longName)], { now });
  assert.doesNotMatch(characters, /<script>|<foreignObject>|<image /);
  assert.match(characters, /data-character-id="unsafe&quot;&lt;&amp;"/);
  assert.match(characters, /&lt;script&gt;/);
  assert.equal(characterIds(characters).length, 2);
  const visibleCharacterText = [...characters.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map((match) => match[1]).join('');
  assert.ok(visibleCharacterText.includes(longName));
  const name = '测试马 Only 的名字非常长'.repeat(12);
  const booth = '一楼东侧的联合摊位 A-01 '.repeat(12);
  const plan = buildEventSvg([event(name, '2027-01-02', { booth })], { now });
  const visiblePlanText = [...plan.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map((match) => match[1]).join('');
  assert.ok(visiblePlanText.replace(/\s/g, '').includes(name.replace(/\s/g, '')));
  assert.ok(visiblePlanText.replace(/\s/g, '').includes(booth.trim().replace(/\s/g, '')));
  assert.ok(Number(plan.match(/height="(\d+)"/)[1]) > 700);
  const escapedPlan = buildEventSvg([event('<img src=x>&马Only', '2027-01-02', { booth: '<script>1</script>' })], { now });
  assert.doesNotMatch(escapedPlan, /<img |<script>/);
  assert.match(escapedPlan, /&lt;img src=x&gt;&amp;/);
});

test('仅包含已确认计划，进行中置顶、未来最近优先、往期按结束日最近优先且同日期稳定', () => {
  const events = [
    event('较远未来', '2027-01-02'),
    event('未确定，不显示', '2026-01-01', { confirmed: false }),
    event('最近开始但较早结束', '2026-12-07'),
    event('较早开始的进行中', '2026-12-01', { endDate: '2026-12-12' }),
    event('最近未来第一场', '2026-12-10', { booth: 'A-12' }),
    event('最近结束的跨日往期', '2026-11-28', { endDate: '2026-12-08' }),
    event('最近开始的进行中第一场', '2026-12-08', { endDate: '2026-12-10', booth: 'B-20' }),
    event('最近未来第二场', '2026-12-10'),
    event('相同结束日期的往期', '2026-12-02', { endDate: '2026-12-08' }),
    event('较久往期', '2026-10-01'),
    event('最近开始的进行中第二场', '2026-12-08', { endDate: '2026-12-11' }),
  ];
  const before = structuredClone(events);
  const svg = buildEventSvg(events, { now });
  const groups = eventGroups(svg);
  assert.deepEqual(groups.map(({ body }) => body.match(/<text[^>]*>(.*?)<\/text>/)[1]), [
    '最近开始的进行中第一场', '最近开始的进行中第二场', '较早开始的进行中',
    '最近未来第一场', '最近未来第二场', '较远未来',
    '最近结束的跨日往期', '相同结束日期的往期', '最近开始但较早结束', '较久往期',
  ]);
  assert.deepEqual(groups.map(({ status }) => status), [
    'ongoing', 'ongoing', 'ongoing', 'upcoming', 'upcoming', 'upcoming', 'past', 'past', 'past', 'past',
  ]);
  for (const { status, body } of groups) {
    assert.match(body, status === 'past' ? /fill="#ECEFED"/ : /fill="#E4F1E7"/);
  }
  assert.match(svg, /2026年12月8日 至 2026年12月10日/);
  assert.match(svg, /摊位号：A-12/);
  assert.match(svg, /摊位号：待公布/);
  assert.doesNotMatch(svg, /未确定，不显示/);
  assert.deepEqual(events, before);
});

test('以北京时间判断活动，结束日全天仍进行中，跨月跨年次日变灰', () => {
  for (const [last, instant] of [['2026-12-09', '2026-12-09T16:00:00.000Z'], ['2026-12-31', '2026-12-31T16:00:00.000Z']]) {
    const data = [event('单日马 Only', last), event('多日马 Only', '2026-12-01', { endDate: last })];
    const midnight = Date.parse(instant);
    assert.deepEqual(eventGroups(buildEventSvg(data, { now: new Date(midnight - 1) })).map(({ status }) => status), ['ongoing', 'ongoing']);
    assert.deepEqual(eventGroups(buildEventSvg(data, { now: new Date(midnight) })).map(({ status }) => status), ['past', 'past']);
  }
  assert.match(buildCharacterSvg([], { now: new Date('2026-12-09T16:00:00Z') }), /2026\/12\/10 00:00/);
});

test('无角色和计划时仍生成明确空态，错误日期不能混成空计划', () => {
  assert.match(buildCharacterSvg([], { now }), /暂无角色数据/);
  assert.match(buildEventSvg([], { now }), /暂无已确定的出摊计划/);
  for (const date of ['2026-02-29', '2026-04-31', '2026-2-01', '0000-01-01', '2026-13-01']) {
    assert.throws(() => buildEventSvg([event('无效', date)], { now }), /日期无效/);
  }
  assert.throws(() => buildEventSvg([event('错误范围', '2027-01-02', { endDate: '2027-01-01' })], { now }), /日期无效/);
  assert.throws(() => buildCharacterSvg([], { now: new Date('invalid') }), /有效日期/);
});

test('真实145角色一张PNG不丢项，宽1080且高不足10000，低于QQ上传限制', () => {
  const items = JSON.parse(fs.readFileSync(path.join(__dirname, '../characters.json'), 'utf8'));
  const svg = buildCharacterSvg(items, { now });
  assert.deepEqual(new Set(characterIds(svg)), new Set(items.map(({ id }) => id)));
  const png = renderPng(svg);
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(png.readUInt32BE(16), 1080);
  assert.ok(png.readUInt32BE(20) > 3000 && png.readUInt32BE(20) < 10000);
  assert.ok(png.length < 3 * 1024 * 1024);
});

test('出摊长图可真实渲染；缺少中文字体明确失败', () => {
  const svg = buildEventSvg([event('北京马娘 Only', '2027-01-02', { booth: 'A-12' })], { now });
  const png = renderPng(svg);
  assert.equal(png.readUInt32BE(16), 1080);
  assert.ok(png.readUInt32BE(20) > 600);
  assert.throws(() => renderPng(svg, { fontFiles: [] }), /中文字体/);
  assert.throws(() => renderPng(svg, { fontFiles: ['/definitely/not/a/font.ttf'] }), /中文字体/);
});

test('worker 完成 PNG 渲染与编码，等待期间主线程计时器正常执行', async () => {
  const svg = buildEventSvg([], { now });
  let timerRan = false;
  let finished = false;
  const pngPromise = renderPngAsync(svg);
  pngPromise.then(() => { finished = true; }, () => {});
  const timer = new Promise((resolve) => setTimeout(() => { timerRan = true; resolve(); }, 0));
  await timer;
  assert.equal(timerRan, true);
  assert.equal(finished, false, '计时器应在线程仍渲染时执行');
  const png = await pngPromise;
  assert.ok(Buffer.isBuffer(png));
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(png.readUInt32BE(16), 1080);
  assert.ok(png.readUInt32BE(20) > 500);
});

test('worker 渲染错误和无法启动明确 reject', async () => {
  const svg = buildEventSvg([], { now });
  await assert.rejects(renderPngAsync(svg, { fontFiles: [] }), /中文字体/);
  await assert.rejects(renderPngAsync('invalid-svg'), /SVG 字符串/);
  // 序列化失败也必须转为 Promise rejection，不能留下活动线程或未处理错误。
  await assert.rejects(renderPngAsync(svg, { invalid: () => {} }), /无法启动/);
});
