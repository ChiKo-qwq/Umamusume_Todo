const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createVotingStore, isVotingCommand, getVotingPeriod, ANNOUNCEMENT } = require('../voting');

const roster = [
  { id: 'special_week', chineseSimplified: '特别周', chineseTraditional: '特別週', japanese: 'スペシャルウィーク', english: 'Special Week' },
  { id: 'silence_suzuka', chineseSimplified: '无声铃鹿', chineseTraditional: '無聲鈴鹿', japanese: 'サイレンススズカ', english: 'Silence Suzuka' },
];
const context = (overrides = {}) => ({ kind: 'group', target: 'group-openid', userId: 'group-user-1', messageId: 'message-1', ...overrides });

function assertReceipt(result, name) {
  assert.deepEqual(result, { type: 'text', mentionSender: true, content: '，已经收到投票！投票角色为 ' + name });
}

function rejectionContent(result) {
  assert.equal(result.type, 'text');
  assert.equal(result.mentionSender, undefined);
  assert.doesNotMatch(result.content, /已经收到投票/);
  return result.content;
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ura-voting-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'data', 'voting.json');
  let timestamp = Date.parse('2026-12-01T00:00:00+08:00');
  let source = structuredClone(roster);
  const args = { file, getCharacters: () => source, now: () => timestamp, ...options };
  const store = createVotingStore(args);
  return {
    root, file, args, store,
    time: (value) => { timestamp = Date.parse(value); },
    characters: (value) => { source = value; },
    bind: () => store.configureGroup('group-openid'),
  };
}

test('投票窗口按北京时间计算，准确涵盖1日0时并在2日0时截止，与进程时区无关', () => {
  const cases = [
    ['2026-11-30T15:59:59.999Z', '2026-11', false],
    ['2026-11-30T16:00:00.000Z', '2026-12', true],
    ['2026-12-01T15:59:59.999Z', '2026-12', true],
    ['2026-12-01T16:00:00.000Z', '2026-12', false],
    ['2026-12-31T16:00:00.000Z', '2027-01', true],
    ['2028-02-29T16:00:00.000Z', '2028-03', true],
  ];
  for (const [at, month, isOpen] of cases) {
    assert.deepEqual(getVotingPeriod(new Date(at)), {
      month, startAt: month + '-01T00:00:00+08:00', endAt: month + '-02T00:00:00+08:00', isOpen,
    });
  }
  for (const invalid of [NaN, Infinity, -1, undefined]) {
    if (invalid !== undefined) assert.throws(() => getVotingPeriod(invalid), { status: 503 });
  }
});

test('只识别完整投票指令；全角输入按NFKC识别', () => {
  for (const value of ['/投票', '/投票 特别周', '　／投票　Ｓｐｅｃｉａｌ　Ｗｅｅｋ　', '/投票\n特别周']) assert.equal(isVotingCommand(value), true);
  for (const value of ['/投票帮助', '/投票特别周', '投票 特别周', null, {}, '/猜马娘']) assert.equal(isVotingCommand(value), false);
});

test('首次读取不创建文件，绑定持久化且重复绑定不写盘', (t) => {
  const { file, store, args, bind } = fixture(t);
  assert.equal(store.getGroupOpenid(), null);
  assert.equal(store.snapshot().groupBound, false);
  assert.equal(store.pendingAnnouncement(), null);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  for (const value of [null, '', 'with space', '\nopenid', 'a'.repeat(257), {}]) assert.throws(() => store.configureGroup(value), { status: 400 });
  assert.equal(fs.existsSync(file), false);
  bind();
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  bind();
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(createVotingStore(args).getGroupOpenid(), 'group-openid');
});

test('只允许绑定群内具有可靠身份的用户投票，私聊、其他群及缺少用户ID均不记票', (t) => {
  const { store, bind } = fixture(t);
  assert.match(rejectionContent(store.handle('/投票 特别周', context())), /尚未绑定/);
  bind();
  const invalid = [
    context({ kind: 'c2c' }), context({ target: 'other-group' }), context({ userId: undefined }),
    context({ userId: '' }), context({ userId: 'a\nb' }), context({ messageId: undefined }), null,
  ];
  for (const value of invalid) rejectionContent(store.handle('/投票 特别周', value));
  assert.equal(store.snapshot().totalVotes, 0);
  assert.equal(store.handle('/猜马娘', context()), null);
});

test('完整简繁日英名称、角色ID及全角英文匹配同一马娘，每个用户只记1票', (t) => {
  const { store, bind } = fixture(t);
  bind();
  for (const [index, name] of ['特别周', '特別週', 'スペシャルウィーク', 'special WEEK', 'special_week', 'Ｓｐｅｃｉａｌ　Ｗｅｅｋ'].entries()) {
    assertReceipt(store.handle('/投票 ' + name, context({ userId: 'user-' + index, messageId: 'vote-' + index })), '特别周');
  }
  const summary = store.snapshot();
  assert.equal(summary.totalVotes, 6);
  assert.deepEqual(summary.results, [{ characterId: 'special_week', name: '特别周', votes: 6 }]);
});

test('首次、同角色重复和改投均确认角色；改投保持一人一票，旧回调重放不回复且重启后仍去重', (t) => {
  const { store, args, bind, file } = fixture(t);
  bind();
  assertReceipt(store.handle('/投票 特别周', context()), '特别周');
  assertReceipt(store.handle('/投票 特别周', context({ messageId: 'message-2' })), '特别周');
  assert.equal(store.snapshot().totalVotes, 1);
  assertReceipt(store.handle('/投票 无声铃鹿', context({ messageId: 'message-3' })), '无声铃鹿');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(store.handle('/投票 特别周', context()), null);
  assert.equal(store.handle('/投票 特别周', context({ messageId: 'message-2' })), null);
  const restarted = createVotingStore(args);
  assert.equal(restarted.handle('/投票 特别周', context()), null);
  assert.equal(restarted.handle('/投票 特别周', context({ messageId: 'message-2' })), null);
  assert.equal(restarted.handle('/投票 无声铃鹿', context({ messageId: 'message-3' })), null);
  assert.deepEqual(restarted.snapshot().results, [{ characterId: 'silence_suzuka', name: '无声铃鹿', votes: 1 }]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('无名称、未知名和不完整名均不记票，可用完整英文名或ID消除重名歧义', (t) => {
  const { store, bind, characters } = fixture(t);
  bind();
  for (const value of ['/投票', '/投票   ', '/投票 不存在的马娘', '/投票 特别', '/投票 ' + '名'.repeat(257)]) {
    rejectionContent(store.handle(value, context()));
  }
  characters([roster[0], { ...roster[1], chineseSimplified: '特别周' }]);
  assert.match(rejectionContent(store.handle('/投票 特别周', context())), /多位马娘/);
  assert.equal(store.snapshot().totalVotes, 0);
  assertReceipt(store.handle('/投票 Silence Suzuka', context()), '特别周');
  assert.deepEqual(store.snapshot().results, [{ characterId: 'silence_suzuka', name: '特别周', votes: 1 }]);
});

test('开放前及截止后不接收投票或改投，边界最后一毫秒仍可投票', (t) => {
  const { store, bind, time } = fixture(t);
  bind();
  time('2026-11-30T23:59:59.999+08:00');
  assert.match(rejectionContent(store.handle('/投票 特别周', context())), /尚未开始或已经截止/);
  time('2026-12-01T23:59:59.999+08:00');
  assertReceipt(store.handle('/投票 特别周', context()), '特别周');
  time('2026-12-02T00:00:00+08:00');
  assert.match(rejectionContent(store.handle('/投票 无声铃鹿', context({ messageId: 'message-2' }))), /尚未开始或已经截止/);
  assert.deepEqual(store.snapshot().results, [{ characterId: 'special_week', name: '特别周', votes: 1 }]);
});

test('跨月独立计票且保留历史，在同一群同一用户次月可再次投票', (t) => {
  const { store, bind, time, args } = fixture(t);
  bind();
  store.handle('/投票 特别周', context());
  time('2027-01-01T00:00:00+08:00');
  assert.equal(store.snapshot().totalVotes, 0);
  assert.deepEqual(store.snapshot().months, ['2027-01', '2026-12']);
  store.handle('/投票 无声铃鹿', context({ messageId: 'january' }));
  const restarted = createVotingStore(args);
  assert.equal(restarted.snapshot().totalVotes, 1);
  const previous = restarted.snapshot({ month: '2026-12' });
  assert.equal(previous.isOpen, false);
  assert.deepEqual(previous.results, [{ characterId: 'special_week', name: '特别周', votes: 1 }]);
  assert.equal(previous.currentMonth, '2027-01');
  assert.equal(previous.selectedMonth, '2026-12');
  assert.deepEqual(restarted.snapshot({ month: '2026-10' }).results, []);
  for (const month of ['2026-13', '2026-1', '../../', null, []]) assert.throws(() => restarted.snapshot({ month }), { status: 400 });
});

test('统计按照票数排序，展示实时译名；角色被移除后仍保留投票时名称', (t) => {
  const { store, bind, characters } = fixture(t);
  bind();
  store.handle('/投票 特别周', context());
  store.handle('/投票 无声铃鹿', context({ userId: 'user-2', messageId: 'message-2' }));
  store.handle('/投票 无声铃鹿', context({ userId: 'user-3', messageId: 'message-3' }));
  characters([{ ...roster[1], chineseSimplified: '新的铃鹿译名' }]);
  assert.deepEqual(store.snapshot().results, [
    { characterId: 'silence_suzuka', name: '新的铃鹿译名', votes: 2 },
    { characterId: 'special_week', name: '特别周', votes: 1 },
  ]);
});

test('后台统计不暴露用户、消息或群openid，外部修改返回值不会污染存档', (t) => {
  const { store, bind, file } = fixture(t);
  bind();
  store.handle('/投票 特别周', context());
  const summary = store.snapshot();
  assert.doesNotMatch(JSON.stringify(summary), /group-user-1|message-1|group-openid|userKey|seen/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /group-user-1|message-1/);
  summary.results[0].votes = 900;
  summary.months.push('2020-01');
  summary.announcement.status = 'sent';
  assert.equal(store.snapshot().results[0].votes, 1);
  assert.equal(store.snapshot().announcement.status, 'pending');
});

test('公告仅在开放且已绑定时待发送，失败可重试，成功跨重启不重复并自动开启次月公告', (t) => {
  const { store, args, bind, time } = fixture(t);
  assert.equal(store.pendingAnnouncement(), null);
  bind();
  const expected = { month: '2026-12', target: 'group-openid', content: ANNOUNCEMENT };
  assert.deepEqual(store.pendingAnnouncement(), expected);
  store.markAnnouncementFailed('2026-12');
  assert.equal(store.snapshot().announcement.status, 'failed');
  assert.deepEqual(createVotingStore(args).pendingAnnouncement(), expected);
  store.markAnnouncementSent('2026-12');
  assert.equal(store.snapshot().announcement.status, 'sent');
  assert.equal(store.pendingAnnouncement(), null);
  assert.equal(createVotingStore(args).pendingAnnouncement(), null);
  store.markAnnouncementFailed('2026-12');
  assert.equal(store.snapshot().announcement.status, 'sent');
  time('2027-01-01T00:00:00+08:00');
  assert.deepEqual(store.pendingAnnouncement(), { ...expected, month: '2027-01' });
  time('2027-01-02T00:00:00+08:00');
  assert.equal(store.pendingAnnouncement(), null);
});

test('无投票的月份仍可保存公告历史，错过整个月窗口不补发过期公告', (t) => {
  const { store, bind, time } = fixture(t);
  bind();
  store.markAnnouncementSent('2026-12');
  time('2027-02-02T00:00:00+08:00');
  assert.deepEqual(store.snapshot().months, ['2027-02', '2026-12']);
  assert.equal(store.pendingAnnouncement(), null);
  assert.equal(store.snapshot({ month: '2026-12' }).announcement.status, 'sent');
  assert.equal(store.snapshot({ month: '2026-12' }).totalVotes, 0);
});

test('损坏、无效结构及超大存档失败关闭，不会重置历史数据', (t) => {
  const { root, file, args, bind, store } = fixture(t);
  bind();
  store.handle('/投票 特别周', context());
  const valid = JSON.parse(fs.readFileSync(file, 'utf8'));
  const invalid = [
    'not json', 'null', '[]', JSON.stringify({ version: 1, groupOpenid: null, months: {} }),
    JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, months: [valid.months[0], valid.months[0]] }),
    JSON.stringify({ ...valid, months: [{ ...valid.months[0], month: '2026-99' }] }),
    JSON.stringify({ ...valid, months: [{ ...valid.months[0], votes: [valid.months[0].votes[0], valid.months[0].votes[0]] }] }),
  ];
  for (const source of invalid) {
    fs.writeFileSync(file, source);
    assert.throws(() => createVotingStore(args), { status: 503 });
    assert.equal(fs.readFileSync(file, 'utf8'), source);
  }
  const big = path.join(root, 'big.json');
  fs.writeFileSync(big, Buffer.alloc(32 * 1024 * 1024 + 1));
  assert.throws(() => createVotingStore({ ...args, file: big }), { status: 503 });
  assert.throws(() => createVotingStore({ ...args, file: root }), { status: 503 });
});

test('写盘失败不确认投票、不改变内存或旧文件，恢复存储后同一消息可重试', (t) => {
  const { store, file, bind } = fixture(t);
  bind();
  const before = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync;
  try {
    fs.renameSync = (source, target) => {
      if (target === file) throw Object.assign(new Error('disk unavailable'), { code: 'ENOSPC' });
      return rename(source, target);
    };
    assert.throws(() => store.handle('/投票 特别周', context()), { status: 503 });
    assert.equal(store.snapshot().totalVotes, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['voting.json']);
  } finally { fs.renameSync = rename; }
  assertReceipt(store.handle('/投票 特别周', context()), '特别周');
  assert.equal(store.snapshot().totalVotes, 1);
});

test('角色名单损坏不会接受未知候选或给出成功回复', (t) => {
  const { store, bind, characters } = fixture(t);
  bind();
  characters(null);
  assert.throws(() => store.handle('/投票 特别周', context()), { status: 503 });
  characters(roster);
  assert.equal(store.snapshot().totalVotes, 0);
});
