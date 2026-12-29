import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { LogLevel } from '../utils/logger.ts';

const execFileAsync = promisify(execFile);

export type AiProviderMode = 'off' | 'deepseek' | 'gemini-web' | 'auto';

const AiProviderSchema = z
  .string()
  .optional()
  .transform((raw) => {
    const norm = (raw ?? '').trim().toLowerCase().replace(/_/g, '-');
    if (!norm || norm === 'gemini-web') {
      return 'gemini-web' as const;
    }
    if (norm === 'off' || norm === 'none' || norm === 'disabled' || norm === 'false') {
      return 'off' as const;
    }
    if (norm === 'deepseek' || norm === 'auto') {
      return norm;
    }
    return 'gemini-web' as const;
  });

const EnvSchema = z.object({
  MEI_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug']).default('info'),
  MEI_AI_PROVIDER: AiProviderSchema,
  DEEPSEEK_API_KEY: z.string().trim().optional(),
  MEI_DEEPSEEK_MODEL: z.string().trim().min(1).default('deepseek-chat'),
  MEI_DEEPSEEK_BASE_URL: z.string().trim().min(1).default('https://api.deepseek.com'),
  MEI_GEMINI_WEB_URL: z.string().trim().min(1).default('http://127.0.0.1:8085'),
  MEI_GEMINI_WEB_TOKEN: z.string().trim().optional(),
  MEI_MAX_VIDEO_MB: z.coerce.number().int().min(5).max(80).default(35),
  MEI_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  MEI_FFMPEG_BIN: z.string().trim().min(1).default('ffmpeg'),
  MEI_FFPROBE_BIN: z.string().trim().min(1).default('ffprobe'),
  MEI_YTDLP_BIN: z.string().trim().min(1).default('yt-dlp'),
  MEI_RUNTIME_DIR: z.string().trim().optional(),
  MEI_ADMIN_NUMBERS: z.string().trim().optional(),
});

export interface BinaryStatus {
  ffmpeg: { available: boolean; version: string | null };
  ffprobe: { available: boolean; version: string | null };
  ytDlp: { available: boolean; version: string | null };
}

export interface AppConfig {
  readonly projectRoot: string;
  readonly runtimeDir: string;
  readonly dataDir: string;
  readonly authDir: string;
  readonly tmpDir: string;
  readonly localConfigPath: string;
  readonly vaultPath: string;
  readonly dbPath: string;
  readonly logLevel: LogLevel;
  readonly aiProvider: AiProviderMode;
  readonly deepseekApiKey?: string;
  readonly deepseekModel: string;
  readonly deepseekBaseUrl: string;
  readonly geminiWebUrl: string;
  readonly geminiWebToken?: string;
  readonly maxVideoBytes: number;
  readonly maxConcurrency: number;
  readonly isTermux: boolean;
  readonly envAdminNumbers: string[];
  readonly bins: {
    readonly ffmpeg: string;
    readonly ffprobe: string;
    readonly ytDlp: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, projectRoot = process.cwd()): AppConfig {
  const parsed = EnvSchema.parse(env);
  const root = resolve(projectRoot);
  const runtimeDir = parsed.MEI_RUNTIME_DIR
    ? resolve(root, parsed.MEI_RUNTIME_DIR)
    : resolve(root, 'runtime');

  const dataDir = resolve(runtimeDir, 'data');
  const authDir = resolve(runtimeDir, 'wa-auth');
  const tmpDir = resolve(runtimeDir, 'tmp');

  const isTermux = Boolean(env.TERMUX_VERSION || env.PREFIX?.includes('com.termux'));

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const envAdminNumbers = (parsed.MEI_ADMIN_NUMBERS ?? '')
    .split(',')
    .map((n) => n.replace(/[^\d]/g, ''))
    .filter((n) => n.length >= 8 && n.length <= 15);

  return {
    projectRoot: root,
    runtimeDir,
    dataDir,
    authDir,
    tmpDir,
    localConfigPath: resolve(dataDir, 'config.json'),
    vaultPath: resolve(dataDir, 'vault.enc.json'),
    dbPath: resolve(dataDir, 'mei-bot.sqlite'),
    logLevel: parsed.MEI_LOG_LEVEL,
    aiProvider: parsed.MEI_AI_PROVIDER,
    deepseekApiKey: parsed.DEEPSEEK_API_KEY || undefined,
    deepseekModel: parsed.MEI_DEEPSEEK_MODEL,
    deepseekBaseUrl: parsed.MEI_DEEPSEEK_BASE_URL,
    geminiWebUrl: parsed.MEI_GEMINI_WEB_URL,
    geminiWebToken: parsed.MEI_GEMINI_WEB_TOKEN || undefined,
    maxVideoBytes: parsed.MEI_MAX_VIDEO_MB * 1024 * 1024,
    maxConcurrency: parsed.MEI_MAX_CONCURRENCY,
    isTermux,
    envAdminNumbers,
    bins: {
      ffmpeg: parsed.MEI_FFMPEG_BIN,
      ffprobe: parsed.MEI_FFPROBE_BIN,
      ytDlp: parsed.MEI_YTDLP_BIN,
    },
  };
}

async function probeBinary(bin: string, args: string[]): Promise<{ available: boolean; version: string | null }> {
  try {
    const { stdout } = await execFileAsync(bin, args, {
      timeout: 5000,
      shell: false,
      maxBuffer: 256 * 1024,
    });
    const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? 'ok';
    return { available: true, version: firstLine.slice(0, 120) };
  } catch {
    return { available: false, version: null };
  }
}

export async function inspectBinaries(bins: AppConfig['bins']): Promise<BinaryStatus> {
  const [ffmpeg, ffprobe, ytDlp] = await Promise.all([
    probeBinary(bins.ffmpeg, ['-version']),
    probeBinary(bins.ffprobe, ['-version']),
    probeBinary(bins.ytDlp, ['--version']),
  ]);
  return { ffmpeg, ffprobe, ytDlp };
}
