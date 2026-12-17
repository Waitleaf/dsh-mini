import { config } from '../config.js';
import { netFetch } from '../net.js';

/* ------------------------------------------------------------------ *
 * 类型
 * ------------------------------------------------------------------ */

/** 归一化后的单条搜索结果，所有后端都必须转成这个形状 */
export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  /** 来源后端名，用于展示与加权 */
  source: string;
  /** 在该后端结果中的名次，从 1 开始 */
  rank: number;
  /** 后端自带的原始分数（如有） */
  nativeScore?: number;
}

/** 融合后的结果，额外记录互补信息 */
export interface FusedHit extends SearchHit {
  fusedScore: number;
  /** 命中该条结果的多个后端 */
  sources: string[];
}

export interface SearchBackend {
  name: string;
  /** 是否具备调用条件（例如 Key 是否配置） */
  available(): boolean;
  search(query: string, count: number): Promise<SearchHit[]>;
}

/* ------------------------------------------------------------------ *
 * URL 归一化：融合去重的基础
 * ------------------------------------------------------------------ */

const TRACKING_PARAMS = /^(utm_|ref$|ref_|spm$|from$|share_|fbclid$|gclid$|wt\.)/i;

/**
 * 只影响展示、不影响内容的查询参数。
 * 典型的如微软文档的 `?azure-portal=true&pivots=azure-openai`：
 * 同一个页面带不带这些参数，正文完全一样，不去掉就会被当成两条结果。
 */
const DISPLAY_PARAMS = /^(azure-portal|pivots|view|tabs|hl|sl|lang|locale|source|from_source)$/i;

/**
 * 常见的「语言/地区」路径段。
 *
 * 语义检索后端很喜欢返回同一篇文章的各个语言版本：
 *   openai.com/es-ES/index/gpt-5-1-for-developers/
 *   openai.com/pt-BR/index/gpt-5-1-for-developers/
 *   openai.com/ko-KR/index/gpt-5-1-for-developers/
 * 三条 URL 不同、正文是同一篇的翻译。不识别它们，一次搜索的前 3 名会被
 * 同一篇文档的三个语种占满，既浪费上下文，也让「多源命中」永远统计不出来。
 *
 * 只在**路径第一段**上匹配，降低误伤（例如 /it/xxx 这种真实目录）。
 */
const LOCALE_SEGMENTS = new Set([
  'en', 'zh', 'tw', 'tc', 'sc', 'cn', 'ja', 'jp', 'ko', 'kr',
  'es', 'pt', 'fr', 'de', 'ru', 'it', 'nl', 'tr', 'ar', 'vi',
  'th', 'id', 'in', 'ms', 'pl', 'uk', 'cs', 'sk', 'hu', 'ro',
  'bg', 'el', 'he', 'hi', 'fa', 'sv', 'da', 'fi', 'no', 'ca',
]);

/** 形如 es-ES / pt-BR / id-id / zh_Hans 的地区码 */
const LOCALE_TAGGED = /^[a-z]{2}([-_][a-z]{2,4})?$/i;

export function normalizeUrl(raw: string): string {
  const value = (raw ?? '').trim();
  if (!value) return '';
  try {
    const u = new URL(value);
    u.hash = '';
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key) || DISPLAY_PARAMS.test(key)) u.searchParams.delete(key);
    }
    // 排序 query，保证 ?a=1&b=2 与 ?b=2&a=1 视为同一个 URL
    u.searchParams.sort();
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${u.protocol}//${u.hostname.toLowerCase()}${path}${u.search}`;
  } catch {
    return value.toLowerCase();
  }
}

/**
 * 去重用的 URL 键。
 *
 * 在 normalizeUrl 基础上再抹平两种纯展示差异：
 *   1. http / https 混用——同一篇文章在不同源里协议可能不同
 *   2. `www.` 前缀——Bing 常给 `www.deepseek.com`，其他源给 `deepseek.com`
 *
 * 不抹平的话，同一个页面会被判成两条结果，跨源重叠被人为抹掉，
 * 融合就永远不会生效。返回值只用于比较相等，不用于展示。
 */
export function urlKey(raw: string): string {
  return normalizeUrl(raw).replace(/^https?:\/\//, '').replace(/^www\./, '');
}

function isLocaleSegment(seg: string): boolean {
  const s = seg.toLowerCase();
  if (LOCALE_SEGMENTS.has(s)) return true;
  // 带地区的形如 es-ES / pt-br / zh_Hans 几乎不可能是业务目录
  return s.includes('-') || s.includes('_') ? LOCALE_TAGGED.test(s) : false;
}

/**
 * 融合去重用的最终键：在 urlKey 之上再折叠「同一文档的多语言版本」。
 *
 * 语言段未必在第一段。常见的三种布局都要覆盖：
 *   openai.com/es-ES/index/gpt-5-1/          第一段
 *   alibabacloud.com/help/zh/model-studio/x  第二段（/help/ 之后）
 *   learn.microsoft.com/id-id/azure/x        第一段
 * 只看第一段的话，阿里云文档的 zh / tc / es 三个版本会同时占据融合结果
 * 的第 1、4、7 名——正是折叠机制要消除的情况。
 *
 * 因此改为：删掉路径里所有「看起来是语言码」的段，删完为空则保留原样
 * （`/zh/` 这种语言首页不会被折叠成根路径，避免不同站点首页混成一坨）。
 *
 * 仍只用于比较相等，不用于展示——展示仍用各后端返回的原始 URL。
 */
export function canonicalKey(raw: string): string {
  const key = urlKey(raw);
  if (!key) return '';
  const slash = key.indexOf('/');
  if (slash < 0) return key;

  const host = key.slice(0, slash);
  const segs = key.slice(slash + 1).split('/');
  const kept = segs.filter((seg) => !(seg && isLocaleSegment(seg)));

  if (kept.length === 0 || kept.length === segs.length) return key;
  return `${host}/${kept.join('/')}`;
}

/* ------------------------------------------------------------------ *
 * 后端 1：DeepSeek 官方 Search API
 * ------------------------------------------------------------------ */

const deepseekSearch: SearchBackend = {
  name: 'deepseek',
  available: () => config.enableDeepSeekSearch && Boolean(config.apiKey),
  async search(query, count) {
    const res = await netFetch(`${config.baseURL}/v1/tools/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, count, need_content: false }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`DeepSeek Search HTTP ${res.status}`);
    }
    const data = (await res.json()) as { results?: any[] };
    return (data.results ?? []).map((r, i) => ({
      title: String(r.title ?? ''),
      // 官方接口返回的 url 常带 #1 这类片段尾缀，去掉后再参与去重与展示
      url: String(r.url ?? '').replace(/#.*$/, ''),
      // summary 是长摘要（600-800 字），更适合喂给模型；snippet 更适合展示
      snippet: String(r.summary || r.snippet || '').slice(0, 800),
      source: 'deepseek',
      rank: i + 1,
      nativeScore: typeof r.rerank_score === 'number' ? r.rerank_score : undefined,
    }));
  },
};

/* ------------------------------------------------------------------ *
 * 后端 2：Tavily
 * ------------------------------------------------------------------ */

const tavilySearch: SearchBackend = {
  name: 'tavily',
  available: () => Boolean(config.tavilyKey),
  async search(query, count) {
    const body = {
      query,
      max_results: count,
      search_depth: 'basic',
      include_answer: false,
    };
    const call = (extra: Record<string, unknown>) =>
      netFetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.tavilyKey}`,
        },
        body: JSON.stringify({ ...body, ...extra }),
        signal: AbortSignal.timeout(20000),
      });

    // 新旧两种鉴权方式都试一遍，避免不同时期的 Key 不认
    let res = await call({});
    if (res.status === 401 || res.status === 403) {
      res = await call({ api_key: config.tavilyKey });
    }
    if (!res.ok) {
      throw new Error(`Tavily HTTP ${res.status}`);
    }
    const data = (await res.json()) as { results?: any[] };
    return (data.results ?? []).map((r, i) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? '').slice(0, 500),
      source: 'tavily',
      rank: i + 1,
      nativeScore: typeof r.score === 'number' ? r.score : undefined,
    }));
  },
};

/* ------------------------------------------------------------------ *
 * 后端 3：Serper（Google 结果）
 * ------------------------------------------------------------------ */

const serperSearch: SearchBackend = {
  name: 'serper',
  available: () => Boolean(config.serperKey),
  async search(query, count) {
    const res = await netFetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: {
        'X-API-KEY': config.serperKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ q: query, num: count, hl: 'zh-cn' }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`Serper HTTP ${res.status}`);
    }
    const data = (await res.json()) as { organic?: any[] };
    return (data.organic ?? []).map((r, i) => ({
      title: String(r.title ?? ''),
      url: String(r.link ?? ''),
      snippet: String(r.snippet ?? '').slice(0, 500),
      source: 'serper',
      rank: i + 1,
    }));
  },
};

/* ------------------------------------------------------------------ *
 * 后端 4：Bing 网页结果（免 Key）
 *
 * 存在的意义：让「多后端融合」在没有第三方 Key 的机器上也是真的在融合，
 * 而不是单源退化。
 *
 * 为什么不走 format=rss：实测 RSS 接口会退化成「导航式结果」
 * （搜 "Node.js 22 release notes" 只返回 nodejs.org 首页、菜鸟教程这类泛结果），
 * 而网页结果能正确命中具体文档页，与 DeepSeek 的语料重叠度也更高。
 *
 * 注意：Bing 的服务条款限制自动化抓取，本项目仅在课程作业范围内使用；
 * 生产环境应换成官方付费 API 或 Tavily / Serper。
 * ------------------------------------------------------------------ */

function decodeEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;|&ensp;|&emsp;/g, ' ')
    .replace(/&middot;/g, '·')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&lsquo;/g, '‘')
    .replace(/&rsquo;/g, '’')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeBase64Url(input: string): string | null {
  try {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    // 任意 URL 都可能含非 ASCII 字符，按 UTF-8 解码而不是逐字符拼接
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * 解开 Bing 的跳转包装链接。
 *
 * Bing 网页结果里大量 href 是这种形式：
 *   https://www.bing.com/ck/a?!&&p=<hash>&u=a1<base64url>&ntb=1
 * 真实目标地址藏在 u 参数里，a1 前缀之后是 base64url 编码。
 *
 * 为什么必须解：同一目标页在 DeepSeek 源里是真实 URL、在 Bing 源里是 bing.com 链接，
 * 归一化后永远对不上 —— 跨源去重与融合会整体失效，web_fetch 也只会抓到跳转页。
 */
export function unwrapBingUrl(raw: string): string {
  // href 处于 HTML 属性中，& 被转义成 &amp;，先还原否则参数分割出错
  const url = raw.replace(/&amp;/g, '&').trim();
  if (!/^https?:\/\/(www\.)?bing\.com\/ck\/a\b/i.test(url)) return url;

  const u = url.match(/[?&]u=([^&#]+)/)?.[1];
  if (!u) return url;

  if (u.startsWith('a1')) {
    const decoded = decodeBase64Url(u.slice(2));
    if (decoded && /^https?:\/\//i.test(decoded)) return decoded;
  }

  // 少数情况下 u 是百分号编码的明文地址
  try {
    const decoded = decodeURIComponent(u);
    if (/^https?:\/\//i.test(decoded)) return decoded;
  } catch {
    /* 编码异常则放弃，回退原链接 */
  }

  return url;
}

/**
 * 极轻的相关性护栏。
 *
 * 为什么需要：Bing 网页结果的地区相关性很差。实测同一个查询
 * 'DeepSeek V4.1 上下文长度是多少'，在 A 机器上返回一整屏 DeepSeek 官网，
 * 在 B 机器上返回一整屏「查找 ChatGPT 历史发票」「下载 ChatGPT macOS 应用」——
 * 完全跑题，但形式上是"正常结果"，会被原样融进最终列表，污染排序。
 *
 * 判据故意做得很松：标题或摘要里出现任意一个查询关键词就保留。
 * 宁可漏杀几个边缘结果，也不要误杀真正相关的页面。
 */
export function relevantTo(query: string, text: string): boolean {
  const hay = text.toLowerCase();

  // 英文与数字：长度 >= 3 的片段才算关键词（v4.1、deepseek、2026）
  const latin = query.toLowerCase().match(/[a-z0-9][a-z0-9.+-]{2,}/g) ?? [];
  if (latin.some((w) => hay.includes(w))) return true;

  // 中文没有空格，退化成 2-gram：命中任意一个连续两字即算相关
  const cjk = query.replace(/[^\u3400-\u9fff]/g, '');
  for (let i = 0; i + 2 <= cjk.length; i += 1) {
    if (hay.includes(cjk.slice(i, i + 2))) return true;
  }

  // 查询本身没有可用关键词（例如纯符号），不做判断
  return latin.length === 0 && cjk.length < 2;
}

export function parseBingHtml(html: string): { title: string; url: string; snippet: string }[] {
  const out: { title: string; url: string; snippet: string }[] = [];

  for (const block of html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/g)) {
    const chunk = block[0];

    const heading = chunk.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
    const anchor = heading?.[1]?.match(/href="(https?:\/\/[^"]+)"/);
    if (!anchor) continue;

    const title = decodeEntities((heading?.[1] ?? '').replace(/<[^>]+>/g, ''));
    // caption 是摘要容器，text 节点零散，统一去标签后再清洗
    const caption = chunk.match(/<p class="b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/)
      ?? chunk.match(/<div class="b_caption"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/);
    const snippet = decodeEntities((caption?.[1] ?? '').replace(/<[^>]+>/g, ''));

    out.push({ title, url: unwrapBingUrl(anchor[1]), snippet: snippet.slice(0, 500) });
  }

  return out;
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;

/**
 * 根据查询语言选择 Bing 的索引与市场。
 *
 * 之前固定 `setlang=zh-CN` + `Accept-Language: zh-CN`，中文查询没问题，
 * 但英文查询会被强行导向中文区结果：搜「OpenAI GPT-5.1 release」拿到的是
 * 「ChatGPT 国内入口」「官网网址指南」这类 SEO 站，而不是 openai.com 本身，
 * 既污染融合结果，也让演示结论完全失真。
 *
 * 实测 `mkt=en-US` 会被服务端按出口 IP 覆盖，只有 `ensearch=1`（强制英文索引）
 * 真正生效，所以英文查询必须带上它。
 */
function bingLocale(query: string): { params: string; lang: string } {
  return CJK.test(query)
    ? { params: 'mkt=zh-CN&setlang=zh-CN', lang: 'zh-CN,zh;q=0.9,en;q=0.8' }
    : { params: 'mkt=en-US&setlang=en-US&ensearch=1', lang: 'en-US,en;q=0.9' };
}

const bingSearch: SearchBackend = {
  name: 'bing',
  available: () => config.enableBingSearch,
  async search(query, count) {
    const locale = bingLocale(query);
    const url =
      `https://www.bing.com/search?q=${encodeURIComponent(query)}` +
      `&count=${Math.min(count * 2, 30)}&${locale.params}`;

    const res = await netFetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': locale.lang,
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Bing HTTP ${res.status}`);

    const html = await res.text();
    const parsed = parseBingHtml(html);
    // 命中反爬 / 验证页时解析结果为空，明确报错而不是静默返回空数组
    if (parsed.length === 0) throw new Error('Bing 结果解析为空（可能被反爬拦截）');

    // 丢弃与查询完全无关的结果（见 relevantTo 的注释）
    const kept = parsed.filter((r) => relevantTo(query, `${r.title} ${r.snippet}`));

    return kept.slice(0, count).map((r, i) => ({ ...r, source: 'bing', rank: i + 1 }));
  },
};

export const allBackends: SearchBackend[] = [
  deepseekSearch,
  bingSearch,
  tavilySearch,
  serperSearch,
];

/* ------------------------------------------------------------------ *
 * 融合：Reciprocal Rank Fusion (RRF)
 *
 * 各后端的原始分数不可比（DeepSeek 给 0~3 的 rerank_score，
 * Tavily 给 0~1 的 similarity，Serper 压根没有分数）。
 * 因此只使用「名次」做融合：
 *
 *     score(d) = Σ  1 / (K + rank_i(d))       K = 60
 *
 * 一个文档被越多后端排得越靠前，得分越高。这是 IR 领域的标准做法，
 * 比手工加权更稳，也更容易在答辩时讲清楚。
 * ------------------------------------------------------------------ */

const RRF_K = 60;

/** 判断文本是否含中文，用于在多语言镜像里挑一个更可读的版本作代表 */
function hasCJK(s: string): boolean {
  return /[\u3400-\u9fff]/.test(s);
}

const ZH_SIMP = new Set(['zh', 'zh-cn', 'zh-hans', 'cn', 'sc', 'chs']);
const ZH_TRAD = new Set(['zh-tw', 'zh-hant', 'tw', 'tc', 'hk', 'cht']);

/**
 * 多语言镜像的「代表版本」优先级：数字越小越优先。
 *   0 = 没有语言段（站点默认版本，通常是原文）
 *   1 = 简体中文
 *   2 = 繁体中文
 *   3 = 其他语言（西语 / 印尼语 / 俄语……）
 *
 * 合并同一文档的多个语种版本时保留权重最低的那条，否则中文用户
 * 搜索时会看到一条西语页面占据融合结果第一名的位置，标题完全读不懂。
 */
export function localeWeight(raw: string): number {
  try {
    const segs = new URL(raw).pathname
      .split('/')
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    // 语言段可能不在第一段（阿里云是 /help/<lang>/），所以找第一个出现的
    const idx = segs.findIndex((seg) => isLocaleSegment(seg));
    if (idx < 0 || !segs[idx]) return 0;
    const seg = segs[idx];
    if (ZH_SIMP.has(seg)) return 1;
    if (ZH_TRAD.has(seg)) return 2;
    return 3;
  } catch {
    return 0;
  }
}

export function fuse(lists: SearchHit[][], limit: number): FusedHit[] {
  const acc = new Map<string, { hit: SearchHit; score: number; sources: Set<string> }>();

  for (const list of lists) {
    // 第一遍：同源内部先按文档归并。
    //
    // RRF 的语义是「每个后端对一个文档投一票」。若某个源对同一篇文章返回了
    // 多个语言版本或带不同追踪参数的链接，它们归一化后撞到同一个 key，
    // 重复计分会把一条原本 rank 5 的结果顶到第 1 位。
    //
    // 归并时保留「最好读」的那一条（默认版本 > 中文 > 其他语言），
    // 而不是单纯留下最先出现的——否则中文版会被排在前面的西语镜像挤掉。
    const perList = new Map<string, SearchHit>();
    for (const hit of list) {
      const key = canonicalKey(hit.url) || hit.title.trim().toLowerCase();
      if (!key) continue;
      const prev = perList.get(key);
      if (!prev) {
        perList.set(key, hit);
        continue;
      }
      const wNew = localeWeight(hit.url);
      const wPrev = localeWeight(prev.url);
      const better =
        wNew < wPrev || (wNew === wPrev && (hit.rank || 99) < (prev.rank || 99));
      if (better) perList.set(key, hit);
    }

    // 第二遍：跨源累加，一个文档被几个后端召回就累加几票
    for (const [key, hit] of perList) {
      const rank = hit.rank > 0 ? hit.rank : 1;
      const contribution = 1 / (RRF_K + rank);
      const found = acc.get(key);

      if (found) {
        found.score += contribution;
        found.sources.add(hit.source);
        // 摘要取更长的那份，信息量更大
        if ((hit.snippet?.length ?? 0) > (found.hit.snippet?.length ?? 0)) {
          found.hit.snippet = hit.snippet;
        }
        // 跨源之间同样保留更好读的语种版本
        const wFound = localeWeight(found.hit.url);
        const wNew = localeWeight(hit.url);
        if (wNew < wFound || (wNew === wFound && !hasCJK(found.hit.title) && hasCJK(hit.title))) {
          if (hit.url) found.hit.url = hit.url;
          if (hit.title) found.hit.title = hit.title;
        } else if (!found.hit.title && hit.title) {
          found.hit.title = hit.title;
        }
      } else {
        acc.set(key, {
          hit: { ...hit, rank },
          score: contribution,
          sources: new Set([hit.source]),
        });
      }
    }
  }

  return [...acc.values()]
    .map((v) => ({
      ...v.hit,
      fusedScore: Number(v.score.toFixed(5)),
      sources: [...v.sources],
    }))
    .sort((a, b) => {
      if (b.fusedScore !== a.fusedScore) return b.fusedScore - a.fusedScore;
      // 同分时的 tie-break：先比后端自带的相关性分数（如 DeepSeek 的 rerank_score），
      // 再比原始名次。否则「各源第 1 名」会完全同分，排序退化成按后端声明顺序，
      // 容易让 Bing 的导航型首页压在语义检索结果前面。
      const na = a.nativeScore ?? Number.NEGATIVE_INFINITY;
      const nb = b.nativeScore ?? Number.NEGATIVE_INFINITY;
      if (nb !== na) return nb - na;
      return a.rank - b.rank;
    })
    .slice(0, limit);
}

/* ------------------------------------------------------------------ *
 * 并行调度
 * ------------------------------------------------------------------ */

export interface SearchAggregate {
  query: string;
  hits: FusedHit[];
  /** 成功返回结果的后端 */
  used: string[];
  /** 失败的后端与原因，用于降级提示 */
  errors: string[];
}

export async function searchAll(query: string, count: number): Promise<SearchAggregate> {
  const backends = allBackends.filter((b) => b.available());
  if (backends.length === 0) {
    throw new Error(
      '没有可用的搜索后端：请至少配置 DEEPSEEK_API_KEY / TAVILY_API_KEY / SERPER_API_KEY 之一',
    );
  }

  const settled = await Promise.allSettled(backends.map((b) => b.search(query, count)));

  const lists: SearchHit[][] = [];
  const used: string[] = [];
  const errors: string[] = [];

  settled.forEach((result, i) => {
    const backend = backends[i]!;
    if (result.status === 'fulfilled') {
      if (result.value.length > 0) {
        lists.push(result.value);
        used.push(`${backend.name}(${result.value.length})`);
      } else {
        errors.push(`${backend.name}: 无结果`);
      }
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      errors.push(`${backend.name}: ${reason}`);
    }
  });

  return { query, hits: fuse(lists, count), used, errors };
}
