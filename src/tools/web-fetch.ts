import { parse, type HTMLElement } from 'node-html-parser';
import { config } from '../config.js';
import { netFetch } from '../net.js';
import type { Tool } from './registry.js';

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** 简单的 SSRF 防护：拒绝内网 / 回环 / 链路本地地址 */
const PRIVATE_HOST =
  /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/i;

const REMOVE_SELECTORS = [
  'script',
  'style',
  'noscript',
  'svg',
  'iframe',
  'nav',
  'header',
  'footer',
  'aside',
  'form',
  'button',
  'select',
  'input',
];

const CONTENT_SELECTORS = [
  'article',
  'main',
  '[role="main"]',
  '.post',
  '.post-content',
  '.article',
  '.article-body',
  '.entry-content',
  '.content',
  '#content',
  'div',
];

const BLOCK_SELECTOR = 'h1,h2,h3,h4,p,li,blockquote,pre';

/* ------------------------------------------------------------------ *
 * HTML → 正文纯文本
 *
 * 刻意不引入 readability/jsdom（依赖重、在 2C2G 机器上开销明显），
 * 改为「候选节点打分 + 链接密度惩罚」的轻量方案：
 * 在 article/main/div 里找文本量最大、且超链接占比最低的那个容器。
 * ------------------------------------------------------------------ */

export function htmlToText(html: string): { title: string; text: string } {
  const root = parse(html);
  const title = (root.querySelector('title')?.text ?? '').replace(/\s+/g, ' ').trim();

  for (const sel of REMOVE_SELECTORS) {
    for (const node of root.querySelectorAll(sel)) node.remove();
  }

  const candidates: HTMLElement[] = [root, ...root.querySelectorAll(CONTENT_SELECTORS.join(','))];

  let best: HTMLElement = root;
  let bestScore = -1;

  for (const node of candidates) {
    const raw = (node.text ?? '').replace(/\s+/g, ' ').trim();
    if (raw.length < 120) continue;

    let linkChars = 0;
    for (const a of node.querySelectorAll('a')) linkChars += (a.text ?? '').length;

    const density = Math.min(linkChars / Math.max(raw.length, 1), 0.95);
    const score = raw.length * (1 - density);

    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  }

  let blocks = best.querySelectorAll(BLOCK_SELECTOR);
  if (blocks.length === 0) blocks = root.querySelectorAll(BLOCK_SELECTOR);

  const lines: string[] = [];
  let seen = '';

  for (const block of blocks) {
    const text = (block.text ?? '').replace(/[\t\u00a0]+/g, ' ').replace(/ {2,}/g, ' ').trim();
    if (text.length < 2) continue;
    if (text === seen) continue;

    const tag = block.rawTagName?.toLowerCase() ?? 'p';
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
      lines.push('', `## ${text}`, '');
    } else if (tag === 'li') {
      lines.push(`- ${text}`);
    } else {
      lines.push(text, '');
    }
    seen = text;
  }

  let text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  // 兜底：结构化提取几乎没拿到内容时，才退回整页纯文本
  if (text.length < 50) {
    text = (best.text ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }

  return { title, text };
}

/* ------------------------------------------------------------------ *
 * DeepSeek 官方 Fetch 兜底
 * ------------------------------------------------------------------ */

async function deepseekFetch(url: string): Promise<{ title: string; text: string }> {
  const res = await netFetch(`${config.baseURL}/v1/tools/fetch`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url }),
    // 8 秒而不是 30 秒：这是交互式链路里的兜底，不是离线批处理。
    // 服务端抓取通常 2-4 秒返回；等 30 秒会让一次演示或一轮对话明显卡顿，
    // 收益也不大——真抓不到的站点等多久都抓不到。
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) throw new Error(`DeepSeek Fetch HTTP ${res.status}`);
  const data = (await res.json()) as { title?: string; content?: string };
  return { title: String(data.title ?? ''), text: String(data.content ?? '') };
}

/* ------------------------------------------------------------------ *
 * 工具定义
 * ------------------------------------------------------------------ */

export const webFetch: Tool = {
  name: 'web_fetch',
  description:
    '抓取指定 URL 并返回可读正文。优先本地抓取并提取正文（去导航/广告/脚本），' +
    '本地失败或正文过少时自动回退到 DeepSeek 官方 Fetch API。',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: '要抓取的网页地址，需带 http/https 协议头' },
      maxChars: {
        type: 'integer',
        description: '返回正文的最大字符数，默认使用 FETCH_MAX_CHARS 配置值',
        minimum: 500,
        maximum: 50000,
      },
    },
    required: ['url'],
  },

  async run(args, ctx) {
    const input = String(args.url ?? '').trim();
    if (!input) throw new Error('url 不能为空');

    let target: URL;
    try {
      target = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    } catch {
      throw new Error(`URL 格式不合法: ${input}`);
    }

    if (!/^https?:$/.test(target.protocol)) throw new Error('仅支持 http / https 协议');
    if (PRIVATE_HOST.test(target.hostname)) throw new Error('拒绝访问内网地址（SSRF 防护）');

    const requested = Number(args.maxChars);
    const maxChars = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), 50000)
      : ctx.fetchMaxChars;

    let localError = '';
    let binaryBlocked = false;

    try {
      const res = await netFetch(target, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      const buffer = await res.arrayBuffer();
      // 限制 2MB，避免大文件把内存撑爆
      const bytes = Buffer.from(buffer).subarray(0, 2 * 1024 * 1024);
      // 图片 / PDF / 压缩包等二进制内容没有可提取的正文，直接拒绝，
      // 避免把乱码塞进模型上下文（Runner 的图片题附件就是这种情况）
      const binaryType = /^(image|audio|video)\/|application\/(pdf|zip|octet-stream|wasm)/.test(contentType);
      const magic =
        (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) || // PNG
        (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) || // JPEG
        (bytes.subarray(0, 4).toString('latin1') === '%PDF');
      if (binaryType || magic) {
        binaryBlocked = true;
        throw new Error(`非文本内容，无法抓取正文（${contentType || 'binary'}）`);
      }
      const raw = bytes.toString('utf8');

      let title = '';
      let text = '';

      if (contentType.includes('html') || raw.trimStart().startsWith('<')) {
        const extracted = htmlToText(raw);
        title = extracted.title;
        text = extracted.text;
      } else {
        text = raw;
      }

      if (text.replace(/\s+/g, '').length >= 200) {
        return formatResult(target.toString(), title, text, maxChars, '本地抓取');
      }

      localError = `正文过少（${text.length} 字符），可能是动态渲染或反爬页面`;
    } catch (err) {
      localError = err instanceof Error ? err.message : String(err);
    }

    if (!binaryBlocked && config.apiKey) {
      try {
        const fallback = await deepseekFetch(target.toString());
        if (fallback.text.trim()) {
          return formatResult(
            target.toString(),
            fallback.title,
            fallback.text,
            maxChars,
            'DeepSeek Fetch API（本地失败兜底）',
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`本地抓取失败（${localError}）；DeepSeek Fetch 兜底失败（${msg}）`);
      }
    }

    throw new Error(`抓取失败：${localError}`);
  },
};

function formatResult(
  url: string,
  title: string,
  text: string,
  maxChars: number,
  via: string,
): string {
  const body = text.length > maxChars
    ? `${text.slice(0, maxChars)}\n\n...[已截断，原文共 ${text.length} 字符]`
    : text;

  return [
    `URL: ${url}`,
    `标题: ${title || '(无)'}`,
    `来源: ${via}`,
    `正文长度: ${text.length} 字符`,
    '---',
    body,
  ].join('\n');
}
