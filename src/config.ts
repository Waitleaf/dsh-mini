import 'dotenv/config';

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
  model: process.env.MODEL ?? 'deepseek-v4-flash',

  enableDeepSeekSearch: flag(process.env.ENABLE_DEEPSEEK_SEARCH, true),
  tavilyKey: (process.env.TAVILY_API_KEY ?? '').trim(),
  serperKey: (process.env.SERPER_API_KEY ?? '').trim(),

  maxSteps: int(process.env.MAX_STEPS, 8),
  searchCount: int(process.env.SEARCH_COUNT, 8),
  fetchMaxChars: int(process.env.FETCH_MAX_CHARS, 12000),
} as const;
