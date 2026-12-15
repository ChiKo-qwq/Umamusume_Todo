const express = require('express');
const fs = require('fs');
const path = require('path');
const { scrapeCharacters, charactersToCsv } = require('./scraper');
const { createInventoryStore } = require('./inventory');
const { createCharacterTranslationsStore, resolveCharacterTranslation } = require('./character-translations');
const { createTaobaoClient, createTaobaoSync } = require('./taobao');
const { loadBotConfig } = require('./bot-config');
const { createBotSettingsStore } = require('./bot-settings');
const { createCommandHandler } = require('./bot-commands');
const { createEnglishGame, isEnglishGameCommand } = require('./english-game');
const { renderPngAsync } = require('./bot-images');
const { createQqBotRouter, createQqClient } = require('./qq-bot');
const { createVotingStore, isVotingCommand } = require('./voting');
const { createVotingService } = require('./voting-service');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.PASSWORD || '12345678';

const CHARACTERS_FILE = path.join(__dirname, 'characters.json');
const CHARACTERS_SEED = path.join(__dirname, 'characters-seed.json');
const CSV_FILE = path.join(__dirname, process.env.CSV_PATH || 'umamusume_characters.csv');
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const inventory = createInventoryStore(path.join(DATA_DIR, 'inventory.json'));
let characterTranslations;
let characterTranslationsError;
try {
  characterTranslations = createCharacterTranslationsStore(path.join(DATA_DIR, 'character-translations.json'));
} catch (error) {
  characterTranslationsError = error;
  console.error('❌ 角色译名数据不可用，请检查数据文件或备份');
}
let botSettings;
let botSettingsError;
try {
  botSettings = createBotSettingsStore(path.join(DATA_DIR, 'bot-settings.json'), {
    getInitialConfig: () => loadBotConfig(process.env.QQ_BOT_CONFIG || path.join(__dirname, 'config', 'qq-bot.json')),
  });
} catch (error) {
  botSettingsError = error;
  console.error('❌ 机器人管理数据不可用，请检查数据文件或备份');
}

const STATUSES = ['none', 'doing', 'done'];

function validateRoster(list) {
  if (!Array.isArray(list) || !list.length) throw new Error('角色名单为空或不是数组');
  const ids = new Set();
  for (const character of list) {
    if (typeof character?.id !== 'string' || !character.id.trim() || ids.has(character.id) ||
        typeof character.english !== 'string' || !character.english.trim()) {
      throw new Error('角色缺少名称、ID 或 ID 重复');
    }
    ids.add(character.id);
  }
  return list;
}

function loadCharacters() {
  try {
    return validateRoster(JSON.parse(fs.readFileSync(CHARACTERS_FILE, 'utf8')));
  } catch (error) {
    console.error('角色名单不可用，改用随版本提供的基础名单：', error.message);
    return validateRoster(JSON.parse(fs.readFileSync(CHARACTERS_SEED, 'utf8')));
  }
}
let characters = loadCharacters();
let charIds = new Set(characters.map((c) => c.id));
function translatedCharacters() {
  return characters.map((character) => characterTranslations
    ? characterTranslations.apply(character) : resolveCharacterTranslation(character));
}
let voting;
let votingService;
try {
  voting = createVotingStore({ file: path.join(DATA_DIR, 'voting.json'), getCharacters: translatedCharacters });
  const client = createQqClient({
    appId: (process.env.QQ_BOT_APP_ID || '').trim(), appSecret: process.env.QQ_BOT_APP_SECRET || '',
  });
  votingService = createVotingService({
    store: voting, enabled: process.env.QQ_BOT_ENABLED === 'true',
    sendAnnouncement: (announcement) => client.sendGroupMessage(announcement),
  });
} catch {
  console.error('❌ 御守投票数据不可用，请检查数据文件或备份');
}
let englishGame;
try {
  englishGame = createEnglishGame({ file: path.join(DATA_DIR, 'english-game.json'), getCharacters: translatedCharacters });
} catch {
  console.error('❌ 英文名挑战数据不可用，请检查数据文件或备份');
}
const taobaoSync = createTaobaoSync({ store: inventory, client: createTaobaoClient(), getCharacters: translatedCharacters });

// 状态：status[id] = 'doing' | 'done'（'none' 不存储）
let state = { version: 0, status: {} };
try {
  const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (raw && typeof raw === 'object') {
    state.version = Number(raw.version) || 0;
    if (raw.status && typeof raw.status === 'object') {
      state.status = raw.status;
    } else if (raw.done && typeof raw.done === 'object') {
      state.status = {};
      for (const [id, v] of Object.entries(raw.done)) {
        if (v) state.status[id] = 'done';
      }
    }
  }
} catch (err) {
  // 首次启动
}

function save(nextState = state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ version: nextState.version, status: nextState.status }, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

function itemsPayload() {
  const items = translatedCharacters().map((c) => ({ ...c, status: state.status[c.id] || 'none' }));
  return { version: state.version, translationRevision: characterTranslations?.snapshot().revision ?? 0, total: characters.length, items };
}

function translationPayload(id) {
  const { revision, updatedAt } = characterTranslations.snapshot();
  const items = itemsPayload().items;
  return id ? { revision, updatedAt, item: items.find((item) => item.id === id) } : { revision, updatedAt, items };
}

function checkPassword(req) {
  const provided = req.headers['x-password'];
  return provided != null && String(provided) === PASSWORD;
}

function botSettingsPayload() {
  return {
    ...botSettings.snapshot(),
    bot: botConnectionStatus(),
  };
}

function botConnectionStatus() {
  return {
    enabled: process.env.QQ_BOT_ENABLED === 'true',
    configured: Boolean((process.env.QQ_BOT_APP_ID || '').trim() && process.env.QQ_BOT_APP_SECRET),
  };
}

// ---------- 每日刷新 ----------
let refreshing = false;

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  console.log('🔄 开始刷新角色数据…');
  try {
    const chars = validateRoster(await scrapeCharacters());
    // 先完整写入临时文件，再替换；下次启动不会读到只写了一半的名单。
    fs.writeFileSync(CHARACTERS_FILE + '.tmp', JSON.stringify(chars, null, 2));
    fs.writeFileSync(CSV_FILE + '.tmp', charactersToCsv(chars));
    fs.renameSync(CSV_FILE + '.tmp', CSV_FILE);
    fs.renameSync(CHARACTERS_FILE + '.tmp', CHARACTERS_FILE);

    characters = chars;
    charIds = new Set(chars.map((c) => c.id));

    console.log(`✅ 刷新完成：${chars.length} 个角色，已更新 characters.json 与 ${path.basename(CSV_FILE)}`);
  } catch (err) {
    console.error('❌ 刷新失败，沿用旧数据：', err.message);
  } finally {
    refreshing = false;
  }
}

function scheduleDailyRefresh() {
  const hour = Number(process.env.REFRESH_HOUR ?? 0);
  const minute = Number(process.env.REFRESH_MINUTE ?? 0);

  const tick = () => {
    const now = new Date();
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);
    if (next <= now) next.setDate(next.getDate() + 1);
    const ms = next - now;
    const when = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    console.log(`⏰ 计划下次刷新：${next.toLocaleString()}（每天 ${when}，服务器本地时间）`);
    setTimeout(async () => {
      await refresh();
      tick();
    }, ms);
  };
  tick();
}

// ---------- 应用（单端口，读取公开，写入需密码） ----------
const app = express();
// QQ 回调需要对原始正文验签，须在全局 JSON 解析之前挂载。
app.use('/api/qq', createQqBotRouter({
  enabled: process.env.QQ_BOT_ENABLED === 'true',
  appId: (process.env.QQ_BOT_APP_ID || '').trim(),
  appSecret: process.env.QQ_BOT_APP_SECRET || '',
  handleCommand: createCommandHandler({
    getItems: () => itemsPayload().items,
    getConfig: () => {
      if (botSettingsError) throw botSettingsError;
      return botSettings.getConfig();
    },
    handleGame: (command, context) => {
      if (!isEnglishGameCommand(command)) return null;
      if (!englishGame) return { type: 'text', content: '英文名挑战数据暂时不可用，请联系管理员检查。' };
      return englishGame.handle(command, context);
    },
    handleVoting: (command, context) => {
      if (!isVotingCommand(command) && !/^\/绑定投票群(?:\s|$)/u.test(command)) return null;
      if (!votingService) return { type: 'text', content: '御守投票数据暂时不可用，请联系管理员检查。' };
      return votingService.handleBinding(command, context) || voting.handle(command, context);
    },
    renderImage: (svg) => renderPngAsync(svg, {
      ...(process.env.QQ_BOT_FONT_PATH ? { fontFiles: [process.env.QQ_BOT_FONT_PATH] } : {}),
    }),
  }),
}));
app.use('/api/admin', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!checkPassword(req)) return res.status(401).json({ error: '密码错误' });
  next();
}, express.json({ limit: '256kb' }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/admin/voting', (req, res) => {
  if (!votingService) return res.status(503).json({ error: '投票数据损坏或无法读取，请检查数据文件或从备份恢复' });
  try {
    res.json({ ...voting.snapshot({ month: req.query.month }), bot: botConnectionStatus() });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : '投票结果暂时无法读取' });
  }
});

app.post('/api/admin/voting/binding', (req, res) => {
  if (!votingService) return res.status(503).json({ error: '投票数据不可用，请检查数据文件或从备份恢复' });
  try {
    res.json(votingService.createBinding());
  } catch (error) {
    res.status(error.status || 500).json({ error: error.status ? error.message : '绑定口令生成失败，请稍后重试' });
  }
});

app.get('/api/admin/bot', (req, res) => {
  if (botSettingsError) return res.status(503).json({ error: '机器人管理数据损坏或无法读取，请检查数据文件或从备份恢复' });
  res.json(botSettingsPayload());
});

app.post('/api/admin/bot', (req, res) => {
  if (botSettingsError) return res.status(503).json({ error: '机器人管理数据损坏或无法读取，请检查数据文件或从备份恢复' });
  try {
    botSettings.update(req.body);
    res.json(botSettingsPayload());
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.status ? error.message : '保存失败，请检查服务器存储后重试',
      ...(error.status === 409 ? { current: botSettingsPayload() } : {}),
    });
  }
});

app.get('/api/admin/translations', (req, res) => {
  if (characterTranslationsError) return res.status(503).json({ error: '角色译名数据损坏或无法读取，请检查数据文件或从备份恢复' });
  res.json(translationPayload());
});

app.post('/api/admin/translations/:id', (req, res) => {
  if (characterTranslationsError) return res.status(503).json({ error: '角色译名数据损坏或无法读取，请检查数据文件或从备份恢复' });
  const { id } = req.params;
  if (!charIds.has(id)) return res.status(404).json({ error: '找不到该角色' });
  try {
    characterTranslations.update(id, req.body);
    res.json(translationPayload(id));
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.status ? error.message : '译名保存失败，请检查服务器存储后重试',
      ...(error.status === 409 ? { current: translationPayload(id) } : {}),
    });
  }
});

app.get('/api/items', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(itemsPayload());
});

app.get('/api/inventory', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    version: inventory.snapshot().version,
    items: translatedCharacters().map((item) => ({ ...item, status: state.status[item.id] || 'none', ...inventory.get(item.id) })),
    taobao: taobaoSync.status(),
  });
});

app.post('/api/inventory/:id', (req, res) => {
  if (!checkPassword(req)) return res.status(401).json({ error: '密码错误' });
  if (!charIds.has(req.params.id)) return res.status(404).json({ error: '找不到该角色' });
  try {
    const record = inventory.update(req.params.id, req.body);
    res.json({ id: req.params.id, ...record });
  } catch (error) {
    res.status(error.status || 500).json({
      error: error.status ? error.message : '库存保存失败，请检查服务器存储后重试',
      ...(error.status === 409 ? { current: inventory.get(req.params.id) } : {}),
    });
  }
});

app.post('/api/taobao/sync', async (req, res) => {
  if (!checkPassword(req)) return res.status(401).json({ error: '密码错误' });
  try {
    const result = await taobaoSync.run();
    res.status(result.busy ? 409 : result.unavailable ? 503 : 200).json(result);
  } catch {
    res.status(500).json({ error: '同步记录保存失败，请检查服务器存储' });
  }
});

app.post('/api/verify', (req, res) => {
  if (checkPassword(req)) res.json({ ok: true });
  else res.status(401).json({ ok: false, error: '密码错误' });
});

app.post('/api/items/:id', (req, res) => {
  if (!checkPassword(req)) return res.status(401).json({ error: '密码错误' });
  const id = req.params.id;
  if (!charIds.has(id)) return res.status(404).json({ error: 'Unknown item' });
  const status = req.body && req.body.status;
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const nextState = { version: state.version + 1, status: { ...state.status } };
  if (status === 'none') delete nextState.status[id];
  else nextState.status[id] = status;
  save(nextState);
  state = nextState;
  res.json({ id, status, version: state.version });
});

app.post('/api/reset', (req, res) => {
  if (!checkPassword(req)) return res.status(401).json({ error: '密码错误' });
  const nextState = { version: state.version + 1, status: {} };
  save(nextState);
  state = nextState;
  res.json({ version: state.version });
});

app.post('/api/refresh', async (req, res) => {
  if (!checkPassword(req)) return res.status(401).json({ error: '密码错误' });
  if (refreshing) return res.json({ status: 'already-running' });
  res.json({ status: 'started' });
  refresh().catch((err) => console.error('❌ 手动刷新失败：', err.message));
});

app.use((error, req, res, next) => {
  if (!req.path.startsWith('/api/')) return next(error);
  if (error.type === 'entity.too.large') return res.status(413).json({ error: '请求内容超过允许的大小' });
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: '请求必须是有效的 JSON' });
  console.error('❌ API 请求处理失败');
  res.status(500).json({ error: '服务器处理请求失败，请稍后重试' });
});

app.listen(PORT, () => {
  console.log(`✅ URA守札社 running at http://localhost:${PORT}`);
  scheduleDailyRefresh();
  taobaoSync.start();
  votingService?.start();
});
