import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import {
  runAgent,
  type AgentEvents,
  type ChatClient,
  type ChatMessage,
} from './agent.js';
import { netFetch, sleep } from './net.js';
import { ToolRegistry, type ToolContext } from './tools/registry.js';
import { webSearch } from './tools/web-search.js';
import { webFetch } from './tools/web-fetch.js';
import { createWriteFileTool } from './tools/write-file.js';

/**
 * Harness Bench 无头入口（Agent 适配层）。
 *
 * 契约（见 bench.ainami.tech:3072 #docs/agent）：
 *   dsh --baseurl "<模型网关>" --key "<临时凭据>" prompt "<题目文本>"
 *
 *   1. 固定接收 6 个参数，三组必填、顺序固定，不读 stdin、不需要 TTY；
 *   2. 向 --baseurl 下的 /chat/completions 发非流式 POST，
 *      Authorization: Bearer <--key>，模型由平台指定；
 *   3. 所有出站请求继承 HTTP(S)_PROXY 与临时 CA（见 net.ts）；
 *   4. stdout 用 <hb_result>...</hb_result> 包一个 JSON：
 *        { "answer": "...", "outputs": [{ "path", "content" }], "trace": "/abs/x.jsonl" }
 *   5. 轨迹每行一条 JSON：seq 从 0 连续、turn 从 1（系统提示 0）、
 *      time 为毫秒时间戳、role 为 system/user/assistant/tool，工具行带
 *      name / arguments(对象) / result / end_time；
 *   6. 成功退出码 0，失败写 stderr 并以非 0 退出。
 */

const BENCH_SYSTEM_PROMPT = `你是一个具备联网检索能力的答题助手，目标是准确、高效地完成用户给出的任务。

工作规则：
1. 涉及实时信息、事实核查、新闻、版本号、价格、人物职位、统计数字等易变或需要查证的信息时，必须先调用 web_search 检索，不要凭记忆作答。
2. web_search 只返回标题与摘要。回答需要具体细节、原文或核对事实时，用 web_fetch 抓取其中最相关的 1-2 个 URL 再作答。
3. 题目包含图片或文件附件链接时，先理解附件内容再作答。
4. 题目要求把结果写入文件时，必须调用 write_file 保存到指定路径，不要只在回答里描述。
5. 使用与题目相同的语言回答：先给结论，再给依据，简洁准确；不要编造未经验证的信息或链接。
6. 信息不足或检索不到时直接说明「未能确认」，不要猜测。`;

const MAX_ANSWER_CHARS = 900_000;
const MAX_TRACE_RESULT_CHARS = 4000;

interface Args {
  baseurl: string;
  key: string;
  prompt: string;
}

function die(message: string, code = 1): never {
  try {
    fs.writeSync(2, `[dsh] ${message}\n`);
  } catch {
    // ignore
  }
  process.exit(code);
}

/** 严格解析固定参数：--baseurl <v> --key <v> prompt <text>（允许顺序浮动，但不接受多余参数） */
function parseArgs(argv: string[]): Args {
  const found: Partial<Args> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--baseurl' || token === '--key') {
      const value = argv[i + 1];
      if (value === undefined) die(`参数 ${token} 缺少取值`, 2);
      if (token === '--baseurl') found.baseurl = value;
      else found.key = value;
      i += 1;
    } else if (token === 'prompt') {
      const value = argv[i + 1];
      if (value === undefined) die('参数 prompt 缺少取值', 2);
      found.prompt = value;
      i += 1;
    } else {
      die(`未知参数: ${token}`, 2);
    }
  }
  if (!found.baseurl) die('缺少 --baseurl', 2);
  if (!found.key) die('缺少 --key', 2);
  if (found.prompt === undefined) die('缺少 prompt', 2);
  return { baseurl: found.baseurl, key: found.key, prompt: found.prompt };
}

/* ------------------------------------------------------------------ *
 * 平台模型客户端（非流式）
 * ------------------------------------------------------------------ */

function makeBenchClient(baseurl: string, key: string): ChatClient {
  const raw = baseurl.replace(/\/+$/, '');
  const endpoint = /\/chat\/completions$/i.test(raw) ? raw : `${raw}/chat/completions`;

  const postOnce = async (payload: Record<string, unknown>): Promise<Response> => {
    return netFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ stream: false, ...payload }),
      signal: AbortSignal.timeout(120_000),
    });
  };

  const redact = (s: string): string => (key ? s.split(key).join('***') : s);

  const postJson = async (payload: Record<string, unknown>): Promise<any> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(700 * attempt);
      try {
        let res = await postOnce(payload);
        let text = await res.text();

        // 个别网关不接受客户端传 model 字段：仅在明确是模型名相关的 400 时去掉重试一次
        if (res.status === 400 && 'model' in payload && /model/i.test(text)) {
          const withoutModel = { ...payload };
          delete withoutModel.model;
          res = await postOnce(withoutModel);
          text = await res.text();
        }

        if (!res.ok) {
          const msg = redact(text.replace(/\s+/g, ' ').slice(0, 400));
          const retryable = res.status === 429 || res.status >= 500;
          const error = new Error(`模型网关 HTTP ${res.status}: ${msg}`);
          if (retryable && attempt < 2) {
            lastError = error;
            continue;
          }
          throw error;
        }

        return JSON.parse(text);
      } catch (err) {
        lastError = err;
        const message = err instanceof Error ? err.message : String(err);
        if (/模型网关 HTTP 4\d\d/.test(message)) throw err;
        if (attempt >= 2) break;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(redact(`请求模型网关失败: ${message}`));
  };

  return {
    chat: {
      completions: {
        create: (body: Record<string, unknown>) => postJson(body),
      },
    },
  };
}

/* ------------------------------------------------------------------ *
 * 轨迹（客户端 Trace）
 * ------------------------------------------------------------------ */

type TraceRow =
  | {
      seq: number;
      turn: number;
      time: number;
      role: 'system' | 'user' | 'context' | 'assistant';
      content: string;
    }
  | {
      seq: number;
      turn: number;
      time: number;
      role: 'tool';
      name: string;
      arguments: Record<string, unknown>;
      result: string;
      end_time: number;
    };

function toPlainObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value: value === undefined ? null : value };
}

function clip(text: string, max: number): string {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…(已截断，原长 ${s.length} 字符)`;
}

/**
 * 题目里的附件链接带签名，轨迹里只保留附件编号。
 * 例如 ![附件 1](https://...?sig=xxx) → ![附件 1]
 */
export function redactAttachmentLinks(text: string): string {
  const isAttachment = (label: string): boolean => /附件\s*\d+|attachment/i.test(label);
  return text
    .replace(/!\[([^\]]*)\]\(\s*[a-z][a-z0-9+.-]*:\/\/[^)\s]*\s*\)/gi, (m, label: string) =>
      isAttachment(label) ? `![${label.trim()}]` : m,
    )
    .replace(/\[([^\]]+)\]\(\s*[a-z][a-z0-9+.-]*:\/\/[^)\s]*\s*\)/gi, (m, label: string) =>
      isAttachment(label) ? `[${label.trim()}]` : m);
}

/** 带签名的临时链接（附件 / 预签名 URL）在轨迹中一律省略查询参数 */
const SIGNED_URL =
  /https?:\/\/[^\s"'<>\\]+?(?:X-Amz-Signature|X-Amz-Credential|auth_key|Signature|signature|Expires|expires|token|sig)=[^\s"'<>\\]*/gi;

export function stripSignedLinks(text: string): string {
  return redactAttachmentLinks(text).replace(SIGNED_URL, '[已省略签名链接]');
}

function writeTrace(rows: TraceRow[], secret: string): string {
  const lines = rows.map((row) => {
    let line = JSON.stringify(row);
    if (secret) line = line.split(secret).join('***');
    line = stripSignedLinks(line);
    return line;
  });

  const fileName = `dsh_trace_${process.pid}.jsonl`;
  const candidates = [path.resolve(process.cwd(), fileName), path.join(os.tmpdir(), fileName)];
  for (const file of candidates) {
    try {
      fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
      return file;
    } catch {
      // 换下一个候选位置
    }
  }
  throw new Error('无法写入轨迹文件');
}

/* ------------------------------------------------------------------ *
 * 主流程
 * ------------------------------------------------------------------ */

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const startedAt = Date.now();

  // 产物记录：write_file 写入的相对路径 → 最新文本
  const written = new Map<string, string>();
  const registry = new ToolRegistry();
  registry
    .register(webSearch)
    .register(webFetch)
    .register(createWriteFileTool((rel, content) => written.set(rel, content)));

  const ctx: ToolContext = {
    searchCount: config.searchCount,
    fetchMaxChars: config.fetchMaxChars,
  };

  const client = makeBenchClient(args.baseurl, args.key);

  type TraceRowInput =
    | {
        turn: number;
        time: number;
        role: 'system' | 'user' | 'context' | 'assistant';
        content: string;
      }
    | {
        turn: number;
        time: number;
        role: 'tool';
        name: string;
        arguments: Record<string, unknown>;
        result: string;
        end_time: number;
      };

  const rows: TraceRow[] = [];
  let seq = 0;
  const pushRow = (row: TraceRowInput): void => {
    rows.push({ seq, ...row });
    seq += 1;
  };

  pushRow({ turn: 0, time: startedAt, role: 'system', content: BENCH_SYSTEM_PROMPT });
  pushRow({ turn: 1, time: startedAt, role: 'user', content: redactAttachmentLinks(args.prompt) });

  let pendingTool: { name: string; args: Record<string, unknown>; startedAt: number } | null = null;
  let finalAnswer = '';
  let stepCount = 0;
  let toolCallCount = 0;

  const events: AgentEvents = {
    onAssistant(text: string) {
      finalAnswer = text;
      pushRow({ turn: 1, time: Date.now(), role: 'assistant', content: clip(text, MAX_TRACE_RESULT_CHARS * 4) });
    },
    onToolCall(name: string, callArgs: Record<string, unknown>) {
      pendingTool = { name, args: toPlainObject(callArgs), startedAt: Date.now() };
    },
    onToolResult(name: string, output: string, durationMs: number) {
      const started = pendingTool?.startedAt ?? Date.now() - durationMs;
      const callArgs = pendingTool?.args ?? {};
      // 模型发起工具调用时的那条 assistant 消息（仅调用工具，正文为空）
      pushRow({ turn: 1, time: started, role: 'assistant', content: '' });
      pushRow({
        turn: 1,
        time: started,
        role: 'tool',
        name,
        arguments: callArgs,
        result: clip(output, MAX_TRACE_RESULT_CHARS),
        end_time: started + Math.max(0, Math.round(durationMs)),
      });
      pendingTool = null;
      toolCallCount += 1;
    },
  };

  const messages: ChatMessage[] = [
    { role: 'system', content: BENCH_SYSTEM_PROMPT },
    { role: 'user', content: args.prompt },
  ];

  const result = await runAgent({
    client,
    model: process.env.BENCH_MODEL || config.model,
    messages,
    registry,
    ctx,
    maxSteps: config.maxSteps,
    stream: false,
    finalizeOnLimit: true,
    events,
  });
  stepCount = result.steps;

  const tracePath = writeTrace(rows, args.key);

  // 产物清单：只提交本次 write_file 真实写出的普通文件
  const outputs: { path: string; content: string }[] = [];
  for (const [rel, content] of written) {
    if (outputs.length >= 100) break;
    const abs = path.resolve(process.cwd(), rel);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    const oneLine = content.replace(/\s+/g, ' ').trim();
    const summary = `由 write_file 写入的文本文件，共 ${content.length} 字符${oneLine ? `：${oneLine.slice(0, 120)}` : ''}`;
    outputs.push({ path: rel, content: summary });
  }

  const answer = (finalAnswer || '').trim().slice(0, MAX_ANSWER_CHARS) || '未能确认答案。';

  const payload = {
    answer,
    outputs,
    trace: tracePath,
  };

  fs.writeSync(
    1,
    `\n<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`,
  );
  fs.writeSync(
    2,
    `[dsh] 完成：${stepCount} 轮模型调用 · ${toolCallCount} 次工具调用 · ${result.totalTokens} tokens · ${Date.now() - startedAt}ms\n`,
  );
  process.exit(0);
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  die(`执行失败：${message.replace(/\s+/g, ' ').slice(0, 800)}`);
});
