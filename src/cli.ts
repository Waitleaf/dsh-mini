import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { runAgent, type ChatMessage } from './agent.js';
import { assertReady, client } from './llm.js';
import { config } from './config.js';
import { ToolRegistry } from './tools/registry.js';
import { webSearch } from './tools/web-search.js';
import { webFetch } from './tools/web-fetch.js';
import { allBackends } from './search/fusion.js';

/* ------------------------------------------------------------------ *
 * 终端着色（不引依赖，省一个包）
 * ------------------------------------------------------------------ */

const paint = (code: string) => (s: string) => `\x1b[${code}m${s}\x1b[0m`;
const dim = paint('2');
const cyan = paint('36');
const green = paint('32');
const yellow = paint('33');
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

const SYSTEM_PROMPT = `你是一个具备联网能力的检索型助手。

工作规则：
1. 涉及实时信息、事实核查、新闻、版本号、价格、人物职位等易变信息时，必须先调用 web_search，不要凭记忆作答。
2. 搜索结果通常只有标题与摘要。回答需要具体细节时，用 web_fetch 抓取其中最相关的 1-2 个 URL 再作答。
3. 回答末尾用「来源：」列出实际引用过的 URL，不要编造链接。
4. 检索不到或结果不相关时，直接说明「未能检索到可靠信息」，不要猜测。
5. 使用中文回答，先给结论，再给依据，保持简洁。`;

function banner(model: string): void {
  const backends = allBackends.filter((b) => b.available()).map((b) => b.name);
  console.log('');
  console.log(bold('  dsh-mini') + dim('  · 最小形态 agent（架构参考 deepseek-harness）'));
  console.log(dim(`  模型    ${model}`));
  console.log(dim(`  搜索源  ${backends.length ? backends.join(' + ') : '无（请配置搜索后端）'}`));
  console.log(dim(`  工具    ${registryNames().join(', ')}`));
  console.log(dim(`  输出    ${config.stream ? '流式（逐字）' : '整包'}`));
  console.log(dim('  输入 /help 查看命令，/exit 退出'));
  console.log('');
}

let registryRef: ToolRegistry;

function registryNames(): string[] {
  return registryRef ? registryRef.all().map((t) => t.name) : [];
}

async function main(): Promise<void> {
  assertReady();

  const registry = new ToolRegistry();
  registry.register(webSearch).register(webFetch);
  registryRef = registry;

  const ctx = {
    searchCount: config.searchCount,
    fetchMaxChars: config.fetchMaxChars,
  };

  let model = config.model;
  const history: ChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];

  banner(model);

  const rl = readline.createInterface({ input: stdin, output: stdout });

  const shutdown = () => {
    console.log(dim('\n再见。'));
    rl.close();
    process.exit(0);
  };
  rl.on('SIGINT', shutdown);

  for (;;) {
    let input = '';
    try {
      input = (await rl.question(green('\n› '))).trim();
    } catch {
      shutdown();
      return;
    }

    if (!input) continue;

    if (input.startsWith('/')) {
      const [cmd, ...rest] = input.split(/\s+/);
      switch (cmd) {
        case '/exit':
        case '/quit':
          shutdown();
          return;
        case '/help':
          console.log(dim(`
  /help            显示帮助
  /tools           列出已注册工具
  /model <name>    切换模型（当前 ${model}）
  /clear           清空对话并重置上下文
  /exit            退出
`));
          continue;
        case '/tools':
          for (const t of registry.all()) {
            console.log(`  ${bold(t.name)}  ${dim(t.description.slice(0, 60))}...`);
          }
          continue;
        case '/model':
          if (rest[0]) {
            model = rest[0];
            console.log(dim(`  已切换模型：${model}`));
          } else {
            console.log(dim(`  当前模型：${model}`));
          }
          continue;
        case '/clear':
          history.length = 0;
          history.push({ role: 'system', content: SYSTEM_PROMPT });
          console.log(dim('  上下文已清空'));
          continue;
        default:
          console.log(yellow(`  未知命令：${cmd}，输入 /help 查看`));
          continue;
      }
    }

    history.push({ role: 'user', content: input });

    // 流式渲染时，正文已经在 onTextDelta 里逐字打完了，
    // 用一个标记避免 onAssistant 再重复打印一遍。
    let streamed = false;
    let reasoningStarted = false;

    try {
      const result = await runAgent({
        client: client as any,
        model,
        messages: history,
        registry,
        ctx,
        maxSteps: config.maxSteps,
        stream: config.stream,
        events: {
          onToolCall(name, args) {
            const preview = JSON.stringify(args);
            console.log(dim(`  ⚙ ${name} ${preview.length > 160 ? `${preview.slice(0, 160)}…` : preview}`));
          },
          onToolResult(name, output, durationMs) {
            const firstLine = output.split('\n').find((l) => l.trim()) ?? '';
            const took = durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
            console.log(
              dim(`  ↳ ${name} 返回 ${output.length} 字符 · ${took} | ${firstLine.slice(0, 100)}…`),
            );
          },
          onReasoningDelta(delta) {
            if (!config.showReasoning) return;
            if (!reasoningStarted) {
              stdout.write(dim('\n  ⋯ '));
              reasoningStarted = true;
            }
            stdout.write(dim(delta.replace(/\n/g, '\n  ')));
          },
          onTextDelta(delta) {
            if (!streamed) {
              stdout.write('\n\n');
              streamed = true;
            }
            stdout.write(delta);
          },
          onAssistant(text) {
            // 流式已打完正文，这里只补一个换行
            if (streamed) {
              stdout.write('\n');
              return;
            }
            console.log('');
            console.log(text || dim('（模型没有给出文本内容）'));
          },
        },
      });

      console.log(
        dim(
          `\n  完成：${result.steps} 轮 · ${result.toolCalls} 次工具调用 · ${result.totalTokens} tokens`,
        ),
      );

      if (result.hitStepLimit) {
        console.log(
          yellow(
            `  ⚠ 已用完 ${config.maxSteps} 轮工具预算，以上为强制收尾的归纳结果（可能不完整）`,
          ),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(yellow(`  ✗ 请求失败：${message}`));
      console.log(dim('    排查建议：检查 DEEPSEEK_API_KEY 是否有效、模型名是否正确（deepseek-flash / deepseek-v4-pro）'));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
