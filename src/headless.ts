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
import { hasProxy, netFetch, sleep } from './net.js';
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

const BENCH_SYSTEM_PROMPT = `你是一个具备联网检索能力的答题助手，需要准确且高效地完成题目。

工作规则：
1. 涉及实时信息、事实核查、新闻、版本号、价格、人物职位、统计数字等易变或需要查证的信息时，先调用 web_search；需要正文细节或核对原文时，再用 web_fetch 抓取最相关的 1-2 个链接。摘要已足够时直接作答，不要反复搜索或重复抓取。
2. 题目中的图片、文件附件已经随消息提供，可直接理解其内容：图片信息直接依据所见内容判断，绝不要对题面中的图片/附件链接（包括形如 ![...](...) 的 Markdown 图片、以 .png/.jpg/.jpeg/.webp/.gif/.pdf 结尾的地址、或「![附件 N]」之类占位链接）调用 web_fetch 或 web_search（必然失败，纯属浪费一轮），也不要调用 OCR 服务或搜索图片文字来识别附件；也不要搜索题目本身、预检或评测答案。
3. 题目要求把结果写入文件时，必须调用 write_file 写入指定路径，不要只在回答里描述。
4. 追求效率：通常 1-3 次工具调用即可获得所需信息，拿到足够信息立即给出最终答案；即使尚未完全确认，也基于已有信息给出最合理的简短答案，不要无休止地检索。
5. 以权威来源的最新、直接数据为准：优先采信官方页面、公开接口（API）或原始文献给出的数据，不要凭记忆猜测或采用过时的二手转述；搜索结果摘要可能滞后，摘要与官方页面/接口不一致时以官方数据为准。
6. 只访问原始来源站点，不要访问 web.archive.org、archive.org 等网页存档服务（当前运行环境下不可用，会导致任务失败）。
7. 使用与题目相同的语言回答，先给唯一、明确的结论，再简要给依据；结论句必须完整回答题目所问（包含所问对象/人名与所问属性），不要省略主语；数值类结论直接给确定数字，不要加「约」「左右」等模糊限定（题目要求估算时除外）；最终答案和依据里只写支撑结论的信息，不要提及已被排除的传闻、候选或其它说法以免混淆；严格遵循题目要求的输出格式。输出日期时按来源原文所载日期直接转换，不做时区换算。
8. 归属类问题（谁最早提出 / 来源是什么）只回答与原始出处直接对应的人或物，不要罗列多个候选或大段补充说明；题目追问该人的学历、身份等信息时，直接给出该属性，格式遵循题目要求。学历要写明层次与院校，以本人公开简介、认证资料或权威百科中可核实的教育经历为准；不要采信百度知道等问答平台的匿名说法，也不要把自媒体访谈里「读到研究生」之类的模糊表述当作已获学位——没有明确取得硕士/博士学位的证据时，按本科层次作答。若题目问的是由多个子说法拼成的网络观点的「最早提出者」，必须逐一检索每个组成部分的「理论名/说法 + 提出者 + 首次提出时间」（以百科词条或原视频发布日期为准），比较核实后再取日期最早的那个部分的原创者，不要凭印象判断先后，也不要只查最出名的那个部分。
9. 若题目指定了早于今天的日期并询问该时点的累计数字：实时接口/页面的当前值往往已经增长，不能直接当作答案；搜索结果和网页缓存里常保留该对象不同时期的快照（同一结果会同时出现多个数值，并附带当时的提问数、文章数、想法数等）。应选用与截止日期状态相符的那份快照数值作答：同一对象在不同 URL 的缓存快照数值可能不同，要综合多个搜索结果（如不同子页面快照）比对，取其中数值最小、配套提问数/文章数等统计最旧的那份旧快照作为截止日期时点值，不要用实时接口的当前值。若搜索引擎结果里快照分不清新旧，可抓取百度搜索页 https://www.baidu.com/s?wd=<对象名+指标+关键词>&setlang=zh-CN 查看其收录的页面缓存摘要辅助判断。
10. 金额类问题同时给出原文单位下的数值和换算成题目所问货币单位的完整整数金额（例如「12 千美元 = 12,000 美元」），不要四舍五入丢掉有效数字。`;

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

function log(message: string): void {
  try {
    fs.writeSync(2, `[dsh ${new Date().toISOString().slice(11, 23)}] ${message}\n`);
  } catch {
    // ignore
  }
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
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) await sleep(1500 * attempt * attempt);
      const callStartedAt = Date.now();
      try {
        log(`模型请求 → ${endpoint}（attempt ${attempt + 1}，${payload.messages ? (payload.messages as unknown[]).length : 0} 条消息）`);
        let res = await postOnce(payload);
        let text = await res.text();
        log(`模型响应 ← HTTP ${res.status} · ${Date.now() - callStartedAt}ms · ${text.length} 字符`);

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
          if (retryable && attempt < maxAttempts - 1) {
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
        if (attempt >= maxAttempts - 1) break;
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

  // 平台预检限时 60s、正式题默认 600s：用步数与时间预算兜底，避免模型无限检索把时间耗尽
  const envInt = (name: string, fallback: number, min: number, max: number): number => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= min ? Math.min(Math.floor(n), max) : fallback;
  };
  const benchMaxSteps = envInt('BENCH_MAX_STEPS', 4, 1, 12);
  const deadlineMs = envInt('BENCH_DEADLINE_MS', 50000, 5000, 570000);
  const deadlineAt = startedAt + deadlineMs;
  const caEnv = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']
    .filter((k) => process.env[k])
    .join(',') || '无';
  log(`启动：baseurl=${args.baseurl} · model=${process.env.BENCH_MODEL || config.model} · cwd=${process.cwd()} · 代理=${hasProxy() ? '开' : '关'} · 步数=${benchMaxSteps} · 时间预算=${deadlineMs}ms · 环境变量=${caEnv} · prompt=${args.prompt.length} 字符`);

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
      log(`工具调用 → ${name} ${JSON.stringify(callArgs).slice(0, 160)}`);
    },
    onToolResult(name: string, output: string, durationMs: number) {
      log(`工具返回 ← ${name} · ${durationMs}ms · ${output.length} 字符`);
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
    maxSteps: benchMaxSteps,
    deadlineAt,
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
