import OpenAI from 'openai';
import { config } from './config.js';

/**
 * DeepSeek 提供 OpenAI 兼容协议，因此直接复用官方 SDK，
 * 只把 baseURL 指过去即可，不额外维护一套 HTTP 客户端。
 */
export const client = new OpenAI({
  apiKey: config.apiKey || 'missing-key',
  baseURL: config.baseURL,
});

export function assertReady(): void {
  if (!config.apiKey) {
    console.error('[fatal] 缺少 DEEPSEEK_API_KEY');
    console.error('        先执行: cp .env.example .env  然后填入你的 Key');
    process.exit(1);
  }
}
