// 预览 QQ 查询指令，不启动服务器、不改清单或库存、不调用 QQ / 淘宝接口。
const fs = require('node:fs');
const path = require('node:path');
const { createCommandHandler } = require('../bot-commands');
const { loadBotConfig } = require('../bot-config');
const { readBotSettings } = require('../bot-settings');
const { createCharacterTranslationsStore } = require('../character-translations');
const { renderPngAsync } = require('../bot-images');

function createLocalHandler(root = path.resolve(__dirname, '..')) {
  return createCommandHandler({
    getItems() {
      const characters = JSON.parse(fs.readFileSync(path.join(root, 'characters.json'), 'utf8'));
      let state = { status: {} };
      try { state = JSON.parse(fs.readFileSync(path.join(root, 'data/state.json'), 'utf8')); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (!Array.isArray(characters) || !state || typeof state !== 'object' || Array.isArray(state)) {
        throw new Error('角色或进度数据不可用');
      }
      let statuses = state.status;
      if (!statuses && state.done && typeof state.done === 'object' && !Array.isArray(state.done)) {
        statuses = Object.fromEntries(Object.entries(state.done).filter(([, done]) => done).map(([id]) => [id, 'done']));
      }
      if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses) ||
          !Object.values(statuses).every((status) => ['none', 'doing', 'done'].includes(status))) {
        throw new Error('制作进度不可用');
      }
      const translations = createCharacterTranslationsStore(path.join(root, 'data', 'character-translations.json'));
      return characters.map((item) => ({ ...translations.apply(item), status: Object.hasOwn(statuses, item.id) ? statuses[item.id] : 'none' }));
    },
    getConfig: () => readBotSettings(path.join(root, 'data', 'bot-settings.json'), {
      getInitialConfig: () => loadBotConfig(process.env.QQ_BOT_CONFIG || path.join(root, 'config/qq-bot.json')),
    }),
    renderImage: (svg) => renderPngAsync(svg, {
      ...(process.env.QQ_BOT_FONT_PATH ? { fontFiles: [process.env.QQ_BOT_FONT_PATH] } : {}),
    }),
  });
}

async function main() {
  const args = process.argv.slice(2);
  const command = args.shift() || '/御守角色';
  let output;
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--out') throw new Error('用法：npm run qq:preview -- "/御守角色" [--out 图片路径]');
    output = path.resolve(args[1]);
  }
  const result = await createLocalHandler()(command);
  if (!result) throw new Error('可用指令：/御守角色、/出摊计划、/淘宝店铺、/关于bot');
  if (result.type === 'text') {
    console.log(result.content);
    return;
  }
  const file = output || path.resolve(__dirname, '../outputs/qq-bot', path.basename(result.filename || 'preview.png'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, result.buffer);
  if (result.content) console.log(result.content);
  console.log(`已生成：${file}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('预览失败：' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { createLocalHandler };
