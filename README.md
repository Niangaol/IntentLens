# 意图镜 · IntentLens

一个常驻本机的**通用意图识别引擎**：记录用户的每一次操作、每一次数据变化与手机系统信号，用规则做预筛，再交给**单独配置的意图模型**批量识别，产出「可能意图 + 置信度 + 证据事件」。

它只负责**看懂**，不负责**动手**：候选意图先进入调试面板，等你确认有用，再谈接自动执行。

零第三方依赖：Node 22.13+ / 24 自带 HTTP、`node:sqlite` 与测试框架，面板是原生 HTML/CSS/JS，不需要构建。

---

## 快速开始

```bash
git clone https://github.com/Niangaol/IntentLens.git
cd IntentLens
npm start
```

首次启动会生成 `config.json`，终端打印面板地址与两个 token：

```
面板   http://127.0.0.1:18888/
adminToken  xxxxxxxxxxxxxxxxxxxxxxxx
ingestToken yyyyyyyyyyyyyyyyyyyyyyyy
```

打开面板 → 粘贴 `adminToken` → 进「设置」填模型地址与模型名 → 点「测试连接」。

想先随便点几下看效果，直接开 **<http://127.0.0.1:18888/demo>**——左边是模拟的顺手，右边是实时意图批注。没有真模型时用 `npm run mock` 起一个模拟模型（见下文）。

默认指向本机 Ollama（`http://127.0.0.1:11434/v1`，模型 `ling-3.0-tiny:32k`）。换成云端 OpenAI 兼容服务只需要改地址、模型名和 Key；Key 只存在本机 `config.json`。

其它启动参数：

```bash
node src/index.mjs --port 18889            # 换端口
node src/index.mjs --no-adapters           # 只开面板和 API，不采集
node src/index.mjs --show-tokens           # 在终端再打印一次 token
```

## 接 VibeTrace（电脑使用追踪）

VibeTrace 是另一个本机项目：常驻采集前台窗口，按天写 `usage.jsonl`，记录应用、分类、AI 编程与浏览器时长。意图镜把它当成**只读数据源**，不碰它的数据库、不改它的配置：

```jsonc
// config.json → adapters.vibetrace（默认关闭，填好路径后开启）
{
  "enabled": true,
  "dir": "/path/to/VibeTrace", // VibeTrace 数据根，里面有 2026-11-23/usage.jsonl 这样的目录
  "pollMs": 60000,
  "backfillDays": 7,          // 首次回填最近 7 天有记录的日子
  "minTotalSeconds": 30       // 单应用单日低于 30 秒的不记
}
```

- 首次启动：把最近 7 天按「天 × 应用」聚合成 `system.usage` 事件（一天一个应用一条，不全量灌 3 万多条原始会话）。
- 之后每 60 秒只读新增行；读取游标存在库里，引擎重启从断点续读，不重复灌历史。
- 数据写入按 `dedupeKey` 幂等，同一「天 + 应用」不会重复。
- VibeTrace 没跑、目录不在、JSONL 写坏：适配器安静空转，其它采集不受影响。

新事件在意图批注里长得像这样：

```
evt_xxx | 21:10 | 使用记录·电脑 Qoder Cn category=开发工具 seconds=5231 sessions=121
```

配套的新意图：`device.deep_work`（想深度投入）、`device.distracted`（有点分心）、`device.rest`（该休息了）。`/demo` 的桌面里还多了一个 **VibeTrace** 图标，点开能直接看最近 7 天每天的使用时长与 Top 应用（走 `/api/vibetrace/days`，只读汇总，不需要先跑适配器）。

![VibeTrace 面板](docs/screenshots/demo-vibetrace.png)

> 它只读取 `usage.jsonl`，不打开 VibeTrace 的 SQLite（那个库可能被监控进程占用），也不写任何文件。基线事件只入库、不喂模型；`idle` 候选一律不落卡，避免「没有明确意图」式的噪音。

## 接本机 Ollama

引擎默认就指向 `http://127.0.0.1:11434/v1` + `ling-3.0-tiny:32k`，把 Ollama 跑起来即可：

```bash
ollama serve      # 或者直接开桌面版 Ollama
ollama list       # 确认有 ling-3.0-tiny:32k
```

没有这个模型就先做一个 32k 上下文的版本（和顺手用的是同一个）：

```bash
ollama pull maternion/ling-3.0-tiny:8b
printf 'FROM maternion/ling-3.0-tiny:8b\nPARAMETER num_ctx 32768\n' > Modelfile
ollama create ling-3.0-tiny:32k -f Modelfile
```

再在面板「设置 → 意图模型」确认：地址 `http://127.0.0.1:11434/v1`、模型 `ling-3.0-tiny:32k`、Key 留空、超时 `180000` 毫秒。

实测（RTX 5070 Ti）：首次调用要把约 5GB 读进显存，80–90 秒；之后单次分析 **1.0–1.3 秒**。引擎对 `127.0.0.1 / localhost` 会自动带 `reasoning_effort: "none"` 关掉思考模式，并且在 `content` 为空时回退读 `reasoning` 字段——否则推理模型会把正文想进思考里，丢给你一个空字符串。

## 测试前端：顺手 · 试验台

<http://127.0.0.1:18888/demo>

左边是一台模拟手机：桌面里有微信、哔哩哔哩、抖音、钉钉四个生活应用，外加顺手自己。点开任意应用随便用，所有操作都会写进引擎；右边是描图纸上的意图批注，模型给出的候选、置信度、理由和证据会以朱砂印的形式落下来，证据可以点开核对，也能标记有用 / 没用。

![测试前端](docs/screenshots/demo-apps.png)

- **跑剧本**：五套现成操作序列（下班补账 / 考前复习 / 摸鱼五分钟 / 午休刷手机 / 下班前收尾），点一下就会自己点、自己填，最后一并触发一次批注。
- **立即批注**：把最近 60 分钟的事件直接交给模型，绕过规则闸门，适合反复调试提示词。
- **清空重来**：清掉引擎里的事件与候选，把左边恢复初始状态，方便一段一段对比。
- 右上角填 `adminToken` 后会自动连接，连接状态、模型名、24h 事件/分析量都在顶部显示。

### 生活应用复刻

手机桌面里的四个应用是纯前端复刻，不接任何真实接口，不发消息、不下单、不打卡：

| 应用 | 能做什么 | 写进引擎的事件 |
|---|---|---|
| 微信 | 看会话、进聊天、输入并发送 | `system.app`、`ui.click`、`ui.input`、`ui.form.submit`、`data.create`（社交） |
| 哔哩哔哩 | 刷首页、进播放页、点赞 / 投币 / 收藏 / 稍后再看 | `ui.click`、`ui.route.enter`、`data.create`（视频） |
| 抖音 | 「下一条」上下滑、点赞、评论 | `ui.click`（视频），连刷几条由规则判成想放松 |
| 钉钉 | 打卡、同意审批、看工作台 | `ui.click`、`data.create` / `data.update`（工作） |

![生活应用复刻](docs/screenshots/demo-app.png)

配套两条跨应用剧本：**午休刷手机**（抖音连刷 → B 站收藏 → 微信回消息）和**下班前收尾**（钉钉打卡 → 审批 → 微信回工作群）。操作会按 `social / video / work` 三个领域落进事件流，意图表里对应 `social.reply`、`media.relax`、`media.collect`、`work.handle` 四条。

> 复刻只求手感：颜色、布局、交互照着真实应用做，但没有真实账号、网络请求或系统权限，也不会产生任何真实副作用。

### 没有真模型？起一个模拟模型

```bash
npm run mock        # 默认 http://127.0.0.1:18990/v1，模型名 mock-intent
```

然后在面板「设置 → 意图模型」里填地址 `http://127.0.0.1:18990/v1`、模型 `mock-intent`、Key 留空，保存后回 `/demo` 就能跑通“采集 → 规则 → 模型 → 校验 → 批注”整条链路。模拟模型只是按事件行里的关键词粗判，用来看流程，不代表真实识别质量。

## 界面

事件流：每条操作与数据变化都带类型、领域、来源，点开看原始 payload。

![事件流](docs/screenshots/events.png)

候选意图：置信度、理由、证据事件都在一张卡上，证据可以点开核对。

![候选意图](docs/screenshots/candidates.png)

设置：独立模型槽、规则闸门、隐私开关、意图表都在这里改，保存后立即生效。

![设置](docs/screenshots/settings.png)

## 它怎么工作

```
 顺手网页 / Android ─┐
                     ├── 采集层
 顺手本地数据文件 ────┘   ├─ adapters/shunshouFiles：15 秒轮询 local-sync/data，做 id 级 diff
                         ├─ POST /api/events：任何应用直接推事件
                         └─ adapters/jsonlWatch：尾随任意 JSONL 文件
                                ↓
                        events 表（node:sqlite，append-only）
                                ↓
                        规则预筛（突发 / 重复序列 / 未完成操作 / 到点复盘）
                                ↓  只对命中的窗口调度
                        提示词（意图表 + 事件摘要，发模型前脱敏）
                                ↓
                        意图模型（独立配置槽，批量识别）
                                ↓
                        校验证据 → 置信度校准（含反馈校准）→ 指纹去重 → candidates
                                ↓
                        SSE /api/stream 实时推送 → 调试面板 / GET /api/candidates
                                ↓
                        用户反馈（有用/没用）→ 回流提示词参考与置信度校准
```

设计上三道闸门控制成本：**没有规则触发不调模型**；一次调用只看一个窗口；同一指纹 6 小时内只合并、不重复调用。同时记录模型实报 `usage` token 与反馈有用率，让成本与识别质量都可观测、可校准。

## 接「顺手」：不用改顺手一行代码

引擎以**只读**方式观察顺手本机的数据目录（`adapters.shunshouFiles` 默认关闭，在设置或 `config.json` 中填入路径并启用即可）：

```
<shunshou-dir>/local-sync/data/
  planner.json      日程/课程/专注/倒计时/旅记/校园服务
  ledger.json       账本记录与兼职单位
  samples.json      Android 采集器上报的付款通知（手机系统信号）
  agent-audit.json  内置助手的工具调用记录
```

- 首次启动只建立**基线**（一条 `engine.baseline` 事件），不会把历史数据倒灌成上千条事件。
- 之后每次文件变化，按实体 id 做 diff，产出 `data.create / data.update / data.delete`、`system.payment`、`agent.call`。
- 顺手没开、目录不在、JSON 写坏：引擎照常运行，`/health` 里显示 `exists:false` 或最近错误，下一轮自动重试。

注意：引擎重启后会重新建立基线，**停机期间发生的变化不会被补记**。这是有意的取舍——宁可漏一段，也不把旧数据当新操作。

## 接其它应用

### 1. 浏览器埋点 SDK

`src/client/intent-beacon.js`，单文件零依赖：

```html
<script src="/intent-beacon.js"></script>
<script>
  IntentLens.init({
    endpoint: 'http://127.0.0.1:18888',
    token: '<ingestToken>',
    app: 'my-app',
    debug: true,
  });

  IntentLens.page('账本');                                  // 页面进入
  IntentLens.track('ui.click', { target: '记一笔' });        //  shorthand
  IntentLens.track({ kind: 'ui.form.submit', domain: 'ledger',
                     target: '新增支出', payload: { amountCents: 1850 } });
</script>
```

队列存 localStorage（最多 200 条），5 秒或攒够 10 条发一次，页面隐藏时用 `keepalive fetch` 兜底。默认自动监听 `history.pushState` 记页面进入，可用 `autoPage:false` 关掉。

### 2. 直接推 HTTP

```bash
curl -X POST http://127.0.0.1:18888/api/events \
  -H "Authorization: Bearer <ingestToken>" \
  -H "Content-Type: application/json" \
  -d '{"events":[{"kind":"data.create","app":"my-app","domain":"ledger","target":"午饭",
       "occurredAt":"2026-11-28T19:00:00+08:00","payload":{"amountCents":1850}}]}'
```

一次最多 500 条、256 KB；合法条目入库，非法条目逐条返回原因。

### 3. JSONL 文件

在设置里把 `adapters.jsonlWatch.enabled` 打开，`sources` 配 `{ "file": "/path/to/actions.jsonl", "app": "my-app" }`，一行一条事件对象即可。

## 事件契约

| 字段 | 说明 |
|---|---|
| `id` | 事件 id，可省略由引擎生成 |
| `app` | 来源应用，如 `shunshou` |
| `session` | 会话/设备标识，如 `web`、`android` |
| `source` | `ui` / `data` / `system` / `agent` / `engine` |
| `kind` | 见下表 |
| `domain` | `ledger`、`schedule`、`focus`、`trip`、`countdown`、`course`、`workplace`、`service`、`assistant`、`social`、`video`、`work`、`device`、`system`、`app` 或自定义小写串 |
| `target` | 页面名、实体标题或实体 id |
| `occurredAt` | ISO 时间或毫秒时间戳 |
| `payload` | 扁平对象，≤8 KB，最多 3 层 |
| `dedupeKey` | 可选，重复推送时用于幂等 |

事件类型：

```
ui.session.start / end、ui.route.enter、ui.click、ui.input、
ui.form.submit、ui.form.abandon、ui.search、ui.error
data.create / update / delete
system.payment、system.notification、system.calendar、system.app、system.usage
agent.call
engine.baseline、engine.warning
```

## 规则闸门

命中任一条才建窗口并调模型：

- **突发**：10 分钟内 ≥6 个有效操作（单纯页面跳转不算）
- **重复序列**：同一组操作先后顺序重复 ≥2 次（如「结束专注 → 打开账本」）
- **未完成**：表单填到一半放弃、操作报错、连续搜索 ≥3 次
- **到点**：每日 22:00 复盘、早间 08:00 梳理
- **静默**：超过 2 小时没分析且期间有不少于 3 个有效操作

冷却与配额：同一次分析后 8 分钟内不再触发；每小时最多 6 次模型调用；单次最多带 60 条事件（按权重抽样）。全部可在面板里改。

## 识别与置信度

模型输出严格 JSON：

```json
{"candidates":[{"intent":"ledger.capture_plan","confidence":0.72,
  "rationale":"三分钟内两次打开账本并改了支出",
  "evidence":["evt_a","evt_b"],
  "suggestedAction":{"type":"navigate","label":"去记账","target":"ledger"}}]}
```

引擎侧的硬校验：

- `intent` 必须在你的意图表里，否则丢弃；
- `evidence` 必须引用本窗口真实存在的事件 id，否则整条丢弃（防幻觉）；
- 置信度 = 模型原始值 × 证据密度系数 × 新鲜度系数，最终写入 `confidence`，原始值留档；
- 同一「意图 + 当天 + 证据实体」指纹 6 小时内只保留一条，新证据并进去并小幅抬升置信度。

默认意图表（面板里可直接改成 JSON）：

`ledger.capture_plan` 想补记账 · `ledger.work_log` 想补工时 · `schedule.create` 想排日程 · `schedule.reschedule` 想改时间 · `focus.start` 想开始专注 · `review.week` 想看复盘 · `trip.plan` 想规划旅记 · `cleanup.tidy` 想整理去重 · `assistant.ask` 想直接问助手 · `social.reply` 想回消息 · `media.relax` 想刷视频放松 · `media.collect` 想收藏内容 · `work.handle` 想处理工作 · `device.deep_work` 想深度投入 · `device.distracted` 有点分心 · `device.rest` 该休息了 · `idle` 没有明确意图

## HTTP API

除 `/health` 与面板静态文件外，全部需要 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 版本、库存量、模型与适配器状态（免鉴权） |
| GET | `/api/meta` | 事件类型/领域中文标签、默认意图表等元信息 |
| GET | `/api/stream` | SSE 实时事件流（`events:ingested` / `analysis:done` / `candidate:updated` 等） |
| POST | `/api/events` | 推事件（`ingestToken` 或 `adminToken`） |
| GET | `/api/events` | 查事件，支持 `since/until/app/source/kind/domain/q/limit/offset/order` |
| GET | `/api/events/:id` | 单条事件（传 `?redact=1` 可同时看脱敏后视图） |
| GET | `/api/windows` | 分析窗口列表（附带最近一次分析摘要、token 与丢弃原因） |
| GET | `/api/analyses` | 模型分析记录列表（含原始输出与 `dropped` 明细） |
| GET | `/api/rules/status` | 规则闸门实时诊断（待分析事件、冷却剩余、配额与命中状态） |
| GET | `/api/insights` | 行为洞察（24 小时节律、领域占比、高频链路与反馈校准系数） |
| GET | `/api/export` | 导出脱敏数据集（`format=json\|jsonl&days=7&redact=1`） |
| GET | `/api/deliveries` | Webhook 投递审计日志 |
| POST | `/api/webhooks/:id/test` | 测试指定 Webhook 连通性与签名 |
| GET | `/api/eval/scenarios` | 12 套标准评测场景 |
| GET | `/api/eval/runs` | 历史评测记录列表 |
| POST | `/api/eval/run` | 运行评测（`{mode:"mock"\|"real"}`） |
| POST | `/api/analyze` | 手动分析：`{windowId}` 或 `{from,to,app}` |
| GET | `/api/candidates` | 候选意图，`status=new|accepted|dismissed|all` |
| POST | `/api/candidates/:id/feedback` | `{verdict:"useful"|"not"|"dismiss"}` |
| GET | `/api/config` | 读配置（token 与 Key 打码） |
| PUT | `/api/config` | 改模型、规则、隐私、意图表、适配器、保留天数 |
| POST | `/api/model/test` | 模型连通性测试 |
| GET | `/api/stats` | 事件量、调用数、失败数、token 与费用估算 |
| DELETE | `/api/data` | `{scope:"events"|"all"}` |

## 隐私与安全

- 默认只绑 `127.0.0.1`，按 token 鉴权；`ingestToken` 与 `adminToken` 分离。
- 发模型前脱敏：手机号、身份证、银行卡、邮箱替换成 `[[PHONE:哈希]]` 这类占位符；`payload.text/note` 默认整键丢弃。可在面板关掉或调整。
- 数据库在本地 `data/intent.db`，明文存储（本机工具，等同顺手的数据水印）；`DELETE /api/data` 一键清空。
- 引擎不读取、不写入顺手以外的任何目录；`/api/config` 永远不回传完整 Key 与 token。
- 不会自动执行任何写操作，也不会替用户提交、付款、签字。

## 目录

```
src/index.mjs            CLI 入口（参数解析、横幅与信号收尾）
src/engine.mjs           引擎装配中心（配置、库、事件总线、分析器、调度器、HTTP）
src/lib/                 共享基础层（meta 标签与版本、time 时区、jsonl 增量读取、bus 事件总线）
src/config.mjs           配置默认值 / 校验 / 原子写 / 对外脱敏视图
src/db.mjs               node:sqlite schema、增量迁移与统计查询
src/events.mjs           事件校验、摘要、采样权重
src/redact.mjs           发模型前脱敏
src/rules.mjs            规则预筛、闸门诊断、窗口与实时轻推调度器
src/prompt.mjs           提示词（含近期反馈参考）、JSON 提取、候选校验
src/model.mjs            OpenAI 兼容客户端（超时/错误分类/response_format 回退）
src/analyze.mjs          窗口编排、反馈校准置信度、指纹去重
src/dispatch.mjs         安全动作分发（Webhook 过滤、HMAC-SHA256 签名与投递审计）
src/eval.mjs             12 场景意图评测引擎（Top-1 / Recall@3 / 负样本误报率）
src/insights.mjs         行为洞察（24h 节律、领域分布、操作链路）与脱敏导出
src/mcp.mjs              零依赖原生 stdio MCP Server（给 AI 助手直接读取意图）
src/vibetrace.mjs        VibeTrace 的 usage.jsonl 读取与按天汇总
src/server.mjs           HTTP 路由、鉴权、CORS、SSE 实时流、静态面板
src/adapters/            顺手、VibeTrace、JSONL 尾随适配器及统一生命周期管理器
src/panel/               调试面板（事件流/窗口/候选/洞察/评测台/设置）
src/demo/                测试前端「顺手 · 试验台」（index.html / demo.css / demo.js）
src/client/              浏览器埋点 SDK
tools/demo.mjs           合成一天事件 + mock 模型，一条命令看效果
tools/eval.mjs           12 场景命令行评测工具（npm run eval）
tools/mock-model.mjs     OpenAI 兼容的模拟意图模型（测试用）
fixtures/scenarios/      12 套标准评测场景（含负样本）
fixtures/shunshou/       顺手的样例数据（虚构，可直接拿来试）
test/                    node:test 用例
```

## 测试与演示

```bash
npm test        # node --test（全部单元测试与端到端测试）
npm run demo    # 合成 14 条事件 + 本地 mock 模型，打印候选
npm run eval    # 用 12 套标准场景跑基准评测（加 --real 用真实模型）
npm run mock    # 起一个 OpenAI 兼容的模拟模型，给 /demo 用
npm run mcp     # 以 stdio MCP Server 模式启动，接入任意 AI 助手
```

## MCP Server 接入（给 AI 助手提供行为上下文）

意图镜内置零依赖 stdio MCP Server（[src/mcp.mjs](src/mcp.mjs)），在 Antigravity / Claude Desktop / Cursor 的 MCP 配置中加入：

```json
{
  "mcpServers": {
    "intent-lens": {
      "command": "node",
      "args": ["src/mcp.mjs"]
    }
  }
}
```

提供 `intentlens_recent_intents`、`intentlens_recent_events`（强制脱敏）、`intentlens_insights`、`intentlens_gate_status`、`intentlens_submit_feedback`、`intentlens_trigger_analysis` 六个工具与 `intentlens://summary/today` 资源。

`npm run demo -- --real` 会用 `config.json` 里的真实模型跑一遍（会消耗一次真实调用）。

`fixtures/shunshou/` 是虚构样例，可以复制到一个临时目录、把适配器指过去试跑，不必碰真实数据。

## 常见问题

**终端出现 `ExperimentalWarning: SQLite is an experimental feature`** — Node 24 的 `node:sqlite` 会打这条提示，不影响使用。

**`/health` 里 `exists:false`** — 顺手的数据目录还没跑起来，或者路径不对。改设置里的「顺手数据目录」即可，不需要重启（保存后适配器会重建）。

**模型报 400 / `response_format` 不支持** — 客户端会自动去掉 JSON 模式重试一次，日志里会留提示；仍然失败就换模型或看 `analyses.error`。

**一段时间没有候选** — 先看「事件流」有没有数据，再看「窗口」有没有建窗；纯浏览不会触发调用，这是省 token 的设计。

**换了模型 Key，面板显示打码值** — Key 留空保存表示沿用已保存的 Key；要替换就填新的。

**Ollama 第一次分析特别慢 / 超时** — 正常，首次要把 5GB 模型读进显存（80–120 秒），默认超时已放宽到 180 秒；对 `127.0.0.1` 的请求会带 `keep_alive: 60m`，模型不会被 5 分钟空闲卸载，之后一般 1 秒级。想更快可以先把模型预热：`curl http://127.0.0.1:11434/api/generate -d '{"model":"ling-3.0-tiny:32k","prompt":"你好","stream":false}'`。

**模型返回了内容但候选是 0 条** — 看 `/` 面板「窗口」里最近一次分析的原始输出：常见原因是模型没按 JSON 输出、意图不在意图表里，或证据 id 编造。引擎会逐条丢弃并写原因。

## 边界

- **页面点击级埋点需要 App 自己接 SDK**。引擎从顺手本地文件能看到的是「数据变化」和「系统信号」；`ui.*` 事件要靠埋点或后续接顺手网页。
- 顺手重启基线机制意味着引擎停机期间的变化不补记。
- 目前只做识别与展示，不做自动执行；`suggestedAction` 只是给人和后续集成用的提示。
- 单机单用户设计，没有多租户与权限分级。

## 许可证

MITNC-1.0（MIT + NO CLAUDE License），详见 [LICENSE](LICENSE)。
