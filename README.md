# dsh-mini

最小形态的 agent：**命令行聊天 + web-search + web-fetch**。

架构参考 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的核心设计（agent 循环、工具注册表、插件化工具），**代码为自行实现**，不包含 dsh 源码。

---

## 1. 它做什么

在终端里和模型对话，模型可以自主决定：

- 调用 `web_search` 联网检索（**并发多个后端 + 跨源去重 + RRF 融合排序**）
- 调用 `web_fetch` 抓取网页正文（**本地提取 + 官方 API 兜底**）
- 多轮工具调用后给出带引用来源的回答
- **SSE 流式输出**：正文逐字返回，首字延迟 1.8 s 左右，不用等整段生成完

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
        ┌──────────┬────┴────────┬──────────────┐         │
        ▼          ▼             ▼              ▼         ▼
   DeepSeek    Bing(免Key)    Tavily        Serper   DeepSeek Fetch
   Search                                 google.serper  /v1/tools/fetch
   /v1/tools/search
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
│   │   └── fusion.ts       # 四个后端 + URL 归一化 + RRF 融合
│   └── tools/
│       ├── registry.ts     # 工具注册表
│       ├── web-search.ts   # 搜索工具定义
│       └── web-fetch.ts    # 抓取工具定义 + HTML 正文提取
├── scripts/
│   ├── smoke.ts            # 离线自测（不联网、不花钱）
│   └── live.ts             # 联网自检（验证各后端与融合链路）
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
| `MODEL` | | `deepseek-flash` | 对话模型（可选 `deepseek-v4-pro`） |
| `ENABLE_DEEPSEEK_SEARCH` | | `1` | 是否启用官方 Search API 作为后端 |
| `ENABLE_BING_SEARCH` | | `1` | 是否启用 Bing 免 Key 后端（默认开启，保证无第三方 Key 时也在融合） |
| `TAVILY_API_KEY` | | 空 | 配了才启用 Tavily 后端 |
| `SERPER_API_KEY` | | 空 | 配了才启用 Serper 后端 |
| `MAX_STEPS` | | `8` | 单轮最大模型调用次数 |
| `SEARCH_COUNT` | | `8` | 默认返回结果条数 |
| `FETCH_MAX_CHARS` | | `12000` | 抓取正文截断长度 |
| `STREAM` | | `1` | 流式输出（`0` 关闭，退回整包返回） |
| `SHOW_REASONING` | | `0` | 是否打印模型思维链（`reasoning_content`） |

> 搜索后端是**可插拔**的：只配一个能跑，配三个就自动融合。
> 只配 `DEEPSEEK_API_KEY` 时也有 2 个源（DeepSeek + Bing），融合链路不会退化成单源。

## 7. 四个关键设计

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

**同分怎么排**：纯 RRF 有一个副作用——各源的第 1 名得分完全相同（都是 `1/(60+1)`），排序会退化成「按后端声明顺序」，导致 Bing 那种导航型首页压在语义检索结果前面。因此排序时加了两级 tie-break：先比后端自带的 `nativeScore`（DeepSeek 的 `rerank_score`、Tavily 的相似度），再比原始名次。

**一个必须如实说明的局限**：RRF 的投票增益来自「同一个 URL 被多个源同时召回」。实测三源（DeepSeek + Bing + Tavily）的结果集**精确 URL 重叠率接近 0**，原因不是实现缺陷，而是各源的召回粒度不同——以 `python` 为例，DeepSeek 返回的是 `docs.python.org/zh-cn/3.14/faq/general.html` 这类**文档具体章节**，Bing 返回的是 `www.python.org/`、`www.python.org/getit/` 这类**站点入口页**，两者语义相关但 URL 不相等。

因此本项目的融合在多数查询下表现为「**并集召回 + 跨源归一化排序**」：三源各出 8 条（DeepSeek 的 search 接口上限即 8 条），合并去重后按 RRF 名次交替排列，保证每个源的高置信结果都能进入最终列表，而不是被单一源的排序垄断。这一局限在 `scripts/live.ts` 的输出里会直接标出来，不做粉饰。

如果想验证融合的价值，最直观的方式是对比不同后端组合下的结果构成——单开 DeepSeek 时列表几乎全是中文新闻，三源全开时官网、百科、文档、新闻会同时出现。

> 已经处理过的三个会「伪造重叠为 0」的工程问题：① Bing 的 `href` 是 `/ck/a?...&u=a1<base64url>` 跳转包装，需解包；② 同一后端内部的重复 URL 不能重复计分；③ 去重键需抹平 `http/https` 与 `www.` 前缀差异。这三处不修，即使源之间真有重叠也会被判成不同页面。

### 7.2 web_fetch 双通道

1. **本地抓取优先**：15s 超时、2MB 上限、UA 伪装、自动跟随重定向
2. **正文提取不引 readability**：用「候选容器文本量 × (1 − 链接密度)」打分选出主体，再按 `h1-h4/p/li/blockquote/pre` 拼成 Markdown 风格文本——比 jsdom 轻得多，2C2G 机器也能跑
3. **失败兜底**：本地拿到正文 < 200 字符（动态渲染、反爬、纯 JSON 页面）时，自动改走 DeepSeek 官方 `/v1/tools/fetch`
4. **SSRF 防护**：拒绝 `localhost` / `127.` / `10.` / `192.168.` / `172.16-31.` / `169.254.` / `::1`

### 7.3 流式输出与 tool_calls 分片重组

流式模式下最难的不是把 `content` 打出来，而是**把 `tool_calls` 拼回完整**：

- `id` 只在第一块出现
- `function.name` 整段一次性下发
- `function.arguments` 是一个 JSON 字符串，**被切成多块按 `index` 下发**

如果不按 `index` 累加，拿到的就是一个残缺的 JSON，`JSON.parse` 直接失败，工具参数全丢。所以 `consumeStream()` 用 `index` 建立槽位，`arguments` 累加、`name` 覆盖写，最后还原成与非流式完全一致的消息结构回填给下一轮——否则第二轮模型看到的上下文是断的。

另外两处细节：

- `stream_options: { include_usage: true }`：用量只在最后一块返回，不加这个参数就拿不到 token 数
- 网关兼容：个别中转会无视 `stream=true` 直接返回整包，代码里用 `Symbol.asyncIterator` 探测后走非流式分支，而不是崩掉

### 7.4 步数预算与强制收尾

工具型 agent 有一个典型的失败形态：**连续抓七八个页面把步数预算烧光，却一个字都没答**。实测中确实发生过一次——4 轮、7 次工具调用、1.5 万 token，最终输出是空的。

因此加了 `finalizeOnLimit`：命中 `MAX_STEPS` 时，追加一条「立即停止调用工具，仅基于已有信息作答，信息不足处直接说未能确认」的提示，再用**不带 `tools`** 的请求逼模型收尾。这样最差情况也能拿到一版带免责说明的答案，而不是空手返回。

代价是多一次模型调用（约 1~2k token），换的是「永不空手」，值得。

## 8. CLI 命令

| 命令 | 作用 |
| --- | --- |
| `/help` | 帮助 |
| `/tools` | 列出已注册工具 |
| `/model <name>` | 运行时切换模型 |
| `/clear` | 清空上下文 |
| `/exit` | 退出 |

## 9. 自测与验证记录

```bash
npm run smoke    # 离线：14 项断言，不联网、不花钱
npm run live     # 联网：打印各后端结果数、耗时、去重与融合情况
npm run typecheck
```

`smoke.ts` 覆盖：URL 归一化、RRF 跨源去重、摘要择优、同分 tie-break、Bing 结果解析、HTML 正文提取（含剔除 nav/footer）。

**已实测通过（2026-11-30）**

| 项目 | 结果 |
| --- | --- |
| `tsc --noEmit` | 通过，无类型错误 |
| `smoke.ts` | 14/14 PASS |
| 端到端对话 | 模型自主发起 2 次 `web_search` + 3 次 `web_fetch`，输出带来源的回答 |
| 双源检索耗时 | 约 0.8–1.6 s（DeepSeek 8 条 + Bing 8 条并行） |
| 官方接口 | `/v1/tools/search`、`/v1/tools/fetch` 均返回 200 |
| 可用模型 id | `deepseek-flash`（V4.1-Flash，1M 上下文）、`deepseek-v4-pro` |
| 流式输出 | 单轮 217 个分片，首字 1.8 s、收尾 3.6 s，跨度 1.8 s（确认非整包返回） |
| 流式 + 工具调用 | 一次任务内 4 轮、7 次工具调用，参数全部解析正确 |
| 步数上限收尾 | `MAX_STEPS=2` 时仍能产出带「未能确认」声明的回答，不再空手返回 |

> 踩坑记录 1：模型 id 写成 `deepseek-v4-flash` 会直接报错，官方只认 `deepseek-flash`。
> 踩坑记录 2：流式下 `tool_calls.function.arguments` 是分片 JSON，不累加就会解析失败。
> 踩坑记录 3：Bing 自然结果的 `href` 大量是 `https://www.bing.com/ck/a?...&u=a1<base64url>` 跳转包装。不解除包装，同一目标页在 DeepSeek 源里是真实 URL、在 Bing 源里是 bing.com 链接，归一化后永远对不上——跨源去重与融合会整体失效，`web_fetch` 也只会抓到跳转页。现在解析时会解出 `u` 参数里的 base64url 到明文地址，解不出则回退原链接。

## 10. Roadmap

- [x] 流式输出（SSE）
- [ ] 工具调用并行化（同一轮多个 tool_call 并发执行）
- [ ] 搜索结果缓存（同一 query 不重复计费）
- [ ] 更多后端（Brave / 自建 SearXNG）
- [ ] 会话持久化到本地 JSON

## 11. 声明

- 架构设计参考 dsh 的公开文档与设计思想，**实现代码为本项目自行编写**
- 未复制任何第三方 agent 框架的源码
- 依赖仅 `openai`、`node-html-parser`、`dotenv`

## License

MIT
