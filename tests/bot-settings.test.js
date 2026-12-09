const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadBotConfig, validateBotConfig } = require('../bot-config');
const { createBotSettingsStore, readBotSettings, MAX_SETTINGS_BYTES } = require('../bot-settings');
const { MAX_TEXT_BYTES, SHOP_REPLY_PREFIX } = require('../bot-constants');

const shopUrl = 'https://shop418316752.taobao.com/category.htm';
const seed = () => ({ shopUrl, events: [] });
const plan = (overrides = {}) => ({ id: 'event_1', name: '用于测试的出摊', startDate: '2027-01-02', ...overrides });
const body = (overrides = {}) => ({ revision: 0, shopUrl, events: [], ...overrides });
const hasStatus = (status) => (error) => error.status === status && /[\u4e00-\u9fff]/u.test(error.message);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ura-bot-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, 'data', 'bot-settings.json') };
}

test('首次缺少运行文件时只读模板、不创建目录；旧计划获得跨实例稳定 ID', (t) => {
  const { root, file } = fixture(t);
  const templateFile = path.join(root, 'qq-bot.json');
  const initial = { shopUrl, events: [
    { name: '模板中的既有活动', startDate: '2027-01-02' },
    { name: '模板中的既有活动', startDate: '2027-01-02' },
  ] };
  const bytes = JSON.stringify(initial, null, 2);
  fs.writeFileSync(templateFile, bytes);
  let reads = 0;
  const options = { getInitialConfig: () => { reads++; return loadBotConfig(templateFile); } };
  const store = createBotSettingsStore(file, options);
  const snapshot = store.snapshot();
  assert.equal(snapshot.revision, 0);
  assert.equal(snapshot.updatedAt, null);
  assert.equal(snapshot.events.length, 2);
  assert.match(snapshot.events[0].id, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(snapshot.events[0].id, snapshot.events[1].id);
  assert.deepEqual(createBotSettingsStore(file, options).snapshot(), snapshot);
  assert.deepEqual(store.getConfig(), validateBotConfig(initial));
  assert.deepEqual(readBotSettings(file, options), store.getConfig());
  store.snapshot();
  store.getConfig();
  assert.equal(reads, 3);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  assert.equal(fs.readFileSync(templateFile, 'utf8'), bytes);
  assert.deepEqual(initial.events[0], { name: '模板中的既有活动', startDate: '2027-01-02' });
});

test('空模板保持空计划；snapshot 和机器人配置都是独立副本，不含凭据或事件 ID', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  assert.deepEqual(store.snapshot(), { revision: 0, updatedAt: null, shopUrl, events: [] });
  const saved = store.update(body({ events: [plan()] }));
  const snapshot = store.snapshot();
  snapshot.events[0].name = '外部改动';
  saved.events[0].id = 'other-id';
  const config = store.getConfig();
  config.events[0].booth = '被外部改动';
  assert.equal(store.snapshot().events[0].id, 'event_1');
  assert.equal(store.snapshot().events[0].name, '用于测试的出摊');
  assert.equal(store.snapshot().events[0].booth, '');
  assert.deepEqual(Object.keys(store.getConfig()).sort(), ['events', 'shopUrl']);
  assert.deepEqual(Object.keys(store.getConfig().events[0]).sort(), ['booth', 'confirmed', 'endDate', 'name', 'startDate']);
  assert.doesNotThrow(() => validateBotConfig(store.getConfig()));
});

test('首次保存才写盘，省略的活动字段兼容旧格式；重启优先运行文件而不读取坏模板', (t) => {
  const { root, file } = fixture(t);
  const template = path.join(root, 'qq-bot.json');
  const original = JSON.stringify(seed());
  fs.writeFileSync(template, original);
  const store = createBotSettingsStore(file, { getInitialConfig: () => loadBotConfig(template) });
  assert.equal(fs.existsSync(file), false);
  const saved = store.update(body({ shopUrl: 'https://example.com', events: [plan({ name: '  已有活动  ' })] }));
  assert.equal(saved.revision, 1);
  assert.equal(saved.shopUrl, 'https://example.com/');
  assert.equal(new Date(saved.updatedAt).toISOString(), saved.updatedAt);
  assert.deepEqual(saved.events[0], { id: 'event_1', name: '已有活动', startDate: '2027-01-02', endDate: '', booth: '', confirmed: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(template, 'utf8'), original);
  fs.writeFileSync(template, '损坏的模板');
  let reads = 0;
  const options = { getInitialConfig: () => { reads++; throw new Error('不应该读取'); } };
  assert.deepEqual(createBotSettingsStore(file, options).snapshot(), saved);
  assert.deepEqual(readBotSettings(file, options), store.getConfig());
  assert.equal(reads, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bot-settings.json']);
});

test('新增、编辑与删除完整计划递增版本，冲突不写盘并返回隔离的当前快照', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  const first = store.update(body({ events: [plan(), plan({ id: 'event-2', confirmed: false })] }));
  const second = store.update({ revision: first.revision, shopUrl, events: [
    { ...first.events[0], booth: 'A-01', endDate: '2027-01-03' }, first.events[1],
  ] });
  assert.equal(second.revision, 2);
  assert.equal(second.events[0].booth, 'A-01');
  assert.equal(second.events[1].confirmed, false);
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.update({ revision: 1, shopUrl, events: [] }), (error) => {
    assert.equal(error.status, 409);
    assert.deepEqual(error.current, second);
    error.current.events[0].name = '不能污染内部状态';
    return true;
  });
  assert.deepEqual(store.snapshot(), second);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const deleted = store.update({ revision: second.revision, shopUrl, events: [] });
  assert.equal(deleted.revision, 3);
  assert.deepEqual(deleted.events, []);
  assert.deepEqual(createBotSettingsStore(file).snapshot(), deleted);
});

test('严格校验版本、完整根字段和事件 ID，不允许额外字段或凭据落盘', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  const invalid = [
    null, [], {}, { shopUrl, events: [] }, body({ revision: -1 }), body({ revision: 1.5 }), body({ revision: '0' }),
    body({ revision: Number.MAX_SAFE_INTEGER + 1 }), { ...body(), appSecret: 'fake-secret' },
    { revision: 0, shopUrl }, body({ events: [plan({ id: '' })] }), body({ events: [plan({ id: 'with spaces' })] }),
    body({ events: [plan({ id: '../escape' })] }), body({ events: [plan({ id: '中' })] }),
    body({ events: [plan({ id: 'a'.repeat(65) })] }), body({ events: [plan(), plan()] }),
    body({ events: [{ name: '没有 ID', startDate: '2027-01-02' }] }),
    body({ events: [plan({ appSecret: 'fake-secret' })] }),
  ];
  for (const value of invalid) assert.throws(() => store.update(value), hasStatus(400));
  assert.equal(fs.existsSync(file), false);
  const saved = store.update(body({ events: [plan({ id: 'a_'.repeat(32) })] }));
  assert.equal(saved.events[0].id.length, 64);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /appSecret|fake-secret/);
});

test('沿用原配置的 HTTPS 链接、真实日期、范围、文字及确认状态校验', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  for (const url of ['http://example.com/', 'https://user:pass@example.com/', 'not a url', 'https://example.com/a b', '', 'x'.repeat(2049)]) {
    assert.throws(() => store.update(body({ shopUrl: url })), hasStatus(400));
  }
  for (const changes of [
    { name: '' }, { name: 'x'.repeat(201) }, { name: 'bad\u0000name' },
    { startDate: '2027-02-29' }, { startDate: '2027-13-01' }, { startDate: '0000-01-01' },
    { startDate: '2027-1-2' }, { startDate: 20270102 }, { endDate: null },
    { endDate: '2027-01-01' }, { booth: 'x'.repeat(101) }, { booth: 1 },
    { confirmed: 'true' }, { confirmed: null },
  ]) assert.throws(() => store.update(body({ events: [plan(changes)] })), hasStatus(400));
  assert.throws(() => store.update(body({ events: Array.from({ length: 201 }, (_, i) => plan({ id: 'event-' + i })) })), hasStatus(400));
  assert.equal(fs.existsSync(file), false);
  const saved = store.update(body({ events: Array.from({ length: 200 }, (_, i) => plan({ id: 'event-' + i, startDate: '2028-02-29' })) }));
  assert.equal(saved.events.length, 200);
});

test('超过 256 KiB 的直接调用和不可序列化输入均拒绝，不创建文件', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  assert.throws(() => store.update({ ...body(), huge: '大'.repeat(MAX_SETTINGS_BYTES) }), hasStatus(413));
  const circular = body();
  circular.events.push(circular);
  assert.throws(() => store.update(circular), hasStatus(400));
  assert.throws(() => store.update(body({ revision: 1n })), hasStatus(400));
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(store.snapshot(), { revision: 0, updatedAt: null, ...seed() });
});

test('保存店铺链接按完整回复的 UTF-8 预算校验，拒绝长 ASCII 和 Unicode 编码膨胀', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  const saved = store.update(body());
  const before = fs.readFileSync(file, 'utf8');
  const ascii = 'https://example.com/' + 'x'.repeat(1800);
  const unicode = 'https://example.com/' + '汉'.repeat(300);
  for (const shopUrl of [ascii, unicode]) {
    assert.ok(shopUrl.length < 2048);
    assert.ok(Buffer.byteLength(SHOP_REPLY_PREFIX + new URL(shopUrl).toString(), 'utf8') > MAX_TEXT_BYTES);
    assert.throws(() => store.update({ revision: saved.revision, shopUrl, events: [] }),
      (error) => error.status === 400 && /店铺链接过长/.test(error.message));
    assert.deepEqual(store.snapshot(), saved);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
  // 规范化后的完整回复恰好达到预算仍可保存，不能为了凑长度截断 URL。
  const urlBase = 'https://example.com/汉';
  const fill = MAX_TEXT_BYTES - Buffer.byteLength(SHOP_REPLY_PREFIX + new URL(urlBase).toString(), 'utf8');
  const source = urlBase + 'x'.repeat(fill);
  const expected = new URL(source).toString();
  const accepted = store.update({ revision: saved.revision, shopUrl: source, events: [] });
  assert.equal(accepted.shopUrl, expected);
  assert.equal(store.getConfig().shopUrl, expected);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).shopUrl, expected);
  assert.equal(Buffer.byteLength(SHOP_REPLY_PREFIX + accepted.shopUrl, 'utf8'), MAX_TEXT_BYTES);
});

test('存在的损坏、超大或错误结构运行文件必须 503，不回退或覆盖模板', (t) => {
  const { root, file } = fixture(t);
  fs.mkdirSync(path.dirname(file));
  let reads = 0;
  const options = { getInitialConfig: () => { reads++; return seed(); } };
  const valid = { revision: 1, updatedAt: '2026-12-09T04:00:00.000Z', ...seed() };
  const sources = [
    '{broken', ' '.repeat(MAX_SETTINGS_BYTES + 1), JSON.stringify(null),
    JSON.stringify({ ...valid, revision: -1 }), JSON.stringify({ ...valid, revision: '1' }),
    JSON.stringify({ ...valid, updatedAt: 'yesterday' }), JSON.stringify({ ...valid, updatedAt: '2026-02-30T00:00:00.000Z' }),
    JSON.stringify({ ...valid, updatedAt: undefined }), JSON.stringify({ ...valid, appSecret: 'fake-secret' }),
    JSON.stringify({ ...valid, events: [plan({ id: '' })] }), JSON.stringify({ ...valid, events: [plan(), plan()] }),
    JSON.stringify({ ...valid, events: [{ name: '没有 ID', startDate: '2027-01-02' }] }),
  ];
  for (const source of sources) {
    fs.writeFileSync(file, source);
    assert.throws(() => createBotSettingsStore(file, options), hasStatus(503));
    assert.throws(() => readBotSettings(file, options), hasStatus(503));
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
  assert.equal(reads, 0);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.throws(() => createBotSettingsStore(file, options), hasStatus(503));
  assert.equal(reads, 0);
  assert.deepEqual(fs.readdirSync(root), ['data']);
});

test('初始配置缺失或无效必须 503，不虚构空记录或写入运行文件', (t) => {
  const { file } = fixture(t);
  for (const getInitialConfig of [
    () => { throw new Error('read failed'); }, () => ({}), () => ({ ...seed(), events: [plan()] }),
  ]) assert.throws(() => createBotSettingsStore(file, { getInitialConfig }), hasStatus(503));
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('磁盘写入中断及 rename 失败不改变当前状态或原文件，并清理临时文件', (t) => {
  const { file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  const initial = store.update(body({ events: [plan()] }));
  const before = fs.readFileSync(file, 'utf8');
  const writeFile = fs.writeFileSync;
  const rename = fs.renameSync;
  const next = { revision: initial.revision, shopUrl, events: [] };
  try {
    fs.writeFileSync = function (target, source, options) {
      if (typeof target === 'string' && target.startsWith(file + '.') && target.endsWith('.tmp')) {
        writeFile.call(this, target, 'partial', options);
        const error = new Error('simulated disk full'); error.code = 'ENOSPC'; throw error;
      }
      return writeFile.apply(this, arguments);
    };
    assert.throws(() => store.update(next), hasStatus(503));
  } finally { fs.writeFileSync = writeFile; }
  assert.deepEqual(store.snapshot(), initial);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bot-settings.json']);
  try {
    fs.renameSync = function (source, target) {
      if (target === file) { const error = new Error('simulated rename error'); error.code = 'EACCES'; throw error; }
      return rename.apply(this, arguments);
    };
    assert.throws(() => store.update(next), hasStatus(503));
  } finally { fs.renameSync = rename; }
  assert.deepEqual(store.snapshot(), initial);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['bot-settings.json']);
  assert.equal(store.update(next).revision, initial.revision + 1);
});

test('首次保存的父目录创建失败不更改内存，且不会覆盖已有的非目录文件', (t) => {
  const { root, file } = fixture(t);
  const store = createBotSettingsStore(file, { getInitialConfig: seed });
  fs.writeFileSync(path.dirname(file), 'do not overwrite');
  const initial = store.snapshot();
  assert.throws(() => store.update(body()), hasStatus(503));
  assert.deepEqual(store.snapshot(), initial);
  assert.equal(fs.readFileSync(path.join(root, 'data'), 'utf8'), 'do not overwrite');
});
