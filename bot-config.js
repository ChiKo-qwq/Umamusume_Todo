const fs = require('node:fs');
const path = require('node:path');
const { MAX_TEXT_BYTES, SHOP_REPLY_PREFIX } = require('./bot-constants');

const DEFAULT_CONFIG_FILE = path.join(__dirname, 'config', 'qq-bot.json');
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_EVENTS = 200;

function invalid(message, cause) {
  const error = new Error(`QQ 机器人配置无效：${message}`, cause ? { cause } : undefined);
  error.code = 'QQ_BOT_CONFIG_INVALID';
  return error;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkFields(value, allowed, required) {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key)) &&
    required.every((key) => Object.hasOwn(value, key));
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function text(value, label, maximum, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) {
    throw invalid(`${label}必须是最多 ${maximum} 字符的文字`);
  }
  const result = value.trim();
  if (!allowEmpty && !result) throw invalid(`${label}不能为空`);
  return result;
}

function validateConfig(value) {
  if (!checkFields(value, ['shopUrl', 'events'], ['shopUrl', 'events'])) {
    throw invalid('顶层必须仅包含 shopUrl 和 events');
  }

  const source = text(value.shopUrl, '店铺链接', 2048);
  let url;
  try { url = new URL(source); } catch { throw invalid('店铺链接必须是完整的 HTTPS 地址'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || /\s/u.test(source)) {
    throw invalid('店铺链接必须是无用户名和密码的 HTTPS 地址');
  }
  const shopUrl = url.toString();
  if (Buffer.byteLength(SHOP_REPLY_PREFIX + shopUrl, 'utf8') > MAX_TEXT_BYTES) {
    throw invalid(`店铺链接过长，机器人完整回复不能超过 ${MAX_TEXT_BYTES} 字节，请使用更短的链接`);
  }
  if (!Array.isArray(value.events) || value.events.length > MAX_EVENTS) {
    throw invalid(`events 必须是数组，且最多包含 ${MAX_EVENTS} 条记录`);
  }

  const events = value.events.map((event, index) => {
    const label = `第 ${index + 1} 条出摊记录`;
    if (!checkFields(event, ['name', 'startDate', 'endDate', 'booth', 'confirmed'], ['name', 'startDate'])) {
      throw invalid(`${label}字段不正确，需要 name 和 startDate，可选 endDate、booth、confirmed`);
    }
    const name = text(event.name, `${label}名称`, 200);
    const endDate = event.endDate === undefined ? '' : event.endDate;
    const booth = text(event.booth === undefined ? '' : event.booth, `${label}摊位号`, 100, true);
    if (!validDate(event.startDate) || (endDate !== '' && (!validDate(endDate) || endDate < event.startDate))) {
      throw invalid(`${label}日期必须是真实的 YYYY-MM-DD 日期，结束日期不能早于开始日期`);
    }
    if (event.confirmed !== undefined && typeof event.confirmed !== 'boolean') {
      throw invalid(`${label} confirmed 必须为 true 或 false`);
    }
    return { name, startDate: event.startDate, endDate, booth, confirmed: event.confirmed ?? true };
  });
  return { shopUrl, events };
}

// 每次查询重新读取配置；错误会明确上报，不把损坏的数据当成空计划。
function loadBotConfig(file = DEFAULT_CONFIG_FILE) {
  let source;
  try {
    const size = fs.statSync(file).size;
    if (size > MAX_CONFIG_BYTES) throw invalid('配置文件不能超过 256 KB');
    source = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'QQ_BOT_CONFIG_INVALID') throw error;
    throw invalid('无法读取配置文件，请检查文件是否存在及读取权限', error);
  }
  let value;
  try { value = JSON.parse(source); } catch (error) {
    throw invalid('配置文件不是有效的 JSON', error);
  }
  return validateConfig(value);
}

module.exports = { loadBotConfig, validateBotConfig: validateConfig };
