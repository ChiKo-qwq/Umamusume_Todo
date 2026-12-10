const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEnglishGame, isEnglishGameCommand } = require('../english-game');
const { MAX_TEXT_BYTES } = require('../bot-constants');

const specialWeek = { english: 'Special Week', chineseSimplified: '特别周' };
const characters = [specialWeek, { english: 'Gold Ship', chineseSimplified: '黄金船' }];

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uma-english-game-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'data', 'english-game.json');
  const config = { file, getCharacters: () => structuredClone(characters), randomInt: () => 0, ...options };
  let game = createEnglishGame(config);
  let nextId = 0;
  return {
    file, directory, config,
    play: (command, context = {}) => game.handle(command, { kind: 'group', target: 'group-1', actorId: 'player-1', messageId: 'message-' + (++nextId), ...context }),
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    restart: () => { game = createEnglishGame(config); },
  };
}

test('只匹配新游戏指令，兼容全角斜杠；旧开局和普通聊天保持安静', (t) => {
  const f = fixture(t);
  for (const input of ['/猜马娘', ' ／猜字母 ｅ ', '/猜答案\nSpecial Week', '/猜字母', '/猜答案', '/结束猜英语', '/猜马娘帮助']) {
    assert.equal(isEnglishGameCommand(input), true, String(input));
  }
  for (const input of [null, 3, '', '猜英语', '/猜马娘 重新开', '/猜马娘帮助 多一些', '/结束猜英语 额外', '/猜英语', '/猜 特别周', '@机器人 /猜马娘']) {
    assert.equal(isEnglishGameCommand(input), false, String(input));
    assert.equal(f.play(input), null);
  }
  assert.equal(fs.existsSync(f.file), false);
});

test('帮助不读名单或写存档；缺少房间上下文不会串到默认房间', (t) => {
  const f = fixture(t, { getCharacters: () => { throw new Error('不应读取'); } });
  assert.match(f.play('/猜马娘帮助').content, /6格体力/);
  assert.match(f.play('/猜马娘', { target: '' }).content, /无法确认/);
  assert.match(f.play('/猜马娘', { kind: 'unknown' }).content, /无法确认/);
  assert.match(f.play('/猜马娘', { messageId: null }).content, /无法确认/);
  assert.equal(fs.existsSync(f.file), false);
});

test('初始遮罩逐字间隔、单词三空格、标注字母数；查看不会换题或读新名单', (t) => {
  let selections = 0;
  const f = fixture(t, { randomInt: () => { selections++; return 0; } });
  const start = f.play('/猜马娘');
  assert.equal(start.type, 'text');
  assert.match(start.content, /英文名：_ _ _ _ _ _ _   _ _ _ _\n字母数：7 \+ 4/);
  assert.match(start.content, /♥♥♥♥♥♥（6\/6）/);
  assert.doesNotMatch(start.content, /Special Week|特别周/);
  assert.deepEqual(f.play('/猜马娘'), start);
  assert.equal(selections, 1);
  assert.equal(f.read().rooms.length, 1);
});

test('忽略字母大小写并揭开全部位置，正确字母不扣；重复猜测不扣', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const guessed = f.play('／猜字母 ｅ');
  assert.match(guessed.content, /_ _ E _ _ _ _   _ E E _/);
  assert.match(guessed.content, /（6\/6）/);
  assert.match(f.play('/猜字母 E').content, /已经猜过.*不扣体力/);
  assert.deepEqual(f.read().rooms[0].round.letters, ['E']);
  assert.match(f.play('/猜字母 Z').content, /（5\/6）/);
  assert.match(f.play('/猜字母 z').content, /已经猜过.*不扣体力/);
  assert.match(f.play('/猜马娘').content, /（5\/6）/);
});

test('非法字母、缺失参数、中文全名不扣体力；有效错误全名扣一格且规范化去重', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  for (const input of ['/猜字母 EE', '/猜字母 1', '/猜字母', '/猜答案', '/猜答案 特别周', '/猜答案 💥', '/猜答案 ' + 'a'.repeat(129)]) {
    assert.match(f.play(input).content, /用法/);
  }
  assert.match(f.play('/猜马娘').content, /（6\/6）/);
  assert.match(f.play('/猜答案 Gold Ship').content, /（5\/6）/);
  assert.match(f.play('/猜答案 gold-ship').content, /已经猜过.*不扣体力/);
  assert.match(f.play('/猜马娘').content, /（5\/6）/);
});

test('六次错误字母或全名共用体力，耗尽后揭晓且需要重新开题', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  f.play('/猜答案 Gold Ship');
  for (const letter of ['Z', 'Q', 'X', 'B']) f.play('/猜字母 ' + letter);
  assert.match(f.play('/猜马娘').content, /（1\/6）/);
  const lost = f.play('/猜字母 F');
  assert.match(lost.content, /体力不足/);
  assert.match(lost.content, /答案：Special Week（特别周）/);
  assert.equal(f.read().rooms.length, 0);
  assert.match(f.play('/猜答案 Special Week').content, /没有进行中/);
  assert.match(f.play('/猜马娘').content, /（6\/6）/);
});

test('字母全部揭开自动通关；忽略大小写和空格的全名也能提前通关', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  let last;
  for (const letter of new Set('SPECIALWEEK')) last = f.play('/猜字母 ' + letter);
  assert.match(last.content, /所有字母已揭开.*通关/);
  assert.match(last.content, /Special Week（特别周）/);
  assert.equal(f.read().rooms.length, 0);
  f.play('/猜马娘');
  assert.match(f.play('/猜答案 sPeCiAlWeEk').content, /答对了.*通关/);
  assert.equal(f.read().rooms.length, 0);
});

test('句点、撇号和连字符直接展示，全名可忽略这些英文标点', (t) => {
  const f = fixture(t, { getCharacters: () => [{ english: "Mr. C.B.-O'X", chineseSimplified: '示例' }] });
  const start = f.play('/猜马娘');
  assert.match(start.content, /英文名：_ _ \.   _ \. _ \. - _ ' _/);
  assert.match(start.content, /字母数：2 \+ 4/);
  assert.match(f.play('/猜答案 mr cb ox').content, /通关/);
});

test('主动结束公布答案；不同群及同ID私聊各自独立', (t) => {
  const f = fixture(t);
  const other = { target: 'group-2' };
  const privateRoom = { kind: 'c2c' };
  for (const context of [{}, other, privateRoom]) f.play('/猜马娘', context);
  f.play('/猜字母 Z');
  assert.match(f.play('/猜马娘').content, /（5\/6）/);
  assert.match(f.play('/猜马娘', other).content, /（6\/6）/);
  assert.match(f.play('/猜马娘', privateRoom).content, /（6\/6）/);
  assert.match(f.play('/结束猜英语').content, /主动结束.*\n答案：Special Week/);
  assert.equal(f.read().rooms.length, 2);
  assert.match(f.play('/结束猜英语').content, /没有进行中/);
});

test('重启后按快照续题；重复回调不扣第二次体力，也不影响新开的下一题', (t) => {
  const f = fixture(t);
  const start = { messageId: 'stable-start' };
  const wrong = { messageId: 'stable-wrong' };
  const win = { messageId: 'stable-win' };
  f.play('/猜马娘', start);
  f.play('/猜字母 Z', wrong);
  f.play('/猜字母 E');
  f.config.getCharacters = () => [{ english: 'Gold Ship', chineseSimplified: '黄金船' }];
  f.restart();
  assert.equal(f.play('/猜马娘', start), null);
  assert.equal(f.play('/猜字母 Z', wrong), null);
  assert.match(f.play('/猜马娘').content, /_ _ E _ _ _ _   _ E E _/);
  assert.match(f.play('/猜马娘').content, /（5\/6）/);
  assert.match(f.play('/猜答案 Special Week', win).content, /通关/);
  f.play('/猜马娘');
  f.restart();
  assert.equal(f.play('/猜答案 Special Week', win), null);
  assert.match(f.play('/猜马娘').content, /（6\/6）/);
  assert.match(f.play('/猜答案 Gold Ship').content, /通关/);
});

test('所有实际角色都能生成未泄露答案、符合QQ文字长度限制的题目', (t) => {
  let selected;
  const f = fixture(t, { getCharacters: () => [selected] });
  for (const character of require('../characters.json')) {
    selected = character;
    const context = { target: character.id };
    const start = f.play('/猜马娘', context);
    assert.ok(Buffer.byteLength(start.content, 'utf8') <= MAX_TEXT_BYTES, character.english);
    assert.doesNotMatch(start.content, new RegExp(character.chineseSimplified));
    assert.match(f.play('/猜答案 ' + character.english, context).content, /通关/, character.english);
  }
});

test('消息去重保留24小时，过期记录被清理且不阻止新操作', (t) => {
  let timestamp = 1000000;
  const f = fixture(t, { now: () => timestamp });
  const context = { messageId: 'expired-message' };
  f.play('/猜马娘', context);
  assert.equal(f.play('/猜马娘', context), null);
  timestamp += 24 * 60 * 60 * 1000;
  assert.match(f.play('/猜马娘', context).content, /（6\/6）/);
  assert.deepEqual(f.read().seen, [{ kind: 'group', target: 'group-1', messageId: 'expired-message', at: timestamp }]);
});

test('名单为空、随机函数越界或时钟无效都不生成半成品存档', (t) => {
  for (const options of [
    { getCharacters: () => [] }, { getCharacters: () => null },
    { getCharacters: () => [{ english: '中文' }, null] },
    { randomInt: () => -1 }, { randomInt: () => 2 }, { randomInt: () => 0.5 }, { now: () => NaN },
  ]) {
    const f = fixture(t, options);
    assert.throws(() => f.play('/猜马娘'), (error) => error.code === 'ENGLISH_GAME_UNAVAILABLE');
    assert.equal(fs.existsSync(f.file), false);
  }
});

test('损坏或过大的存档明确报错，不覆盖文件', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const good = f.read();
  const duplicated = structuredClone(good);
  duplicated.rooms.push(structuredClone(duplicated.rooms[0]));
  const badLetters = structuredClone(good);
  badLetters.rooms[0].round.letters = ['E', 'E'];
  const exhausted = structuredClone(good);
  exhausted.rooms[0].round.letters = ['Z', 'Q', 'X', 'B', 'F', 'D'];
  const completed = structuredClone(good);
  completed.rooms[0].round.letters = [...new Set('SPECIALWEEK')];
  const sources = ['{bad', 'null', JSON.stringify({ ...good, version: 99 }), JSON.stringify(duplicated), JSON.stringify(badLetters), JSON.stringify(exhausted), JSON.stringify(completed), 'x'.repeat(4 * 1024 * 1024 + 1)];
  for (const source of sources) {
    fs.writeFileSync(f.file, source);
    assert.throws(() => createEnglishGame(f.config), /存档/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), source);
  }
});

test('持久化失败不改变内存或旧存档，重试同消息只扣一次体力并清理临时文件', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const before = fs.readFileSync(f.file, 'utf8');
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw new Error('模拟写入失败');
    return rename(from, to);
  });
  const context = { messageId: 'retry-after-failure' };
  assert.throws(() => f.play('/猜字母 Z', context), /保存失败/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['english-game.json']);
  mocked.mock.restore();
  assert.match(f.play('/猜字母 Z', context).content, /（5\/6）/);
  assert.equal(f.play('/猜字母 Z', context), null);
});

test('玩家身份缺失或无效时不改变题目；查榜和帮助不登记新玩家', (t) => {
  const f = fixture(t);
  assert.match(f.play('/排行榜').content, /还没有玩家参与/);
  assert.equal(fs.existsSync(f.file), false);
  f.play('/猜马娘');
  const before = fs.readFileSync(f.file, 'utf8');
  for (const actorId of [undefined, '', ' ', [], {}, 'invalid\nidentity']) {
    assert.match(f.play('/猜答案 Special Week', { actorId }).content, /无法确认玩家身份/);
  }
  f.play('/排行榜', { actorId: 'spectator' });
  f.play('/猜马娘帮助', { actorId: 'spectator' });
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.equal(f.read().players.length, 1);
});

test('只有答对全名的玩家获得1分，所有参与者含零分入榜，重启和重复回调不重复加分', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  f.play('/猜字母 E', { actorId: 'solver' });
  f.play('/猜字母 Z', { actorId: 'wrong-guesser' });
  const context = { actorId: 'solver', messageId: 'winning-message' };
  assert.match(f.play('/猜答案 Special Week', context).content, /玩家2 \+1分，累计1分/);
  const ranking = f.play('/排行榜').content;
  assert.match(ranking, /1\. 玩家2：1分（答对1题）/);
  assert.match(ranking, /2\. 玩家1：0分/);
  assert.match(ranking, /2\. 玩家3：0分/);
  assert.doesNotMatch(ranking, /solver|wrong-guesser|player-1/);
  f.restart();
  assert.equal(f.play('/猜答案 Special Week', context), null);
  assert.equal(f.play('/排行榜').content, ranking);
  f.play('/猜马娘');
  assert.equal(f.play('/猜答案 Special Week', context), null);
  assert.match(f.play('/猜答案 Special Week', { actorId: 'solver' }).content, /累计2分/);
});

test('揭开最后一个字母奖励通关者1分，主动结束或体力耗尽不加分', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const letters = [...new Set('SPECIALWEEK')];
  for (const letter of letters.slice(0, -1)) f.play('/猜字母 ' + letter);
  assert.match(f.play('/猜字母 ' + letters.at(-1), { actorId: 'finisher' }).content, /玩家2 \+1分/);
  f.play('/猜马娘');
  f.play('/结束猜马娘');
  f.play('/猜马娘');
  for (const letter of 'ZQXBFD') f.play('/猜字母 ' + letter);
  assert.match(f.play('/排行榜').content, /玩家1：0分/);
  assert.match(f.play('/排行榜').content, /玩家2：1分/);
});

test('总榜展示积分最高十名，晚加入的玩家也能排榜首，查榜不改分或登记旁观者', (t) => {
  const f = fixture(t);
  for (let index = 1; index <= 47; index++) f.play('/猜马娘', { actorId: 'private-user-' + index });
  f.play('/猜答案 Special Week', { actorId: 'private-user-47' });
  const before = fs.readFileSync(f.file, 'utf8');
  const ranking = f.play('/排行榜', { actorId: 'spectator' }).content;
  assert.match(ranking, /总排行榜/);
  assert.match(ranking, /前十名.*共47位玩家/);
  assert.ok(Buffer.byteLength(ranking, 'utf8') <= MAX_TEXT_BYTES);
  assert.doesNotMatch(ranking, /private-user|spectator|翻页|下一页/);
  const numbers = [...ranking.matchAll(/玩家(\d+)：/g)].map((match) => Number(match[1]));
  assert.equal(numbers.length, 10);
  assert.deepEqual(numbers, [47, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(f.play('/排行榜', { actorId: 'private-user-46' }).content, /你是玩家46，累计0分/);
  for (const command of ['/排行榜 0', '/排行榜 1', '/排行榜 2', '/排行榜 abc']) {
    assert.match(f.play(command).content, /用法/);
  }
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
});

test('积分跨群和私聊共用，同一平台身份使用同一全局编号并累计得分', (t) => {
  const f = fixture(t);
  for (const context of [{}, { kind: 'c2c' }, { target: 'group-2' }]) {
    f.play('/猜马娘', context);
    f.play('/猜答案 Special Week', context);
  }
  assert.match(f.play('/排行榜').content, /玩家1：3分（答对3题）/);
  assert.equal(f.play('/排行榜').content, f.play('/排行榜', { kind: 'c2c' }).content);
  assert.equal(f.play('/排行榜').content, f.play('/排行榜', { target: 'group-2' }).content);
  assert.equal(f.read().players.length, 1);
});

test('v1旧存档兼容迁移，不丢正在进行的题目和去重记录，也不虚构过去的积分', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  f.play('/猜字母 E', { messageId: 'old-message' });
  const previous = f.read();
  const legacy = { version: 1, rooms: previous.rooms, seen: previous.seen };
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  f.restart();
  assert.match(f.play('/排行榜').content, /还没有玩家参与/);
  assert.equal(f.play('/猜字母 E', { messageId: 'old-message' }), null);
  assert.match(f.play('/猜马娘').content, /_ _ E _ _ _ _   _ E E _/);
  assert.deepEqual(f.read().rooms, legacy.rooms);
  assert.equal(f.read().version, 3);
  assert.equal(f.read().players[0].score, 0);
  f.play('/猜答案 Special Week');
  assert.match(f.play('/排行榜').content, /玩家1：1分/);
});

test('v2房间榜迁移到总榜，合并同一平台标识并保留旧积分，以后每题只增加1分', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const previous = f.read();
  const legacy = {
    version: 2, rooms: previous.rooms, seen: previous.seen,
    standings: [
      { kind: 'group', target: 'group-1', players: [{ id: 'player-1', number: 1, score: 3, wins: 1 }] },
      { kind: 'c2c', target: 'private-room', players: [
        { id: 'other-player', number: 1, score: 0, wins: 0 },
        { id: 'player-1', number: 2, score: 3, wins: 1 },
      ] },
    ],
  };
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  f.restart();
  assert.match(f.play('/排行榜').content, /玩家1：6分（答对2题）/);
  assert.match(f.play('/排行榜').content, /玩家2：0分/);
  assert.match(f.play('/猜答案 Special Week').content, /\+1分，累计7分/);
  const migrated = f.read();
  assert.equal(migrated.version, 3);
  assert.equal(migrated.players.length, 2);
  assert.deepEqual(migrated.players[0], { id: 'player-1', number: 1, score: 7, wins: 3 });
  f.restart();
  assert.match(f.play('/排行榜').content, /玩家1：7分/);
});

test('积分存档校验拒绝重复身份、重复编号和不一致分数，保留原文件', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const good = f.read();
  for (const badPlayer of [
    { id: 'player-1', number: 2, score: 0, wins: 0 },
    { id: 'another', number: 1, score: 0, wins: 0 },
    { id: 'another', number: 2, score: -3, wins: -1 },
    { id: 'another', number: 2, score: 3, wins: 0 },
    { id: 'another', number: 2, score: 1000000000002, wins: 333333333334 },
  ]) {
    const bad = structuredClone(good);
    bad.players.push(badPlayer);
    const source = JSON.stringify(bad);
    fs.writeFileSync(f.file, source);
    assert.throws(() => createEnglishGame(f.config), /存档已损坏/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), source);
  }
});

test('积分写入失败时不提前结束题目或发奖，重试成功后只奖励一次', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const before = fs.readFileSync(f.file, 'utf8');
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw new Error('模拟积分写入失败');
    return rename(from, to);
  });
  const context = { messageId: 'winning-after-failure' };
  assert.throws(() => f.play('/猜答案 Special Week', context), /保存失败/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  mocked.mock.restore();
  assert.match(f.play('/猜答案 Special Week', context).content, /\+1分/);
  f.restart();
  assert.equal(f.play('/猜答案 Special Week', context), null);
  assert.match(f.play('/排行榜').content, /玩家1：1分（答对1题）/);
});

test('最大人数与分数的总榜仍只显示十名，符合QQ文字长度限制', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const saved = f.read();
  saved.players = Array.from({ length: 5000 }, (_, index) => ({
    id: 'private-' + index, number: index + 1, score: 999999999999, wins: 333333333333,
  }));
  fs.writeFileSync(f.file, JSON.stringify(saved));
  f.restart();
  const result = f.play('/排行榜', { actorId: 'private-4999' });
  assert.ok(Buffer.byteLength(result.content, 'utf8') <= MAX_TEXT_BYTES);
  assert.equal([...result.content.matchAll(/玩家\d+：/g)].length, 10);
});

test('旧版多个房间合计超过5000人或积分合并超过单群上限，仍可完整迁移', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const previous = f.read();
  const players = (offset) => Array.from({ length: 2501 }, (_, index) => ({
    id: 'legacy-player-' + (offset + index), number: index + 1,
    score: offset + index === 2500 ? 600000000 : 0,
    wins: offset + index === 2500 ? 200000000 : 0,
  }));
  fs.writeFileSync(f.file, JSON.stringify({
    version: 2, rooms: previous.rooms, seen: previous.seen,
    standings: [
      { kind: 'group', target: 'first', players: players(0) },
      { kind: 'group', target: 'second', players: players(2500) },
    ],
  }));
  f.restart();
  assert.match(f.play('/排行榜').content, /共5001位玩家/);
  assert.match(f.play('/排行榜').content, /玩家2501：1200000000分/);
  f.play('/猜马娘', { actorId: 'legacy-player-2500' });
  assert.equal(f.read().players.length, 5001);
});
