import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// 始终从项目根目录加载 .env（src/ 与 dist/ 的上层就是项目根），
// 而不是依赖 cwd —— Runner 拉起 Agent 时 cwd 是题目工作目录，不是项目目录。
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(projectRoot, '.env') });

function int(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
}

/**
 * 全局配置。所有可调项都来自环境变量，方便部署时切换而不用改代码。
 * 这里刻意不引入配置框架——最小形态只需要一个只读对象。
 */
export const config = {
  apiKey: (process.env.DEEPSEEK_API_KEY ?? '').trim(),
  baseURL: (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
  // 官方模型 id 只有 deepseek-flash（V4.1-Flash，1M 上下文）与 deepseek-v4-pro。
  // 注意不存在 deepseek-v4-flash 这个 id，写成它会直接 400。
  model: process.env.MODEL ?? 'deepseek-flash',

  enableDeepSeekSearch: flag(process.env.ENABLE_DEEPSEEK_SEARCH, true),
  // Bing RSS 免 Key，默认开启：保证「多后端融合」在无第三方 Key 时依然成立
  enableBingSearch: flag(process.env.ENABLE_BING_SEARCH, true),
  tavilyKey: (process.env.TAVILY_API_KEY ?? '').trim(),
  serperKey: (process.env.SERPER_API_KEY ?? '').trim(),

  maxSteps: int(process.env.MAX_STEPS, 8),
  searchCount: int(process.env.SEARCH_COUNT, 8),
  fetchMaxChars: int(process.env.FETCH_MAX_CHARS, 12000),

  // 流式输出：逐 token 打印，观感与首字延迟都更好；关闭后退回整包返回
  stream: flag(process.env.STREAM, true),
  // 是否把模型的思维链（reasoning_content）打出来，默认只看正文
  showReasoning: flag(process.env.SHOW_REASONING, false),
} as const;
