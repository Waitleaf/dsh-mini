import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { runAgent, type ChatMessage } from './agent.js';
import { assertReady, client } from './llm.js';
import { config } from './config.js';
import { ToolRegistry } from './tools/registry.js';
import { webSearch } from './tools/web-search.js';
import { webFetch } from './tools/web-fetch.js';
import { allBackends } from './search/fusion.js';

import {
  banner,
  promptMark,
  statusLine,
  toolCallLine,
  toolResultLine,
  dim,
  bold,
  cyan,
  yellow,
} from './ui.js';

const SYSTEM_PROMPT = `你是一个具备联网能力的检索型助手。

工作规则：
1. 涉及实时信息、事实核查、新闻、版本号、价格、人物职位等易变信息时，必须先调用 web_search，不要凭记忆作答。
2. 搜索结果通常只有标题与摘要。回答需要具体细节时，用 web_fetch 抓取其中最相关的 1-2 个 URL 再作答。
3. 回答末尾用「来源：」列出实际引用过的 URL，不要编造链接。
4. 检索不到或结果不相关时，直接说明「未能检索到可靠信息」，不要猜测。
5. 使用中文回答，先给结论，再给依据，保持简洁。`;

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

  banner({
    model,
    backends: allBackends.filter((b) => b.available()).map((b) => b.name),
    tools: registryNames(),
    stream: config.stream,
  });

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
      input = (await rl.question(`\n${promptMark()}`)).trim();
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
          console.log('');
          for (const [cmd, desc] of [
            ['/help', '显示帮助'],
            ['/tools', '列出已注册工具'],
            ['/model <name>', `切换模型（当前 ${model}）`],
            ['/clear', '清空对话并重置上下文'],
            ['/exit', '退出'],
          ]) {
            console.log(`  ${cyan(cmd.padEnd(14))} ${dim(desc)}`);
          }
          console.log('');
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
            console.log(toolCallLine(name, preview.length > 160 ? `${preview.slice(0, 160)}…` : preview));
          },
          onToolResult(name, output, durationMs) {
            const firstLine = output.split('\n').find((l) => l.trim()) ?? '';
            const took = durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
            console.log(toolResultLine(name, output.length, took, `${firstLine.slice(0, 90)}…`));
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

      console.log('');
      console.log(
        statusLine(
          `完成：${result.steps} 轮 · ${result.toolCalls} 次工具调用 · ${result.totalTokens} tokens`,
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
