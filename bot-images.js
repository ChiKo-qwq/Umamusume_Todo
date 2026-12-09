const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { pinyin } = require('pinyin-pro');
const { Resvg } = require('@resvg/resvg-js');

const WIDTH = 1080;
const MARGIN = 56;
const CONTENT_WIDTH = WIDTH - MARGIN * 2;
const FONT_FAMILY = 'Noto Sans CJK SC, Noto Sans SC, Source Han Sans SC, PingFang SC, Microsoft YaHei, Arial Unicode MS, sans-serif';
const PALETTE = {
  background: '#F5F6F1', dark: '#193D30', text: '#263D32', muted: '#68746C',
  green: '#23734C', greenText: '#205E3D', greenFill: '#E4F1E7', greenBorder: '#C6DEC9',
  yellow: '#E4BC35', yellowText: '#755B0A', yellowFill: '#FFF4C7', yellowBorder: '#EBD88E',
  gray: '#79827D', grayText: '#626D66', grayFill: '#ECEFED', grayBorder: '#D8DED9',
};
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
// 专有名称的读音不依赖分词器猜测，避免多音字影响完整拼音排序。
const NAME_PINYIN = new Map([
  ['摩耶重炮', 'mo ye zhong pao'], ['重炮', 'zhong pao'], ['八重无敌', 'ba chong wu di'],
]);

function escapeXml(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function validNow(value) {
  const now = value === undefined ? new Date() : value;
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new TypeError('生成时间必须是有效日期');
  return now;
}

function shanghaiDay(now) {
  const parts = Object.fromEntries(clock.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function text(x, y, value, { size = 26, fill = PALETTE.text, weight = 400, anchor = 'start', extra = '' } = {}) {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" font-weight="${weight}" text-anchor="${anchor}"${extra ? ' ' + extra : ''}>${escapeXml(value)}</text>`;
}

function rect(x, y, width, height, fill, radius = 0, stroke) {
  return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${radius}" fill="${fill}"${stroke ? ` stroke="${stroke}"` : ''}/>`;
}

// 不截断文字：按保守的字形宽度换行，并据行数增加卡片和画布高度。
function wrapText(value, width, fontSize) {
  const paragraphs = String(value ?? '').replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  const units = (character) => {
    if (/\s/u.test(character)) return 0.36;
    if (/[MW@#%&]/.test(character)) return 1;
    if (/[A-Z]/.test(character)) return 0.8;
    if (/[a-z\d]/.test(character)) return 0.66;
    if (/[\x20-\x7e]/.test(character)) return 0.6;
    return 1;
  };
  for (const paragraph of paragraphs) {
    let line = '';
    let used = 0;
    for (const character of paragraph) {
      const nextWidth = units(character) * fontSize;
      if (line && used + nextWidth > width) {
        lines.push(line.trimEnd());
        line = '';
        used = 0;
      }
      if (!line && /\s/u.test(character)) continue;
      line += character;
      used += nextWidth;
    }
    lines.push(line.trimEnd());
  }
  return lines.length ? lines : [''];
}

function renderLines(lines, x, y, lineHeight, options) {
  return lines.map((line, index) => text(x, y + index * lineHeight, line, options)).join('');
}

function badge(x, y, label, tone, width = 94) {
  const color = tone === 'yellow' ? PALETTE.yellow : tone === 'green' ? PALETTE.green : PALETTE.gray;
  const labelColor = tone === 'yellow' ? PALETTE.yellowText : '#FFFFFF';
  return rect(x, y, width, 32, color, 16) + text(x + width / 2, y + 23, label, { size: 19, weight: 600, fill: labelColor, anchor: 'middle' });
}

function header(title, stats, legend) {
  return [
    rect(0, 0, WIDTH, 12, PALETTE.green),
    text(MARGIN, 66, 'URA守札社', { size: 23, weight: 600, fill: PALETTE.green }),
    text(MARGIN, 139, title, { size: 58, weight: 700, fill: PALETTE.dark }),
    text(MARGIN, 182, stats, { size: 23, fill: PALETTE.text }),
    rect(MARGIN, 209, 14, 14, PALETTE.gray, 7),
    text(MARGIN + 25, 224, legend[0], { size: 21, fill: PALETTE.grayText }),
    rect(MARGIN + 375, 209, 14, 14, PALETTE.green, 7),
    text(MARGIN + 400, 224, legend[1], { size: 21, fill: PALETTE.greenText }),
  ].join('');
}

function documentSvg(title, height, body, now) {
  const footerY = height - 82;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${escapeXml(title)}">` +
    `<title>${escapeXml(title)}</title><g font-family="${FONT_FAMILY}">` +
    rect(0, 0, WIDTH, height, PALETTE.background) + body +
    `<line x1="${MARGIN}" y1="${footerY - 24}" x2="${WIDTH - MARGIN}" y2="${footerY - 24}" stroke="#D8DED7"/>` +
    text(MARGIN, footerY + 7, 'URA守札社 · 以生成时的数据为准', { size: 21, fill: PALETTE.muted }) +
    text(MARGIN, footerY + 40, `更新时间：${clock.format(now)}（北京时间）`, { size: 21, fill: PALETTE.muted }) +
    '</g></svg>';
}

function characterName(item) {
  return String(item.chineseSimplified || item.chineseTraditional || item.japanese || item.english || item.id || '').trim();
}

function pinyinKey(name) {
  const normalized = name.normalize('NFKC').replace(/\(繁\)/g, '').trim();
  return (NAME_PINYIN.get(normalized) || pinyin(normalized, { toneType: 'none', v: true }))
    .normalize('NFKC').toLowerCase().replace(/[^a-z\d]/g, '');
}

function sortCharacters(items) {
  if (!Array.isArray(items)) throw new TypeError('角色清单必须为数组');
  return items.map((item, index) => {
    if (!item || typeof item !== 'object' || !characterName(item)) throw new TypeError('角色名称不能为空');
    const name = characterName(item);
    const key = pinyinKey(name);
    const initial = /^[a-z]/.test(key) ? key[0].toUpperCase() : '#';
    return { item, name, key, initial, index };
  }).sort((first, second) => {
    if (first.initial === '#' && second.initial !== '#') return 1;
    if (second.initial === '#' && first.initial !== '#') return -1;
    return first.key < second.key ? -1 : first.key > second.key ? 1 : first.index - second.index;
  });
}

function buildCharacterSvg(items, { now: suppliedNow } = {}) {
  const now = validNow(suppliedNow);
  const sorted = sortCharacters(items);
  const body = [];
  const gap = 18;
  const cardWidth = (CONTENT_WIDTH - gap) / 2;
  let y = MARGIN;
  if (!items.length) {
    body.push(rect(MARGIN, y, CONTENT_WIDTH, 120, '#FFFFFF', 16), text(WIDTH / 2, y + 70, '暂无角色数据', { size: 30, fill: PALETTE.muted, anchor: 'middle' }));
    y += 144;
  }
  for (let row = 0; row < sorted.length; row += 2) {
    const pair = sorted.slice(row, row + 2).map((character) => ({
      ...character,
      nameLines: wrapText(character.name, cardWidth - 138, 26),
      englishLines: character.item.english ? wrapText(character.item.english, cardWidth - 38, 16) : [],
    }));
    const rowHeight = Math.max(...pair.map((character) => 18 + character.nameLines.length * 34 + character.englishLines.length * 22 + 13), 76);
    pair.forEach((character, column) => {
      const x = MARGIN + column * (cardWidth + gap);
      const status = character.item.status === 'done' ? 'done' : character.item.status === 'doing' ? 'doing' : 'none';
      const tone = status === 'done' ? 'green' : status === 'doing' ? 'yellow' : 'gray';
      const statusLabel = status === 'done' ? '已制作' : status === 'doing' ? '制作中' : '未制作';
      body.push(`<g data-character-id="${escapeXml(character.item.id || '')}" data-status="${status}">`,
        rect(x, y, cardWidth, rowHeight, PALETTE[tone + 'Fill'], 12, PALETTE[tone + 'Border']),
        renderLines(character.nameLines, x + 18, y + 35, 34, { size: 26, fill: PALETTE[tone + 'Text'], weight: 600 }),
        badge(x + cardWidth - 112, y + 15, statusLabel, tone),
        renderLines(character.englishLines, x + 18, y + 18 + character.nameLines.length * 34 + 15, 22, { size: 16, fill: PALETTE[tone + 'Text'] }), '</g>');
    });
    y += rowHeight + 10;
  }
  return documentSvg('URA守札社 · 御守角色清单', y + 130, body.join(''), now);
}

function validCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function formatDate(value) {
  const [year, month, day] = value.split('-').map(Number);
  return `${year}年${month}月${day}日`;
}

function buildEventSvg(events, { now: suppliedNow } = {}) {
  const now = validNow(suppliedNow);
  if (!Array.isArray(events)) throw new TypeError('出摊计划必须为数组');
  const today = shanghaiDay(now);
  const priority = { ongoing: 0, upcoming: 1, past: 2 };
  const confirmed = events.filter((event) => event && event.confirmed !== false).map((event, index) => {
    if (typeof event.name !== 'string' || !event.name.trim() || !validCalendarDate(event.startDate) ||
        (event.endDate && (!validCalendarDate(event.endDate) || event.endDate < event.startDate))) {
      throw new TypeError('出摊计划的名称或日期无效');
    }
    const end = event.endDate || event.startDate;
    return { ...event, index, status: end < today ? 'past' : event.startDate > today ? 'upcoming' : 'ongoing' };
  }).sort((first, second) => {
    const groupOrder = priority[first.status] - priority[second.status];
    if (groupOrder) return groupOrder;
    const firstDate = first.status === 'past' ? first.endDate || first.startDate : first.startDate;
    const secondDate = second.status === 'past' ? second.endDate || second.startDate : second.startDate;
    const dateOrder = firstDate < secondDate ? -1 : firstDate > secondDate ? 1 : 0;
    return (first.status === 'upcoming' ? dateOrder : -dateOrder) || first.index - second.index;
  });
  const count = (status) => confirmed.filter((event) => event.status === status).length;
  const body = [header('出摊计划', `共 ${confirmed.length} 场  ·  已结束 ${count('past')}  ·  进行中 ${count('ongoing')}  ·  未开始 ${count('upcoming')}`, ['灰色：已结束', '绿色：未开始 / 进行中'])];
  let y = 278;
  if (!confirmed.length) {
    body.push(rect(MARGIN, y, CONTENT_WIDTH, 168, '#FFFFFF', 16),
      text(WIDTH / 2, y + 73, '暂无已确定的出摊计划', { size: 32, fill: PALETTE.text, anchor: 'middle' }),
      text(WIDTH / 2, y + 119, '确定参加后，将在这里更新日期与摊位号。', { size: 24, fill: PALETTE.muted, anchor: 'middle' }));
    y += 188;
  }
  confirmed.forEach((event, index) => {
    const green = event.status !== 'past';
    const color = green ? PALETTE.greenText : PALETTE.grayText;
    const nameLines = wrapText(event.name.trim(), CONTENT_WIDTH - 208, 34);
    const period = formatDate(event.startDate) + (event.endDate && event.endDate !== event.startDate ? ' 至 ' + formatDate(event.endDate) : '');
    const dateLines = wrapText('日期：' + period, CONTENT_WIDTH - 60, 26);
    const boothLines = wrapText('摊位号：' + (typeof event.booth === 'string' && event.booth.trim() ? event.booth.trim() : '待公布'), CONTENT_WIDTH - 60, 26);
    const nameY = y + 50;
    const dateY = nameY + (nameLines.length - 1) * 46 + 48;
    const boothY = dateY + dateLines.length * 36 + 10;
    const height = boothY - y + boothLines.length * 36 + 10;
    body.push(`<g data-event-index="${index}" data-status="${event.status}" data-start-date="${event.startDate}">`,
      rect(MARGIN, y, CONTENT_WIDTH, height, green ? PALETTE.greenFill : PALETTE.grayFill, 16, green ? PALETTE.greenBorder : PALETTE.grayBorder),
      rect(MARGIN, y + 20, 6, height - 40, green ? PALETTE.green : PALETTE.gray, 3),
      renderLines(nameLines, MARGIN + 28, nameY, 46, { size: 34, fill: color, weight: 600 }),
      badge(WIDTH - MARGIN - 140, y + 24, event.status === 'past' ? '已结束' : event.status === 'ongoing' ? '进行中' : '未开始', green ? 'green' : 'gray', 112),
      renderLines(dateLines, MARGIN + 28, dateY, 36, { size: 26, fill: color }),
      renderLines(boothLines, MARGIN + 28, boothY, 36, { size: 26, fill: color }), '</g>');
    y += height + 22;
  });
  return documentSvg('URA守札社 · 出摊计划', y + 130, body.join(''), now);
}

const FONT_CANDIDATES = [
  '/usr/share/fonts/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/Library/Fonts/Arial Unicode.ttf',
  'C:\\Windows\\Fonts\\msyh.ttc',
  'C:\\Windows\\Fonts\\simhei.ttf',
];

function findFontFiles() {
  const candidates = FONT_CANDIDATES.filter((file) => fs.existsSync(file));
  if (candidates.length) return candidates;
  // Linux 发行版的字体子目录名不同，只扫描字体目录，避免遍历整个文件系统。
  function scan(directory, depth = 0) {
    if (depth > 4) return [];
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return []; }
    return entries.flatMap((entry) => {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) return scan(file, depth + 1);
      return /(?:noto.*(?:cjk|sanssc)|sourcehansans|wqy|droidsansfallback|pingfang|msyh|simhei|arial unicode).*\.(?:ttf|ttc|otf)$/i.test(entry.name) ? [file] : [];
    });
  }
  return scan('/usr/share/fonts');
}

function renderPng(svg, { fontFiles } = {}) {
  if (typeof svg !== 'string' || !svg.startsWith('<svg')) throw new TypeError('长图内容必须是 SVG 字符串');
  const fonts = fontFiles === undefined ? findFontFiles() : fontFiles;
  if (!Array.isArray(fonts) || !fonts.length || fonts.some((file) => typeof file !== 'string' || !fs.existsSync(file))) {
    throw new Error('无法生成中文长图：请安装 Noto Sans CJK 中文字体，或配置可用的中文字体文件');
  }
  const renderer = new Resvg(svg, {
    font: { fontFiles: fonts, loadSystemFonts: false, defaultFontFamily: 'Noto Sans CJK SC' },
    languages: ['zh-CN', 'en'],
  });
  // 官方 renderer 发现外部资源时一律拒绝，不允许 SVG 访问远程图片或本地文件。
  if (renderer.imagesToResolve().length) throw new Error('长图不能引用外部图片');
  return Buffer.from(renderer.render().asPng());
}

// 渲染及 PNG 编码都在 worker 中完成，长图生成不会阻塞网站的请求处理。
function renderPngAsync(svg, options = {}) {
  return new Promise((resolve, reject) => {
    let worker;
    let timer;
    let settled = false;
    const finish = (error, png) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (worker) {
        worker.removeListener('message', onMessage);
        worker.removeListener('exit', onExit);
        // 保留 error listener 至线程退出；terminate 期间的晚到错误也不会未处理。
        worker.terminate().catch(() => {});
      }
      if (error) reject(error);
      else resolve(png);
    };
    const onMessage = (message) => {
      if (message?.type === 'png' && message.bytes instanceof Uint8Array && message.bytes.byteLength) {
        const bytes = message.bytes;
        // 子线程已转移该独占 ArrayBuffer；此处创建视图，不再复制 PNG 数据。
        finish(null, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      } else if (message?.type === 'error' && typeof message.message === 'string') {
        const error = new Error(message.message);
        if (['TypeError', 'RangeError'].includes(message.name)) error.name = message.name;
        finish(error);
      } else {
        finish(new Error('长图渲染线程返回了无效结果'));
      }
    };
    const onError = () => finish(new Error('长图渲染线程运行失败'));
    const onExit = (code) => finish(new Error(`长图渲染线程提前退出（${code}）`));
    try {
      worker = new Worker(path.join(__dirname, 'bot-image-worker.js'), { workerData: { svg, options } });
      worker.once('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
      timer = setTimeout(() => finish(new Error('长图渲染超时，请稍后重试')), 60000);
    } catch {
      finish(new Error('无法启动长图渲染线程'));
    }
  });
}

module.exports = { buildCharacterSvg, buildEventSvg, renderPng, renderPngAsync };
