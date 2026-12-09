const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadBotConfig, validateBotConfig } = require('./bot-config');

const MAX_SETTINGS_BYTES = 256 * 1024;
const EVENT_FIELDS = ['id', 'name', 'startDate', 'endDate', 'booth', 'confirmed'];

function failure(status, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.status = status;
  return error;
}

function hasFields(value, allowed, required) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key)) && required.every((key) => Object.hasOwn(value, key));
}

function serialized(value) {
  let source;
  try { source = JSON.stringify(value, null, 2) + '\n'; } catch (cause) {
    throw failure(400, '机器人设置必须是可保存的 JSON 数据', cause);
  }
  if (Buffer.byteLength(source, 'utf8') > MAX_SETTINGS_BYTES) {
    throw failure(413, '机器人设置不能超过 256 KiB');
  }
  return source;
}

function normalizeSettings(value) {
  if (!Array.isArray(value.events) || value.events.length > 200) {
    throw failure(400, '出摊计划必须是数组，且最多包含 200 条记录');
  }
  const ids = new Set();
  const events = value.events.map((event, index) => {
    if (!hasFields(event, EVENT_FIELDS, ['id', 'name', 'startDate'])) {
      throw failure(400, `第 ${index + 1} 条出摊计划字段不正确`);
    }
    if (typeof event.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(event.id) || ids.has(event.id)) {
      throw failure(400, '出摊计划 ID 必须是唯一的 1–64 位字母、数字、下划线或连字符');
    }
    ids.add(event.id);
    const { id, ...config } = event;
    return config;
  });
  let config;
  try { config = validateBotConfig({ shopUrl: value.shopUrl, events }); } catch (cause) {
    throw failure(400, cause.code === 'QQ_BOT_CONFIG_INVALID' ? cause.message : '机器人设置格式无效', cause);
  }
  return {
    shopUrl: config.shopUrl,
    events: config.events.map((event, index) => ({ id: value.events[index].id, ...event })),
  };
}

function validUpdatedAt(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function initialState(getInitialConfig) {
  try {
    const config = validateBotConfig(getInitialConfig());
    return {
      revision: 0, updatedAt: null, shopUrl: config.shopUrl,
      events: config.events.map((event, index) => ({
        id: 'seed_' + crypto.createHash('sha256').update(JSON.stringify([index, event])).digest('hex').slice(0, 24),
        ...event,
      })),
    };
  } catch (cause) {
    throw failure(503, '无法读取初始机器人设置，请检查配置模板', cause);
  }
}

function loadState(file, getInitialConfig) {
  let source;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) throw new Error('设置文件类型或大小无效');
    source = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(source, 'utf8') > MAX_SETTINGS_BYTES) throw new Error('设置文件过大');
  } catch (cause) {
    if (cause.code === 'ENOENT') return initialState(getInitialConfig);
    throw failure(503, '无法读取机器人设置文件，请检查权限或从备份恢复', cause);
  }
  try {
    const value = JSON.parse(source);
    if (!hasFields(value, ['revision', 'updatedAt', 'shopUrl', 'events'], ['revision', 'updatedAt', 'shopUrl', 'events']) ||
        !Number.isSafeInteger(value.revision) || value.revision < 0 || !validUpdatedAt(value.updatedAt)) {
      throw new Error('设置文件格式无效');
    }
    return { revision: value.revision, updatedAt: value.updatedAt, ...normalizeSettings(value) };
  } catch (cause) {
    throw failure(503, '机器人设置文件已损坏，请从备份恢复后重试', cause);
  }
}

function createBotSettingsStore(file, { getInitialConfig = () => loadBotConfig() } = {}) {
  let state = loadState(file, getInitialConfig);
  const snapshot = () => structuredClone(state);

  function commit(next, source) {
    let temporary;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (cause) {
      if (temporary) {
        try { fs.unlinkSync(temporary); } catch { /* 临时文件清理不能覆盖原始保存错误。 */ }
      }
      throw failure(503, '机器人设置保存失败，请检查服务器存储后重试', cause);
    }
    state = next;
  }

  return {
    snapshot,
    update(body) {
      // Express 也限制原始请求大小；这里覆盖 CLI/直接调用 store 的情况。
      serialized(body);
      if (!hasFields(body, ['revision', 'shopUrl', 'events'], ['revision', 'shopUrl', 'events']) ||
          !Number.isSafeInteger(body.revision) || body.revision < 0) {
        throw failure(400, '保存机器人设置需要完整内容和有效版本号');
      }
      if (body.revision !== state.revision) {
        const error = failure(409, '机器人设置已被其他人修改，请载入最新设置后重试');
        error.current = snapshot();
        throw error;
      }
      if (state.revision >= Number.MAX_SAFE_INTEGER) throw failure(400, '机器人设置版本号已达到上限，暂时无法保存');
      const config = normalizeSettings(body);
      const next = { revision: state.revision + 1, updatedAt: new Date().toISOString(), ...config };
      commit(next, serialized(next));
      return snapshot();
    },
    getConfig() {
      return {
        shopUrl: state.shopUrl,
        events: state.events.map(({ id, ...event }) => ({ ...event })),
      };
    },
  };
}

// 供预览 CLI 读取运行时覆盖层；没有文件时只在内存中兼容模板，不创建文件。
function readBotSettings(file, options) {
  return createBotSettingsStore(file, options).getConfig();
}

module.exports = { createBotSettingsStore, readBotSettings, MAX_SETTINGS_BYTES };
