import type { ToolContext, ToolRegistry } from './tools/registry.js';

/* ------------------------------------------------------------------ *
 * 消息与工具调用（只声明用得到的字段，避免和 SDK 类型强耦合）
 * ------------------------------------------------------------------ */

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content?: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };

/** agent 只依赖这个最小接口，方便替换模型供应商或写测试 */
export interface ChatClient {
  chat: {
    completions: {
      create(body: Record<string, unknown>): Promise<any>;
    };
  };
}

export interface AgentEvents {
  onAssistant?(text: string): void;
  onToolCall?(name: string, args: Record<string, unknown>): void;
  onToolResult?(name: string, output: string): void;
  onUsage?(totalTokens: number): void;
}

export interface RunOptions {
  client: ChatClient;
  model: string;
  messages: ChatMessage[];
  registry: ToolRegistry;
  ctx: ToolContext;
  maxSteps: number;
  events?: AgentEvents;
}

export interface RunResult {
  steps: number;
  toolCalls: number;
  totalTokens: number;
  /** true 表示达到 maxSteps 仍未给出最终回答 */
  hitStepLimit: boolean;
}

/* ------------------------------------------------------------------ *
 * Agent 主循环
 *
 * 与 dsh 的核心循环同构，只保留最小骨架：
 *
 *   模型输出 ──► 有 tool_calls ?
 *                  ├─ 否 → 本轮结束，把文本交给用户
 *                  └─ 是 → 逐个执行工具 → 结果以 role=tool 回填 → 回到模型
 *
 * 每轮最多执行 maxSteps 次模型调用，防止工具死循环烧 token。
 * ------------------------------------------------------------------ */

export async function runAgent(options: RunOptions): Promise<RunResult> {
  const { client, model, messages, registry, ctx, maxSteps, events } = options;

  let steps = 0;
  let toolCalls = 0;
  let totalTokens = 0;

  while (steps < maxSteps) {
    steps += 1;

    const response = await client.chat.completions.create({
      model,
      messages,
      tools: registry.schema(),
      tool_choice: 'auto',
      temperature: 0.3,
    });

    totalTokens += Number(response?.usage?.total_tokens ?? 0);

    const message = response?.choices?.[0]?.message;
    if (!message) throw new Error('模型返回为空');

    messages.push({
      role: 'assistant',
      content: message.content ?? '',
      tool_calls: message.tool_calls,
    });

    const calls: ToolCall[] = message.tool_calls ?? [];

    if (calls.length === 0) {
      events?.onAssistant?.((message.content ?? '').trim());
      events?.onUsage?.(totalTokens);
      return { steps, toolCalls, totalTokens, hitStepLimit: false };
    }

    for (const call of calls) {
      toolCalls += 1;

      const name = call.function?.name ?? '';
      let args: Record<string, unknown> = {};
      try {
        args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        args = { __parse_error: call.function?.arguments };
      }

      events?.onToolCall?.(name, args);

      const tool = registry.get(name);
      let output: string;

      if (!tool) {
        output = `错误：不存在名为 ${name} 的工具。可用工具：${registry.all().map((t) => t.name).join(', ')}`;
      } else {
        try {
          output = await tool.run(args, ctx);
        } catch (err) {
          output = `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
        }
      }

      events?.onToolResult?.(name, output);

      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }

  events?.onUsage?.(totalTokens);
  return { steps, toolCalls, totalTokens, hitStepLimit: true };
}
