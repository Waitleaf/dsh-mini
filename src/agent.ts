import type { ToolContext, ToolRegistry } from './tools/registry.js';

/** 达到步数上限时的收尾提示：禁止再调工具，只做归纳 */
const FINALIZE_HINT =
  '已达到本次允许的工具调用上限。请立即停止调用工具，仅基于上面已经获得的信息给出最终回答；' +
  '信息不足的地方直接说明「未能确认」，不要编造。';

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
  /** 流式文本增量（逐 token 到达），开启 stream 后才会触发 */
  onTextDelta?(delta: string): void;
  /** 流式思维链增量（DeepSeek 的 reasoning_content），仅在模型支持时触发 */
  onReasoningDelta?(delta: string): void;
  onToolCall?(name: string, args: Record<string, unknown>): void;
  onToolResult?(name: string, output: string, durationMs: number): void;
  onUsage?(totalTokens: number): void;
}

export interface RunOptions {
  client: ChatClient;
  model: string;
  messages: ChatMessage[];
  registry: ToolRegistry;
  ctx: ToolContext;
  maxSteps: number;
  /** 是否用 SSE 流式获取回答，默认走非流式 */
  stream?: boolean;
  /** 撞到 maxSteps 时是否强制收尾出一版答案，默认 true */
  finalizeOnLimit?: boolean;
  /** 绝对时间截止点（毫秒时间戳）：超过后不再发起工具调用，直接进入收尾 */
  deadlineAt?: number;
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
 * 流式响应聚合
 *
 * stream=true 时，content 与 reasoning_content 是逐块到达的，
 * tool_calls 更是按 index 切片下发（id 在第一块、参数分多块）。
 * 这里负责把碎片拼回一条完整的 assistant 消息——拼不回去，
 * 下一轮回填给模型的上下文就是残缺的。
 * ------------------------------------------------------------------ */

interface StreamAccumulator {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usageTokens: number;
}

async function consumeStream(
  stream: AsyncIterable<any>,
  events?: AgentEvents,
): Promise<StreamAccumulator> {
  let content = '';
  let reasoning = '';
  let usageTokens = 0;
  const slots: { id: string; name: string; args: string }[] = [];

  for await (const chunk of stream) {
    // 用量只出现在最后一块（前提是请求里带了 stream_options.include_usage）
    const usage = chunk?.usage;
    if (usage && typeof usage.total_tokens === 'number') usageTokens = usage.total_tokens;

    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) continue;

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      events?.onReasoningDelta?.(delta.reasoning_content);
    }

    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      events?.onTextDelta?.(delta.content);
    }

    for (const part of delta.tool_calls ?? []) {
      const index = Number.isFinite(part?.index) ? Number(part.index) : 0;
      while (slots.length <= index) slots.push({ id: '', name: '', args: '' });
      const slot = slots[index]!;
      if (part?.id) slot.id = part.id;
      // name 整段一次性下发，覆盖写可避免某些网关重复下发的拼接错误
      if (part?.function?.name) slot.name = part.function.name;
      // arguments 是分片下发的 JSON 字符串，必须累加
      if (part?.function?.arguments) slot.args += part.function.arguments;
    }
  }

  const toolCalls: ToolCall[] = slots
    .filter((s) => s.name)
    .map((s, i) => ({
      id: s.id || `call_stream_${i}_${Date.now()}`,
      type: 'function' as const,
      function: { name: s.name, arguments: s.args || '{}' },
    }));

  return { content, reasoning, toolCalls, usageTokens };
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
  const {
    client,
    model,
    messages,
    registry,
    ctx,
    maxSteps,
    stream = false,
    finalizeOnLimit = true,
    deadlineAt,
    events,
  } = options;

  let steps = 0;
  let toolCalls = 0;
  let totalTokens = 0;
  let hitDeadline = false;

  /** 最近一次模型请求的耗时，用于截止时间前动态预留收尾预算 */
  let lastCallMs = 0;

  /** 一次模型请求，自动处理流式 / 非流式差异 */
  const callModel = async (body: Record<string, unknown>) => {
    const callStartedAt = Date.now();
    let message: { content?: string | null; tool_calls?: ToolCall[] } | undefined;
    let tokens = 0;

    if (stream) {
      const response = await client.chat.completions.create({
        ...body,
        stream: true,
        stream_options: { include_usage: true },
      });

      // 个别网关会无视 stream=true 直接返回整包，这里做兼容而不是崩掉
      if (response && typeof (response as any)[Symbol.asyncIterator] === 'function') {
        const agg = await consumeStream(response as AsyncIterable<any>, events);
        tokens = agg.usageTokens;
        message = { content: agg.content, tool_calls: agg.toolCalls };
      } else {
        tokens = Number(response?.usage?.total_tokens ?? 0);
        message = response?.choices?.[0]?.message;
      }
    } else {
      const response = await client.chat.completions.create(body);
      tokens = Number(response?.usage?.total_tokens ?? 0);
      message = response?.choices?.[0]?.message;
    }

    if (!message) throw new Error('模型返回为空');
    lastCallMs = Date.now() - callStartedAt;
    return { message, tokens };
  };

  while (steps < maxSteps) {
    if (deadlineAt) {
      const remaining = deadlineAt - Date.now();
      // 剩余时间不够「再来一轮 + 收尾」时，直接进入收尾，避免被平台超时杀掉
      const reserve = steps === 0 ? 0 : lastCallMs * 2 + 2000;
      if (remaining <= reserve) {
        hitDeadline = true;
        break;
      }
    }
    steps += 1;

    const { message, tokens } = await callModel({
      model,
      messages,
      tools: registry.schema(),
      tool_choice: 'auto',
      temperature: 0.3,
    });

    totalTokens += tokens;

    const calls: ToolCall[] = message.tool_calls ?? [];

    messages.push(
      calls.length > 0
        ? { role: 'assistant', content: message.content ?? '', tool_calls: calls }
        : { role: 'assistant', content: message.content ?? '' },
    );

    if (calls.length === 0) {
      events?.onAssistant?.((message.content ?? '').trim());
      events?.onUsage?.(totalTokens);
      return { steps, toolCalls, totalTokens, hitStepLimit: false };
    }

    for (const call of calls) {
      if (deadlineAt && Date.now() >= deadlineAt) {
        hitDeadline = true;
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: '（已到本次时间预算，跳过该工具调用）',
        });
        continue;
      }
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
      const startedAt = Date.now();

      if (!tool) {
        output = `错误：不存在名为 ${name} 的工具。可用工具：${registry.all().map((t) => t.name).join(', ')}`;
      } else {
        try {
          output = await tool.run(args, ctx);
        } catch (err) {
          output = `工具执行失败：${err instanceof Error ? err.message : String(err)}`;
        }
      }

      events?.onToolResult?.(name, output, Date.now() - startedAt);

      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }

  // 撞到步数上限时不要空手而归。
  // 实测模型很容易连续抓七八个页面把预算烧光却一个字都没答，
  // 因此这里追加一条「别再调工具」的提示，用不带 tools 的请求逼它基于已有信息收尾。
  if (finalizeOnLimit) {
    try {
      const { message, tokens } = await callModel({
        model,
        messages: [...messages, { role: 'user', content: FINALIZE_HINT }],
        temperature: 0.3,
      });
      totalTokens += tokens;
      events?.onAssistant?.((message.content ?? '').trim());
    } catch {
      // 收尾失败不影响前面已执行的结果，由调用方按 hitStepLimit 提示
    }
  }

  events?.onUsage?.(totalTokens);
  return { steps, toolCalls, totalTokens, hitStepLimit: hitDeadline || steps >= maxSteps };
}
