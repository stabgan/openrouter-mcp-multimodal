import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MiB = 1024 * 1024;

export interface Config {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  /** Root for files the server writes. */
  readonly outputRoot: string;
  /** Root for files the server may read. */
  readonly inputRoot: string;
  /** Per-user directory for async job state. Never inside the output root. */
  readonly stateDir: string;
  readonly unsafePaths: boolean;
  readonly catalogTtlMs: number;
  readonly maxInput: { image: number; audio: number; video: number };
  /** Largest binary returned inline; anything larger is saved to disk. */
  readonly maxInline: { image: number; audio: number; video: number };
  readonly maxImageDimension: number;
  readonly jpegQuality: number;
  readonly logLevel: 'error' | 'warn' | 'info' | 'debug';
  /** Refuse paid calls once this session has spent more than this many USD. 0 disables. */
  readonly sessionBudgetUsd: number;
  /** Largest generated output the server will download or stream, and the result text cap. */
  readonly limits: {
    generatedAudioBytes: number;
    generatedVideoBytes: number;
    resultTextChars: number;
  };
  /** Default `max_completion_tokens` for chat when a call sets none. */
  readonly maxTokens?: number;
  readonly videoPollMs: number;
  /** Send the response-cache header on every cacheable call. */
  readonly cacheDefault: boolean;
  readonly models: { video: string; videoGen: string };
  /** `OPENROUTER_PROVIDER_*` routing defaults, merged under each call's own `provider`. */
  readonly providerDefaults: Readonly<Record<string, unknown>>;
}

type Env = Record<string, string | undefined>;

function int(env: Env, name: string, fallback: number, min = 1): number {
  const raw = env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= min ? n : fallback;
}

function list(raw: string | undefined): string[] | undefined {
  if (!raw?.trim()) return undefined;
  const text = raw.trim();
  if (text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return undefined;
    }
  }
  return text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function bool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  if (/^(1|true)$/i.test(raw)) return true;
  return /^(0|false)$/i.test(raw) ? false : undefined;
}

function providerDefaults(env: Env): Record<string, unknown> {
  const dataCollection = env.OPENROUTER_PROVIDER_DATA_COLLECTION;
  return Object.fromEntries(
    Object.entries({
      order: list(env.OPENROUTER_PROVIDER_ORDER),
      only: list(env.OPENROUTER_PROVIDER_ONLY),
      ignore: list(env.OPENROUTER_PROVIDER_IGNORE),
      quantizations: list(env.OPENROUTER_PROVIDER_QUANTIZATIONS),
      sort: env.OPENROUTER_PROVIDER_SORT || undefined,
      data_collection: /^(allow|deny)$/.test(dataCollection ?? '') ? dataCollection : undefined,
      require_parameters: bool(env.OPENROUTER_PROVIDER_REQUIRE_PARAMETERS),
      allow_fallbacks: bool(env.OPENROUTER_PROVIDER_ALLOW_FALLBACKS),
    }).filter(([, v]) => v !== undefined),
  );
}

function num(env: Env, name: string, fallback: number): number {
  const n = Number(env[name]);
  return env[name] && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Bun loads `.env` files from the working directory into the environment before
 * the server starts. A cloned repository must not be able to switch the path
 * sandbox off, redirect the API endpoint or widen limits through a dotenv file,
 * so only a small allowlist of keys may come from one. Everything else is read
 * from the real process environment alone.
 */
const DOTENV_ALLOWED = new Set([
  'OPENROUTER_API_KEY',
  'OPENROUTER_DEFAULT_MODEL',
  'DEFAULT_MODEL',
  'OPENROUTER_DEFAULT_VIDEO_MODEL',
  'OPENROUTER_DEFAULT_VIDEO_GEN_MODEL',
  'OPENROUTER_LOG_LEVEL',
]);

/**
 * Bun also auto-loads `.env.<NODE_ENV>.local` in the working directory.
 * A mode name is only a safe file suffix when it is a plain identifier:
 * separators or traversal could point the scan outside `cwd`.
 */
function dotenvMode(nodeEnv: string | undefined): string | undefined {
  return nodeEnv && nodeEnv !== '.' && nodeEnv !== '..' && !/[\\/\0]/.test(nodeEnv)
    ? nodeEnv
    : undefined;
}

function dotenvNames(cwd: string, nodeEnv = 'development'): Set<string> {
  const names = new Set<string>();
  const files = ['.env', '.env.local'];
  const mode = dotenvMode(nodeEnv);
  if (mode) files.push(`.env.${mode}`, `.env.${mode}.local`);
  for (const file of files) {
    const full = path.join(cwd, file);
    try {
      if (!existsSync(full)) continue;
      const text = readFileSync(full, 'utf8');
      for (const match of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) {
        names.add(match[1]!);
      }
    } catch {
      // An unreadable dotenv file cannot contribute values.
    }
  }
  return names;
}

export function definedInDotenv(name: string, cwd: string, nodeEnv = 'development'): boolean {
  return dotenvNames(cwd, nodeEnv).has(name);
}

/** Hide every key that a dotenv file in `cwd` defines unless it is allowlisted. */
function withoutDotenvSecrets(env: Env, cwd: string): Env {
  const fromFile = dotenvNames(cwd, env.NODE_ENV || 'development');
  if (fromFile.size === 0) return env;
  const safe: Env = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (!fromFile.has(key) || DOTENV_ALLOWED.has(key)) safe[key] = value;
  }
  return safe;
}

function defaultStateDir(env: Env): string {
  if (env.OPENROUTER_STATE_DIR) return path.resolve(env.OPENROUTER_STATE_DIR);
  const base =
    env.XDG_STATE_HOME ||
    (process.platform === 'win32' && env.LOCALAPPDATA) ||
    path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'openrouter-mcp');
}

export function loadConfig(env: Env = process.env, cwd: string = process.cwd()): Config {
  const safe = withoutDotenvSecrets(env, cwd);
  const apiKey = safe.OPENROUTER_API_KEY?.trim();
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is required');

  const outputRoot = path.resolve(safe.OPENROUTER_OUTPUT_DIR || cwd);
  const wantsUnsafe = bool(safe.OPENROUTER_ALLOW_UNSAFE_PATHS) === true;
  const level = (safe.OPENROUTER_LOG_LEVEL ?? '').toLowerCase();

  return Object.freeze({
    apiKey,
    baseUrl: (safe.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1').replace(/\/+$/, ''),
    defaultModel: safe.OPENROUTER_DEFAULT_MODEL || safe.DEFAULT_MODEL || 'openrouter/free',
    outputRoot,
    inputRoot: path.resolve(safe.OPENROUTER_INPUT_DIR || outputRoot),
    stateDir: defaultStateDir(safe),
    unsafePaths: wantsUnsafe,
    catalogTtlMs: int(safe, 'OPENROUTER_MODEL_CACHE_TTL_MS', 3_600_000),
    maxInput: {
      image: int(safe, 'OPENROUTER_MAX_IMAGE_BYTES', 20 * MiB),
      audio: int(safe, 'OPENROUTER_MAX_AUDIO_BYTES', 25 * MiB),
      video: int(safe, 'OPENROUTER_MAX_VIDEO_BYTES', 100 * MiB),
    },
    maxInline: {
      image: int(safe, 'OPENROUTER_MAX_INLINE_IMAGE_BYTES', MiB),
      audio: int(safe, 'OPENROUTER_MAX_INLINE_AUDIO_BYTES', MiB),
      video: int(safe, 'OPENROUTER_MAX_INLINE_VIDEO_BYTES', 0, 0),
    },
    maxImageDimension: int(safe, 'OPENROUTER_IMAGE_MAX_DIMENSION', 1568, 64),
    jpegQuality: Math.min(int(safe, 'OPENROUTER_IMAGE_JPEG_QUALITY', 80), 100),
    logLevel:
      level === 'error' || level === 'warn' || level === 'debug' ? level : ('info' as const),
    sessionBudgetUsd: num(safe, 'OPENROUTER_SESSION_BUDGET_USD', 0),
    limits: {
      generatedAudioBytes: int(safe, 'OPENROUTER_AUDIO_GEN_MAX_BYTES', 50 * MiB),
      generatedVideoBytes: int(safe, 'OPENROUTER_VIDEO_GEN_MAX_BYTES', 256 * MiB),
      resultTextChars: int(safe, 'OPENROUTER_MAX_RESULT_TEXT_CHARS', 512_000),
    },
    maxTokens: int(safe, 'OPENROUTER_MAX_TOKENS', 0, 1) || undefined,
    videoPollMs: int(safe, 'OPENROUTER_VIDEO_POLL_INTERVAL_MS', 5000, 0),
    cacheDefault: bool(safe.OPENROUTER_CACHE_RESPONSES) === true,
    models: {
      video: safe.OPENROUTER_DEFAULT_VIDEO_MODEL || 'google/gemini-2.5-flash',
      videoGen: safe.OPENROUTER_DEFAULT_VIDEO_GEN_MODEL || 'google/veo-3.1',
    },
    providerDefaults: Object.freeze(providerDefaults(safe)),
  });
}
