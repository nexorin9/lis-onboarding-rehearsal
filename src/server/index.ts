import express, { type Request, type Response } from 'express'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'

import { readConfig, configSummary, projectRootDir } from './config.js'
import { attachWsServer, broadcastAll, socketCount, subscribePubSub } from './ws.js'
import { errorMiddleware } from './middleware/error.js'
import { uploadRouter } from './routes/upload.js'
import { workflowRouter } from './routes/workflow.js'
import { reportsRouter } from './routes/reports.js'
import { simulatorRouter } from './routes/simulator.js'
import { lisRouter } from './routes/lis.js'
import { onboardingRouter } from './routes/onboarding.js'
import { notImplemented as _notImplemented } from './middleware/error.js'
import { getPubsub } from './workflow-singleton.js'
import { autoRegisterDefaults, listIds } from '../extensions/registry.js'
import { setupGracefulShutdown, defaultSimulatorAggregator } from './lifecycle.js'
import { getStore } from '../store/db.js'
import path from 'node:path'

const cfg = readConfig()

const app = express()

app.use(express.json({ limit: '20mb' }))

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    service: cfg.service.name,
    version: cfg.service.version,
    env: cfg.service.env,
    uptimeSeconds: Math.round(process.uptime()),
    pid: process.pid,
    sockets: socketCount(),
    now: new Date().toISOString()
  })
})

app.use('/api/upload', uploadRouter)
app.use('/api/workflow', workflowRouter)
app.use('/api/reports', reportsRouter)
app.use('/api/simulator', simulatorRouter)
app.use('/api/lis', lisRouter)
app.use('/api/onboarding', onboardingRouter)

app.get('/', (_req: Request, res: Response) => {
  res.status(200).json({
    service: cfg.service.name,
    version: cfg.service.version,
    docs: 'README.md',
    projectRoot: projectRootDir(),
    config: configSummary(cfg),
    sockets: socketCount()
  })
})

app.use((req: Request, res: Response, next) => {
  if (req.path.startsWith('/api/')) {
    return _notImplemented(req, res)
  }
  next()
})

app.use(errorMiddleware)

const server = createServer(app)
const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false })
attachWsServer(wss)
subscribePubSub(getPubsub())

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    process.stderr.write(
      `[server.error] EADDRINUSE: port ${cfg.port} already in use; abort startup (pid=${process.pid})\n`
    )
    process.exit(1)
  }
  console.error('[server.error]', err)
  process.exitCode = 1
})

/**
 * Bootstrap order matters: extensions must be auto-registered BEFORE the
 * server starts listening, because route handlers (e.g. /api/simulator/start)
 * call `loadExtension('simulator', ...)` synchronously. Without bootstrap, the
 * route returns 500 SIMULATOR_LOAD_FAILED.
 */
async function bootstrap(): Promise<void> {
  await autoRegisterDefaults()
  const registeredSim = listIds('simulator')
  const registeredPcap = listIds('pcap')
  const registeredDevice = listIds('device')
  console.log(
    '[extensions] registered: pcap=%d simulator=%d device=%d',
    registeredPcap.length,
    registeredSim.length,
    registeredDevice.length
  )
  // 立即物化 store（跑 migrations + 拿到 db 句柄），关闭时按单例 close
  const store = getStore()
  console.log('[store] opened at %s (inMemory=%s)', cfg.dbPath, store.inMemory)
  server.listen(cfg.port, () => {
    const banner = `[${cfg.service.name}] listening on http://localhost:${cfg.port} (env=${cfg.service.env})`
    console.log(banner)
    console.log('[config]', JSON.stringify(configSummary(cfg), null, 2))
    console.log('[ws] endpoint at ws://localhost:%d/ws', cfg.port)
    console.log(
      '[model] %s',
      cfg.model.baseUrl && cfg.model.apiKey
        ? `enabled (${cfg.model.name})`
        : 'disabled — steps will fall back to deterministic + manual-confirm'
    )
    // 启动成功后立刻注册关闭钩子：SIGTERM/SIGINT/未捕获异常都会走 graceful shutdown
    // 5s 超时后强退，避免 simulator 重连退避把进程挂住
    setupGracefulShutdown({
      server,
      store,
      simulators: defaultSimulatorAggregator(),
      errorLogPath: path.resolve(process.cwd(), 'logs', 'error.log'),
      shutdownTimeoutMs: 5000
    })
  })
}

void bootstrap()

export { app, server, wss, broadcastAll }
