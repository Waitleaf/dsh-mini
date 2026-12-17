/**
 * 无头入口（Harness Bench Agent 契约）离线自测。
 *
 * 用本机假网关 + 假 HTTP 代理模拟 Runner 的调用方式：
 *   - 校验 --baseurl/--key/prompt 解析、非流式请求、Bearer 鉴权
 *   - 校验所有请求确实经 HTTP_PROXY 发出
 *   - 校验 <hb_result> 输出、outputs、trace.jsonl 的字段与约束
 *   - 校验附件签名链接在轨迹中被脱敏、临时凭据不出现在任何输出里
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'dist', 'headless.js');

if (!fs.existsSync(entry)) {
  console.log('先编译 TypeScript ...');
  const build = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
    cwd: root,
    stdio: 'inherit',
  });
  if (build.status !== 0) process.exit(1);
}

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ---------------------------- 假模型网关 ---------------------------- */

const seenRequests: { auth: string; body: any }[] = [];
const gateway = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    seenRequests.push({ auth: String(req.headers.authorization ?? ''), body });
    const first = seenRequests.length === 1;
    const json = first
      ? {
          id: 'chatcmpl-1',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({ path: 'answer.txt', content: '42' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { total_tokens: 12 },
        }
      : {
          id: 'chatcmpl-2',
          object: 'chat.completion',
          choices: [
            { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '42' } },
          ],
          usage: { total_tokens: 20 },
        };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  });
});

/* ---------------------------- 假 HTTP 代理 ---------------------------- */

let proxyHits = 0;
const proxy = http.createServer((req, res) => {
  proxyHits += 1;
  let target: URL;
  try {
    target = new URL(req.url ?? '');
  } catch {
    res.writeHead(400);
    res.end('bad proxy request');
    return;
  }
  const headers = { ...req.headers, host: target.host };
  const upstream = http.request(
    { hostname: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    res.writeHead(502);
    res.end('upstream error');
  });
  req.pipe(upstream);
});

// undici 的 ProxyAgent 对所有目标都先用 CONNECT 建隧道（443/80 一致）
proxy.on('connect', (req, clientSocket, head) => {
  proxyHits += 1;
  const [host, portRaw] = String(req.url ?? '').split(':');
  const upstream = net.connect(Number(portRaw) || 80, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head?.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => clientSocket.end());
  clientSocket.on('error', () => upstream.destroy());
});

await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const gatewayPort = (gateway.address() as { port: number }).port;
const proxyPort = (proxy.address() as { port: number }).port;

/* ---------------------------- 运行 Agent ---------------------------- */

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-headless-'));
const prompt =
  '核对发票附件并求 19 与 23 的和，把结果写入 answer.txt。\n' +
  '![附件 1](https://example.com/invoice.png?X-Amz-Signature=SECRET_SIG)\n' +
  '[附件 2](https://example.com/items.csv?token=SECRET_TOKEN)';
const secretKey = 'sk-test-secret-key-123';

const child = spawn(
  process.execPath,
  [
    entry,
    '--baseurl',
    `http://127.0.0.1:${gatewayPort}/v1`,
    '--key',
    secretKey,
    'prompt',
    prompt,
  ],
  {
    cwd: workDir,
    env: {
      ...process.env,
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      http_proxy: `http://127.0.0.1:${proxyPort}`,
      https_proxy: `http://127.0.0.1:${proxyPort}`,
      NO_PROXY: '',
      no_proxy: '',
    },
  },
);

let stdout = '';
let stderr = '';
child.stdout.on('data', (c) => (stdout += c));
child.stderr.on('data', (c) => (stderr += c));
const exitCode: number | null = await new Promise((resolve) => {
  const timer = setTimeout(() => {
    child.kill();
    resolve(-1);
  }, 20_000);
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve(code);
  });
});

/* ---------------------------- 断言 ---------------------------- */

check('退出码为 0', exitCode === 0, `exit=${exitCode} stderr=${stderr.slice(0, 200)}`);

const open = stdout.indexOf('<hb_result>');
const close = stdout.indexOf('</hb_result>');
check('stdout 恰好一组 <hb_result> 标记', open >= 0 && close > open && stdout.indexOf('<hb_result>', open + 1) === -1 && stdout.indexOf('</hb_result>', close + 1) === -1);

let payload: any = null;
try {
  payload = JSON.parse(stdout.slice(open + '<hb_result>'.length, close).trim());
} catch {
  payload = null;
}
check('标记内是单个 JSON 对象', Boolean(payload && typeof payload === 'object' && !Array.isArray(payload)));

check('answer 为字符串且非空', typeof payload?.answer === 'string' && payload.answer.trim().length > 0, String(payload?.answer));
check('answer 内容正确', payload?.answer === '42', String(payload?.answer));
check('outputs 为数组且声明了 answer.txt', Array.isArray(payload?.outputs) && payload.outputs.length === 1 && payload.outputs[0]?.path === 'answer.txt' && typeof payload.outputs[0]?.content === 'string' && payload.outputs[0].content.trim().length > 0);
check('产物文件确实写出且内容正确', fs.existsSync(path.join(workDir, 'answer.txt')) && fs.readFileSync(path.join(workDir, 'answer.txt'), 'utf8') === '42');

const tracePath = String(payload?.trace ?? '');
check('trace 为绝对路径且存在', path.isAbsolute(tracePath) && tracePath.endsWith('.jsonl') && fs.existsSync(tracePath), tracePath);

if (fs.existsSync(tracePath)) {
  const raw = fs.readFileSync(tracePath, 'utf8');
  const lines = raw.split('\n').filter((l) => l.length > 0);
  let rows: any[] = [];
  let parseOk = true;
  try {
    rows = lines.map((l) => JSON.parse(l));
  } catch {
    parseOk = false;
  }
  check('轨迹每行都是合法 JSON', parseOk && lines.length >= 3, `lines=${lines.length}`);
  check('seq 从 0 连续编号', rows.every((r, i) => r.seq === i));
  check('turn：系统提示为 0，其余从 1 开始', rows[0]?.role === 'system' && rows[0]?.turn === 0 && rows.slice(1).every((r) => r.turn === 1));
  check('time 为毫秒时间戳', rows.every((r) => Number.isInteger(r.time) && r.time > 1_600_000_000_000));

  const plainKeys = ['seq', 'turn', 'time', 'role', 'content'];
  const toolKeys = ['seq', 'turn', 'time', 'role', 'name', 'arguments', 'result', 'end_time'];
  check(
    '轨迹字段无多余项',
    rows.every((r) => {
      const allowed = r.role === 'tool' ? toolKeys : plainKeys;
      return Object.keys(r).every((k) => allowed.includes(k)) && allowed.every((k) => k in r);
    }),
  );
  check(
    '工具行 name/arguments/result/end_time 合规',
    rows.filter((r) => r.role === 'tool').every((r) => typeof r.name === 'string' && r.arguments && typeof r.arguments === 'object' && !Array.isArray(r.arguments) && typeof r.result === 'string' && Number.isInteger(r.end_time) && r.end_time >= r.time),
  );
  check('包含 write_file 工具调用记录', rows.some((r) => r.role === 'tool' && r.name === 'write_file'));
  check('轨迹中附件签名链接已脱敏', raw.includes('![附件 1]') && raw.includes('[附件 2]') && !raw.includes('SECRET_SIG') && !raw.includes('SECRET_TOKEN'));
  check('轨迹中不含临时凭据', !raw.includes(secretKey));
}

check('stdout/stderr 不含临时凭据', !stdout.includes(secretKey) && !stderr.includes(secretKey));
check('网关收到 2 次请求（非流式）', seenRequests.length === 2 && seenRequests.every((r) => r.body.stream === false));
check('Bearer 鉴权头正确', seenRequests.every((r) => r.auth === `Bearer ${secretKey}`));
check('请求携带工具声明（含 write_file/web_search/web_fetch）', Array.isArray(seenRequests[0]?.body?.tools) && ['write_file', 'web_search', 'web_fetch'].every((n) => seenRequests[0].body.tools.some((t: any) => t?.function?.name === n)));
check('请求确实经过 HTTP_PROXY', proxyHits >= 2, `proxyHits=${proxyHits}`);

gateway.close();
proxy.close();
fs.rmSync(workDir, { recursive: true, force: true });

console.log(failures === 0 ? '\n无头契约自测全部通过 ✅' : `\n失败 ${failures} 项 ❌`);
process.exit(failures === 0 ? 0 : 1);
