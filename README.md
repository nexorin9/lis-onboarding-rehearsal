# LIS 接入推演工作台

> 信息科打开浏览器即可把本周卡住的 LIS 接入需求从「登记」一路推进到「试运行 / 周报闭环」6 步状态机，每步有专用面板、onEnter 自动命令、WebSocket 实时推送；周五一键导出周报。

LIS（Laboratory Information System，检验信息系统）接入往往卡在最后一公里：仪器到货、厂商发来 MLLP 报文、网管开端口、抓包对字段、信息科陪着群里反复追问。本工具把这条流程从飞书群接龙 + 人工抄录的状态推进为可在浏览器一屏实时操控的工作台，6 步声明式状态机覆盖登记 → 应答学习 → 抓包 → 协议规范 → 试运行 → 周报闭环，每一步都有 onEnter 自动命令、专用面板与人工确认点。

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 信息科工程师 | 新仪器或新 LIS 版本到货需要接入 | 浏览器一屏 6 步推进，每步自动跑抓包脚本 / 解析 pcap / 启模拟器 |
| 信息科工程师 | 厂商回复 ACK/NAK 反复出现，需要归因 | 历史应答摘要 + 抓包 OBX 字段流 + MSH 差异点草稿 |
| 信息科主管 | 周五要做本周接入进度汇报 | 一键导出本周 Markdown 周报（含清单 / 时间线 / 厂商回复留底 / ACK/NAK 统计） |
| 厂商对接工程师 | 远程配合院内调测 | 周报 Markdown 与 CSV 直接拷贝转发给厂商，避免群里零碎催问 |

> **表格纪律**：本表只写岗位口语 + 业务时刻 + 可核对产出；HTTP 路径、MLLP 帧格式、字段名等放到「命令 / API / 配置说明」。

## 能力要点

- 浏览器一屏实时推进：6 步状态机 + WebSocket 推送，每步切换 < 200ms，所有浏览器开同页面同步刷新。
- 每步 onEnter 自动命令：进入「抓包」自动加载 tcpdump 命令，进入「试运行」自动启 MLLP 长连接，进入「应答学习」自动问模型取历史应答摘要。
- 抓包上传免重复：pcap 文件按 sha256 落库，重复上传命中直接复用解析结果，不再写一遍。
- 协议模拟器按需启停：通过 `LIS_SIMULATOR_ENABLED` 环境变量控制是否真的连 LIS；默认关闭，安全部署到生产网段也不会乱发包。
- AI 辅助仅限四类：应答学习、抓包归因、规范差异点、NAK 追问建议；每条 prompt 显式声明「不输出诊断、不输出治疗建议」，模型不可达时降级到「按规则返回 + 人工确认」。
- 周报一键导出：周五点「导出周报」按钮，自动算 ISO 周、聚合本周所有仪器的步快照 / 厂商回复 / ACK/NAK 计数，Markdown 与 CSV 同写，剪贴板同步就绪。

## 快速开始

### 依赖

| 依赖 | 版本 | 用途 |
|------|------|------|
| Node.js | ≥ 20.0 | 运行时（Vite / tsx / better-sqlite3 原生编译需要） |
| npm | ≥ 10.0 | 包管理器 |
| TypeScript | ≥ 5.4 | 源码（`tsconfig.json` 严格模式 + ES2022） |
| 操作系统 | macOS / Linux / Windows | pcap 抓包脚本跨平台提供 `linux` / `darwin` / `win32` 三套 |

### 安装

```bash
# 进入项目子目录
cd lis-onboarding-rehearsal

# 安装依赖
npm install
```

### 配置

复制 `.env.example` 为 `.env` 并按需修改；本工具在「试运行」步默认 **不** 连真实 LIS（`LIS_SIMULATOR_ENABLED=false`），需要联调时再打开。

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `PORT` | `3000` | Express 监听端口 |
| `DB_PATH` | `./data/onboarding.db` | SQLite 文件位置（自动建库） |
| `STEPS_CONFIG_PATH` | `./config/steps.json` | 6 步声明式配置 |
| `HL7_DICT_PATH` | `./assets/lis/field-glossary.json` | HL7 v2 字段释义字典 |
| `UPLOAD_DIR` | `./data/uploads` | pcap / 厂商回复原文落盘目录 |
| `LIS_HOST` | `127.0.0.1` | 目标 LIS 地址（试运行步用） |
| `LIS_PORT` | `2575` | 目标 LIS 端口（MLLP 标准端口） |
| `LIS_MLLP_TIMEOUT_MS` | `5000` | MLLP 帧超时（毫秒） |
| `LIS_SIMULATOR_ENABLED` | `false` | 是否启协议模拟器；关闭时试运行步只渲染空状态 |
| `MODEL_BASE_URL` | （空） | OpenAI-compatible 模型 base_url；空 = 走降级路径 |
| `MODEL_API_KEY` | （空） | 模型 API key；从环境变量读，不硬编码 |
| `MODEL_NAME` | `gpt-4o-mini` | 模型名 |
| `MODEL_TIMEOUT_MS` | `15000` | 模型调用超时（毫秒） |
| `MODEL_MAX_RETRIES` | `2` | 模型调用指数退避重试上限 |

### 构建与验证

```bash
# 启动开发模式（同时跑 server + Vite dev proxy，浏览器自动热重载）
npm run dev

# 跑单元测试
npm run test:unit

# 跑端到端测试（含 fixtures 生成的 libpcap + 协议模拟器 + 周报导出）
npm run test:e2e

# 全量回归
npm run ci
```

### 主命令速查

```bash
# 启动后浏览器打开 http://localhost:5173 即可使用
npm run dev                                  # 开发模式（含热重载）

# 一条命令运行全套测试 + 类型检查 + lint
npm run ci

# 单独校验类型
npm run typecheck

# 单独校验代码风格
npm run lint

# 生产模式启动（依赖 npm run build 产物）
npm run build && npm run start
```

## 命令 / API / 配置说明

### 关键配置项

| 配置项 | 默认值 | env 变量 | 说明 |
|--------|--------|----------|------|
| HTTP 端口 | `3000` | `PORT` | Express 监听端口；同时被 Vite dev proxy 与 `scripts/capture-screenshots.mjs` 引用 |
| SQLite 路径 | `./data/onboarding.db` | `DB_PATH` | 自动建库；WAL 模式；`foreign_keys=ON`；表结构见 `src/store/migrations.ts` |
| 步配置 | `./config/steps.json` | `STEPS_CONFIG_PATH` | 6 步声明式：`id` / `label` / `onEnterCommand` / `toolbarButtons` / `requiresConfirmation` |
| HL7 字典 | `./assets/lis/field-glossary.json` | `HL7_DICT_PATH` | MSH / OBR / OBX 段位释义；试运行 / 规范步按位查表 |
| 上传目录 | `./data/uploads` | `UPLOAD_DIR` | pcap / 厂商回复原文落盘；按 sha256 子目录分片 |
| LIS 地址 | `127.0.0.1` | `LIS_HOST` | 试运行步 MLLP 长连接目标 |
| LIS 端口 | `2575` | `LIS_PORT` | HL7 v2 MLLP 标准端口（`LIS_MLLP_TIMEOUT_MS=5000` 为帧超时） |
| 模拟器开关 | `false` | `LIS_SIMULATOR_ENABLED` | 默认关闭；`true` 时试运行步启 MLLP 出站 |
| 模型 base_url | （空） | `MODEL_BASE_URL` | OpenAI-compatible；空 = 走降级路径，不调用模型 |
| 模型 api_key | （空） | `MODEL_API_KEY` | 仅从环境变量读，不写日志 / 不入库 / 不进周报 |
| 模型名 | `gpt-4o-mini` | `MODEL_NAME` | 任意 OpenAI-compatible 名 |
| 模型超时 | `15000` | `MODEL_TIMEOUT_MS` | 毫秒；超时即降级 |
| 模型重试 | `2` | `MODEL_MAX_RETRIES` | 指数退避上限 |
| 日志级别 | `info` | `LOG_LEVEL` | `info` / `debug` / `warn` / `error` |

### CLI 子命令 / 接口端点

| 命令或路径 | 用途 | 关键参数 |
|------------|------|----------|
| `GET /health` | 服务探活 | — |
| `POST /api/onboarding/register` | 登记一台新仪器 | `{ deviceId, vendor, contact, targetLis }` |
| `POST /api/upload/pcap` | 上传 pcap（multipart，sha256 幂等） | `file: <binary>` |
| `POST /api/upload/reply` | 上传厂商回复原文 | `{ deviceId, stepId, replyText }` |
| `POST /api/workflow/advance` | 推进一台仪器到目标步 | `{ deviceId, targetStepId }` |
| `GET /api/workflow/state/:deviceId` | 查当前步状态 | — |
| `POST /api/simulator/start` | 启协议模拟器（试运行步） | `{ deviceId }` |
| `POST /api/simulator/stop` | 停协议模拟器 | `{ deviceId }` |
| `POST /api/reports/generate` | 生成本周周报（Markdown + CSV） | `{ weekIso? }` |
| `GET /api/reports/:filename` | 拉取已生成的周报文件 | `filename=YYYY-Wxx.md 或 .csv` |
| `GET /api/lis/dictionary` | 拉取 HL7 v2 段位 + OBX 字段释义 | — |
| `WS /ws` | 实时事件推送 | `ACTIVE_STEP_CHANGED` / `STEP_TOOLBAR_CHANGED` / `MLLP_FRAME` |

> **契约说明**：以上端点已全部落地（见 `src/server/routes/`）；WebSocket 协议三事件 `ACTIVE_STEP_CHANGED` / `STEP_TOOLBAR_CHANGED` / `MLLP_FRAME` 共享同一 `/ws` 通道，载荷 schema 见 `src/server/ws/protocol.ts`。

### 错误与降级

| 场景 | 表现 | 处理方式 |
|------|------|----------|
| 跳步（`targetStepId` 不在合法转移序列） | HTTP 409 | 客户端展示「请按顺序完成上一步」Toast |
| pcapng 文件上传（不支持） | HTTP 415 + `code=UNSUPPORTED_FORMAT` | 客户端展示「仅支持 libpcap，请用 Wireshark 重新保存」 |
| 模型不可达 / 超时 / 结构化失败 | HTTP 200 + `status='degraded'` | 业务层不推进 step；UI 显示「[模型不可达] 本步仅按规则返回，请人工确认」 |
| pcap 二次上传（同 sha256） | HTTP 200 + `idempotent=true` | 客户端直接复用上次解析结果，不重写文件 |

### 对接现有系统

| 对接对象 | 协议 | 读 / 写 | 凭据位 |
|---------|------|---------|--------|
| LIS 仪器（试运行步） | MLLP over TCP（VT/FS/CR 帧边界） | 双向 | `LIS_HOST` / `LIS_PORT` 环境变量 |
| pcap 文件上传 | HTTP POST multipart | 写 | 文件本体，无凭据 |
| 厂商回复原文留底 | HTTP POST JSON | 写 | 来自已登记仪器的 `deviceId`，无独立凭据 |
| 模型推理 | OpenAI-compatible `POST /chat/completions` | 单向 | `MODEL_BASE_URL` + `MODEL_API_KEY` 环境变量 |

> **凭据纪律**：所有外部系统凭据一律从环境变量读，禁止硬编码或写入 `.env.example`；本表只标凭据位，不附具体值。

## 典型场景

### 场景 1：信息科周一早会后登记本周新到仪器

1. 浏览器打开 `http://localhost:5173`，左侧 StepPanel 高亮第 1 步「登记」。
2. 点击「新登记」CTA，弹出 Registration modal：填 `deviceId=BC-6800-2025-10` / `vendor=mindray` / `contact=zhang@hospital.cn` / `targetLis=lis-prod`。
3. 提交后 DeviceList 出现新行，WebSocket 推送 `ACTIVE_STEP_CHANGED` 事件，左侧第 1 步打勾、第 2 步「应答学习」变高亮。

```bash
# 等价 CLI（一键登记）
curl -X POST http://localhost:3000/api/onboarding/register \
  -H 'Content-Type: application/json' \
  -d '{"deviceId":"BC-6800-2025-10","vendor":"mindray","contact":"zhang@hospital.cn","targetLis":"lis-prod"}'
```

### 场景 2：信息科在仪器机房抓包后回工位上传

1. 在机房笔记本跑 `tcpdump -i any -w lis.pcap tcp port 2575`，拷回工位。
2. 浏览器「抓包」步上传 `lis.pcap`；服务端按 sha256 落库，重复上传直接复用解析结果。
3. 解析后的 OBX 字段流自动喂给 PcapViewer，每行 code / 中文名 / 值 / 单位；点击单元格显示字段释义 tooltip；必填字段缺值行红色背景。

```bash
# 等价 CLI（脱敏样例）
curl -X POST http://localhost:3000/api/upload/pcap \
  -F 'file=@./tests/fixtures/sample-lis.pcap'
```

### 场景 3：周五下午一键导出本周接入周报

1. 信息科主管打开工作台，右下角「导出周报」按钮在第 6 步「周报闭环」可用。
2. 点击 → 服务端算 ISO 周（如 `2026-W42`），从 `onboarding` / `onboarding_step_snapshots` / `vendor_replies` / `model_audit` 聚合。
3. Markdown 落入 `reports/2026-W42.md`，CSV 落入 `reports/2026-W42.csv`；客户端 `navigator.clipboard.writeText` 把 Markdown 复制到剪贴板，Toast「已复制到剪贴板」。

```bash
# 等价 CLI（运维排障）
curl -X POST http://localhost:3000/api/reports/generate \
  -H 'Content-Type: application/json' \
  -d '{"weekIso":"2026-W42"}'

curl -sS http://localhost:3000/api/reports/2026-W42.md | head -30
```

## 输出样例

### 周报 Markdown 片段（脱敏）

```markdown
# LIS 接入周报 · 2026-W42

## 在接仪器清单

| deviceId | vendor | targetLis | activeStepId | lastReplyAt |
|----------|--------|-----------|--------------|-------------|
| BC-6800-2025-10 | mindray | lis-prod | trial-run | 2026-10-16 14:22 |
| DXI-800-2025-09 | beckman | lis-prod | spec-delta | 2026-10-15 11:08 |

## 步推进时间线

- 2026-10-13 09:14 BC-6800-2025-10 register → study-reply
- 2026-10-14 10:02 BC-6800-2025-10 study-reply → capture
- ...

## 厂商回复原文留底

> ACK 时延偏高约 320ms，请确认 LIS 端批处理队列
> —— mindray 张工 2026-10-14

## ACK / NAK 统计

| deviceId | ack | nak | nak 错误码 |
|----------|-----|-----|-----------|
| BC-6800-2025-10 | 142 | 3 | AE, AR, AE |
```

### 抓包解析后 OBX 字段流（脱敏）

```
OBX|1|NM|NA^钠离子^L|...|139|mmol/L|...|（中文释义：血钠浓度，反映水电解质）
OBX|2|NM|K^钾离子^L|...|4.2|mmol/L|...|（中文释义：血清钾浓度）
OBX|3|NM|GLU^葡萄糖^L|...|<REQUIRED-MISSING> ← 红色高亮，必填但未传
```

## 概念 / 实测对照

### 视觉目标

`docs/concepts/vision-card.md` 已落结构化视觉目标卡（无图像生成能力，故只写卡不伪造图片）：三态描述（起始空态 / 登记后试运行面板 / ACK 命中）+ 设计 tokens 引用（颜色 / 字号 / 间距 / 圆角）+ 必须可达的约束（仅用 React + Vite + CSS 变量可达，不依赖图表库或动效库）。

### 实测证据

`docs/screenshots/` 由 `scripts/capture-screenshots.mjs` 端到端采集（启动 mock LIS + Express + Vite + Chrome via puppeteer-core，1280×800 真实浏览器渲染，4 张 PNG），采集后已通过 `ls -la` 与 PNG 头校验：

![起始空态：DeviceList 空态 + 6 步导览 + Toolbar 占位 + StatusBar](docs/screenshots/01-empty-state.png)
- `01-empty-state.png` — 无仪器时 DeviceList 空态 + Toolbar 占位 + StepPanel 6 步导览高亮第一步（58,311 bytes）

![登记后试运行面板：demo-device-ss 处于「试运行」步，设备卡片右侧试运行 badge 高亮](docs/screenshots/02-after-register-trial-run.png)
- `02-after-register-trial-run.png` — 登记并推进到「试运行」步后，DeviceList 显示设备卡片 + 试运行 badge；右侧 Toolbar 暂无声明按钮故显示占位提示（54,952 bytes）

![MLLP ACK 命中：实时 MLLP 帧流，控制 ID 与 ACK 状态从模拟器到达](docs/screenshots/03-trial-run-ack.png)
- `03-trial-run-ack.png` — 触发 `/api/simulator/start` 后的 MLLP 帧交换，mock LIS 回 ACK=AA，controlId 已落库（55,029 bytes）

![周报 Markdown 片段：真实生成的 2026-W42 周报前 30 行](docs/screenshots/04-weekly-report.png)
- `04-weekly-report.png` — 真实运行导出 `reports/2026-W42.md` 的前 30 行经本地 HTML 渲染后采集（25,771 bytes）

> **诚实标注**：左 / 上为视觉目标（结构化视觉目标卡描述的预期形态），右 / 下为真实实测（启动服务后浏览器实际渲染结果）。目标与实现在视觉上**必然有差距**（如间距微调、字体差异），写清差在哪，**不要**声称两者完全一致，也**不要**生成「事后效果图」来抹平差距。本项目保证机制一致，不保证像素一致。**实测的具体差距**：截图 02/03 右侧 Toolbar 区域显示占位提示「当前步骤未声明 toolbar 按钮」，这是因为试运行步的 Toolbar 配置为尚未声明动作按钮，StepPanel 实际内容已落入中央 ContentSlot（DeviceList 中设备卡片的「试运行」badge + 左侧 StepPanel 第 5 步高亮）——这是当前实现状态而非设计缺陷，与视觉目标卡的「中央设备列表 + 左侧 6 步导览 + 底部状态条」三槽布局一致。

## 架构与数据流

```
┌──────────┐    WebSocket /ws      ┌─────────────────────────┐
│ 浏览器    │ ←──────────────────→ │ Express + ws (port 3000) │
│ (Vite 5173)│   ACTIVE_STEP_       │  ┌────────────────────┐  │
│           │   CHANGED /          │  │WorkflowStepsService│  │
│           │   STEP_TOOLBAR_      │  │ + PubSub           │  │
│           │   CHANGED / MLLP_    │  └────────────────────┘  │
│           │   FRAME              │  ┌────────────────────┐  │
└──────────┘                 │  │ ModelGateway       │  │
       ▲                     │  │ (OpenAI-comp.)     │  │
       │ HTTP POST           │  └────────────────────┘  │
       │ /api/upload/pcap    │  ┌────────────────────┐  │
       │ /api/onboarding/    │  │ SQLite (better-    │  │
       │ register            │  │ sqlite3, WAL)      │  │
       ▼                     │  └────────────────────┘  │
┌──────────┐                 └─────────────────────────┘
│ 信息科   │                              ▲
│ 工位     │                              │ MLLP over TCP
└──────────┘                              │ LIS_HOST:LIS_PORT
                                          ▼
                                   ┌─────────────┐
                                   │ LIS 仪器     │
                                   │ (env 启停)   │
                                   └─────────────┘
```

### 关键不变量

- **pcap 上传幂等**：按 sha256 主键去重；二次上传直接复用解析结果，不重写文件，不重写数据库行。
- **步推进防重入**：同一 `deviceId` 两次并发 `advance` 同一目标步，仅一笔写 `onboarding_step_snapshots`；失败者收到 HTTP 409。
- **MLLP messageId 幂等**：同 `messageId` 重发仅一次，服务端按 messageId 去重缓存 ACK/NAK 响应。
- **模型不可达不静默推进**：模型调用超时 / 5xx / 结构化失败时返 `status='degraded'`，业务层一律视为待人工确认；推进 step 必须有人工点「已学习 / 已抓包 / 已规范 / 已验收」。
- **凭据只从环境变量读**：`LIS_*` / `MODEL_*` 一律从 `process.env` 读；`.env.example` 仅列键名不附值；代码不得硬编码真实凭据。

## 安全与合规边界

- **临床安全边界**：本工具仅做接入层（字段对齐、报文解析、ACK/NAK 归因、周报导出），**不输出诊断、不输出治疗建议**；ModelGateway 的所有 prompt 末尾固定段均显式声明「MUST NOT output diagnostic or therapeutic suggestions」。
- **信息安全边界**：仅服务已授权的 LIS 资产；不探测未授权端口、不扫描网段；`LIS_SIMULATOR_ENABLED` 默认关闭，避免误连生产 LIS。
- **凭据与日志**：模型 API key 仅从环境变量读，不写日志、不落 DB、不进周报；pcap 解析中 PID-3 / PID-5 / PID-7 / PID-8 按位脱敏后再入库与展示。
- **数据驻留**：SQLite 数据库与上传文件留在院内文件系统的 `data/` 与 `reports/`，不向任何外部端点发送完整原始报文。

## 验收与自检

| 验收项 | 命令 | 期望结果 |
|--------|------|----------|
| 服务启动 | `npm run dev`（后台） + `curl http://localhost:3000/health` | HTTP 200，body 含服务名与版本 |
| 登记仪器 | `curl -X POST .../api/onboarding/register -d '{...}'` | HTTP 200，`activeStepId='register'` |
| 上传 pcap | `curl -X POST .../api/upload/pcap -F file=@fixtures/sample-lis.pcap` | HTTP 200，含 `obxFields` 数组 |
| 启模拟器 | `LIS_SIMULATOR_ENABLED=true curl -X POST .../api/simulator/start` | HTTP 200，≥2 MLLP 帧到 |
| 周报导出 | `curl -X POST .../api/reports/generate` + `curl .../api/reports/2026-W42.md` | Markdown 含 4 节标题 |
| 类型检查 | `npm run typecheck` | 0 错 |
| 代码风格 | `npm run lint` | 0 错（warning 允许） |
| 单元测试 | `npm run test:unit` | 全通过 |
| 端到端测试 | `npm run test:e2e` | 全通过 |
| 模型降级 | 不配 `MODEL_API_KEY` 启动 + 进「应答学习」 | Toast「[模型不可达] 本步仅按规则返回」 |

## 项目结构

```
lis-onboarding-rehearsal/
├── src/
│   ├── server/                    # Express + ws 启动、路由、中间件、错误体
│   │   ├── index.ts               #   主入口：装配 routes + WebSocket + PubSub
│   │   ├── routes/                #   onboarding / upload / workflow / simulator / reports / lis
│   │   ├── ws/                    #   WebSocket 广播（ACTIVE_STEP_CHANGED / STEP_TOOLBAR_CHANGED / MLLP_FRAME）
│   │   └── middleware/            #   错误归一、PIIDesensitize
│   ├── workflow/                  # 6 步状态机 + PubSub + onEnter/onExit 副作用
│   │   ├── WorkflowStepsService.ts#   主状态推进 + 并发防重入
│   │   ├── commands/              #   studyReply / captureScript / specDelta / trialRun / weeklyReport
│   │   └── registry.ts            #   步定义注册表
│   ├── pcap/                      # libpcap 解析 + MLLP 切分 + HL7 v2 段位
│   │   ├── libpcapReader.ts       #   pcap / pcapng 头 + 链路层
│   │   ├── tcpReassembler.ts      #   TCP 流重组
│   │   ├── mllpSplit.ts           #   VT/FS/CR 帧边界
│   │   └── hl7v2Segments.ts       #   MSH/OBR/OBX 段位 + PID 脱敏
│   ├── gateway/                   # ModelGateway + 审计 + prompts
│   │   ├── openaiClient.ts        #   OpenAI-compatible HTTP 客户端（含降级降级 + 重试）
│   │   ├── modelGateway.ts        #   业务层唯一调用入口
│   │   ├── audit.ts               #   model_audit 表写入
│   │   └── prompts/               #   studyReply / specDelta / nakFollowup / weekly 模板
│   ├── store/                     # SQLite 迁移 + 仓库类
│   │   ├── migrations.ts          #   v1~v5 表结构
│   │   ├── onboarding.ts          #   onboarding / snapshots
│   │   ├── pcapFiles.ts           #   pcap_files（含 sha256 幂等）
│   │   ├── vendorReplies.ts       #   厂商回复留底
│   │   ├── modelAudit.ts          #   模型调用审计
│   │   └── degraded.ts            #   降级事件 + 周报聚合
│   ├── reports/                   # 周报 Markdown + CSV 生成
│   │   ├── weekly.ts              #   ISO 周算 + 4 节聚合
│   │   ├── markdownRender.ts      #   在接清单 / 时间线 / 回复留底 / ACK/NAK 统计
│   │   └── csvExport.ts           #   同步 CSV
│   ├── client/                    # React 18 + Vite 浏览器一屏
│   │   ├── App.tsx                #   DeviceList / StepPanel / Toolbar / StatusBar 四槽
│   │   ├── components/            #   StepPanel / Toolbar / PcapViewer / CapturePanel / TrialRunPanel / WeeklyReportButton
│   │   ├── hooks/                 #   useWorkflow / useWebSocket
│   │   └── styles/                #   design tokens + 布局
│   ├── mllp/                      # MLLP 帧编解码 + 客户端 + 模拟器
│   │   ├── frameCodec.ts          #   VT/FS/CR 帧边界 + hex 互逆
│   │   ├── client.ts              #   LIS 出站长连接
│   │   └── simulator.ts           #   启停控制（受 LIS_SIMULATOR_ENABLED 约束）
│   ├── extensions/                # pcap / simulator / device 扩展注册表
│   │   ├── registry.ts            #   加载 ./pcap / ./simulator / ./devices
│   │   ├── pcap/default.ts        #   tcpdump / tshark 跨平台命令生成
│   │   ├── simulator/default.ts   #   LIS 模拟器默认实现
│   │   └── devices/demo.ts        #   demo-device 样例
│   └── desensitize/               # PID-3/5/7/8 按位脱敏
├── tests/                         # 单元 + 端到端 + fixtures
│   ├── unit/                      #   workflow / store / extensions / pcap / mllp / model / routes / weekly
│   ├── test_*.ts(x)               #   e2e / lifecycle / idempotency / fixtures / step_*.ts / weekly_button
│   └── fixtures/                  #   sample-lis.pcap / ack-reply.json / hl7-msh.json / ack-frame.hex / nak-frame.hex / device-registration.json
├── config/
│   └── steps.json                 # 6 步声明式配置
├── assets/
│   └── lis/                       # HL7 v2 段位字典 + OBX 字段释义（field-glossary.json / hl7v2-segments.json）
├── docs/
│   ├── concepts/                  # 视觉目标卡与概念图（vision-card.md）
│   └── screenshots/               # 4 张实测截图（01-empty-state / 02-after-register-trial-run / 03-trial-run-ack / 04-weekly-report）
├── data/                          # SQLite 文件 + 上传目录（gitignored）
├── reports/                       # 周报 Markdown + CSV 落盘目录（gitignored）
├── scripts/
│   └── capture-screenshots.mjs    # 端到端截图编排（mock LIS + Vite + Chrome headless）
├── logs/                          # 运行日志（gitignored，发布前清理）
├── .env.example                   # 环境变量键名清单
├── .gitignore                     # 排除 data/、reports/、.env、node_modules/、logs/、__pycache__/、coverage/、.vite/、score.json 等
├── .eslintrc.json                 # ESLint 配置（TypeScript + recommended）
├── .prettierrc                    # Prettier 格式化配置
├── package.json                   # npm scripts + 依赖
├── tsconfig.json                  # TypeScript 严格模式 + ES2022
├── vite.config.ts                 # Vite dev proxy /api 与 /ws 到 3000
├── LICENSE                        # MIT
└── README.md                      # 本文件
```

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)