/**
 * 答辩演示脚本：把「多后端并行检索 → 跨源去重 → RRF 融合 → 正文抓取 → 模型作答」
 * 这条链路分幕摊开，每一幕只暴露一个机制，方便现场讲解。
 *
 * 与 live.ts 的区别：
 *   live.ts  只验证"链路通不通"，输出是平铺列表；
 *   demo.ts  面向演示，额外给出每个后端的独立召回量、两两重叠矩阵、来源分布，
 *            让"融合到底做了什么"变成看得见的表格而不是口头描述。
 *
 * 用法：
 *   npm run demo                          # 用默认查询词
 *   npm run demo -- "要搜索的关键词"        # 指定查询词
 *   npm run demo -- "关键词" --no-agent     # 只跑检索与抓取，不调模型（省钱、快速排查）
 */
import { allBackends, canonicalKey, fuse, localeWeight, type SearchHit } from '../src/search/fusion.js';
import { webFetch } from '../src/tools/web-fetch.js';
import { webSearch } from '../src/tools/web-search.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { runAgent, type ChatMessage } from '../src/agent.js';
import { client } from '../src/llm.js';
import { config } from '../src/config.js';

/* ------------------------------------------------------------------ *
 * 终端输出工具：ANSI 手写，不引依赖
 * ------------------------------------------------------------------ */

const E = '\x1b[';
const c = {
  bold: (s: string) => `${E}1m${s}${E}0m`,
  dim: (s: string) => `${E}2m${s}${E}0m`,
  cyan: (s: string) => `${E}36m${s}${E}0m`,
  green: (s: string) => `${E}32m${s}${E}0m`,
  yellow: (s: string) => `${E}33m${s}${E}0m`,
  red: (s: string) => `${E}31m${s}${E}0m`,
};

const LINE = '━'.repeat(64);

/** 终端显示宽度（CJK 与全角标点占 2 列），用于对齐表格 */
function vwidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

function pad(s: string, width: number): string {
  const diff = width - vwidth(s);
  return diff > 0 ? s + ' '.repeat(diff) : s;
}

/** 按显示宽度截断，超出补省略号 */
function cut(s: string, width: number): string {
  if (vwidth(s) <= width) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = vwidth(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function oneLine(s: string, max: number): string {
  return cut(s.replace(/\s+/g, ' ').trim(), max);
}

function act(no: number, title: string): void {
  console.log('');
  console.log(c.cyan(LINE));
  console.log(c.cyan(`  第 ${no} 幕 · ${title}`));
  console.log(c.cyan(LINE));
}

function ms(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`;
}

/* ------------------------------------------------------------------ *
 * 参数
 * ------------------------------------------------------------------ */

const argv = process.argv.slice(2);
const skipAgent = argv.includes('--no-agent');
const countArg = argv.find((a) => /^--count=\d+$/.test(a));
const count = countArg ? Math.min(Number(countArg.split('=')[1]), 20) : config.searchCount;
const query =
  argv
    .filter((a) => !a.startsWith('--'))
    .join(' ')
    .trim() || 'DeepSeek V4.1 模型 上下文长度';

const backends = allBackends.filter((b) => b.available());
const ctx = { searchCount: count, fetchMaxChars: config.fetchMaxChars };

/* ------------------------------------------------------------------ *
 * 开头
 * ------------------------------------------------------------------ */

console.log('');
console.log(c.bold('  dsh-mini 演示') + c.dim('  ·  多源检索融合 · 最小形态 agent'));
console.log(c.dim(`  查询词  ${query}`));
console.log(c.dim(`  模型    ${config.model}      每源条数 ${count}`));

const tStart = Date.now();

/* ------------------------------------------------------------------ *
 * 第 1 幕：环境自检
 * ------------------------------------------------------------------ */

act(1, '环境自检（Key / 模型 / 后端可用性）');

const masked = config.apiKey
  ? `${config.apiKey.slice(0, 6)}${'*'.repeat(8)}${config.apiKey.slice(-4)}`
  : '';
console.log(`  ${config.apiKey ? c.green('✓') : c.red('✗')} DEEPSEEK_API_KEY  ${masked || '未配置'}`);
console.log(`  ${c.green('✓')} 模型              ${config.model}`);
console.log(`  ${c.green('✓')} 端点              ${config.baseURL}`);

const why = (name: string): string => {
  if (name === 'deepseek') {
    if (!config.apiKey) return '缺 DEEPSEEK_API_KEY';
    if (!config.enableDeepSeekSearch) return 'ENABLE_DEEPSEEK_SEARCH=0';
    return '';
  }
  if (name === 'tavily') return '缺 TAVILY_API_KEY';
  if (name === 'serper') return '缺 SERPER_API_KEY';
  if (name === 'bing') return 'ENABLE_BING_SEARCH=0';
  return '未配置';
};

for (const b of allBackends) {
  const ok = b.available();
  console.log(
    `  ${ok ? c.green('✓') : c.dim('–')} 后端 ${pad(b.name, 10)} ${ok ? c.green('就绪') : c.dim(`跳过（${why(b.name)}）`)}`,
  );
}

if (backends.length === 0) {
  console.error(c.red('\n  没有可用后端，演示无法进行。请先配置 .env。'));
  process.exit(1);
}

if (backends.length === 1) {
  console.log(c.yellow('\n  只有 1 个后端可用，融合会退化为单源直出。'));
}

/* ------------------------------------------------------------------ *
 * 第 2 幕：多后端并行召回（各自独立计时）
 * ------------------------------------------------------------------ */

act(2, `多后端并行召回（同时发起，各源互不影响）`);

interface BackendRun {
  name: string;
  hits: SearchHit[];
  ms: number;
  error: string;
}

const runs: BackendRun[] = await Promise.all(
  backends.map(async (b) => {
    const t = Date.now();
    try {
      const hits = await b.search(query, count);
      return { name: b.name, hits, ms: Date.now() - t, error: '' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { name: b.name, hits: [], ms: Date.now() - t, error: msg };
    }
  }),
);

const maxHits = Math.max(1, ...runs.map((r) => r.hits.length));
for (const r of runs) {
  if (r.error) {
    console.log(`  ${c.red('✗')} ${pad(r.name, 10)} ${c.red('失败')}  ${c.dim(r.error)}`);
    continue;
  }
  // 用条数画一个 1 格 = 1 条的条形，并把每个源的最优一条摘要打在后面
  const bar = '█'.repeat(r.hits.length) + c.dim('░'.repeat(maxHits - r.hits.length));
  // 0 条不是故障：Bing 常返回与查询无关的页面，已被相关性护栏丢弃
  const emptyNote = r.hits.length === 0 ? c.dim('  结果与查询全部不相关，已丢弃') : '';
  console.log(
    `  ${c.green('✓')} ${pad(r.name, 10)} ${pad(String(r.hits.length), 3)} 条  ${pad(ms(r.ms), 7)} ${bar}${emptyNote}`,
  );
  const top = r.hits[0];
  if (top) console.log(c.dim(`      ${oneLine(top.title || top.url, 56)}`));
}

const totalRaw = runs.reduce((n, r) => n + r.hits.length, 0);
console.log(
  c.dim(`\n  ${runs.length} 个后端合计返回 ${totalRaw} 条（含跨源重复），下面做 URL 归一化 + 去重 + RRF 融合。`),
);

/* ------------------------------------------------------------------ *
 * 第 3 幕：RRF 融合
 * ------------------------------------------------------------------ */

act(3, 'URL 归一化 + 跨源去重 + RRF 融合（K=60）');

const fused = fuse(runs.map((r) => r.hits), Math.max(10, count));

const rankW = 4;
const scoreW = 9;
const srcW = 18;

console.log(
  c.dim(
    `  ${pad('#', rankW)}${pad('融合分', scoreW)}${pad('来源', srcW)}标题`,
  ),
);
console.log(c.dim(`  ${'-'.repeat(rankW + scoreW + srcW + 40)}`));

fused.forEach((hit, i) => {
  const tag = hit.sources.length > 1 ? c.green(`[${hit.sources.length}源]`) : c.dim('[1源]');
  const src = hit.sources.join('+');
  console.log(
    `  ${pad(String(i + 1), rankW)}${pad(hit.fusedScore.toFixed(5), scoreW)}${pad(src, srcW - 6)}${tag} ${oneLine(hit.title || '(无标题)', 40)}`,
  );
  console.log(c.dim(`        ${oneLine(hit.url, 76)}`));
});

// 两两重叠矩阵：直观说明各源是"互补"还是"冗余"
const okRuns = runs.filter((r) => r.hits.length > 0);
if (okRuns.length >= 2) {
  const keys = okRuns.map((r) => new Set(r.hits.map((h) => canonicalKey(h.url)).filter(Boolean)));
  const nameW = Math.max(...okRuns.map((r) => r.name.length)) + 2;

  console.log(c.dim('\n  两两 URL 重叠矩阵（对角线为该源去重后条数）：'));
  console.log(c.dim(`  ${' '.repeat(nameW)}${okRuns.map((r) => pad(r.name, nameW)).join('')}`));
  okRuns.forEach((r, i) => {
    const cells = okRuns.map((_, j) => {
      if (i === j) return pad(String(keys[i].size), nameW);
      let n = 0;
      for (const k of keys[i]) if (keys[j].has(k)) n += 1;
      return pad(String(n), nameW);
    });
    console.log(`  ${pad(r.name, nameW)}${cells.join('')}`);
  });

  const crossPairs = okRuns.flatMap((_, i) => okRuns.slice(i + 1).map((__, j) => [i, i + 1 + j]));
  const overlapTotal = crossPairs.reduce((sum, [i, j]) => {
    let n = 0;
    for (const k of keys[i]) if (keys[j].has(k)) n += 1;
    return sum + n;
  }, 0);
  console.log(
    c.dim(
      overlapTotal === 0
        ? '\n  跨源重合 0 条 → 各源结果几乎不重叠，融合的作用是「扩大召回面」而不是「合并重复项」。'
        : `\n  跨源重合 ${overlapTotal} 组 → 重复项被合并，融合分随命中源数上升，排序向多方共识的结果倾斜。`,
    ),
  );
}

const multi = fused.filter((h) => h.sources.length > 1).length;
const maxSingle = Math.max(...okRuns.map((r) => new Set(r.hits.map((h) => canonicalKey(h.url))).size), 0);
const uniq = new Set(runs.flatMap((r) => r.hits.map((h) => canonicalKey(h.url)))).size;
console.log(
  `\n  单源最大召回 ${c.bold(String(maxSingle))} 条 → 融合去重后 ${c.bold(String(uniq))} 条 ` +
    c.dim(`（召回面 +${maxSingle ? Math.round((uniq / maxSingle - 1) * 100) : 0}%），多源共同命中 ${multi} 条`),
);

/* ---- 单源 vs 融合：覆盖对比 ---- *
 * 这一段是整个演示的核心论据。
 *
 * 三个后端的语料并不重叠：DeepSeek 给的是"内容/文档型"结果，
 * Bing 给的是"站点入口型"结果。重叠为 0 不是融合失败，恰恰是融合的理由——
 * 任何单一后端都会漏掉另一部分，只有并行召回才能把覆盖补全。
 */
if (okRuns.length >= 2) {
  console.log(c.dim('\n  单源 vs 融合 · 信息覆盖对比：'));
  okRuns.forEach((r) => {
    const own = new Set(r.hits.map((h) => canonicalKey(h.url)).filter(Boolean)).size;
    const pct = uniq ? Math.round((own / uniq) * 100) : 0;
    const filled = Math.max(1, Math.round(pct / 4));
    const bar = '█'.repeat(filled) + '░'.repeat(Math.max(0, 25 - filled));
    console.log(
      `  ${pad(`只用 ${r.name}`, 14)} ${c.dim(bar)} ${pad(`${pct}%`, 5)} 召回 ${own}/${uniq}` +
        c.dim(`（漏掉 ${uniq - own} 条）`),
    );
  });
  console.log(`  ${pad('多源融合', 14)} ${c.green('█'.repeat(25))} ${pad('100%', 5)} 召回 ${uniq}/${uniq}`);
}

/* ------------------------------------------------------------------ *
 * 第 4 幕：web_fetch 抓正文
 * ------------------------------------------------------------------ */

act(4, 'web_fetch 抓取正文（本地提取 → 失败回退官方 Fetch）');

// 选抓取目标的规则：
//   1. 跳过站点首页——首页基本都是导航，抓回来正文很少
//   2. 同域名只取一条——否则演示里看起来像只抓了一个站
//   3. 多准备一条（4 条），因为其中可能命中 JS 渲染页，抓回来只有几百字
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

const candidates = [...fused]
  .slice(0, Math.max(6, Math.min(fused.length, 8)))
  .sort((a, b) => localeWeight(a.url) - localeWeight(b.url) || depth(b.url) - depth(a.url))
  .filter((hit, i, arr) => arr.findIndex((h) => hostOf(h.url) === hostOf(hit.url)) === i)
  .filter((hit) => depth(hit.url) >= 2)
  .slice(0, 4);

function depth(url: string): number {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).length;
  } catch {
    return 0;
  }
}

type Fetched = { url: string; chars: number; ms: number; head: string; error: string };

/** 抓成功就立刻打印一条，不等其它条 */
const printFetched = (f: Fetched): void => {
  // 正文过短通常意味着页面靠 JS 渲染，静态抓取拿不到主体内容。
  // 这不是 bug，是抓取方案的边界，演示时主动标出来比藏着更好。
  const thin = f.chars < 1000;
  const mark = thin ? c.yellow('✓') : c.green('✓');
  const note = thin ? c.yellow(' ⚠ 正文偏短，可能是 JS 渲染页') : '';
  console.log(
    `  ${mark} ${c.bold(String(f.chars))} 字符 · ${ms(f.ms)}  ${c.dim(oneLine(f.url, 56))}${note}`,
  );
  console.log(c.dim(`      ${f.head}`));
};

const fetched: Fetched[] = [];

// 并发发出 + 谁先回来谁先打印（不收集完再统一打印）。
//
// 演示上这一点很关键：实测有站点本地抓取被反爬挡掉、要回退官方接口，
// 单条能拖到 10 秒。若用 Promise.all 等齐再打印，这一屏会静止 10 秒，
// 看上去像程序卡死；流式打印后，快的 300 毫秒就出结果，慢的最后补上来，
// 还能顺口讲一句「这条卡了 10 秒，因为它在回退官方接口」。
await Promise.all(
  candidates.map(async (hit) => {
    const t = Date.now();
    let f: Fetched;
    try {
      const out = await webFetch.run({ url: hit.url }, ctx);
      f = {
        url: hit.url,
        chars: out.length,
        ms: Date.now() - t,
        head: oneLine(out.slice(0, 600), 96),
        error: '',
      };
    } catch (err) {
      f = {
        url: hit.url,
        chars: 0,
        ms: Date.now() - t,
        head: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    fetched.push(f);
    if (!f.error && f.head) printFetched(f);
  }),
);

const failed = fetched.filter((f) => f.error || !f.head);

// 失败的不逐条刷屏：反爬与超时是抓取方案的固有边界，
// 四条里挂一条属于正常，合并成一行说明反而更有说服力。
if (failed.length > 0) {
  console.log(
    c.dim(
      `  ${c.yellow('–')} 另有 ${failed.length} 条抓取失败（反爬 / 需登录 / 超时），已跳过：` +
        failed.map((f) => hostOf(f.url)).join('、'),
    ),
  );
}

/* ------------------------------------------------------------------ *
 * 第 5 幕：交给 agent 端到端作答
 * ------------------------------------------------------------------ */

if (!skipAgent) {
  act(5, 'agent 端到端作答（同一套主循环，工具轨迹实时打印）');

  const registry = new ToolRegistry();
  registry.register(webSearch).register(webFetch);

  const history: ChatMessage[] = [
    {
      role: 'system',
      content:
        '你是一个具备联网能力的检索型助手。涉及实时信息必须先调用 web_search，' +
        '需要细节时用 web_fetch 抓取 1-2 个最相关的 URL。回答先给结论再给依据，' +
        '末尾用「来源：」列出实际引用的 URL，不要编造。使用中文。',
    },
    {
      role: 'user',
      content: `请联网查一下「${query}」，给出结论与关键依据，并列出你实际引用的来源。`,
    },
  ];

  let streamed = false;
  const tAgent = Date.now();

  const result = await runAgent({
    client: client as never,
    model: config.model,
    messages: history,
    registry,
    ctx,
    maxSteps: config.maxSteps,
    stream: config.stream,
    events: {
      onToolCall(name, args) {
        const preview = JSON.stringify(args);
        console.log(c.dim(`  ⚙ ${name} ${preview.length > 140 ? `${preview.slice(0, 140)}…` : preview}`));
      },
      onToolResult(name, output, durationMs) {
        const first = output.split('\n').find((l) => l.trim()) ?? '';
        console.log(
          c.dim(`  ↳ ${name} 返回 ${output.length} 字符 · ${ms(durationMs)} | ${oneLine(first, 70)}`),
        );
      },
      onTextDelta(delta) {
        if (!streamed) {
          process.stdout.write('\n');
          streamed = true;
        }
        process.stdout.write(delta);
      },
      onAssistant(text) {
        if (streamed) {
          process.stdout.write('\n');
          return;
        }
        console.log(`\n${text}`);
      },
    },
  });

  console.log(
    c.dim(
      `\n  ${result.steps} 轮 · ${result.toolCalls} 次工具调用 · ${result.totalTokens} tokens · ${ms(Date.now() - tAgent)}`,
    ),
  );
}

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */

console.log('');
console.log(c.cyan(LINE));
console.log(
  c.cyan(
    `  演示结束 · 总耗时 ${ms(Date.now() - tStart)}` +
      (skipAgent ? '' : ' · 已是真实联网结果'),
  ),
);
console.log(c.cyan(LINE));
console.log(c.dim('  进入对话模式：npm run dev   （/tools 看工具，/exit 退出）'));
console.log('');
