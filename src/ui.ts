/**
 * 终端视觉层：颜色开关、鲸鱼娘头像、启动信息卡。
 *
 * 设计约束（都是踩过的坑）：
 *   1. 不用 emoji。Xshell / PuTTY 这类终端多数不带彩色 emoji 字体，
 *      会显示成豆腐块，比不加还难看。只用块字符与框线字符。
 *   2. 头像只用 `█` 与空格两种字符，一格一字符。万一某个终端把 `█`
 *      当成双宽渲染，整幅图会等比横向拉伸，形状仍然正确；若混用
 *      `▀` `▄` 这类半块，就会出现部分双宽、部分单宽，整幅图错位。
 *   3. 头像与信息卡**上下排列**，不左右并排。原因同 2：一旦宽度估算
 *      与实际渲染不一致，并排就会互相压字。
 *   4. `UI=plain` 或非 TTY（管道、重定向）时全部降级为纯文本，
 *      不输出任何转义序列，方便把日志贴进文档。
 */

const env = process.env;

export const uiEnabled =
  Boolean(process.stdout.isTTY) && env.NO_COLOR == null && env.UI !== 'plain';

const wrap = (open: string, s: string): string => (uiEnabled ? `${open}${s}\x1b[0m` : s);

export const dim = (s: string): string => wrap('\x1b[2m', s);
export const bold = (s: string): string => wrap('\x1b[1m', s);
export const cyan = (s: string): string => wrap('\x1b[36m', s);
export const green = (s: string): string => wrap('\x1b[32m', s);
export const yellow = (s: string): string => wrap('\x1b[33m', s);
export const red = (s: string): string => wrap('\x1b[31m', s);
export const blue = (s: string): string => wrap('\x1b[38;5;39m', s);

/** 256 色前景 */
const fg = (n: number) => (s: string): string => wrap(`\x1b[38;5;${n}m`, s);

/* ------------------------------------------------------------------ *
 * 鲸鱼娘头像：真图渲染
 * ------------------------------------------------------------------ */

import { ART_32, ART_48, type Art } from './art.js';

/**
 * 是否用 24 位色。
 *
 * 血泪教训：终端不认识 `\x1b[38;2;R;G;Bm` 时，会把 R/G/B 当成独立的 SGR
 * 参数顺序解析——数值落在 30-37 就是「设前景色」，于是整幅头像变成
 * 红绿蓝紫的雪花条纹。所以**只有终端明确声明支持时才敢用真彩**，
 * 其余一律 256 色；宁可颜色差一点，也不能花屏。
 *
 * tmux / screen 即使外层终端支持 RGB，没配 `terminal-features ,*:RGB`
 * 也会把 24 位序列截断，同样按 256 处理。
 * 需要强制时设 DSH_COLOR=truecolor 或 DSH_COLOR=256。
 */
const TRUECOLOR = ((): boolean => {
  const force = (env.DSH_COLOR ?? '').toLowerCase();
  if (force === 'truecolor' || force === '24bit') return true;
  if (force === '256' || force === 'ansi256') return false;
  if (env.TMUX || /^(screen|tmux)/.test(env.TERM ?? '')) return false;
  return /truecolor|24bit/i.test(env.COLORTERM ?? '');
})();

/** xterm 256 色表：16-231 为 6×6×6 立方体，232-255 为灰阶 */
const PAL256: Array<[number, number, number]> = (() => {
  const t: Array<[number, number, number]> = [];
  for (let i = 0; i < 16; i++) t.push([0, 0, 0]);
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        const v = (n: number): number => (n === 0 ? 0 : 55 + n * 40);
        t.push([v(r), v(g), v(b)]);
      }
    }
  }
  for (let i = 0; i < 24; i++) t.push([8 + i * 10, 8 + i * 10, 8 + i * 10]);
  return t;
})();

const colorCache = new Map<number, number>();

/**
 * RGB → xterm-256：在色表里找最接近的一格。
 *
 * 早先用「每通道除 51 取整」的公式，皮肤这类低饱和中间色会整体跳高一档，
 * 卡通图缩到 48px 后大面积发白。最近邻慢一点，但一共也就几千种颜色。
 */
function to256(r: number, g: number, b: number): number {
  const key = (r << 16) | (g << 8) | b;
  const hit = colorCache.get(key);
  if (hit !== undefined) return hit;

  let best = 16;
  let bestD = Infinity;
  for (let i = 16; i < 256; i++) {
    const [pr, pg, pb] = PAL256[i];
    const dr = pr - r;
    const dg = pg - g;
    const db = pb - b;
    // 人眼对绿更敏感，红次之；不加权会把肤色压成灰色
    const d = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  colorCache.set(key, best);
  return best;
}

const sgr = (layer: 38 | 48, r: number, g: number, b: number): string =>
  TRUECOLOR ? `\x1b[${layer};2;${r};${g};${b}m` : `\x1b[${layer};5;${to256(r, g, b)}m`;

/**
 * 把像素数据渲染成 `h/2` 行文本，每行 `w` 个「半块字符」。
 *
 * 一个字符格塞两个像素：上半走前景色，下半走背景色，字形固定 `▀`。
 * 全透明的地方留空格，所以图像能融进任意终端背景色。
 */
export function whaleLines(art: Art = ART_48): string[] {
  const { w: ART_W, h: ART_H, pixels: ART_PIXELS } = art;
  const at = (x: number, y: number): [number, number, number, number] => {
    const i = (y * ART_W + x) * 4;
    return [ART_PIXELS[i], ART_PIXELS[i + 1], ART_PIXELS[i + 2], ART_PIXELS[i + 3]];
  };

  const lines: string[] = [];
  for (let y = 0; y + 1 < ART_H; y += 2) {
    let line = '';
    let lastFg = '';
    let lastBg = '';
    /** 空格不显示字形，但会吃背景色——不清掉就在图里留下一串色块 */
    const clearBg = (): void => {
      if (lastBg) {
        line += '\x1b[49m';
        lastBg = '';
      }
    };

    for (let x = 0; x < ART_W; x++) {
      const [tr, tg, tb, ta] = at(x, y);
      const [br, bg, bb, ba] = at(x, y + 1);

      if (!ta && !ba) {
        clearBg();
        line += ' ';
        lastFg = '';
        continue;
      }
      // 上半透明：把下半画成前景色的 ▄，比给 ▀ 铺背景色少发一条序列
      if (!ta) {
        clearBg();
        const f = sgr(38, br, bg, bb);
        if (f !== lastFg) line += f;
        line += '▄';
        lastFg = f;
        continue;
      }
      const f = sgr(38, tr, tg, tb);
      if (f !== lastFg) line += f;
      if (ba) {
        const bgs = sgr(48, br, bg, bb);
        if (bgs !== lastBg) line += bgs;
        lastBg = bgs;
      } else {
        clearBg();
      }
      line += '▀';
      lastFg = f;
    }
    lines.push(line + '\x1b[0m');
  }
  return lines;
}

/* ------------------------------------------------------------------ *
 * 鲸鱼娘头像（ASCII 备用版，DSH_ART=ascii 时使用）
 * ------------------------------------------------------------------ */

const PALETTE: Record<string, number> = {
  o: 17, // 描边：深海蓝
  b: 33, // 主体：品牌蓝
  l: 45, // 高光：亮青蓝
  w: 231, // 眼白
  k: 234, // 瞳孔
  p: 218, // 蝴蝶结 / 腮红：粉
  s: 51, // 水花：青
};

/**
 * 鲸鱼娘：一条探出水面的鲸鱼，纯 ASCII 线条。
 *
 * 为什么不用块字符（`█`）画像素头像：26×15 的分辨率下画不出可靠的五官，
 * 试过的版本不是像史莱姆就是像机器人；而线条画在小尺寸下辨识度反而更高，
 * 且全是单宽 ASCII，不存在 ambiguous-width 导致的错位。
 */
const WHALE_ART: string[] = [
  '      .-~~~-.',
  "    .' o   o '.",
  '   (     ^     )',
  "    '-._____.-'",
  '      ~~~~~~~',
];

/** 局部高亮：眼睛白、嘴粉、水花青；其余走主体蓝 */
const ART_COLOR: Record<string, number> = { o: 231, '^': 218, '~': 51 };
const ART_BASE = 39;

/** 逐字符上色。数量不多（每行十几个），不做连续段合并也看不出差别。 */
function paintRow(row: string): string {
  let out = '';
  for (const ch of row) {
    out += ch === ' ' ? ' ' : fg(ART_COLOR[ch] ?? ART_BASE)(ch);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 显示宽度（中文按 2 列算，否则圆角框会参差）
 * ------------------------------------------------------------------ */

function charWidth(code: number): number {
  if (code < 0x1100) return 1;
  if (
    code <= 0x115f ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) ||
    (code >= 0x1f900 && code <= 0x1f9ff)
  ) {
    return 2;
  }
  return 1;
}

/** 剥离 ANSI 转义序列。不去掉的话，`\x1b[2m` 会被当成 4 个可见字符，边框全歪。 */
const ANSI = /\x1b\[[0-9;]*m/g;

export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s.replace(ANSI, '')) w += charWidth(ch.codePointAt(0) ?? 32);
  return w;
}

/* ------------------------------------------------------------------ *
 * 信息卡
 * ------------------------------------------------------------------ */

type RowKind = 'title' | 'kv' | 'rule' | 'tip';

/** 卡片内宽。46 是有讲究的：头像 48 列 + 2 列缩进 = 50 列，卡片的
 *  `│ + 46 + │ + 2 列缩进` 正好也是 50，两者左对齐、右边缘也齐。 */
const CARD_INNER = 46;

/** ASCII 备用版的宽度（图宽 16 列） */
const ASCII_W = 16;

/** 卡片总显示宽度：2 列缩进 + 边框 + 内文 */
const CARD_W = CARD_INNER + 4;

/** 把宽 w 的内容居中到卡片宽度下 */
const centerPad = (w: number): string => ' '.repeat(Math.max(0, Math.round((CARD_W - w) / 2)));

function cardLine(content: string, kind: RowKind): string {
  const pad = Math.max(0, CARD_INNER - 2 - displayWidth(content));
  const body = ` ${content}${' '.repeat(pad)} `;
  if (kind === 'title') return dim('│') + bold(body) + dim('│');
  if (kind === 'tip') return dim('│') + dim(body) + dim('│');
  return dim('│') + body + dim('│');
}

function kv(label: string, value: string): string {
  // 标签固定占 8 列（4 个汉字），值左对齐
  const gap = Math.max(1, 8 - displayWidth(label));
  return `${dim(label)}${' '.repeat(gap)}${value}`;
}

export interface BannerInfo {
  model: string;
  backends: string[];
  tools: string[];
  stream: boolean;
}

export function banner(info: BannerInfo): void {
  const head = info.backends.length ? info.backends.join(' + ') : '无（请配置搜索后端）';

  // 非交互环境（管道、日志重定向、CI）不打字符画：
  // 一是没有意义，二是 `█` 在部分终端按双宽渲染，写进日志会错位。
  if (!uiEnabled) {
    console.log('');
    console.log('  dsh-mini · 最小形态 agent（架构参考 deepseek-harness）');
    console.log(`  模型 ${info.model} | 搜索源 ${head} | 工具 ${info.tools.join(', ')}`);
    console.log('  /help 查看命令，/exit 退出');
    console.log('');
    return;
  }

  const out: string[] = [''];

  // 按终端高度选头像尺寸：24 行的老默认窗口里，48 像素高的图会把卡片顶出屏幕。
  // 再小也还是图，不退回线条版——那张线条鲸辨识度太低，宁可变小。
  const rows = process.stdout.rows ?? 40;
  const art = rows >= 38 ? ART_48 : ART_32;

  if (env.DSH_ART === 'ascii') {
    for (const row of WHALE_ART) out.push(`${centerPad(ASCII_W)}${paintRow(row)}`);
  } else {
    const pad = centerPad(art.w);
    for (const row of whaleLines(art)) out.push(`${pad}${row}`);
  }
  out.push('');

  out.push(`  ${dim('╭' + '─'.repeat(CARD_INNER) + '╮')}`);
  out.push(`  ${cardLine('dsh-mini  ·  鲸鱼娘', 'title')}`);
  out.push(`  ${cardLine('最小形态 agent · 架构参考 deepseek-harness', 'tip')}`);
  out.push(`  ${dim('├' + '─'.repeat(CARD_INNER) + '┤')}`);
  out.push(`  ${cardLine(kv('模型', info.model), 'kv')}`);
  out.push(`  ${cardLine(kv('搜索源', head), 'kv')}`);
  out.push(`  ${cardLine(kv('工具', info.tools.join(' · ')), 'kv')}`);
  out.push(`  ${cardLine(kv('输出', info.stream ? '流式（逐字）' : '整包'), 'kv')}`);
  out.push(`  ${dim('╰' + '─'.repeat(CARD_INNER) + '╯')}`);
  out.push('');

  if (uiEnabled) {
    out.push(
      `  ${dim('/help')} 命令   ${dim('/tools')} 工具   ${dim('/model')} 换模型   ${dim('/clear')} 清空   ${dim('/exit')} 退出`,
    );
    out.push(`  ${dim('输入问题后回车，例如：')}${cyan('帮我查一下 DeepSeek 最新发布的模型')}`);
  } else {
    out.push('  /help 命令  /tools 工具  /model 换模型  /clear 清空  /exit 退出');
  }

  out.push('');
  console.log(out.join('\n'));
}

/* ------------------------------------------------------------------ *
 * 提示符与状态行
 * ------------------------------------------------------------------ */

/** 用户输入提示符 */
export function promptMark(): string {
  // 用 `›`（U+203A）而不是 `❯`（U+276F）：后者在 Xshell 这类终端里
  // 常因缺少字形显示成方块，`›` 属于常用标点，几乎不会缺。
  return uiEnabled ? `${cyan('›')} ` : '> ';
}

/** 一轮对话结束的分隔状态行 */
export function statusLine(text: string): string {
  return `  ${dim('─')} ${dim(text)}`;
}

/** 工具调用行 */
export function toolCallLine(name: string, preview: string): string {
  return `  ${blue('◆')} ${bold(name)} ${dim(preview)}`;
}

/** 工具返回行 */
export function toolResultLine(name: string, size: number, took: string, head: string): string {
  return `  ${dim('↳')} ${dim(`${name} · ${size} 字符 · ${took}`)} ${dim(head)}`;
}
