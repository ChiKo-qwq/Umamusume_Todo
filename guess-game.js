const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROUND_MS = 5 * 60 * 1000;
const CACHE_MS = 60 * 60 * 1000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_ROOMS = 200;
const MAX_PLAYERS = 500;
const MAX_PROCESSED = 256;
const MAX_SCORE = 1000000000;
const NAME_FIELDS = ['chineseSimplified', 'chineseTraditional', 'japanese', 'english'];
const HELP = '猜马娘\n/猜马娘：开始或查看本群当前题目\n/提示：增加提示，答对分数随提示减少\n/猜 名称：提交简中、繁中、日文或英文名\n/猜马娘排行：查看本群积分榜\n每题5分钟，6个不同错答后揭晓。答对可得3分，每次提示减1分，最低1分。';

function failure(message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.status = 503;
  return error;
}

function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const command = text.normalize('NFKC').trim();
  if (command === '/猜马娘') return { action: 'start' };
  if (command === '/提示') return { action: 'hint' };
  if (command === '/猜马娘排行') return { action: 'rank' };
  if (command === '/猜马娘帮助') return { action: 'help' };
  const guess = /^\/猜(?:\s+([\s\S]*))?$/u.exec(command);
  return guess ? { action: 'guess', name: (guess[1] || '').trim() } : null;
}

function isGuessGameCommand(text) { return parseCommand(text) !== null; }
function normalizedName(value) { return value.normalize('NFKC').replace(/\(\s*繁\s*\)/gu, '').toLowerCase().replace(/\s/gu, ''); }
function chineseAliases(value) {
  return value.normalize('NFKC').replace(/\(\s*繁\s*\)/gu, '')
    .replace(/\((?:original|current)\s+translation\)/giu, '/')
    .split('/').map((name) => name.trim()).filter(Boolean);
}
function matchesName(entry, value) {
  const name = normalizedName(value);
  return NAME_FIELDS.some((field) => entry[field] && (normalizedName(entry[field]) === name ||
    (field.startsWith('chinese') && chineseAliases(entry[field]).some((alias) => normalizedName(alias) === name))));
}
function identifier(value) { return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\s\u0000-\u001f\u007f]/u.test(value); }
function integer(value, maximum = Number.MAX_SAFE_INTEGER) { return Number.isSafeInteger(value) && value >= 0 && value <= maximum; }
function fields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}

function character(value) {
  if (!value || !identifier(value.id) || value.id.length > 128) return null;
  const result = { id: value.id };
  for (const field of NAME_FIELDS) {
    const name = value[field] ?? '';
    if (typeof name !== 'string' || name.length > 160 || /[\u0000-\u001f\u007f]/u.test(name)) return null;
    result[field] = field === 'chineseSimplified' ? name.replace(/[（(]\s*繁\s*[）)]/gu, '').trim() : name.trim();
  }
  const length = Array.from(result.chineseSimplified).length;
  return length >= 2 && length <= 64 && result.english ? result : null;
}

function maximumHints(answer) { return Math.min(3, Array.from(answer.chineseSimplified).length); }

function validateState(value) {
  if (!fields(value, ['version', 'rooms']) || value.version !== 1 || !Array.isArray(value.rooms) || value.rooms.length > MAX_ROOMS) throw new Error('游戏文件格式无效');
  const rooms = new Set();
  for (const room of value.rooms) {
    if (!fields(room, ['kind', 'target', 'nextPlayerNumber', 'players', 'round', 'previousAnswerId', 'processed']) ||
        !['group', 'c2c'].includes(room.kind) || !identifier(room.target) || !Array.isArray(room.players) || room.players.length > MAX_PLAYERS ||
        room.nextPlayerNumber !== room.players.length + 1 || !Array.isArray(room.processed) || room.processed.length > MAX_PROCESSED ||
        (room.previousAnswerId !== null && (!identifier(room.previousAnswerId) || room.previousAnswerId.length > 128))) throw new Error('游戏房间格式无效');
    const key = JSON.stringify([room.kind, room.target]);
    if (rooms.has(key)) throw new Error('游戏房间重复');
    rooms.add(key);
    const players = new Set();
    const numbers = new Set();
    for (const player of room.players) {
      if (!fields(player, ['id', 'number', 'score', 'wins']) || !identifier(player.id) ||
          !integer(player.number, MAX_PLAYERS) || player.number < 1 || player.number >= room.nextPlayerNumber ||
          !integer(player.score, MAX_SCORE) || !integer(player.wins, MAX_SCORE) || player.wins > player.score || player.score > player.wins * 3 ||
          players.has(player.id) || numbers.has(player.number)) throw new Error('游戏积分格式无效');
      players.add(player.id); numbers.add(player.number);
    }
    const processed = new Set();
    for (const message of room.processed) {
      if (!fields(message, ['id', 'at']) || !identifier(message.id) || !integer(message.at) || processed.has(message.id)) throw new Error('游戏消息记录无效');
      processed.add(message.id);
    }
    if (room.round !== null) {
      const round = room.round;
      const answer = character(round.answer);
      if (!fields(round, ['answer', 'startedAt', 'hints', 'guessedIds']) || !answer || !fields(round.answer, ['id', ...NAME_FIELDS]) ||
          NAME_FIELDS.some((field) => round.answer[field] !== answer[field]) || !integer(round.startedAt, Number.MAX_SAFE_INTEGER - ROUND_MS) ||
          !integer(round.hints, maximumHints(answer)) || !Array.isArray(round.guessedIds) || round.guessedIds.length > 5 ||
          round.guessedIds.some((id) => !identifier(id) || id.length > 128 || id === answer.id) ||
          new Set(round.guessedIds).size !== round.guessedIds.length) throw new Error('游戏题目格式无效');
    }
  }
  return value;
}

function load(file) {
  let source;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('游戏文件大小或类型无效');
    source = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) throw new Error('游戏文件过大');
  } catch (cause) {
    if (cause.code === 'ENOENT') return { version: 1, rooms: [] };
    throw failure('猜马娘数据无法读取，请检查数据文件或备份', cause);
  }
  try { return validateState(JSON.parse(source)); } catch (cause) {
    throw failure('猜马娘数据已损坏，请从备份恢复后重试', cause);
  }
}

function question(round, timestamp) {
  const name = Array.from(round.answer.chineseSimplified);
  const revealed = Math.max(0, round.hints - 1);
  const mask = name.map((letter, index) => index < revealed ? letter : '□').join('');
  const initials = round.answer.english.split(/\s+/u).map((word) => Array.from(word)[0]).join('').toUpperCase();
  return '猜马娘\n中文名：' + mask + '（' + name.length + '字）' +
    (round.hints ? '\n英文名各词首字母：' + initials : '') +
    '\n已用提示：' + round.hints + '/' + maximumHints(round.answer) + '，答对可得' + Math.max(1, 3 - round.hints) + '分' +
    '\n剩余错答次数：' + (6 - round.guessedIds.length) + '，剩余时间：' + Math.max(1, Math.ceil((round.startedAt + ROUND_MS - timestamp) / 1000)) + '秒' +
    '\n发送 /猜 名称 答题，或 /提示 获取提示。';
}

function candidates(getCharacters) {
  const source = getCharacters();
  if (!Array.isArray(source)) throw failure('猜马娘角色名单暂时不可用');
  const ids = new Set();
  return source.map(character).filter((entry) => {
    if (!entry || ids.has(entry.id)) return false;
    ids.add(entry.id);
    return true;
  });
}

function createGuessGame({ file, getCharacters, now = Date.now, randomInt = crypto.randomInt } = {}) {
  if (typeof file !== 'string' || !file || typeof getCharacters !== 'function' || typeof now !== 'function' || typeof randomInt !== 'function') {
    throw new TypeError('猜马娘需要提供数据文件、角色读取函数和有效时钟');
  }
  let state = load(file);

  function commit(next) {
    const source = JSON.stringify(next, null, 2) + '\n';
    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) throw failure('猜马娘数据已达到容量上限，请联系管理员');
    let temporary;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (cause) {
      if (temporary) { try { fs.unlinkSync(temporary); } catch { /* 保留最初的保存错误。 */ } }
      throw failure('猜马娘保存失败，请稍后重试或联系管理员', cause);
    }
    state = next;
  }

  return {
    handle(text, context) {
      const command = parseCommand(text);
      if (!command) return null;
      if (!context || !['group', 'c2c'].includes(context.kind) ||
          !identifier(context.target) || !identifier(context.actorId) || !identifier(context.messageId)) {
        return { type: 'text', content: '无法确认答题玩家，请通过 QQ 群聊或单聊与机器人互动。' };
      }
      const rawTime = now();
      const timestamp = rawTime instanceof Date ? rawTime.getTime() : rawTime;
      if (!integer(timestamp, Number.MAX_SAFE_INTEGER - ROUND_MS)) throw failure('猜马娘时钟暂时不可用');
      const existing = state.rooms.find((room) => room.kind === context.kind && room.target === context.target);
      if (existing?.processed.some((message) => message.id === context.messageId && message.at > timestamp - CACHE_MS)) return null;
      const next = structuredClone(state);
      let room = next.rooms.find((entry) => entry.kind === context.kind && entry.target === context.target);
      if (!room) {
        if (next.rooms.length >= MAX_ROOMS) throw failure('猜马娘房间已达到容量上限，请联系管理员');
        room = { kind: context.kind, target: context.target, nextPlayerNumber: 1, players: [], round: null, previousAnswerId: null, processed: [] };
        next.rooms.push(room);
      }
      let player = room.players.find((entry) => entry.id === context.actorId);
      if (!player) {
        if (room.players.length >= MAX_PLAYERS) throw failure('本群猜马娘玩家已达到容量上限，请联系管理员');
        player = { id: context.actorId, number: room.nextPlayerNumber++, score: 0, wins: 0 };
        room.players.push(player);
      }
      let expired = '';
      if (room.round && timestamp >= room.round.startedAt + ROUND_MS) {
        expired = '上一题已超时，答案是：' + room.round.answer.chineseSimplified + '。\n';
        room.previousAnswerId = room.round.answer.id;
        room.round = null;
      }
      let content;
      if (command.action === 'help') content = HELP;
      else if (command.action === 'rank') {
        const ranking = room.players.filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || b.wins - a.wins || a.number - b.number).slice(0, 10);
        content = '猜马娘积分榜\n' + (ranking.length ? ranking.map((entry, index) => `${index + 1}. 玩家${entry.number}：${entry.score}分（答对${entry.wins}题）`).join('\n') : '暂时还没有得分记录。');
      } else if (command.action === 'start') {
        if (!room.round) {
          const all = candidates(getCharacters);
          const pool = all.length > 1 ? all.filter((entry) => entry.id !== room.previousAnswerId) : all;
          if (!pool.length) throw failure('暂时没有可用的猜马娘角色，请联系管理员');
          const index = randomInt(pool.length);
          if (!integer(index, pool.length - 1)) throw failure('猜马娘选题暂时失败，请重试');
          room.round = { answer: pool[index], startedAt: timestamp, hints: 0, guessedIds: [] };
        }
        content = question(room.round, timestamp);
      } else if (command.action === 'guess' && (!command.name || command.name.length > 256)) content = '用法：/猜 角色名称，例如 /猜 特别周。';
      else if (!room.round) content = '当前没有进行中的题目。发送 /猜马娘 开始。';
      else if (command.action === 'hint') {
        if (room.round.hints < maximumHints(room.round.answer)) {
          room.round.hints++;
          content = question(room.round, timestamp);
        } else content = '提示已用完，不会揭开全部名字。\n' + question(room.round, timestamp);
      } else {
        const answer = room.round.answer;
        const matches = (entry) => matchesName(entry, command.name);
        if (matches(answer)) {
          const points = Math.max(1, 3 - room.round.hints);
          if (player.score > MAX_SCORE - points) throw failure('你的猜马娘积分已达到上限，请联系管理员');
          player.score += points;
          player.wins++;
          room.previousAnswerId = answer.id;
          room.round = null;
          content = `玩家${player.number}答对了！\n答案：${answer.chineseSimplified}\n+${points}分，累计${player.score}分。\n发送 /猜马娘 开始下一题。`;
        } else {
          const guessed = candidates(getCharacters).find(matches);
          if (!guessed) content = '没有找到这个角色，请使用角色清单中的简中、繁中、日文或英文名。本次不计入错答次数。';
          else if (room.round.guessedIds.includes(guessed.id)) content = '这个角色已经猜过了，本次不计入错答次数。';
          else {
            room.round.guessedIds.push(guessed.id);
            if (room.round.guessedIds.length >= 6) {
              room.previousAnswerId = answer.id;
              room.round = null;
              content = '6次错答已用完，答案是：' + answer.chineseSimplified + '。\n发送 /猜马娘 开始下一题。';
            } else content = '不是「' + guessed.chineseSimplified + '」，还剩' + (6 - room.round.guessedIds.length) + '次错答机会。';
          }
        }
      }
      content = expired + content + '\n你的编号：玩家' + player.number;
      if (Buffer.byteLength(content, 'utf8') > 1800) throw failure('猜马娘回复过长，请联系管理员');
      room.processed = room.processed.filter((message) => message.at > timestamp - CACHE_MS);
      if (room.processed.length >= MAX_PROCESSED) {
        // QQ 回调验签只接受五分钟内的事件；这个窗口中的消息不能被高频请求挤出缓存。
        const evict = room.processed.findIndex((message) => message.at < timestamp - ROUND_MS);
        if (evict < 0) throw failure('猜马娘操作较多，请稍后重试');
        room.processed.splice(evict, 1);
      }
      room.processed.push({ id: context.messageId, at: timestamp });
      commit(next);
      return { type: 'text', content };
    },
  };
}

module.exports = { createGuessGame, isGuessGameCommand };
