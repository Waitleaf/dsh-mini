# dsh-mini

最小形态的 agent：**命令行聊天 + web-search + web-fetch**。

架构参考 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的核心设计（agent 循环、工具注册表、插件化工具），**代码为自行实现**，不包含 dsh 源码。

---

## 1. 它做什么

在终端里和模型对话，模型可以自主决定：

- 调用 `web_search` 联网检索（**并发多个后端 + 跨源去重 + RRF 融合排序**）
- 调用 `web_fetch` 抓取网页正文（**本地提取 + 官方 API 兜底**）
- 多轮工具调用后给出带引用来源的回答

## 2. 它不做什么

- 不含 UI（dsh 的 Web/Desktop 那一套），只保留 CLI
- 不实现完整 harness 能力（会话持久化、多 agent 协作、沙箱等）
- 不内置任何第三方代码，依赖只有 `openai` / `node-html-parser` / `dotenv`

## 3. 架构

```
                 ┌──────────── CLI (src/cli.ts) ────────────┐
                 │  REPL：读输入 → 打印工具轨迹 → 输出回答   │
                 └───────────────┬──────────────────────────┘
                                 │
                 ┌───────────────▼──────────────────────────┐
                 │        Agent Loop (src/agent.ts)          │
                 │  model → tool_calls? → 执行 → 回填 → 再问 │
                 └───────────────┬──────────────────────────┘
                                 │
                 ┌───────────────▼──────────────────────────┐
                 │     Tool Registry (src/tools/registry.ts) │
                 │  name / description / JSON Schema / run   │
                 └──────┬────────────────────────┬──────────┘
                        │                        │
              ┌─────────▼────────┐     ┌─────────▼─────────┐
              │   web_search     │     │    web_fetch      │
              │ 多后端融合(RRF)  │     │ 本地提取+API兜底  │
              └─────────┬────────┘     └─────────┬─────────┘
                        │                        │
        ┌───────────────┼──────────────┐         │
        ▼               ▼              ▼         ▼
   DeepSeek Search   Tavily        Serper   DeepSeek Fetch
   /v1/tools/search            google.serper  /v1/tools/fetch
```

## 4. 目录结构

```
dsh-mini/
├── src/
│   ├── cli.ts              # REPL 入口、命令处理、工具轨迹渲染
│   ├── agent.ts            # agent 主循环 + 消息类型
│   ├── config.ts           # 环境变量收敛
│   ├── llm.ts              # DeepSeek 客户端（OpenAI 兼容）
│   ├── search/
│   │   └── fusion.ts       # 三个后端 + URL 归一化 + RRF 融合
│   └── tools/
│       ├── registry.ts     # 工具注册表
│       ├── web-search.ts   # 搜索工具定义
│       └── web-fetch.ts    # 抓取工具定义 + HTML 正文提取
├── .env.example
├── package.json
└── tsconfig.json
```

## 5. 快速开始

```bash
# 1. 安装依赖（Node >= 20）
npm install

# 2. 配置 Key
cp .env.example .env
vim .env            # 至少填 DEEPSEEK_API_KEY

# 3. 运行（开发模式，免编译）
npm run dev

# 或者编译后运行
npm run build && npm start
```

启动后：

```
› 帮我查一下 DeepSeek 最新发布的模型有哪些，各自定位是什么
```

会依次看到工具调用轨迹，最后输出带来源的回答。

## 6. 配置项

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | ✅ | — | DeepSeek API Key |
| `DEEPSEEK_BASE_URL` | | `https://api.deepseek.com` | 服务地址 |
| `MODEL` | | `deepseek-v4-flash` | 对话模型 |
| `ENABLE_DEEPSEEK_SEARCH` | | `1` | 是否启用官方 Search API 作为后端 |
| `TAVILY_API_KEY` | | 空 | 配了才启用 Tavily 后端 |
| `SERPER_API_KEY` | | 空 | 配了才启用 Serper 后端 |
| `MAX_STEPS` | | `8` | 单轮最大模型调用次数 |
| `SEARCH_COUNT` | | `8` | 默认返回结果条数 |
| `FETCH_MAX_CHARS` | | `12000` | 抓取正文截断长度 |

> 搜索后端是**可插拔**的：只配一个能跑，配三个就自动融合。

## 7. 两个关键设计

### 7.1 多后端融合用 RRF，而不是加权平均

各后端的分数量纲根本不同：

- DeepSeek 返回 `rerank_score`（0~3）
- Tavily 返回 `score`（0~1 的相似度）
- Serper 直接**没有分数**

因此不能把分数直接相加。本项目采用 **Reciprocal Rank Fusion**：

```
score(d) = Σ_i  1 / (K + rank_i(d))        K = 60
```

只使用名次，天然消解了分数量纲问题。一个结果被越多后端排得越靠前，融合分越高；只出现在一个后端但排第一的结果，也不会被埋没。

去重靠 URL 归一化：去掉 `#hash`、剔除 `utm_*`/`gclid` 等追踪参数、query 参数排序、统一小写域名。

### 7.2 web_fetch 双通道

1. **本地抓取优先**：15s 超时、2MB 上限、UA 伪装、自动跟随重定向
2. **正文提取不引 readability**：用「候选容器文本量 × (1 − 链接密度)」打分选出主体，再按 `h1-h4/p/li/blockquote/pre` 拼成 Markdown 风格文本——比 jsdom 轻得多，2C2G 机器也能跑
3. **失败兜底**：本地拿到正文 < 200 字符（动态渲染、反爬、纯 JSON 页面）时，自动改走 DeepSeek 官方 `/v1/tools/fetch`
4. **SSRF 防护**：拒绝 `localhost` / `127.` / `10.` / `192.168.` / `172.16-31.` / `169.254.` / `::1`

## 8. CLI 命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 帮助 |
| `/tools` | 列出已注册工具 |
| `/model <name>` | 运行时切换模型 |
| `/clear` | 清空上下文 |
| `/exit` | 退出 |

## 9. Roadmap

- [ ] 流式输出（SSE）
- [ ] 工具调用并行化（同一轮多个 tool_call 并发执行）
- [ ] 搜索结果缓存（同一 query 不重复计费）
- [ ] 更多后端（Bing / Brave / 自建 SearXNG）
- [ ] 会话持久化到本地 JSON

## 10. 声明

- 架构设计参考 dsh 的公开文档与设计思想，**实现代码为本项目自行编写**
- 未复制任何第三方 agent 框架的源码
- 依赖仅 `openai`、`node-html-parser`、`dotenv`

## License

MIT
