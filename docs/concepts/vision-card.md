# 视觉目标卡 · LIS 接入推演工作台

> 本卡由 Phase 1 Step 6 产出，作为 Phase 4 实现的可见锚点；运行环境不具备图像生成能力，故只写结构化卡，不伪造概念图。

## 三个状态

### 起始态 — 空 DeviceList + 6 步导览

- **画面**：浏览器 `http://localhost:5173/` 整页；左 240px 宽 StepPanel 自上而下 6 步导览（登记 / 应答学习 / 抓包 / 协议规范 / 试运行 / 周报闭环），第 1 步深蓝高亮、其余 5 步灰色。
- **中间**：DeviceList 表格空态，居中显示「暂无在接仪器，点「+ 新登记」开始」+ 大号「+ 新登记」CTA 按钮。
- **右上**：Toolbar 占位，仅显示当前步名 + 0 按钮。
- **右下**：RecentActivity 流空态。
- **状态条**：左上 12px 字号「LIS Onboarding Rehearsal Workbench · 0 仪器在接 · 0 仪器已结」。

### 首个可用瞬间 — 登记 1 台仪器后进入「试运行」

- **画面**：StepPanel 第 1 步打勾，第 2-4 步灰色，**第 5 步「试运行」深蓝高亮**（演示态允许跳步导览）。
- **中间**：MllpFrameStream 占 60% 宽，实时滚动 2-3 条 MLLP 帧（每行 7 字段：timestamp / direction / MSH-9 / MSH-10 / messageId / frameBytes / crc）。
- **右侧 30%**：AckNakStat 卡片显示「ACK 142 · NAK 3 · 错误码 AE/AR/AE」+ LatencyGauge 折线（最近 60s 中位 320ms）。
- **Toolbar**：3 个按钮「启协议模拟器（深蓝主按钮）/ 停协议模拟器 / 发 ACK 测试」。
- **状态条**：左上更新为「1 仪器在接 · 试运行 · 0 仪器已结」。

### 成形态 — 周五一键导出周报

- **画面**：StepPanel 6 步全打勾，第 6 步「周报闭环」深蓝高亮。
- **中间**：WeeklyReportPreview 渲染 Markdown 周报（标题 + 在接仪器表 + 步推进时间线 + 厂商回复原文留底 + ACK/NAK 统计四节）。
- **右侧**：右下角 Toast「已复制到剪贴板 · reports/2026-W42.md 已落盘 · reports/2026-W42.csv 已落盘」3 秒后自动消失。
- **Toolbar**：2 个按钮「导出周报（深蓝主按钮）/ 复制 Markdown」。

## 画面类型

- **类型**：浏览器界面（React 18 SPA + Vite 5 dev server + WebSocket `/ws`）。
- **由何服务支撑**：Vite dev server 在 5173 端口代理 `/api` 与 `/ws` 到 Express + ws（3000 端口）；生产态 build 后 Express 静态托管 `dist/client/`。
- **不画**：本地 CLI 表格 / 桌面小窗 / 大屏简报。本轮交付形态由 `GITHUB_SEED.md` 「本轮交付形态」锁定为浏览器工作台，不退回 CLI。

## 视觉语言

### 配色

| 角色 | 色值 | 用途 |
|------|------|------|
| 主色（深蓝） | `#1F4FD9` | StepPanel 当前步高亮、主 CTA 按钮、StepBar 已完成打勾 |
| 强调（暖橙） | `#E76A2C` | MLLP 帧「NAK」红橙、Toast「已复制到剪贴板」边框 |
| 成功 | `#1E9B62` | ACK 帧左侧 3px 竖条、StepBar 已完成打勾背景 |
| 危险 | `#C2410C` | OBX 必填字段缺失行背景、`status='degraded'` Toast |
| 背景 | `#F5F7FB` | 整页背景 |
| 卡片 | `#FFFFFF` | 卡片背景，1px `#E2E6EE` 边框 |
| 主文字 | `#0F172A` | 卡片主文字 |
| 次文字 | `#64748B` | 字段释义 tooltip、说明文 |
| 边框 | `#E2E6EE` | 卡片、表格线、Toolbar 分隔线 |
| 步推进 | `#1E9B62` 25% alpha | StepBar 进度条 |

### 字体族

`"PingFang SC", "Microsoft YaHei", -apple-system, "Segoe UI", sans-serif`；正文 14px / 行高 22px；标题 16-18px；代码与字段名 `"JetBrains Mono", Consolas, monospace` 13px。

### 信息层级（哪一栏最显眼）

- **第一眼** → StepPanel 当前步高亮（深蓝 `#1F4FD9` 实心圆 + 18px 字号 + 600 字重）。
- **第二眼** → MllpFrameStream / PcapViewer / WeeklyReportPreview 当前步主面板（60% 宽，白底卡片 + 1px 边框）。
- **第三眼** → Toolbar 主按钮（深蓝实心 + 白字 + 14px 字 + 100% 圆角 6px）。
- **最弱** → 右下角 RecentActivity（13px 次文字色）。

### 留白密度

- 卡片内 padding 16px；卡片间间距 12px。
- StepPanel 左右 padding 12px；步项间 6px。
- 主面板滚动条 8px 宽、半透明。

### 圆角与阴影

- 卡片 6px 圆角；按钮 6px 圆角；StepBar 进度条 3px 圆角。
- 卡片阴影 `0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px rgba(15, 23, 42, 0.04)`；Hover 阴影 `0 4px 12px rgba(15, 23, 42, 0.08)`。
- Toolbar 主按钮阴影 `0 1px 0 rgba(255, 255, 255, 0.12) inset`。

## 必须可达的约束

- **只允许出现用当前依赖真能做出来的元素**：
  - React 18 + Vite 5 + CSS 变量（无 Tailwind）+ WebSocket 推送；可渲染列表、表格、卡片、状态条、Toast、进度条。
  - `better-sqlite3` + WAL 模式；可支撑「试运行」步 60s 内连续 ≥50 帧的 MLLP 帧流滚动。
- **禁止画出现有依赖做不出的效果**：
  - 禁止 WebGL 3D 场景（无 three.js / pixi.js）。
  - 禁止动效库驱动的复杂过渡（无 framer-motion / react-spring；只用 CSS transition ≤200ms）。
  - 禁止图表库（无 chart.js / echarts / d3）；LatencyGauge 用 1px 折线 SVG 手画。
  - 禁止 Web 组件 / 微前端架构（无 single-spa / qiankun）。
- **字体回退**：`PingFang SC` 不在 Windows 时回退到 `Microsoft YaHei`，两种字体内中文都不会出方块；不引入 Web 字体（不联网）。
- **响应式**：仅 1280px-1920px 桌面分辨率下保证；窄屏不优化（医院信息科工位统一 1080p+）。

## 收尾承诺

- Phase 4 收尾会采集真实运行截图（CLI 会话 / 浏览器渲染 / Markdown 周报片段）到 `docs/screenshots/`。
- README 的「概念 / 实测对照」小节会**诚实标注**目标与实测的差距（间距、字体、颜色细微差异），**不得**声称两者完全一致，也**不得**生成事后效果图抹平差距。
