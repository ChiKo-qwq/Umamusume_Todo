const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadBotConfig } = require('../bot-config');
const { createCommandHandler } = require('../bot-commands');

const goodEvent = (overrides = {}) => ({
  name: '冬日马 Only', startDate: '2026-12-12', endDate: '', booth: 'A-12', confirmed: true, ...overrides,
});
const goodConfig = (events = [goodEvent()]) => ({ shopUrl: 'https://shop418316752.taobao.com/category.htm', events });
const clone = (value) => structuredClone(value);

function configFile(t, value = goodConfig()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-bot-config-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'qq-bot.json');
  const write = (next) => fs.writeFileSync(file, JSON.stringify(next));
  write(value);
  return { file, write };
}

test('配置读取默认文件；可省略记录的结束日、摊位和确认字段', (t) => {
  assert.match(loadBotConfig().shopUrl, /^https:\/\//);
  const { file } = configFile(t, goodConfig([{ name: '  春日马 Only  ', startDate: '2027-01-02' }]));
  assert.deepEqual(loadBotConfig(file).events, [{
    name: '春日马 Only', startDate: '2027-01-02', endDate: '', booth: '', confirmed: true,
  }]);
});

test('配置每次重新读取，新快照不污染文件，不创建缺失文件', (t) => {
  const { file, write } = configFile(t);
  const first = loadBotConfig(file);
  first.events[0].name = '更改返回值';
  assert.equal(loadBotConfig(file).events[0].name, '冬日马 Only');
  write(goodConfig([goodEvent({ name: '新计划', confirmed: false })]));
  assert.equal(loadBotConfig(file).events[0].name, '新计划');
  assert.equal(loadBotConfig(file).events[0].confirmed, false);
  fs.unlinkSync(file);
  assert.throws(() => loadBotConfig(file), (error) => error.code === 'QQ_BOT_CONFIG_INVALID');
  assert.equal(fs.existsSync(file), false);
});

test('配置损坏或超出大小时明确失败，保留原文件字节', (t) => {
  const { file } = configFile(t);
  for (const source of ['{bad', '', 'x'.repeat(256 * 1024 + 1)]) {
    fs.writeFileSync(file, source);
    assert.throws(() => loadBotConfig(file), (error) => error.code === 'QQ_BOT_CONFIG_INVALID');
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
});

test('配置严格校验根字段与安全 HTTPS 店铺链接', (t) => {
  const { file, write } = configFile(t);
  const invalid = [
    null, [], {}, { ...goodConfig(), typo: true },
    { events: [] }, { shopUrl: goodConfig().shopUrl },
  ];
  for (const shopUrl of [null, 42, '', 'javascript:alert(1)', 'http://example.com', '/shop', 'https://user:secret@example.com', 'https://example.com/line\nbreak', 'https://' ]) {
    invalid.push({ ...goodConfig(), shopUrl });
  }
  for (const config of invalid) {
    write(config);
    assert.throws(() => loadBotConfig(file), (error) => error.code === 'QQ_BOT_CONFIG_INVALID');
  }
  write({ shopUrl: ' https://SHOP418316752.taobao.com/category.htm?foo=bar ', events: [] });
  assert.equal(loadBotConfig(file).shopUrl, 'https://shop418316752.taobao.com/category.htm?foo=bar');
});

test('配置校验真实公历日期、跨日范围、文字类型及确认字段', (t) => {
  const { file, write } = configFile(t);
  const invalid = [null, 12, {}, { ...goodEvent(), unknown: true }];
  for (const name of ['', '   ', null, 42, 'x'.repeat(201), 'broken\u0000xml']) invalid.push(goodEvent({ name }));
  for (const booth of [null, 42, 'x'.repeat(101), 'broken\u0001xml']) invalid.push(goodEvent({ booth }));
  for (const startDate of ['2026-02-29', '1900-02-29', '2026-04-31', '0000-01-01', '2026-2-01', '2026-12-12T00:00:00Z', null, 42]) {
    invalid.push(goodEvent({ startDate }));
  }
  for (const endDate of ['2026-12-11', '2026-13-01', null, false]) invalid.push(goodEvent({ endDate }));
  for (const confirmed of [null, 'true', 1]) invalid.push(goodEvent({ confirmed }));
  for (const record of invalid) {
    write(goodConfig([record]));
    assert.throws(() => loadBotConfig(file), (error) => error.code === 'QQ_BOT_CONFIG_INVALID');
  }
  for (const [startDate, endDate] of [['2000-02-29', '2000-03-01'], ['2026-12-31', '2027-01-02'], ['0001-01-01', ''], ['2026-12-12', '2026-12-12']]) {
    write(goodConfig([goodEvent({ startDate, endDate })]));
    assert.equal(loadBotConfig(file).events[0].endDate, endDate);
  }
});

test('配置限制记录数量，空列表与200条完整记录均可用', (t) => {
  const { file, write } = configFile(t, goodConfig([]));
  assert.deepEqual(loadBotConfig(file).events, []);
  write(goodConfig(Array.from({ length: 200 }, (_, index) => goodEvent({ name: '马 Only ' + index }))));
  assert.equal(loadBotConfig(file).events.length, 200);
  for (const events of [null, {}, 'events', Array.from({ length: 201 }, () => goodEvent())]) {
    write({ shopUrl: goodConfig().shopUrl, events });
    assert.throws(() => loadBotConfig(file), (error) => error.code === 'QQ_BOT_CONFIG_INVALID');
  }
});

const fixedNow = () => new Date('2026-12-09T04:00:00Z');
const characters = () => [
  { id: 'special_week', chineseSimplified: '特别周', english: 'Special Week', status: 'done' },
  { id: 'gold_ship', chineseSimplified: '黄金船', english: 'Gold Ship', status: 'doing' },
  { id: 'rice_shower', chineseSimplified: '米浴', english: 'Rice Shower', status: 'none' },
];

function commandFixture(overrides = {}) {
  const svgs = [];
  const fakePng = Buffer.from('mock-image-output');
  const handler = createCommandHandler({
    getItems: characters, getConfig: goodConfig, now: fixedNow,
    renderImage: (svg) => { svgs.push(svg); return fakePng; }, ...overrides,
  });
  return { handler, svgs, fakePng };
}

test('指令严格匹配三条斜杠命令，接受全角斜杠和首尾空白', async () => {
  const { handler, svgs } = commandFixture();
  for (const input of [null, 42, '', '大家好', '御守角色', '/御守角色 特别周', '/御守角色额外', '/出摊计划 往期', '/查库存 特别周', '@机器人 /御守角色']) {
    assert.equal(await handler(input), null, String(input));
  }
  assert.equal(svgs.length, 0);
  const text = await handler('  ／淘宝店铺 \n');
  assert.equal(text.type, 'text');
  assert.match(text.content, /https:\/\/shop418316752\.taobao\.com\/category\.htm/);
});

test('店铺指令只读取配置，不读取角色、不渲染图片、不依赖字体', async () => {
  let reads = 0;
  const { handler } = commandFixture({
    getItems: () => { throw new Error('不应读取角色'); },
    getConfig: () => { reads++; return goodConfig(); },
    now: () => { throw new Error('文本回复不应请求图片时间'); },
    renderImage: () => { throw new Error('不应渲染'); },
  });
  assert.deepEqual(await handler('/淘宝店铺'), {
    type: 'text', content: '这是我们的淘宝店铺！\nhttps://shop418316752.taobao.com/category.htm',
  });
  assert.equal(reads, 1);
});

test('角色指令一次读取全部角色快照，一张图片不依赖出摊配置', async () => {
  const original = characters();
  const before = clone(original);
  let reads = 0;
  const { handler, svgs, fakePng } = commandFixture({
    getItems: () => { reads++; return original; },
    getConfig: () => { throw new Error('配置不可用'); },
  });
  const result = await handler(' /御守角色 ');
  assert.equal(result.type, 'image');
  assert.equal(result.filename, 'omamori-characters.png');
  assert.equal(result.content, '下面是御守制作清单哦～');
  assert.equal(result.buffer, fakePng);
  assert.equal(svgs.length, 1);
  assert.equal(reads, 1);
  for (const item of original) assert.ok(svgs[0].includes(item.chineseSimplified));
  assert.deepEqual(original, before);
});

test('出摊指令仅绘制已确认记录，包含过去未来及空摊位，不改写配置', async () => {
  const config = goodConfig([
    goodEvent({ name: '已结束的马 Only', startDate: '2026-01-01' }),
    goodEvent({ name: '未来已确认马 Only', startDate: '2027-01-02', booth: '' }),
    goodEvent({ name: '还未确认的活动', confirmed: false }),
    { name: '未显式填确认字段', startDate: '2027-01-03', endDate: '', booth: 'B-03' },
  ]);
  const before = clone(config);
  const { handler, svgs } = commandFixture({ getConfig: () => config });
  const result = await handler('/出摊计划');
  assert.equal(result.type, 'image');
  assert.equal(result.filename, 'event-plans.png');
  assert.equal(result.content, '下面是我们的出摊计划！');
  assert.equal(svgs.length, 1);
  for (const name of ['已结束的马 Only', '未来已确认马 Only', '未显式填确认字段']) assert.ok(svgs[0].includes(name));
  assert.ok(!svgs[0].includes('还未确认的活动'));
  assert.deepEqual(config, before);
});

test('每次图片查询重新读取最新快照，支持异步 PNG 渲染和空出摊图', async () => {
  let current = characters();
  const { handler, svgs } = commandFixture({
    getItems: () => current, getConfig: () => goodConfig([]),
    renderImage: async (svg) => { svgs.push(svg); return Buffer.from('async-png'); },
  });
  await handler('/御守角色');
  current = [{ id: 'new', chineseSimplified: '新角色', status: 'done' }];
  await handler('/御守角色');
  assert.ok(!svgs[0].includes('新角色'));
  assert.ok(svgs[1].includes('新角色'));
  assert.ok(!svgs[1].includes('特别周'));
  assert.equal((await handler('/出摊计划')).type, 'image');
  assert.equal(svgs.length, 3);
});

test('数据错误和渲染失败明确抛出，不返回空图片或悄悄空列表', async () => {
  const brokenConfig = commandFixture({ getConfig: () => { throw new Error('配置损坏'); } }).handler;
  await assert.rejects(brokenConfig('/淘宝店铺'), /配置损坏/);
  await assert.rejects(brokenConfig('/出摊计划'), /配置损坏/);
  const brokenItems = commandFixture({ getItems: () => { throw new Error('数据不可用'); } }).handler;
  await assert.rejects(brokenItems('/御守角色'), /数据不可用/);
  for (const rendered of ['', null, Buffer.alloc(0)]) {
    const handler = commandFixture({ renderImage: () => rendered }).handler;
    await assert.rejects(handler('/御守角色'), /图片生成失败/);
  }
  const brokenRender = commandFixture({ renderImage: async () => { throw new Error('字体不可用'); } }).handler;
  await assert.rejects(brokenRender('/御守角色'), /字体不可用/);
});
