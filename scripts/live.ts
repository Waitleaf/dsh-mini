/**
 * 联网自检：验证「多后端并行检索 → 跨源去重 → RRF 融合」这条链路。
 *
 * 与 smoke.ts 的区别：smoke.ts 是纯离线单元测试（不花钱、不需要 Key），
 * 本脚本会真实调用搜索后端，用于部署后确认网络与 Key 都正常。
 *
 * 用法：
 *   npm run live -- "要搜索的关键词"
 */
import { searchAll, allBackends } from '../src/search/fusion.js';
import { config } from '../src/config.js';

const query = process.argv.slice(2).join(' ').trim() || 'DeepSeek V4 模型发布';

const backends = allBackends.filter((b) => b.available());
console.log(`模型     ${config.model}`);
console.log(`后端     ${backends.map((b) => b.name).join(' + ') || '无'}`);
console.log(`查询     ${query}\n`);

if (backends.length === 0) {
  console.error('没有可用后端，请配置 DEEPSEEK_API_KEY');
  process.exit(1);
}

const t0 = Date.now();
const { hits, used, errors } = await searchAll(query, 8);
const elapsed = Date.now() - t0;

console.log(`成功后端 ${used.join(' | ') || '无'}`);
if (errors.length) console.log(`异常后端 ${errors.join(' | ')}`);
console.log(`耗时     ${elapsed} ms`);
console.log(`结果     ${hits.length} 条（已去重 + 融合）\n`);

hits.forEach((hit, i) => {
  const multi = hit.sources.length > 1 ? ' ★多源命中' : '';
  console.log(`${i + 1}. ${hit.title || '(无标题)'}${multi}`);
  console.log(`   ${hit.url}`);
  console.log(`   融合分 ${hit.fusedScore.toFixed(5)} · 来源 ${hit.sources.join('/')} · 原始名次 ${hit.rank}`);
  if (hit.snippet) console.log(`   ${hit.snippet.slice(0, 120)}`);
  console.log('');
});

const merged = hits.filter((h) => h.sources.length > 1).length;
console.log(
  merged > 0
    ? `✅ 融合生效：${merged} 条结果被多个后端同时召回（融合分高于任一单源贡献）`
    : '⚠ 本次没有跨源重叠结果，融合退化为并集——换一个更常见的查询词再试',
);
