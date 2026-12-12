import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PROJECT_ROOT = path.resolve(__dirname, '..', '..')

export interface AppConfig {
  port: number
  dbPath: string
  stepsConfigPath: string
  hl7DictPath: string
  uploadDir: string
  lis: {
    host: string
    port: number
    timeoutMs: number
    simulatorEnabled: boolean
  }
  model: {
    baseUrl: string | null
    apiKey: string | null
    name: string
    timeoutMs: number
    maxRetries: number
  }
  service: {
    name: string
    version: string
    env: string
  }
}

function readEnvInt(key: string, defaultValue: number): number {
  const raw = process.env[key]
  if (raw === undefined || raw === '') return defaultValue
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid integer in env ${key}=${raw}`)
  }
  return parsed
}

function readEnvBool(key: string, defaultValue: boolean): boolean {
  const raw = process.env[key]
  if (raw === undefined || raw === '') return defaultValue
  return /^(1|true|yes|on)$/i.test(raw)
}

function readEnvPath(key: string, defaultValue: string): string {
  const raw = process.env[key]
  const fallback = path.isAbsolute(defaultValue)
    ? defaultValue
    : path.resolve(PROJECT_ROOT, defaultValue)
  if (raw === undefined || raw === '') return fallback
  return path.isAbsolute(raw) ? raw : path.resolve(PROJECT_ROOT, raw)
}

export function readConfig(): AppConfig {
  return {
    port: readEnvInt('PORT', 3000),
    dbPath: readEnvPath('DB_PATH', './data/onboarding.db'),
    stepsConfigPath: readEnvPath('STEPS_CONFIG_PATH', './config/steps.json'),
    hl7DictPath: readEnvPath('HL7_DICT_PATH', './assets/lis/field-glossary.json'),
    uploadDir: readEnvPath('UPLOAD_DIR', './data/uploads'),
    lis: {
      host: process.env.LIS_HOST ?? '127.0.0.1',
      port: readEnvInt('LIS_PORT', 2575),
      timeoutMs: readEnvInt('LIS_MLLP_TIMEOUT_MS', 5000),
      simulatorEnabled: readEnvBool('LIS_SIMULATOR_ENABLED', false)
    },
    model: {
      baseUrl: process.env.MODEL_BASE_URL?.trim() || null,
      apiKey: process.env.MODEL_API_KEY?.trim() || null,
      name: process.env.MODEL_NAME ?? 'gpt-4o-mini',
      timeoutMs: readEnvInt('MODEL_TIMEOUT_MS', 15000),
      maxRetries: readEnvInt('MODEL_MAX_RETRIES', 2)
    },
    service: {
      name: 'lis-onboarding-rehearsal',
      version: '0.1.0',
      env: process.env.NODE_ENV ?? 'development'
    }
  }
}

export function configSummary(cfg: AppConfig): Record<string, unknown> {
  return {
    service: cfg.service,
    port: cfg.port,
    db: cfg.dbPath,
    steps: cfg.stepsConfigPath,
    hl7: cfg.hl7DictPath,
    uploadDir: cfg.uploadDir,
    lis: {
      host: cfg.lis.host,
      port: cfg.lis.port,
      timeoutMs: cfg.lis.timeoutMs,
      simulatorEnabled: cfg.lis.simulatorEnabled
    },
    model: {
      baseUrl: cfg.model.baseUrl,
      name: cfg.model.name,
      hasApiKey: cfg.model.apiKey !== null,
      timeoutMs: cfg.model.timeoutMs,
      maxRetries: cfg.model.maxRetries
    }
  }
}

export function projectRootDir(): string {
  return PROJECT_ROOT
}
