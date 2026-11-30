/**
 * 离线冒烟测试：不联网、不消耗 token，只验证两个核心算法。
 *   npx tsx scripts/smoke.ts
 */
import { normalizeUrl, fuse } from '../src/search/fusion.js';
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
