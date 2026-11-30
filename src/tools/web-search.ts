import type { Tool } from './registry.js';
import { searchAll } from '../search/fusion.js';

/**
 * web_search：多后端并行检索 + 融合排序。
 *
 * 为什么不直接把某个后端的原始结果返回给模型？
 *   1. 单源容易漏召回，尤其是中文 / 英文效果互补的情况
 *   2. 各后端排序标准不同，融合后排名更稳
 *   3. 跨源重复结果需要去重，否则会浪费模型的上下文
 */
export const webSearch: Tool = {
  name: 'web_search',
  description:
    '联网搜索。并发调用多个搜索引擎后端（DeepSeek 官方搜索 / Tavily / Serper），' +
    '对结果做 URL 去重与 RRF 融合排序后返回。用于获取实时信息、事实核查、找资料。',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词。支持搜索引擎语法，如 site:github.com、-广告、after:2025、lang:zh',
      },
      count: {
        type: 'integer',
        description: '期望返回条数，1-20，默认使用 SEARCH_COUNT 配置值',
        minimum: 1,
        maximum: 20,
      },
    },
    required: ['query'],
  },

  async run(args, ctx) {
    const query = String(args.query ?? '').trim();
    if (!query) throw new Error('query 不能为空');

    const requested = Number(args.count);
    const count = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), 20)
      : ctx.searchCount;

    const { hits, used, errors } = await searchAll(query, count);

    if (hits.length === 0) {
      return `搜索「${query}」没有返回结果。\n后端情况：${[...used, ...errors].join(' | ')}`;
    }

    const lines: string[] = [
      `搜索：${query}`,
      `后端：${used.join(' + ')}${errors.length ? `（异常：${errors.join(' | ')}）` : ''}`,
      `共 ${hits.length} 条（已跨源去重 + RRF 融合排序）`,
      '',
    ];

    hits.forEach((hit, i) => {
      lines.push(`${i + 1}. ${hit.title || '(无标题)'}`);
      lines.push(`   ${hit.url}`);
      if (hit.snippet) {
        lines.push(`   ${hit.snippet.replace(/\s+/g, ' ').slice(0, 300)}`);
      }
      lines.push(
        `   [融合分 ${hit.fusedScore.toFixed(4)} · 命中 ${hit.sources.join('/')}]`,
      );
      lines.push('');
    });

    lines.push('提示：需要正文细节时，用 web_fetch 抓取上面某条 URL。');
    return lines.join('\n');
  },
};
