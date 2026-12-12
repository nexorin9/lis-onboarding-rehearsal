import { spawn } from 'node:child_process'
import { setTimeout as wait } from 'node:timers/promises'
const repoRoot = process.cwd()
const tsxCli = resolveTsx()
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
function resolveTsx() {
  const p = resolve(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  if (!existsSync(p)) throw new Error('tsx not found: ' + p)
  return p
}
const serverEntry = resolve(repoRoot, 'src', 'server', 'index.ts')
const proc = spawn(process.execPath, [tsxCli, serverEntry], {
  env: {
    ...process.env,
    PORT: '3099',
    LIS_HOST: '127.0.0.1',
    LIS_PORT: '2575',
    LIS_SIMULATOR_ENABLED: 'true'
  },
  stdio: 'inherit',
  cwd: repoRoot
})
await wait(6000)
proc.kill('SIGTERM')
