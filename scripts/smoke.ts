/**
 * 离线冒烟测试：不联网、不消耗 token，只验证两个核心算法。
 *   npx tsx scripts/smoke.ts
 */
import { normalizeUrl, urlKey, canonicalKey, fuse, parseBingHtml, unwrapBingUrl, relevantTo } from '../src/search/fusion.js';
import { htmlToText } from '../src/tools/web-fetch.js';

let failed = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) {
    console.log(`      期望: ${JSON.stringify(expected)}`);
    console.log(`      实际: ${JSON.stringify(actual)}`);
  }
}

console.log('--- URL 归一化 ---');
check(
  '剔除追踪参数 / 排序 query / 去 hash',
  normalizeUrl('https://Example.com/a/?utm_source=x&b=2&a=1#top'),
  'https://example.com/a?a=1&b=2',
);
check(
  '末尾斜杠统一',
  normalizeUrl('https://example.com/article/'),
  'https://example.com/article',
);

console.log('\n--- 去重键抹平协议与 www ---');
check('http 与 https 视为同一页', urlKey('http://a.com/x'), urlKey('https://a.com/x'));
check('www 与裸域视为同一页', urlKey('https://www.a.com/x'), urlKey('https://a.com/x'));
check('不同路径仍然区分', urlKey('https://a.com/x') === urlKey('https://a.com/y'), false);
check('不同域名仍然区分', urlKey('https://a.com/x') === urlKey('https://b.com/x'), false);

console.log('\n--- RRF 融合 ---');
const fused = fuse(
  [
    [
      { title: 'A', url: 'https://a.com', snippet: 'a', source: 'deepseek', rank: 1 },
      { title: 'B', url: 'https://b.com', snippet: 'b', source: 'deepseek', rank: 2 },
    ],
    [
      { title: 'B', url: 'https://b.com/', snippet: '更长的摘要内容', source: 'tavily', rank: 1 },
    ],
  ],
  5,
);

check('跨源重复项去重后剩 2 条', fused.length, 2);
check('双源命中的 B 排第一', fused[0]?.url, 'https://b.com');
check('B 的 sources 合并为两个', fused[0]?.sources, ['deepseek', 'tavily']);
check('摘要取更长的一份', fused[0]?.snippet, '更长的摘要内容');

console.log('\n--- 同分 tie-break ---');
// 两个源各自第 1 名，RRF 分数完全相同；此时应先用后端自带相关性分数排序，
// 否则会退化成「按后端声明顺序」，把导航型首页排到语义结果前面。
const tie = fuse(
  [
    [{ title: '低分', url: 'https://low.com', snippet: 'x', source: 'a', rank: 1, nativeScore: 0.2 }],
    [{ title: '高分', url: 'https://high.com', snippet: 'y', source: 'b', rank: 1, nativeScore: 2.9 }],
  ],
  5,
);
check('同分时 nativeScore 高者在前', tie[0]?.url, 'https://high.com');

console.log('\n--- 同源重复不重复计分 ---');
// 同一个后端返回同一文章的两个链接变体时，归一化会撞到同一个 key。
// 若重复累加分数，一条 rank 2 的结果就能盖过各源真正的第 1 名。
const dup = fuse(
  [
    [
      { title: 'A', url: 'https://a.com', snippet: 'x', source: 'tavily', rank: 1 },
      { title: 'A 变体', url: 'https://a.com/?utm_source=y', snippet: 'xx', source: 'tavily', rank: 2 },
    ],
  ],
  5,
);
check('同源重复链接合并为 1 条', dup.length, 1);
check('同源重复只按第一次名次计分', dup[0]?.fusedScore, Number((1 / 61).toFixed(5)));

console.log('\n--- 多语言镜像折叠 ---');
// 语义检索后端常把同一篇文档的各国语言版本一起返回，URL 各不相同但正文是同一篇。
// 不折叠的话，一次搜索的前几名会被同一篇文章的多种语言占满。
const esUrl = 'https://openai.com/es-ES/index/gpt-5-1-for-developers/';
const ptUrl = 'https://openai.com/pt-BR/index/gpt-5-1-for-developers/';
const zhUrl = 'https://openai.com/zh-CN/index/gpt-5-1-for-developers/';
const mainUrl = 'https://openai.com/index/gpt-5-1-for-developers/';

check('原文版本与西语版本折叠到同一个键', canonicalKey(mainUrl) === canonicalKey(esUrl), true);
check('西语与葡语版本折叠到同一个键', canonicalKey(esUrl) === canonicalKey(ptUrl), true);
check('但它们的原始 URL 并不相同', urlKey(esUrl) === urlKey(ptUrl), false);
check('不同文章不会被折叠', canonicalKey(esUrl) === canonicalKey('https://openai.com/es-ES/index/sora/'), false);
// 语言段不一定在第一段：阿里云文档是 /help/<lang>/...，微软是 /<lang>/<lang>/...
check(
  '语言段在第二段时同样折叠',
  canonicalKey('https://www.alibabacloud.com/help/zh/model-studio/x') ===
    canonicalKey('https://www.alibabacloud.com/help/es/model-studio/x'),
  true,
);
check(
  '语言首页不会被折叠成根路径',
  canonicalKey('https://a.com/zh/') === urlKey('https://a.com/zh/'),
  true,
);

const multiLang = fuse(
  [
    [{ title: 'Presentamos GPT-5.1', url: esUrl, snippet: 'es', source: 'deepseek', rank: 1 }],
    [
      { title: 'Apresentamos o GPT-5.1', url: ptUrl, snippet: 'pt', source: 'tavily', rank: 1 },
      { title: 'GPT-5.1 面向开发者发布', url: zhUrl, snippet: 'zh', source: 'tavily', rank: 2 },
    ],
  ],
  10,
);
check('三种语言版本合并为 1 条结果', multiLang.length, 1);
check('合并后记录两个来源', multiLang[0]?.sources, ['deepseek', 'tavily']);
check('代表版本选中中文页', multiLang[0]?.url, zhUrl);

console.log('\n--- Bing 结果相关性护栏 ---');
// 实测同一查询在不同出口 IP 下，Bing 可能返回整屏跑题结果（如搜 DeepSeek 给 ChatGPT 发票）。
// 这类结果会被原样融进列表，必须在进入融合前丢掉。
check(
  '跑题结果被判为不相关',
  relevantTo('DeepSeek V4.1 上下文长度是多少', '查找 ChatGPT 历史发票 - OpenAI Help Center'),
  false,
);
check(
  '含查询关键词的结果判为相关',
  relevantTo('DeepSeek V4.1 上下文长度是多少', 'DeepSeek | Into the Unknown'),
  true,
);
check('中文按 2-gram 命中即算相关', relevantTo('上下文长度', '这是一篇讲上下文的文章'), true);
check('英文关键词大小写不敏感', relevantTo('TypeScript 5.8', 'typescript release notes'), true);
check('查询没有可用关键词时不拦截', relevantTo('???', '任意内容'), true);

console.log('\n--- Bing 跳转链接解包 ---');
// Bing 的自然结果 href 多为 /ck/a?...&u=a1<base64url> 形式。
// 不解包会导致跨源 URL 永远对不上，融合整体失效。
check(
  '解出 a1 + base64url 中的真实地址',
  unwrapBingUrl(
    'https://www.bing.com/ck/a?!&&amp;p=1ea2&u=a1aHR0cHM6Ly93d3cuZGVlcHNlZWsuY29tLw&amp;ntb=1',
  ),
  'https://www.deepseek.com/',
);
check('非跳转链接原样返回', unwrapBingUrl('https://nodejs.org/'), 'https://nodejs.org/');
check(
  '无法解包时回退原链接',
  unwrapBingUrl('https://www.bing.com/ck/a?!&&p=x&ntb=1'),
  'https://www.bing.com/ck/a?!&&p=x&ntb=1',
);

console.log('\n--- Bing 结果解析 ---');
const bingHtml = [
  '<ol id="b_results">',
  '<li class="b_algo"><h2><a href="https://github.com/nodejs/node">GitHub - nodejs/node</a></h2>',
  '<div class="b_caption"><p class="b_lineclamp4">Node.js JavaScript runtime &#183; 开源运行时</p></div></li>',
  '<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=x&amp;u=a1aHR0cHM6Ly9ub2RlanMub3JnLw&amp;ntb=1">Node.js &amp; npm</a></h2>',
  '<div class="b_caption"><p class="b_lineclamp4">官网首页</p></div></li>',
  '<li class="b_ans">这段不是自然结果，应被忽略</li>',
  '</ol>',
].join('');

const bingItems = parseBingHtml(bingHtml);
check('只解析 b_algo 块', bingItems.length, 2);
check('标题去标签与实体解码', bingItems[1]?.title, 'Node.js & npm');
check('摘要实体解码', bingItems[0]?.snippet, 'Node.js JavaScript runtime · 开源运行时');
check('解析时自动解开跳转链接', bingItems[1]?.url, 'https://nodejs.org/');


console.log('\n--- HTML 正文提取 ---');
const html = [
  '<html><head><title>测试页</title></head><body>',
  '<nav>首页 产品 关于我们</nav>',
  '<article>',
  '<h1>标题一</h1>',
  '<p>这是第一段正文，内容足够长以便通过阈值判断，用于验证提取逻辑是否正常工作。</p>',
  '<p>这是第二段正文，同样包含足够的文字量，确保打分逻辑能够选中 article 容器。</p>',
  '</article>',
  '<footer>版权信息 备案号</footer>',
  '</body></html>',
].join('');

const page = htmlToText(html);
check('提取到 title', page.title, '测试页');
check('输出包含小节标题', page.text.includes('## 标题一'), true);
check('剔除 nav 内容', page.text.includes('产品'), false);
check('剔除 footer 内容', page.text.includes('版权'), false);

console.log(`\n结果：${failed === 0 ? '全部通过 ✅' : `${failed} 项失败 ❌`}`);
process.exit(failed === 0 ? 0 : 1);
