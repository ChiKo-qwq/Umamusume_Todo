const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGuessGame, isGuessGameCommand } = require('../guess-game');

const characters = () => [
  { id: 'special_week', chineseSimplified: '特别周', chineseTraditional: '特別週', japanese: 'スペシャルウィーク', english: 'Special Week' },
  { id: 'gold_ship', chineseSimplified: '黄金船', chineseTraditional: '黃金船', japanese: 'ゴールドシップ', english: 'Gold Ship' },
  ...Array.from({ length: 6 }, (_, index) => ({ id: 'alternative_' + index, chineseSimplified: '备选' + (index + 1), english: 'Alternative ' + (index + 1) })),
];

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ura-guess-game-'));
  const file = path.join(directory, 'data', 'guess-game.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let timestamp = 1700000000000;
  let sequence = 0;
  let source = characters();
  const config = { file, getCharacters: () => source, now: () => timestamp, randomInt: () => 0, ...options };
  let game = createGuessGame(config);
  return {
    directory, file, config,
    get game() { return game; },
    context: (overrides = {}) => ({ kind: 'group', target: 'group-a', actorId: 'private-actor-a', messageId: 'message-' + (++sequence), ...overrides }),
    play(text, overrides = {}) { return game.handle(text, this.context(overrides)); },
    reopen() { game = createGuessGame(config); return game; },
    time(value) { if (value !== undefined) timestamp = value; return timestamp; },
    source(value) { source = value; },
    read() { return JSON.parse(fs.readFileSync(file, 'utf8')); },
  };
}

test('仅识别游戏命令，缺身份友好拒绝，不读角色或创建数据', (t) => {
  const f = fixture(t, { getCharacters: () => { throw new Error('不应读角色'); } });
  for (const command of ['/猜马娘', ' ／提示 ', '/猜', '/猜 特别周', '/猜\nSpecial Week', '/猜马娘排行', '/猜马娘帮助', ' ／结束猜马娘 ']) {
    assert.equal(isGuessGameCommand(command), true, command);
  }
  for (const command of [null, 1, '', '聊天', '/猜测', '/猜马娘 重新开', '/提示 多一些', '/结束猜马娘 额外', '@机器人 /猜马娘']) {
    assert.equal(isGuessGameCommand(command), false);
    assert.equal(f.game.handle(command), null);
  }
  for (const context of [undefined, {}, f.context({ actorId: '' }), f.context({ kind: 'channel' }), f.context({ target: 'bad id' })]) {
    assert.match(f.game.handle('/猜马娘', context).content, /无法确认答题玩家/);
  }
  assert.equal(fs.existsSync(path.dirname(f.file)), false);
  assert.match(f.play('/猜').content, /用法：\/猜/);
});

test('每群一题、重复开题不重置，初始仅显示字数和掩码，持久化文件私有', (t) => {
  let picks = 0;
  const f = fixture(t, { randomInt: () => { picks++; return 0; } });
  const first = f.play('/猜马娘');
  assert.equal(first.type, 'text');
  assert.match(first.content, /□□□（3字）/);
  assert.match(first.content, /答对可得3分/);
  assert.match(first.content, /玩家1/);
  assert.doesNotMatch(first.content, /特别周|Special Week|private-actor|group-a/);
  const round = f.read().rooms[0].round;
  f.time(f.time() + 10000);
  assert.match(f.play('/猜马娘', { actorId: 'private-actor-b' }).content, /玩家2/);
  assert.deepEqual(f.read().rooms[0].round, round);
  assert.equal(picks, 1);
  assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['guess-game.json']);
});

test('提示逐步揭字且封顶不泄露全名，提示越多答对最低仍有1分', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const first = f.play('/提示').content;
  assert.match(first, /首字母：SW/);
  assert.match(first, /□□□/);
  assert.match(first, /答对可得2分/);
  assert.match(f.play('/提示').content, /特□□/);
  assert.match(f.play('/提示').content, /特别□/);
  const capped = f.play('/提示').content;
  assert.match(capped, /提示已用完/);
  assert.doesNotMatch(capped, /特别周/);
  assert.equal(f.read().rooms[0].round.hints, 3);
  assert.match(f.play('/猜 スペシャルウィーク').content, /\+1分/);

  const short = fixture(t, { getCharacters: () => [{ id: 'rice', chineseSimplified: '米浴', english: 'Rice Shower' }] });
  short.play('/猜马娘'); short.play('/提示');
  assert.match(short.play('/提示').content, /米□/);
  assert.match(short.play('/提示').content, /提示已用完/);
  assert.equal(short.read().rooms[0].round.hints, 2);
});

test('简繁日英答案兼容NFKC、空白及英文大小写；每房积分独立', (t) => {
  const f = fixture(t);
  const aliases = ['特 别 周', '特別週', 'スペシャル ウィーク', 'ｓＰＥＣＩＡＬ　ｗＥＥＫ'];
  for (const [index, name] of aliases.entries()) {
    const context = { target: 'group-' + index };
    f.play('/猜马娘', context); f.play('/提示', context);
    const won = f.play('/猜 ' + name, context);
    assert.match(won.content, /答对了！/);
    assert.match(won.content, /\+2分，累计2分/);
    assert.match(f.play('/猜马娘排行', context).content, /1\. 玩家1：2分（答对1题）/);
    assert.doesNotMatch(won.content, /private-actor|group-/);
  }
});

test('真实名单中的繁中别名与翻译注释可分别答题，繁体标记不参与题目字数', (t) => {
  const real = require('../characters.json');
  for (const [id, aliases] of [
    ['gold_city', ['黃金城', '黃金城市']],
    ['haru_urara', ['春麗', '春烏菈菈']],
    ['seiun_sky', ['星雲天空', '青雲天空']],
  ]) {
    const character = real.find((entry) => entry.id === id);
    assert.ok(character);
    for (const alias of aliases) {
      const f = fixture(t, { getCharacters: () => [character] });
      f.play('/猜马娘');
      assert.match(f.play('/猜 ' + alias).content, /答对了！/);
    }
  }
  const source = real.find((entry) => entry.id === 'blast_onepiece');
  for (const name of ['疾風裝束', '疾風裝束（繁）', '疾風裝束(繁)']) {
    const f = fixture(t, { getCharacters: () => [source] });
    const question = f.play('/猜马娘').content;
    assert.match(question, /中文名：□□□□（4字）/);
    assert.doesNotMatch(question, /简体中文名|裝束|（繁）/);
    f.reopen();
    assert.equal(f.read().rooms[0].round.answer.chineseSimplified, '疾風裝束');
    assert.match(f.play('/猜 ' + name).content, /答对了！/);
  }
});

test('只有不同的有效错答消耗次数，六次后揭晓；下题避免立即重复答案', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  assert.match(f.play('/猜 不存在的角色').content, /本次不计入错答次数/);
  assert.equal(f.read().rooms[0].round.guessedIds.length, 0);
  assert.match(f.play('/猜 黄金船').content, /还剩5次/);
  assert.match(f.play('/猜 黃金船').content, /已经猜过了/);
  assert.equal(f.read().rooms[0].round.guessedIds.length, 1);
  for (let index = 0; index < 5; index++) f.play('/猜 备选' + (index + 1));
  assert.equal(f.read().rooms[0].round, null);
  assert.match(f.play('/提示').content, /没有进行中的题目/);
  assert.match(f.play('/猜马娘排行').content, /没有得分记录/);
  f.play('/猜马娘');
  assert.equal(f.read().rooms[0].round.answer.id, 'gold_ship');
});

test('群聊、不同群与私聊分开计分，玩家编号在房间内稳定', (t) => {
  const f = fixture(t);
  f.play('/猜马娘'); f.play('/猜 特别周');
  f.play('/猜马娘');
  assert.match(f.play('/猜 Gold Ship', { actorId: 'private-actor-b' }).content, /玩家2答对了/);
  const rank = f.play('/猜马娘排行').content;
  assert.match(rank, /1\. 玩家1：3分/);
  assert.match(rank, /2\. 玩家2：3分/);
  assert.doesNotMatch(rank, /private-actor|group-a/);
  assert.match(f.play('/猜马娘排行', { target: 'group-b' }).content, /没有得分记录/);
  assert.match(f.play('/猜马娘排行', { kind: 'c2c' }).content, /没有得分记录/);
  assert.match(f.play('/猜 特别周', { kind: 'c2c' }).content, /没有进行中的题目/);
  assert.equal(f.read().rooms.length, 3);
});

test('同一轮两人抢答只给首个正确答案计分', async (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const results = await Promise.all(['private-actor-a', 'private-actor-b'].map((actorId) => Promise.resolve().then(() => f.play('/猜 特别周', { actorId }))));
  assert.equal(results.filter(({ content }) => content.includes('答对了！')).length, 1);
  assert.equal(f.read().rooms[0].players.reduce((sum, player) => sum + player.score, 0), 3);
  assert.equal(f.read().rooms[0].players.reduce((sum, player) => sum + player.wins, 0), 1);
});

test('题目没有时间限制，过五分钟或一天后重启仍保留同一局和提示并可正常计分', (t) => {
  for (const elapsed of [300000, 24 * 60 * 60 * 1000]) {
    const f = fixture(t);
    const start = f.time();
    const first = f.play('/猜马娘').content;
    assert.doesNotMatch(first, /剩余时间|倒计时|每题5分钟|已超时/);
    f.play('/提示');
    const round = f.read().rooms[0].round;
    f.time(start + elapsed);
    f.reopen();
    const resumed = f.play('/猜马娘').content;
    assert.doesNotMatch(resumed, /剩余时间|倒计时|已超时|特别周/);
    assert.deepEqual(f.read().rooms[0].round, round, '旧存档的开始时间不能导致题目过期或被替换');
    assert.match(resumed, /答对可得2分/);
    assert.match(f.play('/猜 特别周').content, /\+2分，累计2分/);
  }
});

test('任何本局玩家都可主动结束并揭晓，不加分；结束事件跨重启重放不能取消下一局', (t) => {
  const f = fixture(t);
  assert.match(f.play('/结束猜马娘').content, /没有进行中的/);
  f.play('/猜马娘');
  f.play('/猜 特别周');
  f.play('/猜马娘');
  const ending = { actorId: 'private-actor-b', messageId: 'manual-ending' };
  const ended = f.play('/结束猜马娘', ending).content;
  assert.match(ended, /结束/);
  assert.match(ended, /黄金船/);
  assert.doesNotMatch(ended, /答对了|\+\d+分|private-actor|group-a/);
  let room = f.read().rooms[0];
  assert.equal(room.round, null);
  assert.equal(room.previousAnswerId, 'gold_ship');
  assert.deepEqual(room.players.map(({ score, wins }) => ({ score, wins })), [{ score: 3, wins: 1 }, { score: 0, wins: 0 }]);
  assert.match(f.play('/结束猜马娘').content, /没有进行中的/);
  f.play('/猜马娘');
  assert.equal(f.read().rooms[0].round.answer.id, 'special_week', '主动结束后下一题也应避免立刻重复答案');
  f.reopen();
  const bytes = fs.readFileSync(f.file, 'utf8');
  assert.equal(f.play('/结束猜马娘', ending), null);
  assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  assert.match(f.play('/猜 特别周').content, /\+3分，累计6分/);
  room = f.read().rooms[0];
  assert.equal(room.players[1].score, 0);
});

test('主动结束只影响所在房间，不影响其他群或同目标的私聊', (t) => {
  const f = fixture(t);
  const otherGroup = { target: 'group-b' };
  const privateRoom = { kind: 'c2c' };
  for (const context of [{}, otherGroup, privateRoom]) f.play('/猜马娘', context);
  f.play('/结束猜马娘', { actorId: 'private-actor-b' });
  assert.match(f.play('/猜 特别周').content, /没有进行中的/);
  assert.match(f.play('/猜 特别周', otherGroup).content, /\+3分/);
  assert.match(f.play('/猜 特别周', privateRoom).content, /\+3分/);
});

test('题目和分数重启后保留，每日角色名单变动不影响当前题，旧消息跨局重放不写盘', (t) => {
  const f = fixture(t);
  const originalStart = f.context({ messageId: 'original-start' });
  f.game.handle('/猜马娘', originalStart);
  f.play('/提示');
  const before = fs.readFileSync(f.file, 'utf8');
  f.reopen();
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  f.source([characters()[1]]);
  assert.match(f.play('/猜 特別週', { messageId: 'winning-message' }).content, /\+2分/);
  f.reopen(); f.play('/猜马娘');
  const bytes = fs.readFileSync(f.file, 'utf8');
  assert.equal(f.game.handle('/猜马娘', originalStart), null);
  assert.equal(f.play('/猜 特別週', { messageId: 'winning-message' }), null);
  assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  assert.equal(f.read().rooms[0].round.answer.id, 'gold_ship');
  assert.match(f.play('/猜马娘排行').content, /玩家1：2分（答对1题）/);
});

test('排行榜仅列前十名有分玩家，不泄露任何原始身份', (t) => {
  const f = fixture(t);
  for (let number = 1; number <= 12; number++) {
    const context = { actorId: 'opaque-secret-player-' + number };
    f.play('/猜马娘', context);
    const answer = f.read().rooms[0].round.answer.chineseSimplified;
    f.play('/猜 ' + answer, context);
  }
  const ranking = f.play('/猜马娘排行', { actorId: 'opaque-secret-player-12' }).content;
  const rows = ranking.split('\n').filter((line) => /^\d+\./.test(line));
  assert.equal(rows.length, 10);
  assert.match(rows[0], /玩家1：3分/);
  assert.match(rows[9], /玩家10：3分/);
  assert.match(ranking, /你的编号：玩家12/);
  assert.doesNotMatch(ranking, /opaque-secret|group-a/);
});

test('损坏、错误结构、重复房间或过大文件不能默认为空或被覆盖', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const valid = f.read();
  const wrongRound = structuredClone(valid); wrongRound.rooms[0].round.hints = 999;
  const wrongPlayers = structuredClone(valid); wrongPlayers.rooms[0].players[0].score = 9;
  for (const source of [
    '{invalid', 'null', JSON.stringify({ version: 2, rooms: [] }),
    JSON.stringify({ ...valid, rooms: [valid.rooms[0], valid.rooms[0]] }),
    JSON.stringify(wrongRound), JSON.stringify(wrongPlayers), ' '.repeat(4 * 1024 * 1024 + 1),
  ]) {
    fs.writeFileSync(f.file, source);
    assert.throws(() => createGuessGame(f.config), (error) => error.status === 503 && !error.message.includes(f.directory));
    assert.equal(fs.readFileSync(f.file, 'utf8'), source);
  }
});

test('写盘和重命名失败均不前移积分、提示或去重记录，恢复后同消息可安全重试', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const bytes = fs.readFileSync(f.file, 'utf8');
  const write = fs.writeFileSync;
  try {
    fs.writeFileSync = function (file, source, options) {
      if (typeof file === 'string' && file.startsWith(f.file + '.') && file.endsWith('.tmp')) {
        write.call(this, file, 'partial', options);
        throw Object.assign(new Error('test full disk'), { code: 'ENOSPC' });
      }
      return write.apply(this, arguments);
    };
    assert.throws(() => f.play('/提示', { messageId: 'failed-hint' }), /保存失败/);
  } finally { fs.writeFileSync = write; }
  assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['guess-game.json']);

  const rename = fs.renameSync;
  try {
    fs.renameSync = function (source, target) {
      if (target === f.file) throw new Error('test rename failure');
      return rename.apply(this, arguments);
    };
    assert.throws(() => f.play('/猜 特别周', { messageId: 'winning-retry' }), /保存失败/);
  } finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['guess-game.json']);
  assert.match(f.play('/猜 特别周', { messageId: 'winning-retry' }).content, /\+3分，累计3分/);
  assert.equal(f.play('/猜 特别周', { messageId: 'winning-retry' }), null);
});

test('没有候选题目或随机源无效时不创建半成品游戏数据', (t) => {
  for (const options of [{ getCharacters: () => [] }, { getCharacters: () => null }, { randomInt: () => -1 }, { randomInt: () => 10000 }]) {
    const f = fixture(t, options);
    assert.throws(() => f.play('/猜马娘'), (error) => error.status === 503);
    assert.equal(fs.existsSync(f.file), false);
  }
});

test('有界去重缓存不会因高频请求淘汰仍可验签的赢题事件', (t) => {
  const f = fixture(t);
  for (let number = 0; number < 256; number++) f.play('/猜马娘帮助', { messageId: 'message-' + number });
  const before = fs.readFileSync(f.file, 'utf8');
  assert.throws(() => f.play('/猜马娘', { messageId: 'overflow' }), /操作较多/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.equal(f.play('/猜马娘帮助', { messageId: 'message-0' }), null);
  f.reopen();
  assert.equal(f.play('/猜马娘帮助', { messageId: 'message-0' }), null);
  f.time(f.time() + 300001);
  assert.match(f.play('/猜马娘', { messageId: 'safe-after-window' }).content, /猜马娘/);
  assert.equal(f.read().rooms[0].processed.length, 256);
});
