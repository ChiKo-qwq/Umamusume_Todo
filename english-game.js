const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MAX_TEXT_BYTES } = require('./bot-constants');

const MAX_ROOMS = 1000;
const MAX_SEEN = 10000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
// 总榜容量覆盖旧版多个房间的合法存档，文件大小仍受独立限制。
const MAX_PLAYERS = 100000;
const MAX_SCORE = 999999999999;
const LEGACY_MAX_PLAYERS = 5000;
const LEGACY_MAX_SCORE = 999999999;
const TOP_LIMIT = 10;
const SEEN_TTL = 24 * 60 * 60 * 1000;
const HELP = '马娘英文名挑战\n/猜马娘：开始或查看当前题目\n/猜字母 E：猜一个英文字母，猜中后揭开所有位置\n/猜答案 Special Week：直接猜英文全名\n/结束猜马娘：结束并公布答案\n/排行榜：查看所有群和私聊的总榜前十名\n\n每题6格体力，错误字母或错误英文全名各扣1格；重复猜测和无效输入不扣。猜对全名或揭开最后一个字母得1分，答错、重复猜测及主动结束不加分。忽略大小写和全名中的空格、英文标点。字母间空一格，单词间空三格。每群共用一题，单聊题目独立，不限时。';

function failure(message, cause) {
  const error = new Error(message, { cause });
  error.code = 'ENGLISH_GAME_UNAVAILABLE';
  return error;
}

function parseCommand(value) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').trim();
  if (text === '/猜马娘') return { action: 'start' };
  if (text === '/结束猜马娘' || text === '/结束猜英语') return { action: 'end' };
  if (text === '/猜马娘帮助' || text === '/猜英语帮助') return { action: 'help' };
  const rank = /^\/排行榜(?:\s+([\s\S]*))?$/u.exec(text);
  if (rank) return { action: 'rank', value: rank[1]?.trim() || '' };
  const match = /^\/(猜字母|猜答案)(?:\s+([\s\S]*))?$/u.exec(text);
  return match ? { action: match[1] === '猜字母' ? 'letter' : 'answer', value: (match[2] || '').trim() } : null;
}

function isEnglishGameCommand(value) { return parseCommand(value) !== null; }

function englishName(value) {
  if (typeof value !== 'string' || value.length > 128) return null;
  const name = value.normalize('NFKC').replace(/[’‘]/g, "'").trim().replace(/\s+/g, ' ');
  return name.length <= 80 && /^[A-Za-z .'-]+$/.test(name) && /[A-Za-z]/.test(name) ? name : null;
}

function answerKey(name) { return name.toUpperCase().replace(/[ .'-]/g, ''); }
function identifier(value) { return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value); }
function fields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}
function health(round) {
  return 6 - round.wrongAnswers.length - round.letters.filter((letter) => !answerKey(round.answer.english).includes(letter)).length;
}
function complete(round) { return [...answerKey(round.answer.english)].every((letter) => round.letters.includes(letter)); }

function validatePlayers(players, legacy = false) {
  const maximumPlayers = legacy ? LEGACY_MAX_PLAYERS : MAX_PLAYERS;
  const maximumScore = legacy ? LEGACY_MAX_SCORE : MAX_SCORE;
  if (!Array.isArray(players) || players.length > maximumPlayers) throw new Error('玩家列表无效');
  const ids = new Set();
  const numbers = new Set();
  for (const player of players) {
    if (!fields(player, ['id', 'number', 'score', 'wins']) || !identifier(player.id) ||
        !Number.isSafeInteger(player.number) || player.number < 1 || player.number > maximumPlayers ||
        !Number.isSafeInteger(player.score) || player.score < 0 || player.score > maximumScore ||
        !Number.isSafeInteger(player.wins) || player.wins < 0 || player.wins > player.score ||
        player.score > player.wins * 3 || (legacy && player.wins * 3 !== player.score) ||
        ids.has(player.id) || numbers.has(player.number)) throw new Error('玩家积分无效');
    ids.add(player.id);
    numbers.add(player.number);
  }
}

function validateState(value) {
  const version = value?.version;
  const rootFields = version === 1 ? ['version', 'rooms', 'seen'] :
    ['version', 'rooms', 'seen', version === 2 ? 'standings' : 'players'];
  if (!fields(value, rootFields) || ![1, 2, 3].includes(version) || !Array.isArray(value.rooms) ||
      value.rooms.length > MAX_ROOMS || !Array.isArray(value.seen) || value.seen.length > MAX_SEEN) throw new Error('存档结构无效');
  const rooms = new Set();
  for (const room of value.rooms) {
    if (!fields(room, ['kind', 'target', 'round']) || !['group', 'c2c'].includes(room.kind) || !identifier(room.target)) throw new Error('房间无效');
    const key = JSON.stringify([room.kind, room.target]);
    if (rooms.has(key)) throw new Error('房间重复');
    rooms.add(key);
    const round = room.round;
    if (!fields(round, ['answer', 'letters', 'wrongAnswers']) || !fields(round.answer, ['english', 'chineseSimplified']) ||
        englishName(round.answer.english) !== round.answer.english || typeof round.answer.chineseSimplified !== 'string' ||
        Buffer.byteLength(round.answer.chineseSimplified, 'utf8') > 120 || /[\u0000-\u001f\u007f]/.test(round.answer.chineseSimplified) ||
        !Array.isArray(round.letters) || round.letters.length > 26 || round.letters.some((letter) => typeof letter !== 'string' || !/^[A-Z]$/.test(letter)) ||
        new Set(round.letters).size !== round.letters.length || !Array.isArray(round.wrongAnswers) || round.wrongAnswers.length > 5 ||
        round.wrongAnswers.some((answer) => typeof answer !== 'string' || !/^[A-Z]{1,80}$/.test(answer) || answer === answerKey(round.answer.english)) ||
        new Set(round.wrongAnswers).size !== round.wrongAnswers.length || health(round) < 1 || complete(round)) throw new Error('题目无效');
  }
  const seen = new Set();
  for (const message of value.seen) {
    if (!fields(message, ['kind', 'target', 'messageId', 'at']) || !['group', 'c2c'].includes(message.kind) ||
        !identifier(message.target) || !identifier(message.messageId) || !Number.isSafeInteger(message.at) || message.at < 0) throw new Error('消息记录无效');
    const key = JSON.stringify([message.kind, message.target, message.messageId]);
    if (seen.has(key)) throw new Error('消息记录重复');
    seen.add(key);
  }
  if (version === 1) return { version: 3, rooms: value.rooms, seen: value.seen, players: [] };
  if (version === 3) {
    validatePlayers(value.players);
    return value;
  }
  if (!Array.isArray(value.standings) || value.standings.length > MAX_ROOMS) throw new Error('排行榜无效');
  const boards = new Set();
  const merged = new Map();
  for (const board of value.standings) {
    if (!fields(board, ['kind', 'target', 'players']) || !['group', 'c2c'].includes(board.kind) || !identifier(board.target) ||
        !Array.isArray(board.players) || board.players.length > LEGACY_MAX_PLAYERS) throw new Error('排行榜房间无效');
    const key = JSON.stringify([board.kind, board.target]);
    if (boards.has(key)) throw new Error('排行榜房间重复');
    boards.add(key);
    validatePlayers(board.players, true);
    for (const player of board.players) {
      const existing = merged.get(player.id);
      if (existing) {
        existing.score += player.score;
        existing.wins += player.wins;
      } else merged.set(player.id, { ...player, number: merged.size + 1 });
    }
  }
  const players = [...merged.values()];
  validatePlayers(players);
  return { version: 3, rooms: value.rooms, seen: value.seen, players };
}

function loadState(file) {
  let source;
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) throw new Error('存档过大');
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 3, rooms: [], seen: [], players: [] };
    throw failure('猜英语存档无法读取，请检查数据文件或备份', error);
  }
  try { return validateState(JSON.parse(source)); } catch (error) {
    throw failure('猜英语存档已损坏，请从备份恢复', error);
  }
}

function candidates(getCharacters) {
  const source = getCharacters();
  if (!Array.isArray(source)) throw failure('猜英语角色名单暂时不可用');
  const pool = new Map();
  for (const character of source) {
    const english = englishName(character?.english);
    if (!english) continue;
    const chinese = character.chineseSimplified;
    const chineseSimplified = typeof chinese === 'string' && Buffer.byteLength(chinese, 'utf8') <= 120 && !/[\u0000-\u001f\u007f]/.test(chinese) ? chinese.trim() : '';
    pool.set(answerKey(english), { english, chineseSimplified });
  }
  return [...pool.values()];
}

function display(round) {
  const words = round.answer.english.toUpperCase().split(' ');
  const mask = words.map((word) => [...word].map((letter) => /[A-Z]/.test(letter) && !round.letters.includes(letter) ? '_' : letter).join(' ')).join('   ');
  const counts = words.map((word) => (word.match(/[A-Z]/g) || []).length).join(' + ');
  const remaining = health(round);
  return '🏇 马娘英文名挑战\n\n英文名：' + mask + '\n字母数：' + counts +
    '\n剩余体力：' + '♥'.repeat(remaining) + '♡'.repeat(6 - remaining) + '（' + remaining + '/6）' +
    '\n已猜字母：' + (round.letters.join(' ') || '无') + '\n已错全名：' + round.wrongAnswers.length + '次' +
    '\n\n发送 /猜字母 E，或 /猜答案 英文全名。\n/结束猜马娘 可结束本题，/排行榜 查看积分。';
}

function reveal(round) {
  return '答案：' + round.answer.english + (round.answer.chineseSimplified ? '（' + round.answer.chineseSimplified + '）' : '') + '\n发送 /猜马娘 开始下一题。';
}

function getPlayer(next, context) {
  let player = next.players.find((entry) => entry.id === context.actorId);
  if (!player) {
    if (next.players.length >= MAX_PLAYERS) throw failure('游戏玩家人数已达到容量上限，请联系管理员');
    const number = next.players.reduce((maximum, entry) => Math.max(maximum, entry.number), 0) + 1;
    if (number > MAX_PLAYERS) throw failure('玩家编号已达到容量上限，请联系管理员');
    player = { id: context.actorId, number, score: 0, wins: 0 };
    next.players.push(player);
  }
  return player;
}

function award(player) {
  if (player.score >= MAX_SCORE) throw failure('你的游戏积分已达到容量上限，请联系管理员');
  player.score++;
  player.wins++;
  return '玩家' + player.number + ' +1分，累计' + player.score + '分。';
}

function leaderboard(state, context) {
  const players = [...state.players].sort((left, right) => right.score - left.score || left.number - right.number);
  let rank = 0;
  const ranked = players.map((player, index) => {
    if (index === 0 || player.score !== players[index - 1].score) rank = index + 1;
    return { ...player, rank };
  });
  const rows = ranked.slice(0, TOP_LIMIT).map((player) => player.rank + '. 玩家' + player.number + '：' + player.score + '分（答对' + player.wins + '题）');
  const me = ranked.find((player) => player.id === context.actorId);
  return '马娘英文名挑战总排行榜\n前十名 · 共' + players.length + '位玩家（同分并列）\n\n' +
    (rows.join('\n') || '还没有玩家参与，发送 /猜马娘 开始。') +
    '\n\n' + (me ? '你是玩家' + me.number + '，累计' + me.score + '分，当前排名第' + me.rank + '。' : '你尚未参与游戏，发送 /猜马娘 加入。');
}

function createEnglishGame({ file, getCharacters, randomInt = crypto.randomInt, now = Date.now } = {}) {
  if (typeof file !== 'string' || !file || typeof getCharacters !== 'function' || typeof randomInt !== 'function' || typeof now !== 'function') {
    throw new TypeError('猜英语需要数据文件、角色读取函数、随机函数和时钟');
  }
  let state = loadState(file);

  function commit(next) {
    const source = JSON.stringify(next) + '\n';
    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) throw failure('猜英语存档已达到容量上限，请联系管理员');
    let temporary;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      temporary = file + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
      fs.writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (error) {
      if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
      throw failure('猜英语保存失败，请稍后重试或联系管理员', error);
    }
    state = next;
  }

  return {
    handle(text, context = {}) {
      const command = parseCommand(text);
      if (!command) return null;
      if (command.action === 'help') return { type: 'text', content: HELP };
      if (!context || !['group', 'c2c'].includes(context.kind) || !identifier(context.target) || !identifier(context.messageId)) {
        return { type: 'text', content: '无法确认猜英语的聊天房间，请重新发送指令。' };
      }
      if (!identifier(context.actorId)) {
        return { type: 'text', content: '无法确认玩家身份，请重新发送指令。' };
      }
      if (command.action === 'rank') {
        if (command.value) return { type: 'text', content: '用法：/排行榜，显示总榜前十名，无需填写页码。' };
        const content = leaderboard(state, context);
        if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) throw failure('游戏排行榜回复过长，请联系管理员');
        return { type: 'text', content };
      }
      const timestamp = now();
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw failure('猜英语时钟暂时不可用');
      const duplicate = (message) => message.kind === context.kind && message.target === context.target && message.messageId === context.messageId;
      // 去重写入存档，避免重启后重投的回调再次扣体力或重新开题。
      if (state.seen.some((message) => duplicate(message) && timestamp - message.at < SEEN_TTL)) return null;
      const next = structuredClone(state);
      next.seen = next.seen.filter((message) => timestamp - message.at < SEEN_TTL);
      if (next.seen.length >= MAX_SEEN) throw failure('猜英语操作较多，请稍后重试');
      let room = next.rooms.find((entry) => entry.kind === context.kind && entry.target === context.target);
      let content;
      let player;
      if (command.action === 'letter' && !/^[A-Z]$/i.test(command.value)) {
        content = '用法：/猜字母 E，只能输入一个 A–Z 英文字母。本次不扣体力。';
      } else if (command.action === 'answer' && !englishName(command.value)) {
        content = '用法：/猜答案 Special Week，请输入英文全名。本次不扣体力。';
      } else if (command.action === 'start') {
        player = getPlayer(next, context);
        if (!room) {
          if (next.rooms.length >= MAX_ROOMS) throw failure('猜英语房间已达到容量上限，请联系管理员');
          const pool = candidates(getCharacters);
          if (!pool.length) throw failure('暂时没有可用的马娘英文名，请联系管理员');
          const index = randomInt(pool.length);
          if (!Number.isSafeInteger(index) || index < 0 || index >= pool.length) throw failure('猜英语选题暂时失败，请重试');
          room = { kind: context.kind, target: context.target, round: { answer: pool[index], letters: [], wrongAnswers: [] } };
          next.rooms.push(room);
        }
        content = display(room.round) + '\n你是玩家' + player.number + '，累计' + player.score + '分。';
      } else if (!room) {
        content = '当前没有进行中的英文名题目，发送 /猜马娘 开始。';
      } else if (command.action === 'end') {
        content = '本题已主动结束。\n' + reveal(room.round);
        next.rooms = next.rooms.filter((entry) => entry !== room);
      } else {
        player = getPlayer(next, context);
        const round = room.round;
        if (command.action === 'letter') {
          const letter = command.value.toUpperCase();
          if (round.letters.includes(letter)) content = '字母 ' + letter + ' 已经猜过了，本次不扣体力。';
          else {
            round.letters.push(letter);
            content = answerKey(round.answer.english).includes(letter) ? '猜中了！所有 ' + letter + ' 都已揭开。' : '没有字母 ' + letter + '，扣1格体力。';
          }
        } else {
          const answer = answerKey(englishName(command.value));
          if (answer === answerKey(round.answer.english)) {
            content = '答对了，本题通关！\n' + award(player) + '\n' + reveal(round);
            next.rooms = next.rooms.filter((entry) => entry !== room);
          } else if (round.wrongAnswers.includes(answer)) content = '这个英文名已经猜过了，本次不扣体力。';
          else {
            round.wrongAnswers.push(answer);
            content = '英文全名不正确，扣1格体力。';
          }
        }
        if (next.rooms.includes(room)) {
          if (health(round) === 0) {
            content += '\n体力不足，本次挑战结束。\n' + reveal(round);
            next.rooms = next.rooms.filter((entry) => entry !== room);
          } else if (complete(round)) {
            content += '\n所有字母已揭开，本题通关！\n' + award(player) + '\n' + reveal(round);
            next.rooms = next.rooms.filter((entry) => entry !== room);
          } else content += '\n\n' + display(round) + '\n你是玩家' + player.number + '，累计' + player.score + '分。';
        }
      }
      if (Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) throw failure('猜英语回复过长，请联系管理员');
      next.seen.push({ kind: context.kind, target: context.target, messageId: context.messageId, at: timestamp });
      commit(next);
      return { type: 'text', content };
    },
  };
}

module.exports = { createEnglishGame, isEnglishGameCommand };
