const { SHOP_REPLY_PREFIX } = require('./bot-constants');
const ABOUT_REPLY = 'bot作者：Chiko1020060912\nbot所属社团：URA守札社790740680\nURA守札社是2026年6月创建的年轻社团，主推制品为御守，目标是补全所有马娘，\n欢迎大家扩列&加入社团群！';

function createCommandHandler({ getItems, getConfig, now = () => new Date(), renderImage, handleGame, handleVoting } = {}) {
  if (typeof getItems !== 'function' || typeof getConfig !== 'function' || typeof now !== 'function' ||
      (renderImage !== undefined && typeof renderImage !== 'function') ||
      (handleGame !== undefined && typeof handleGame !== 'function') ||
      (handleVoting !== undefined && typeof handleVoting !== 'function')) {
    throw new TypeError('QQ 查询需要提供角色与配置读取函数');
  }

  return async function handleCommand(text, context) {
    if (typeof text !== 'string') return null;
    const command = text.normalize('NFKC').trim();
    if (command === '/关于bot') return { type: 'text', content: ABOUT_REPLY };
    if (!['/御守角色', '/出摊计划', '/淘宝店铺'].includes(command)) {
      if (handleVoting) {
        const result = await handleVoting(command, context);
        if (result !== null && result !== undefined) return result;
      }
      return handleGame ? handleGame(command, context) : null;
    }

    if (command === '/淘宝店铺') {
      return { type: 'text', content: SHOP_REPLY_PREFIX + getConfig().shopUrl };
    }

    // 字体与图片模块仅在图片指令中加载，店铺查询不依赖图片渲染。
    const images = require('./bot-images');
    const options = { now: now() };
    let svg;
    let filename;
    let content;
    if (command === '/御守角色') {
      const items = structuredClone(getItems());
      svg = images.buildCharacterSvg(items, options);
      filename = 'omamori-characters.png';
      content = '下面是御守制作清单哦～';
    } else {
      const events = structuredClone(getConfig().events.filter((event) => event.confirmed !== false));
      svg = images.buildEventSvg(events, options);
      filename = 'event-plans.png';
      content = '下面是我们的出摊计划！';
    }
    const buffer = await (renderImage || images.renderPngAsync)(svg);
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('QQ 查询图片生成失败');
    return { type: 'image', content, buffer, filename };
  };
}

module.exports = { createCommandHandler };
