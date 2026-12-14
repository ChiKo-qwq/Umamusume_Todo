const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const TIMEZONE = 'Asia/Shanghai';
const GROUP_NUMBER = '790740680';
const ANNOUNCEMENT = '开始马娘御守投票啦！可以@我发送“/投票 马娘名字”来给马娘投票哦！截止时间为2日0时。';
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_MONTH_MESSAGES = 50000;
const OFFSET = 8 * 60 * 60 * 1000;
const text = (content) => ({ type: 'text', content });

function failure(status, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.status = status;
  return error;
}

function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value.trim() === value && !/[\s\u0000-\u001f\u007f]/u.test(value);
}

function displayName(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

function fields(value, names) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
}

function validMonth(value) {
  return typeof value === 'string' && /^(?:19[7-9]\d|[2-9]\d{3})-(?:0[1-9]|1[0-2])$/.test(value);
}

function periodForMonth(month, timestamp) {
  if (!validMonth(month)) throw failure(400, '月份必须是有效的 YYYY-MM 格式');
  const startAt = month + '-01T00:00:00+08:00';
  const endAt = month + '-02T00:00:00+08:00';
  return { month, startAt, endAt, isOpen: timestamp >= Date.parse(startAt) && timestamp < Date.parse(endAt) };
}

function getVotingPeriod(value = Date.now()) {
  const timestamp = value instanceof Date ? value.getTime() : value;
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > Date.parse('9999-12-31T15:59:59.999Z')) {
    throw failure(503, '投票时钟暂时不可用');
  }
  const month = new Date(timestamp + OFFSET).toISOString().slice(0, 7);
  return periodForMonth(month, timestamp);
}

function isVotingCommand(value) {
  return typeof value === 'string' && /^\/投票(?:\s|$)/u.test(value.normalize('NFKC').trim());
}

function validTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validateState(value) {
  if (!fields(value, ['version', 'groupOpenid', 'months']) || value.version !== 1 ||
      !(value.groupOpenid === null || identifier(value.groupOpenid)) || !Array.isArray(value.months)) {
    throw new Error('投票存档结构无效');
  }
  const months = new Set();
  for (const month of value.months) {
    if (!fields(month, ['month', 'votes', 'seen', 'announcement']) || !validMonth(month.month) ||
        months.has(month.month) || !Array.isArray(month.votes) || !Array.isArray(month.seen) ||
        month.seen.length > MAX_MONTH_MESSAGES || month.votes.length > month.seen.length) {
      throw new Error('投票月份记录无效');
    }
    months.add(month.month);
    const users = new Set();
    for (const vote of month.votes) {
      if (!fields(vote, ['userKey', 'characterId', 'name', 'updatedAt']) ||
          typeof vote.userKey !== 'string' || !/^[a-f\d]{64}$/.test(vote.userKey) || users.has(vote.userKey) ||
          !identifier(vote.characterId) || !displayName(vote.name) || !validTimestamp(vote.updatedAt) ||
          !periodForMonth(month.month, Date.parse(vote.updatedAt)).isOpen) throw new Error('投票记录无效');
      users.add(vote.userKey);
    }
    const seen = new Set();
    for (const key of month.seen) {
      if (typeof key !== 'string' || !/^[a-f\d]{64}$/.test(key) || seen.has(key)) throw new Error('投票消息记录无效');
      seen.add(key);
    }
    const announcement = month.announcement;
    if (!fields(announcement, ['status', 'sentAt', 'lastAttemptAt']) ||
        !['pending', 'sent', 'failed'].includes(announcement.status) ||
        !(announcement.sentAt === null || validTimestamp(announcement.sentAt)) ||
        !(announcement.lastAttemptAt === null || validTimestamp(announcement.lastAttemptAt)) ||
        (announcement.status === 'sent') !== (announcement.sentAt !== null) ||
        (announcement.status !== 'pending' && announcement.lastAttemptAt === null)) throw new Error('投票公告记录无效');
  }
  return value;
}

function loadState(file) {
  let source;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('投票存档类型或大小无效');
    source = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) throw new Error('投票存档过大');
  } catch (cause) {
    if (cause.code === 'ENOENT') return { version: 1, groupOpenid: null, months: [] };
    throw failure(503, '无法读取投票数据，请检查数据文件或从备份恢复', cause);
  }
  try { return validateState(JSON.parse(source)); } catch (cause) {
    throw failure(503, '投票数据已损坏，请从备份恢复后重试', cause);
  }
}

function emptyAnnouncement() { return { status: 'pending', sentAt: null, lastAttemptAt: null }; }
function addMonth(state, key) {
  let month = state.months.find((entry) => entry.month === key);
  if (!month) {
    month = { month: key, votes: [], seen: [], announcement: emptyAnnouncement() };
    state.months.push(month);
  }
  return month;
}
function nameKey(value) { return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase(); }
function hash(values) { return crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex'); }

function characters(getCharacters) {
  const source = getCharacters();
  if (!Array.isArray(source)) throw failure(503, '投票角色名单暂时不可用');
  return source.filter((character) => character && identifier(character.id)).map((character) => {
    const names = ['chineseSimplified', 'chineseTraditional', 'japanese', 'english'].map((key) => character[key]).filter(displayName);
    return { id: character.id, name: names[0] || character.id, keys: new Set([character.id, ...names].map(nameKey)) };
  });
}

function createVotingStore({ file, getCharacters, now = Date.now } = {}) {
  if (typeof file !== 'string' || !file || typeof getCharacters !== 'function' || typeof now !== 'function') {
    throw new TypeError('投票需要数据文件、角色读取函数和时钟');
  }
  let state = loadState(file);

  function commit(next) {
    const source = JSON.stringify(next) + '\n';
    if (Buffer.byteLength(source, 'utf8') > MAX_FILE_BYTES) throw failure(503, '投票存档已达到容量上限，请联系管理员');
    let temporary;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      temporary = file + '.' + process.pid + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
      fs.writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (cause) {
      if (temporary) { try { fs.unlinkSync(temporary); } catch { /* 保留原始保存错误。 */ } }
      throw failure(503, '投票保存失败，请检查服务器存储后重试', cause);
    }
    state = next;
  }

  function announcementAttempt(month, sent) {
    if (!validMonth(month)) throw failure(400, '投票公告月份无效');
    const timestamp = now();
    getVotingPeriod(timestamp);
    const current = state.months.find((entry) => entry.month === month);
    if (current?.announcement.status === 'sent') return;
    const next = structuredClone(state);
    const entry = addMonth(next, month);
    const at = new Date(timestamp).toISOString();
    entry.announcement = { status: sent ? 'sent' : 'failed', sentAt: sent ? at : null, lastAttemptAt: at };
    commit(next);
  }

  return {
    getGroupOpenid: () => state.groupOpenid,
    configureGroup(groupOpenid) {
      if (!identifier(groupOpenid)) throw failure(400, '投票群标识无效');
      if (state.groupOpenid === groupOpenid) return;
      const next = structuredClone(state);
      next.groupOpenid = groupOpenid;
      commit(next);
    },
    handle(command, context = {}) {
      if (!isVotingCommand(command)) return null;
      if (!context || context.kind !== 'group') return text('请在群790740680内@我发送“/投票 马娘名字”参加投票。');
      if (!state.groupOpenid) return text('御守投票群尚未绑定，请联系管理员在网页后台完成绑定。');
      if (context.target !== state.groupOpenid) return text('御守投票仅在群790740680内进行哦！');
      if (!identifier(context.userId) || !identifier(context.messageId)) return text('无法确认投票用户，请重新@我发送投票指令。');
      const timestamp = now();
      const period = getVotingPeriod(timestamp);
      if (!period.isOpen) return text('本月投票尚未开始或已经截止。每月1日0时至2日0时开放投票（北京时间）。');
      const key = hash([context.target, context.messageId]);
      const current = state.months.find((entry) => entry.month === period.month);
      if (current?.seen.includes(key)) return null;
      const name = command.normalize('NFKC').trim().replace(/^\/投票\s*/u, '').trim();
      if (!displayName(name)) return text('用法：/投票 马娘名字，请输入完整的简体、繁体、日文或英文角色名。');
      const matching = new Map(characters(getCharacters).filter((character) => character.keys.has(nameKey(name))).map((character) => [character.id, character]));
      if (!matching.size) return text('没有找到这位马娘，请输入角色的完整简体、繁体、日文或英文名字。');
      if (matching.size > 1) return text('这个名字对应多位马娘，请使用完整的日文名、英文名或角色ID重新投票。');
      if ((current?.seen.length || 0) >= MAX_MONTH_MESSAGES) throw failure(503, '本月投票操作较多，请联系管理员');
      const character = matching.values().next().value;
      const userKey = hash([context.target, context.userId]);
      const next = structuredClone(state);
      const month = addMonth(next, period.month);
      const vote = month.votes.find((entry) => entry.userKey === userKey);
      if (vote?.characterId !== character.id) {
        const updated = { userKey, characterId: character.id, name: character.name, updatedAt: new Date(timestamp).toISOString() };
        if (vote) Object.assign(vote, updated);
        else month.votes.push(updated);
      }
      month.seen.push(key);
      commit(next);
      return { type: 'text', mentionSender: true, content: '，已经收到投票！投票角色为 ' + character.name };
    },
    snapshot({ month } = {}) {
      const timestamp = now();
      const current = getVotingPeriod(timestamp);
      const selectedMonth = month === undefined ? current.month : month;
      const period = periodForMonth(selectedMonth, timestamp);
      const entry = state.months.find((value) => value.month === selectedMonth);
      const names = new Map(characters(getCharacters).map((character) => [character.id, character.name]));
      const counts = new Map();
      for (const vote of entry?.votes || []) {
        const result = counts.get(vote.characterId) || { characterId: vote.characterId, name: names.get(vote.characterId) || vote.name, votes: 0 };
        result.votes += 1;
        counts.set(vote.characterId, result);
      }
      const collator = new Intl.Collator('zh-Hans-CN-u-co-pinyin');
      return {
        currentMonth: current.month, selectedMonth,
        months: [...new Set([current.month, ...state.months.map((value) => value.month)])].sort().reverse(),
        timezone: TIMEZONE, groupNumber: GROUP_NUMBER, groupBound: state.groupOpenid !== null,
        startAt: period.startAt, endAt: period.endAt, isOpen: period.isOpen,
        totalVotes: entry?.votes.length || 0,
        results: [...counts.values()].sort((a, b) => b.votes - a.votes || collator.compare(a.name, b.name) || a.characterId.localeCompare(b.characterId)),
        announcement: structuredClone(entry?.announcement || emptyAnnouncement()),
      };
    },
    pendingAnnouncement() {
      const period = getVotingPeriod(now());
      if (!period.isOpen || !state.groupOpenid || state.months.find((entry) => entry.month === period.month)?.announcement.status === 'sent') return null;
      return { month: period.month, target: state.groupOpenid, content: ANNOUNCEMENT };
    },
    markAnnouncementSent(month) { announcementAttempt(month, true); },
    markAnnouncementFailed(month) { announcementAttempt(month, false); },
  };
}

module.exports = { createVotingStore, isVotingCommand, getVotingPeriod, ANNOUNCEMENT };
