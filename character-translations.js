const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_TRANSLATIONS_BYTES = 256 * 1024;
const MAX_TRANSLATION_LENGTH = 100;
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const isTraditionalFallback = (value) => /[（(]繁[）)]\s*$/u.test(value);

function failure(status, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.status = status;
  return error;
}

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function normalizeTranslation(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw failure(400, '简体中文译名必须是文字，且不能包含换行或控制字符');
  }
  const name = value.trim();
  if ([...name].length > MAX_TRANSLATION_LENGTH) {
    throw failure(400, `简体中文译名最多 ${MAX_TRANSLATION_LENGTH} 字，或留空恢复自动译名`);
  }
  return name;
}

function serialized(value) {
  let source;
  try {
    source = JSON.stringify(value, null, 2);
    if (typeof source !== 'string') throw new Error('不能序列化');
  } catch (cause) {
    throw failure(400, '译名设置必须是可保存的 JSON 数据', cause);
  }
  source += '\n';
  if (Buffer.byteLength(source, 'utf8') > MAX_TRANSLATIONS_BYTES) {
    throw failure(413, '译名设置不能超过 256 KiB');
  }
  return source;
}

function validUpdatedAt(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function loadState(file) {
  let source;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_TRANSLATIONS_BYTES) throw new Error('译名文件类型或大小无效');
    source = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(source, 'utf8') > MAX_TRANSLATIONS_BYTES) throw new Error('译名文件过大');
  } catch (cause) {
    if (cause.code === 'ENOENT') return { revision: 0, updatedAt: null, translations: {} };
    throw failure(503, '无法读取译名设置文件，请检查权限或从备份恢复', cause);
  }
  try {
    const value = JSON.parse(source);
    if (!hasFields(value, ['revision', 'updatedAt', 'translations']) ||
        !Number.isSafeInteger(value.revision) || value.revision < 0 || !validUpdatedAt(value.updatedAt) ||
        !value.translations || typeof value.translations !== 'object' || Array.isArray(value.translations)) {
      throw new Error('译名设置文件格式无效');
    }
    for (const [id, name] of Object.entries(value.translations)) {
      if (!validId(id) || !name || normalizeTranslation(name) !== name) throw new Error('译名记录格式无效');
    }
    return value;
  } catch (cause) {
    throw failure(503, '译名设置文件已损坏，请从备份恢复后重试', cause);
  }
}

function resolveCharacterTranslation(character, override = '') {
  // 保留自动值，使已合并的数据再次应用覆盖或恢复自动时仍然正确。
  const automatic = typeof character.chineseSimplifiedAutomatic === 'string'
    ? character.chineseSimplifiedAutomatic
    : typeof character.chineseSimplified === 'string' ? character.chineseSimplified : '';
  const traditional = typeof character.chineseTraditional === 'string' ? character.chineseTraditional : '';
  const source = override ? 'manual'
    : automatic && !isTraditionalFallback(automatic) ? 'automatic'
    : automatic || traditional ? 'traditional' : 'missing';
  return {
    ...character,
    chineseSimplified: override || automatic || (traditional ? traditional + '（繁）' : ''),
    chineseSimplifiedAutomatic: automatic,
    chineseSimplifiedOverride: override,
    chineseSimplifiedSource: source,
  };
}

function createCharacterTranslationsStore(file) {
  let state = loadState(file);
  const snapshot = () => structuredClone(state);
  const get = (id) => Object.hasOwn(state.translations, id) ? state.translations[id] : '';

  function commit(next) {
    const source = serialized(next);
    let temporary;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, source, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch (cause) {
      if (temporary) {
        try { fs.unlinkSync(temporary); } catch { /* 清理失败不能覆盖原始保存错误。 */ }
      }
      throw failure(503, '译名保存失败，请检查服务器存储后重试', cause);
    }
    state = next;
  }

  return {
    snapshot,
    get,
    apply(character) {
      return resolveCharacterTranslation(character, get(character.id));
    },
    update(id, body) {
      serialized(body);
      if (!validId(id)) throw failure(400, '角色 ID 格式无效');
      if (!hasFields(body, ['revision', 'chineseSimplified']) || !Number.isSafeInteger(body.revision) || body.revision < 0) {
        throw failure(400, '保存译名需要有效版本号和简体中文译名');
      }
      const name = normalizeTranslation(body.chineseSimplified);
      if (body.revision !== state.revision) {
        const error = failure(409, '译名已被其他人修改，请载入最新译名后重试');
        error.current = snapshot();
        throw error;
      }
      if (state.revision >= Number.MAX_SAFE_INTEGER) throw failure(400, '译名版本号已达到上限，暂时无法保存');
      if (name === get(id)) return snapshot();
      const translations = { ...state.translations };
      if (name) Object.defineProperty(translations, id, { value: name, enumerable: true, configurable: true, writable: true });
      else delete translations[id];
      commit({ revision: state.revision + 1, updatedAt: new Date().toISOString(), translations });
      return snapshot();
    },
  };
}

module.exports = { createCharacterTranslationsStore, resolveCharacterTranslation, MAX_TRANSLATIONS_BYTES, MAX_TRANSLATION_LENGTH };
