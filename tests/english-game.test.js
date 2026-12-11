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
    play: (command, context = {}) => game.handle(command, { kind: 'group', target: 'group-1', messageId: 'message-' + (++nextId), ...context }),
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    restart: () => { game = createEnglishGame(config); },
  };
}

test('只匹配新游戏指令，兼容全角斜杠；旧开局和普通聊天保持安静', (t) => {
  const f = fixture(t);
  for (const input of ['/猜马娘', ' ／猜字母 ｅ ', '/猜答案\nSpecial Week', '/猜字母', '/猜答案', '/结束猜英语', '/猜马娘帮助']) {
    assert.equal(isEnglishGameCommand(input), true, String(input));
  }
  for (const input of [null, 3, '', '猜英语', '/猜马娘 重新开', '/猜马娘帮助 多一些', '/结束猜英语 额外', '/猜英语', '/猜 特别周', '/排行榜', '/排行榜 2', '/猜马娘排行', '@机器人 /猜马娘']) {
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

test('初始免费揭开一种字母，保留字母间距与字数；查看不会换题或重抽提示', (t) => {
  let selections = 0;
  const f = fixture(t, { randomInt: () => { selections++; return 0; } });
  const start = f.play('/猜马娘');
  assert.equal(start.type, 'text');
  assert.match(start.content, /英文名：S _ _ _ _ _ _   _ _ _ _\n字母数：7 \+ 4/);
  assert.match(start.content, /♥♥♥♥♥♥（6\/6）/);
  assert.doesNotMatch(start.content, /Special Week|特别周/);
  assert.deepEqual(f.play('/猜马娘'), start);
  assert.equal(selections, 2);
  assert.deepEqual(f.read().rooms[0].round.letters, ['S']);
  assert.equal(f.read().rooms.length, 1);
});

test('从不同字母中随机选择一种，重复字母全部显示且不耗体力，重启保持提示', (t) => {
  const bounds = [];
  const f = fixture(t, { randomInt: (maximum) => {
    bounds.push(maximum);
    return bounds.length === 1 ? 0 : 2;
  } });
  const start = f.play('/猜马娘');
  assert.deepEqual(bounds, [2, 9]);
  assert.match(start.content, /_ _ E _ _ _ _   _ E E _/);
  assert.match(start.content, /（6\/6）/);
  assert.deepEqual(f.read().rooms[0].round.letters, ['E']);
  assert.match(f.play('/猜字母 e').content, /已经猜过.*不扣体力/);
  f.config.randomInt = () => { throw new Error('已有题目不应再次抽签'); };
  f.restart();
  assert.deepEqual(f.play('/猜马娘'), start);
  assert.deepEqual(bounds, [2, 9]);
});

test('旧题无开局字母也按原进度继续，只有新开局才自动揭字', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const legacy = f.read();
  legacy.rooms[0].round.letters = [];
  fs.writeFileSync(f.file, JSON.stringify(legacy));
  f.config.randomInt = () => { throw new Error('旧题不能重抽'); };
  f.restart();
  assert.match(f.play('/猜马娘').content, /_ _ _ _ _ _ _   _ _ _ _/);
  assert.deepEqual(f.read().rooms[0].round.letters, []);
});

test('随机揭字越界不会保存半成品题目，跳过仅有一种字母的候选避免开局全部揭晓', (t) => {
  for (const invalid of [-1, 9, 0.5, NaN]) {
    let draws = 0;
    const f = fixture(t, { randomInt: () => ++draws === 1 ? 0 : invalid });
    assert.throws(() => f.play('/猜马娘'), /开局揭字暂时失败/);
    assert.equal(fs.existsSync(f.file), false);
  }
  const f = fixture(t, { getCharacters: () => [{ english: 'A A-A', chineseSimplified: '示例' }, specialWeek] });
  assert.match(f.play('/猜马娘').content, /S _ _ _ _ _ _   _ _ _ _/);
  const single = fixture(t, { getCharacters: () => [{ english: 'A A-A', chineseSimplified: '示例' }] });
  assert.throws(() => single.play('/猜马娘'), /没有可用的马娘英文名/);
  assert.equal(fs.existsSync(single.file), false);
});

test('忽略字母大小写并揭开全部位置，正确字母不扣；重复猜测不扣', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const guessed = f.play('／猜字母 ｅ');
  assert.match(guessed.content, /S _ E _ _ _ _   _ E E _/);
  assert.match(guessed.content, /（6\/6）/);
  assert.match(f.play('/猜字母 E').content, /已经猜过.*不扣体力/);
  assert.deepEqual(f.read().rooms[0].round.letters, ['S', 'E']);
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
  assert.match(start.content, /英文名：M _ \.   _ \. _ \. - _ ' _/);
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
  assert.match(f.play('/猜马娘').content, /S _ E _ _ _ _   _ E E _/);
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

test('排行榜指令不再识别或写存档，帮助与游戏回复不含积分或玩家编号', (t) => {
  const f = fixture(t);
  const commands = ['/排行榜', '/排行榜 1', ' ／排行榜 ', '/猜马娘排行'];
  for (const command of commands) {
    assert.equal(isEnglishGameCommand(command), false);
    assert.equal(f.play(command), null);
  }
  assert.equal(fs.existsSync(f.file), false);
  assert.doesNotMatch(f.play('/猜马娘帮助').content, /排行榜|积分|得\d+分|玩家\d+/);
  const opened = f.play('/猜马娘');
  assert.doesNotMatch(opened.content, /排行榜|累计|积分|玩家\d+/);
  const before = fs.readFileSync(f.file, 'utf8');
  for (const command of commands) assert.equal(f.play(command), null);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.deepEqual(Object.keys(f.read()).sort(), ['rooms', 'seen', 'version']);
  assert.equal(f.read().version, 4);
});

test('不需要玩家身份即可游戏，全名和最后字母通关都不再加分或登记玩家', (t) => {
  const f = fixture(t);
  for (const actorId of [undefined, '', null, 'some-player']) {
    const context = { actorId };
    assert.match(f.play('/猜马娘', context).content, /英文名/);
    const won = f.play('/猜答案 Special Week', context);
    assert.match(won.content, /答对了，本题通关/);
    assert.doesNotMatch(won.content, /积分|累计|\+\d+分|玩家\d+/);
    assert.equal(f.read().rooms.length, 0);
  }
  f.play('/猜马娘');
  let won;
  for (const letter of new Set('SPECIALWEEK')) won = f.play('/猜字母 ' + letter);
  assert.match(won.content, /所有字母已揭开，本题通关/);
  assert.doesNotMatch(won.content, /积分|累计|\+\d+分|玩家\d+/);
  assert.equal(Object.hasOwn(f.read(), 'players'), false);
  assert.equal(Object.hasOwn(f.read(), 'standings'), false);
});

test('兼容旧v1/v2/v3存档续题和去重，已有积分字段原样保留但不读取或更新', (t) => {
  for (const version of [1, 2, 3]) {
    const f = fixture(t);
    f.play('/猜马娘');
    f.play('/猜字母 E', { messageId: 'legacy-letter' });
    const snapshot = f.read();
    const legacy = { version, rooms: snapshot.rooms, seen: snapshot.seen };
    if (version === 2) legacy.standings = [{
      kind: 'group', target: 'group-1', players: [{ id: 'private-legacy-user', number: 1, score: 3, wins: 1 }],
    }];
    if (version === 3) legacy.players = [{ id: 'private-legacy-user', number: 1, score: 1, wins: 1 }];
    fs.writeFileSync(f.file, JSON.stringify(legacy));
    f.restart();
    assert.equal(f.play('/猜字母 E', { messageId: 'legacy-letter' }), null);
    const resumed = f.play('/猜马娘');
    assert.match(resumed.content, /S _ E _ _ _ _   _ E E _/);
    assert.doesNotMatch(resumed.content, /private-legacy-user|玩家\d+|积分|累计/);
    assert.deepEqual(f.read().rooms, snapshot.rooms);
    const won = f.play('/猜答案 Special Week');
    assert.match(won.content, /通关/);
    assert.doesNotMatch(won.content, /\+\d+分/);
    const saved = f.read();
    assert.equal(saved.version, version);
    assert.deepEqual(saved.players, legacy.players);
    assert.deepEqual(saved.standings, legacy.standings);
    assert.equal(saved.rooms.length, 0);
    f.restart();
    assert.match(f.play('/猜马娘').content, /（6\/6）/);
  }
});

test('通关存档失败不提前结束题目，重试成功后正常揭晓', (t) => {
  const f = fixture(t);
  f.play('/猜马娘');
  const before = fs.readFileSync(f.file, 'utf8');
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.file) throw new Error('模拟写入失败');
    return rename(from, to);
  });
  const context = { messageId: 'win-after-failure' };
  assert.throws(() => f.play('/猜答案 Special Week', context), /保存失败/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  mocked.mock.restore();
  assert.match(f.play('/猜答案 Special Week', context).content, /答对了，本题通关/);
  f.restart();
  assert.equal(f.play('/猜答案 Special Week', context), null);
  assert.equal(f.read().rooms.length, 0);
});
