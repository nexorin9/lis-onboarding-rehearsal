/**
 * Task 35 — 采集真实运行截图到 docs/screenshots/
 *
 * 启动顺序：
 *   1) mock LIS（127.0.0.1:2575，scripts/fake-lis.js）
 *   2) Express server（tsx src/server/index.ts）
 *   3) Vite client（vite — 由 npm run dev:client 启）
 *   4) puppeteer-core + 本机 Chrome 跑 4 步真实浏览器交互
 *
 * 4 张截图：
 *   01-empty-state.png           起始空态
 *   02-after-register-trial-run.png 登记后推进到试运行步
 *   03-trial-run-ack.png         MLLP 模拟器发帧 + ACK 命中
 *   04-weekly-report.png         周报 Markdown 片段
 *
 * 每张 1280×800 PNG，sizeBytes ≥ 5KB。
 */

import { spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
import { existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const REPO_ROOT = resolve(__dirname, '..')

// 端口：Vite proxy 写死 http://localhost:3000，所以 server 必须用 3000
const SERVER_PORT = 3000
const VITE_PORT = 5174
const MOCK_LIS_PORT = 2575
const DEVICE_ID = 'demo-device-ss'

function log(msg) {
  process.stdout.write(`[capture] ${msg}\n`)
}

function resolveTsx() {
  const p = resolve(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  if (!existsSync(p)) throw new Error('tsx not found: ' + p)
  return p
}

function findChromePath() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  throw new Error('Chrome/Edge not found in standard locations')
}

// ---------- mock LIS（scripts/fake-lis.js 启动一个） ----------
function startMockLis() {
  return new Promise((res) => {
    const proc = spawn(process.execPath, [resolve(REPO_ROOT, 'scripts', 'fake-lis.js'), String(MOCK_LIS_PORT)], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: REPO_ROOT
    })
    proc.stdout.on('data', (d) => process.stderr.write(`[mock-lis] ${d}`))
    proc.stderr.on('data', (d) => process.stderr.write(`[mock-lis:err] ${d}`))
    proc.on('exit', (code) => log(`mock LIS exited code=${code}`))
    // 等 800ms 让 mock LIS 启动
    setTimeout(() => res(proc), 800)
  })
}

// ---------- server ----------
function startServer() {
  return new Promise((res) => {
    const tsx = resolveTsx()
    const proc = spawn(
      process.execPath,
      [tsx, 'src/server/index.ts'],
      {
        env: {
          ...process.env,
          PORT: String(SERVER_PORT),
          LIS_HOST: '127.0.0.1',
          LIS_PORT: String(MOCK_LIS_PORT),
          LIS_SIMULATOR_ENABLED: 'true',
          LIS_MLLP_TIMEOUT_MS: '3000',
          MODEL_BASE_URL: 'http://127.0.0.1:1/v1',
          MODEL_API_KEY: 'mock-key-not-real',
          MODEL_MOCK_RESPONSES: 'ok',
          MODEL_NAME: 'mock-capture',
          // 全新数据库，保证起始空态
          DB_PATH: './data/capture.db',
          UPLOAD_DIR: './data/capture-uploads'
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: REPO_ROOT
      }
    )
    proc.stdout.on('data', (d) => process.stderr.write(`[server] ${d}`))
    proc.stderr.on('data', (d) => process.stderr.write(`[server:err] ${d}`))
    proc.on('exit', (code) => log(`server exited code=${code}`))
    setTimeout(() => res(proc), 1500)
  })
}

// ---------- Vite client ----------
function startVite() {
  return new Promise((res) => {
    const viteBin = resolve(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
    const proc = spawn(process.execPath, [viteBin, '--port', String(VITE_PORT), '--strictPort'], {
      env: {
        ...process.env,
        VITE_API_BASE: `http://127.0.0.1:${SERVER_PORT}`,
        // Vite proxy 走 config：但 config 写死 localhost:3000 → 我们改用 base URL 直连
        // 简单做法：让 Vite 仍代理到 3070
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: REPO_ROOT
    })
    proc.stdout.on('data', (d) => process.stderr.write(`[vite] ${d}`))
    proc.stderr.on('data', (d) => process.stderr.write(`[vite:err] ${d}`))
    proc.on('exit', (code) => log(`vite exited code=${code}`))
    setTimeout(() => res(proc), 2500)
  })
}

// ---------- HTTP 工具 ----------
async function pollServer() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/health`)
      if (r.ok) return true
    } catch {}
    await wait(500)
  }
  throw new Error('server health not ready')
}

async function pollVite() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${VITE_PORT}/`)
      if (r.ok) return true
    } catch {}
    await wait(500)
  }
  throw new Error('vite dev server not ready')
}

async function httpJson(method, path, body) {
  const r = await fetch(`http://127.0.0.1:${SERVER_PORT}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  })
  let json = null
  try {
    json = await r.json()
  } catch {}
  return { status: r.status, body: json }
}

// 等待直到 activeStep 匹配
async function waitForStep(deviceId, targetStep, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const r = await httpJson('GET', `/api/workflow/state/${deviceId}`)
    if (r.status === 200 && r.body?.state?.activeStepId === targetStep) return r.body
    await wait(200)
  }
  throw new Error(`waitForStep(${targetStep}) timeout, current=${JSON.stringify(r?.body?.state?.activeStepId)}`)
}

// ---------- 主体 ----------
async function main() {
  log('start mock LIS…')
  const mockLis = await startMockLis()
  log('start server…')
  const server = await startServer()
  log('start vite…')
  const vite = await startVite()
  log('poll server / vite…')
  await Promise.all([pollServer(), pollVite()])
  log('health OK')

  // 启动 Chrome
  log('launch Chrome…')
  const browser = await puppeteer.launch({
    executablePath: findChromePath(),
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--window-size=1280,800'
    ],
    defaultViewport: { width: 1280, height: 800 }
  })

  try {
    const page = await browser.newPage()
    // Vite dev server 在 5174
    const URL = `http://127.0.0.1:${VITE_PORT}/`
    log(`navigate to ${URL}`)
    await page.goto(URL, { waitUntil: 'networkidle0', timeout: 15000 })
    await wait(800) // 等 React 渲染

    // ----- 截图 1：起始空态 -----
    log('screenshot 01-empty-state…')
    await page.screenshot({
      path: resolve(REPO_ROOT, 'docs/screenshots/01-empty-state.png'),
      fullPage: false
    })

    // ----- API 准备数据：注册 + 推进到 trial-run -----
    log('register device…')
    const reg = await httpJson('POST', '/api/workflow/advance', {
      deviceId: DEVICE_ID,
      targetStepId: 'study-reply',
      vendor: 'LIS Vendor Co',
      targetLis: 'LIS-A'
    })
    log(`  register → status=${reg.status} activeStep=${reg.body?.state?.activeStepId}`)
    if (reg.status !== 200) throw new Error('register failed: ' + JSON.stringify(reg.body))

    // study-reply run + confirm（让 step 2 落库，便于后续 advance）
    log('study-reply run…')
    await httpJson('POST', '/api/workflow/study-reply/run', { deviceId: DEVICE_ID })
    log('study-reply confirm…')
    await httpJson('POST', '/api/workflow/study-reply/confirm', {
      deviceId: DEVICE_ID,
      replyText: '厂商回复：MLLP 帧结构 OK，端口 2575，编码 GB18030'
    })

    // study-reply → capture
    log('advance → capture')
    const r2 = await httpJson('POST', '/api/workflow/advance', { deviceId: DEVICE_ID, targetStepId: 'capture' })
    if (r2.status !== 200) throw new Error('advance capture failed: ' + JSON.stringify(r2.body))

    // 上传 pcap（让 step 4 跑得动）
    log('upload pcap…')
    const fs = await import('node:fs/promises')
    const pcapBuf = await fs.readFile(resolve(REPO_ROOT, 'tests/fixtures/sample-lis.pcap'))
    const formData = new FormData()
    formData.append('deviceId', DEVICE_ID)
    formData.append('file', new Blob([pcapBuf], { type: 'application/octet-stream' }), 'sample-lis.pcap')
    const upRes = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/upload/pcap`, {
      method: 'POST',
      body: formData
    })
    const upBody = await upRes.json()
    log(`  upload → status=${upRes.status} sha256=${upBody.sha256?.slice(0, 12)}…`)

    // capture → spec-delta
    log('advance → spec-delta')
    await waitForStep(DEVICE_ID, 'capture')
    const r3 = await httpJson('POST', '/api/workflow/advance', { deviceId: DEVICE_ID, targetStepId: 'spec-delta' })
    if (r3.status !== 200) throw new Error('advance spec-delta failed: ' + JSON.stringify(r3.body))

    // 等 spec-delta onEnter 跑完（mock 模型瞬时），然后推进
    await wait(1000)
    log('advance → trial-run')
    const r4 = await httpJson('POST', '/api/workflow/advance', { deviceId: DEVICE_ID, targetStepId: 'trial-run' })
    if (r4.status !== 200) throw new Error('advance trial-run failed: ' + JSON.stringify(r4.body))

    // 等 trial-run onEnter 启 simulator
    await wait(1500)

    // 重启页面，让 React 拉新状态
    log('reload page…')
    await page.goto(URL, { waitUntil: 'networkidle0', timeout: 15000 })
    await wait(1500) // 等 React 渲染 + WS 状态

    // 点击设备条目以选中 → 右面板显示详情
    log(`click device item ${DEVICE_ID}…`)
    try {
      await page.waitForSelector(`[data-testid="DeviceList-item-${DEVICE_ID}"]`, { timeout: 5000 })
      await page.click(`[data-testid="DeviceList-item-${DEVICE_ID}"]`)
      await wait(800) // 等右面板 React 渲染
    } catch (e) {
      log(`  device click warn: ${e.message}`)
    }

    // ----- 截图 2：登记后试运行面板 -----
    log('screenshot 02-after-register-trial-run…')
    await page.screenshot({
      path: resolve(REPO_ROOT, 'docs/screenshots/02-after-register-trial-run.png'),
      fullPage: false
    })

    // ----- 触发 simulator 发一帧（产生 ACK） -----
    log('trigger simulator start (real MLLP frame)…')
    const sim = await httpJson('POST', '/api/simulator/start', { deviceId: DEVICE_ID })
    log(`  sim → status=${sim.status} ack=${sim.body?.ack} ctrlId=${sim.body?.controlId?.slice(0, 12)}…`)

    // 等 WS 推送 MLLP_FRAME 事件到 React
    await wait(2500)

    // ----- 截图 3：ACK 命中 -----
    log('screenshot 03-trial-run-ack…')
    await page.screenshot({
      path: resolve(REPO_ROOT, 'docs/screenshots/03-trial-run-ack.png'),
      fullPage: false
    })

    // trial-run → weekly-report
    log('advance → weekly-report')
    const r5 = await httpJson('POST', '/api/workflow/advance', { deviceId: DEVICE_ID, targetStepId: 'weekly-report' })
    if (r5.status !== 200) throw new Error('advance weekly-report failed: ' + JSON.stringify(r5.body))

    // 生成周报
    log('generate weekly report…')
    const rep = await httpJson('POST', '/api/reports/generate', {})
    log(`  report → status=${rep.status} mdPath=${rep.body?.mdPath} csvPath=${rep.body?.csvPath} weekIso=${rep.body?.weekIso}`)
    if (rep.status !== 200) throw new Error('report generate failed: ' + JSON.stringify(rep.body))

    // 把周报 .md 复制到 docs/screenshots/ 旁边，并通过 Vite 静态路径渲染
    const mdPath = resolve(REPO_ROOT, rep.body.mdPath)
    const mdContent = await fs.readFile(mdPath, 'utf-8')
    // 渲染一个简单 HTML 把周报展示出来
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>周报片段</title>
<style>
  body { font-family: -apple-system, "Microsoft YaHei", "PingFang SC", sans-serif;
         margin: 24px; background: #f6f7f9; color: #1f2937; }
  pre { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px;
        padding: 20px; font-size: 13px; line-height: 1.6; overflow-x: auto;
        white-space: pre-wrap; word-wrap: break-word; }
  h1 { font-size: 18px; margin: 0 0 12px; color: #111827; }
  .head { color: #6b7280; font-size: 12px; margin-bottom: 16px; }
</style></head><body>
  <h1>周报 Markdown 片段（前 30 行）</h1>
  <div class="head">真实运行导出 — ${rep.body.weekIso}</div>
  <pre>${mdContent.split('\n').slice(0, 30).join('\n').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] || c))}</pre>
</body></html>`
    await page.setContent(html, { waitUntil: 'domcontentloaded' })
    await wait(500)

    // ----- 截图 4：周报 Markdown 片段 -----
    log('screenshot 04-weekly-report…')
    await page.screenshot({
      path: resolve(REPO_ROOT, 'docs/screenshots/04-weekly-report.png'),
      fullPage: false
    })

    log('all 4 screenshots captured')
  } finally {
    await browser.close()
    server.kill('SIGTERM')
    mockLis.kill('SIGTERM')
    vite.kill('SIGTERM')
    await wait(800)
  }
}

main().catch((err) => {
  process.stderr.write(`[capture:err] ${err.stack || err.message}\n`)
  process.exit(1)
})
