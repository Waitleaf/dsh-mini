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
│   ├── headless.ts         # Harness Bench 无头入口（--baseurl/--key/prompt → <hb_result>）
│   ├── agent.ts            # agent 主循环 + 流式分片重组 + 步数收尾
│   ├── config.ts           # 环境变量收敛（固定从项目根 .env 读取）
│   ├── llm.ts              # DeepSeek 客户端（OpenAI 兼容）
│   ├── net.ts              # 代理 / 临时 CA 感知的 fetch（HTTP(S)_PROXY、SSL_CERT_FILE）
│   ├── ui.ts               # 终端视觉层（头像 / 信息卡 / 降级开关）
│   ├── art.ts              # 头像像素数据（由 scripts/gen-art.py 生成，勿手改）
│   ├── search/
│   │   └── fusion.ts       # 四个后端 + URL 归一化 + RRF 融合
│   └── tools/
│       ├── registry.ts     # 工具注册表
│       ├── web-search.ts   # 搜索工具定义
│       ├── web-fetch.ts    # 抓取工具定义 + HTML 正文提取
│       └── write-file.ts   # write_file：把文本写入题目工作目录
├── bin/
│   └── dsh                 # 无头入口包装器（PATH 中可直接 `dsh ...`）
├── scripts/
│   ├── smoke.ts            # 离线自测（不联网、不花钱）
│   ├── live.ts             # 联网自检（验证各后端与融合链路）
│   ├── demo.ts             # 分幕演示：召回 / 融合 / 覆盖对比 / 抓取 / 作答
│   ├── headless-test.ts    # 无头契约自测（假网关 + 假代理，离线）
│   ├── gen-art.py          # 立绘 → 终端半块字符像素数据（重新生成 art.ts）
│   └── pack.sh             # 生成部署包 artifacts/dsh-mini.tar.gz
├── docs/
│   ├── 演示脚本.md          # 中期检查现场演示的分幕台词、Q&A、兜底
│   ├── 界面预览.png         # 启动卡实际渲染效果
│   └── assets/             # 头像原始素材（重新生成 art.ts 时用）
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

# 或者编译后运行（npm start 会自动先 build）
npm start
```

**先看链路、再进对话**：`npm run demo` 会把「多源并行召回 → 融合排序 → 抓正文 → 模型作答」分幕打印出来，适合演示或验收：

```bash
npm run demo -- "你的问题"
npm run demo -- "你的问题" --no-agent   # 只跑检索与抓取，不调模型
```

启动后是一张启动卡（角色形象 + 运行时信息），然后进入对话：

```
❯ 帮我查一下 DeepSeek 最新发布的模型有哪些，各自定位是什么
```

会依次看到工具调用轨迹（`◆ web_search` → `↳ 返回 N 字符 · 耗时`），最后输出带来源的回答。

**部署到服务器**：`npm run pack` 生成 `artifacts/dsh-mini.tar.gz`（自动排除 `node_modules` / `dist` / `.env` / `.git`），scp 上去解压后 `npm install && npm start` 即可。包内只有源码和配置模板，不含任何密钥。

## 5.5 终端界面

启动时打印一个角色头像 + 一张运行时信息卡（头像在上、卡片在下）：

```
   ▄▄▄▄▄▄▄▄▄▄          <- 48px 立绘，半块字符逐格上色
  ████████████
 ...
  ╭──────────────────────────────────────────────╮
  │ dsh-mini  ·  鲸鱼娘                           │
  │ 最小形态 agent · 架构参考 deepseek-harness    │
  ├──────────────────────────────────────────────┤
  │ 模型    deepseek-flash                       │
  │ 搜索源  deepseek + bing                      │
  │ 工具    web_search · web_fetch               │
  │ 输出    流式（逐字）                          │
  ╰──────────────────────────────────────────────╯

  /help 命令   /tools 工具   /model 换模型   /clear 清空   /exit 退出
```

实现上有四条刻意的取舍，每一条都是踩坑换来的：

- **头像用图像像素，不用 ASCII 线条画**。默认渲染 `src/art.ts` 里的 48px 立绘（终端行数 < 38 时自动换 32px 版），一格字符塞两个像素：上半走前景色、下半走背景色，字形固定 `▀`；透明像素留空格，图像能融进任意终端背景。`DSH_ART=ascii` 可回退到内置的线条鲸（每行十几字符，任何字体都不会崩）。
- **24 位色默认不开，只有终端明确支持时才用**。终端不认识 `\x1b[38;2;R;G;Bm` 时会把 R/G/B 当独立 SGR 参数解析，数值落在 30–37 就是「设前景色」——头像会变成红绿蓝紫的雪花条纹（tmux 里实测复现）。因此 `COLORTERM` 明确声明 truecolor 且不在 tmux/screen 中才用真彩，其余一律走 xterm-256 最近邻映射（RGB 按人眼敏感度加权，否则肤色会整体压灰）。
- **头像与信息卡上下排列**，不并排。并排时宽度估算与实际渲染差一列就会互相压字；卡片内宽固定 46，按 displayWidth 计算（中文 2 列、ANSI 转义不计宽），四边才严格对齐。
- **非 TTY 自动降级**：管道、重定向、CI 环境下不输出任何转义序列与字符画，只打印三行纯文本，避免日志错乱。`UI=plain` 或 `NO_COLOR` 可强制降级。

`docs/界面预览.png` 是用 PIL 把真实 ANSI 输出按等宽字体渲染出来的截图——终端配色没法直接截屏校验，这是唯一的验证手段。

## 5.6 Harness Bench 无头模式（Runner 适配）

`bin/dsh` 是对接 **Harness Bench Arena** 的无头入口，供 Runner 逐题拉起：

```bash
dsh --baseurl "https://<平台>/model/v1" --key "<临时凭据>" prompt "<题目文本>"
```

实现要点（对应平台契约）：

| 要求 | 实现 |
| --- | --- |
| 固定 6 参数、不读 stdin、无 TTY | `src/headless.ts` 严格解析 `--baseurl/--key/prompt`，缺参退出码 2 |
| 非流式 `POST <baseurl>/chat/completions` | 自带轻量客户端，`stream:false`，`Authorization: Bearer <key>` |
| 继承代理与临时 CA | `src/net.ts`：`EnvHttpProxyAgent` 读取 `HTTP(S)_PROXY/NO_PROXY`，并合并 `NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE` 到信任列表；全部出站请求（模型 + 搜索 + 抓取）统一走这一层 |
| 输出 `<hb_result>...</hb_result>` | stdout 只打印一组标记，内含 `{answer, outputs, trace}`，其余日志走 stderr |
| 轨迹 `.jsonl` | `seq` 从 0 连续、`turn` 系统提示 0 其余 1、毫秒时间戳；工具行带 `name/arguments(对象)/result/end_time`；附件签名链接与临时凭据自动脱敏 |
| 产物文件 | 新增 `write_file` 工具，只允许写当前工作目录内的相对路径，`outputs` 自动登记 |
| 退出码 | 成功 0；失败写 stderr 并返回非 0 |

本地离线验证（假网关 + 假 HTTP 代理）：

```bash
npm run test:headless     # 21 项断言：请求经代理、输出格式、轨迹字段、签名脱敏
```

部署时 `ln -sf /path/to/dsh-mini/bin/dsh /usr/local/bin/dsh`，Runner 即可用 `-- dsh` 直接调用。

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
| `UI` | | 空 | 设为 `plain` 关闭字符画与颜色（终端字体不支持块字符时用） |
| `DSH_ART` | | 空 | 设为 `ascii` 用线条鲸替代像素头像 |
| `DSH_COLOR` | | 空 | `truecolor` / `256` 强制色彩深度（默认按终端能力自动判断） |
| `NO_COLOR` | | 空 | 设为任意值即关闭颜色（遵循 [no-color.org](https://no-color.org) 约定） |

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

去重靠 URL 归一化：去掉 `#hash`、剔除 `utm_*`/`gclid`/`WT.mc_id` 等追踪参数与 `azure-portal`/`pivots` 等纯展示参数、query 参数排序、统一小写域名，再抹平 `http/https` 与 `www.` 前缀。

**多语言镜像要折叠**。语义检索后端经常把同一篇文章的各国语言版本一起返回：

```
openai.com/es-ES/index/gpt-5-1-for-developers/
openai.com/pt-BR/index/gpt-5-1-for-developers/
openai.com/ko-KR/index/gpt-5-1-for-developers/
```

三条 URL 不同、正文是同一篇的翻译。不折叠的话，一次搜索的前 3 名会被同一篇文档的三个语种占满，既浪费上下文，也让「多源命中」永远统计不出来。因此融合键 `canonicalKey()` 在 `urlKey()` 之上再抹掉**路径中任意位置**的语言码（`/zh/`、`/es-ES/`、`/pt-BR/`、`/help/zh/`……），并保留一个「最好读」的版本作为代表：默认版本 > 简体 > 繁体 > 其他语言。语言段未必在第一段——阿里云文档是 `/help/<lang>/`，只看第一段的话它的 zh/tc/es 三个版本会同时占据融合结果的第 1、4、7 名。折叠只影响去重判断，展示用的仍是后端返回的原始 URL。

**同分怎么排**：纯 RRF 有一个副作用——各源的第 1 名得分完全相同（都是 `1/(60+1)`），排序会退化成「按后端声明顺序」，导致 Bing 那种导航型首页压在语义检索结果前面。因此排序时加了两级 tie-break：先比后端自带的 `nativeScore`（DeepSeek 的 `rerank_score`、Tavily 的相似度），再比原始名次。

**一个必须如实说明的局限**：RRF 的投票增益来自「同一个 URL 被多个源同时召回」。实测 DeepSeek 与 Bing 的**精确 URL 重叠率接近 0**，原因不是实现缺陷，而是两个源的召回粒度不同——DeepSeek 返回的是**文档具体章节与内容摘要页**（模型详情页、新闻正文），Bing 返回的是**站点入口页**（`www.deepseek.com/`、`github.com/openai/`），两者语义相关但 URL 不相等。

因此本项目的融合在多数查询下表现为「**并集召回 + 跨源归一化排序**」。这不是打了折扣的实现，而是多源检索的常态：`npm run demo` 会把这件事直接量化——

```
单源 vs 融合 · 信息覆盖对比：
只用 deepseek  █████████████░░░░░░░░░░░░  50%   召回 8/16（漏掉 8 条）
只用 bing      █████████████░░░░░░░░░░░░  50%   召回 8/16（漏掉 8 条）
多源融合       █████████████████████████ 100%   召回 16/16
```

只开一个源，必然漏掉另一半。融合在这里的价值是**把召回面翻倍**，而不是「合并重复项」。反过来，当查询本身能命中同一批热门页面时，融合分就会随命中源数上升，把多方共识的结果顶到前面——两种表现都能在 `scripts/demo.ts` 的输出里直接看到，不做粉饰。

> 已经处理过的四个会「伪造重叠为 0」的工程问题：① Bing 的 `href` 是 `/ck/a?...&u=a1<base64url>` 跳转包装，需解包；② 同一后端内部的重复 URL 不能重复计分；③ 去重键需抹平 `http/https` 与 `www.` 前缀差异；④ 同一文档的多语言版本需折叠。这四处不修，即使源之间真有重叠也会被判成不同页面。
>
> 另一个实测结论：Bing 会被出口 IP 判定地区。英文查询若不显式加 `ensearch=1` 强制走英文索引，结果会被「ChatGPT 国内入口」「官网网址指南」这类 SEO 站占满（`mkt=en-US` 参数实测无效，会被服务端按 IP 覆盖）。现在按查询语言自动切换 `ensearch` 与 `Accept-Language`。
>
> 还有一个必须处理的脏数据源：**Bing 的网页结果强依赖出口 IP**。同一个查询 `DeepSeek V4.1 上下文长度是多少`，在一台机器上返回整屏 DeepSeek 官网，在另一台机器上返回整屏「查找 ChatGPT 历史发票」「下载 ChatGPT macOS 应用」——完全跑题，但形式上是一堆"正常结果"，会被原样融进列表并占据第 3、6、9 名。因此 `relevantTo()` 在结果进入融合前做一次极轻的过滤：标题或摘要里出现任意一个查询关键词（英文长度 ≥ 3 的片段 / 中文 2-gram）才保留，全不沾边的直接丢弃。判据刻意放松，宁可漏杀也不误杀。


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
npm run smoke    # 离线：38 项断言，不联网、不花钱
npm run live     # 联网：打印各后端结果数、耗时、去重与融合情况
npm run demo     # 联网：分幕演示完整链路（检索 → 融合 → 抓取 → 作答）
npm run test:headless  # 无头契约：假网关 + 假代理，21 项断言
npm run typecheck
```

`smoke.ts` 覆盖：URL 归一化、去重键抹平协议与 www、RRF 跨源去重、摘要择优、同分 tie-break、同源重复不重复计分、多语言镜像折叠、Bing 结果相关性护栏、Bing 结果解析与跳转解包、HTML 正文提取（含剔除 nav/footer）。

**已实测通过（2026-11-30）**

| 项目 | 结果 |
| --- | --- |
| `tsc --noEmit` | 通过，无类型错误 |
| `smoke.ts` | 38/38 PASS |
| 端到端对话 | 模型自主发起 2 次 `web_search` + 3 次 `web_fetch`，输出带来源的回答 |
| `demo.ts` 完整链路 | 5 轮 / 8 次工具调用 / 41777 tokens / 18.4 s，结论带 5 条来源 |
| 双源检索耗时 | 约 0.8–1.6 s（DeepSeek 8 条 + Bing 8 条并行） |
| 多语言镜像折叠 | DeepSeek 返回 8 条中 4 条为同文档的多语种版本，折叠后 4 条 |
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
- 依赖仅 `openai`、`node-html-parser`、`dotenv`、`undici`（代理支持）

## License

MIT
