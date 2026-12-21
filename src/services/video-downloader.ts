import { execFile } from 'node:child_process';
import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from 'pino';
import type { TempSandbox, SandboxSession } from '../security/temp-sandbox.ts';
import {
  validatePlatformUrl,
  validatePublicHttpsMediaUrl,
  VideoPlatform,
  type DnsResolver,
} from '../security/url-validator.ts';
import type { Semaphore } from '../utils/concurrency.ts';
import { ExternalToolError, SecurityError, ValidationError } from '../utils/errors.ts';
import { detectMediaSignature } from './sticker-service.ts';

const execFileAsync = promisify(execFile);

const DOWNLOAD_TIMEOUT_MS = 60_000;
const HTTP_TIMEOUT_MS = 30_000;
const FFMPEG_REMUX_TIMEOUT_MS = 45_000;
const MAX_REDIRECT_HOPS = 4;

export interface DownloadedVideo {
  buffer: Buffer;
  mimetype: 'video/mp4';
  sizeBytes: number;
}

export interface VideoDownloaderOptions {
  ytDlpBin: string;
  ffmpegBin: string;
  ffprobeBin: string;
  maxVideoBytes: number;
  sandbox: TempSandbox;
  semaphore: Semaphore;
  logger: Logger;
  dnsResolver?: DnsResolver;
}

/**
 * Builds hardened yt-dlp arguments that:
 * - Restrict extractors to the expected platform
 * - Prevent playlist/multi-video amplification
 * - Cap downloaded file size
 * - Disable config files and arbitrary post-exec commands
 * - Separate flags from untrusted URL with `--`
 */
export function buildYtDlpArgs(
  outputTemplate: string,
  maxVideoBytes: number,
  validatedUrl: string,
  platform?: VideoPlatform,
): string[] {
  const maxMb = Math.max(5, Math.floor(maxVideoBytes / (1024 * 1024)));
  const args = [
    '--no-playlist',
    '--playlist-items',
    '1',
    '--no-warnings',
    '--no-progress',
    '--no-config',
    '--no-exec',
    '--match-filter',
    '!is_live',
    '--max-filesize',
    `${maxMb}M`,
    '--socket-timeout',
    '20',
    '--retries',
    '2',
  ];

  if (platform === VideoPlatform.TikTok) {
    args.push('--use-extractors', 'tiktok,tiktok:vm');
  } else if (platform === VideoPlatform.Twitter) {
    args.push('--use-extractors', 'twitter,twitter:card');
  } else if (platform === VideoPlatform.YouTube) {
    args.push('--use-extractors', 'youtube,youtube:shorts', '--js-runtimes', 'node');
  } else if (platform === VideoPlatform.Instagram) {
    args.push('--use-extractors', 'instagram,instagram:story,instagram:user');
  }

  const formatSelector =
    platform === VideoPlatform.YouTube
      ? `bv*[ext=mp4][vcodec^=avc1][height<=720][filesize<=${maxMb}M]+ba[ext=m4a]/b[ext=mp4][height<=720][filesize<=${maxMb}M]/bv*[height<=480][filesize<=${maxMb}M]+ba/b[filesize<=${maxMb}M]/b`
      : `bv*[ext=mp4][vcodec^=avc1][filesize<=${maxMb}M]+ba[ext=m4a]/b[ext=mp4][filesize<=${maxMb}M]/bv*[filesize<=${maxMb}M]+ba/b[filesize<=${maxMb}M]/b`;

  args.push(
    '--format',
    formatSelector,
    '--merge-output-format',
    'mp4',
    '--restrict-filenames',
    '--output',
    outputTemplate,
    '--',
    validatedUrl,
  );

  return args;
}

interface TikWmApiResponse {
  code?: number;
  msg?: string;
  data?: {
    play?: string;
    hdplay?: string;
    size?: number;
    hd_size?: number;
    images?: string[];
  };
}

interface FxTwitterApiResponse {
  code?: number;
  tweet?: {
    media?: {
      videos?: Array<{
        url?: string;
        variants?: Array<{ url?: string; content_type?: string; bitrate?: number }>;
      }>;
    };
  };
}

export class VideoDownloaderService {
  private readonly ytDlpBin: string;
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;
  private readonly maxVideoBytes: number;
  private readonly sandbox: TempSandbox;
  private readonly semaphore: Semaphore;
  private readonly logger: Logger;
  private readonly dnsResolver?: DnsResolver;

  constructor(options: VideoDownloaderOptions) {
    this.ytDlpBin = options.ytDlpBin;
    this.ffmpegBin = options.ffmpegBin;
    this.ffprobeBin = options.ffprobeBin;
    this.maxVideoBytes = options.maxVideoBytes;
    this.sandbox = options.sandbox;
    this.semaphore = options.semaphore;
    this.logger = options.logger;
    this.dnsResolver = options.dnsResolver;
  }

  async download(rawUrl: string, platform: VideoPlatform): Promise<DownloadedVideo> {
    const validatedUrl = await validatePlatformUrl(rawUrl, platform, this.dnsResolver);

    return this.semaphore.run(() =>
      this.sandbox.withSession(async (session) => {
        let downloadedPath: string;

        if (platform === VideoPlatform.TikTok) {
          // TikTok blocks plain yt-dlp without curl_cffi; use hardened TikWM API first, then yt-dlp fallback
          try {
            downloadedPath = await this.downloadViaTikWm(validatedUrl, session);
          } catch (tikwmErr) {
            if (tikwmErr instanceof ValidationError || tikwmErr instanceof SecurityError) {
              throw tikwmErr;
            }
            this.logger.warn(
              { err: tikwmErr instanceof Error ? tikwmErr.message : 'unknown' },
              'TikWM failed; falling back to yt-dlp for TikTok',
            );
            downloadedPath = await this.downloadViaYtDlp(validatedUrl, platform, session);
          }
        } else if (platform === VideoPlatform.Twitter) {
          // X / Twitter: try yt-dlp first, then FxTwitter API fallback
          try {
            downloadedPath = await this.downloadViaYtDlp(validatedUrl, platform, session);
          } catch (ytErr) {
            if (ytErr instanceof ValidationError || ytErr instanceof SecurityError) {
              throw ytErr;
            }
            this.logger.warn(
              { err: ytErr instanceof Error ? ytErr.message : 'unknown' },
              'yt-dlp failed for X/Twitter; trying FxTwitter API fallback',
            );
            downloadedPath = await this.downloadViaFxTwitter(validatedUrl, session);
          }
        } else if (platform === VideoPlatform.Instagram) {
          // Instagram: normalize mirror domains to www.instagram.com, try yt-dlp first, then public embed fallback
          const canonicalIgUrl = this.normalizeInstagramUrl(validatedUrl);
          try {
            downloadedPath = await this.downloadViaYtDlp(canonicalIgUrl, platform, session);
          } catch (ytErr) {
            if (ytErr instanceof ValidationError || ytErr instanceof SecurityError) {
              throw ytErr;
            }
            this.logger.warn(
              { err: ytErr instanceof Error ? ytErr.message : 'unknown' },
              'yt-dlp failed for Instagram; trying public embed fallback',
            );
            downloadedPath = await this.downloadViaInstagramEmbed(canonicalIgUrl, session);
          }
        } else {
          // YouTube: hardened yt-dlp with Node JS runtime & anti-livestream filter
          downloadedPath = await this.downloadViaYtDlp(validatedUrl, platform, session);
        }

        const safePath = this.sandbox.assertContainedPath(downloadedPath);
        const fileStats = await stat(safePath);

        if (fileStats.size === 0) {
          throw new ValidationError('Empty downloaded file', '⚠️ El video descargado resultó vacío.');
        }
        if (fileStats.size > this.maxVideoBytes) {
          const mb = Math.floor(this.maxVideoBytes / (1024 * 1024));
          throw new ValidationError(
            'Downloaded file exceeds cap',
            `⚠️ El video descargado supera el límite de ${mb} MB.`,
          );
        }

        const finalPath = await this.ensureWhatsAppCompatibleMp4(safePath, session.filePath('mp4'));
        const buffer = await readFile(finalPath);
        const sig = detectMediaSignature(buffer);

        if (sig.kind !== 'video') {
          throw new ValidationError(
            'Downloaded file failed video magic-byte check',
            '⚠️ El enlace no devolvió un archivo de video válido.',
          );
        }
        if (buffer.length > this.maxVideoBytes) {
          const mb = Math.floor(this.maxVideoBytes / (1024 * 1024));
          throw new ValidationError(
            'Processed video exceeds cap',
            `⚠️ El video procesado supera el límite de ${mb} MB.`,
          );
        }

        return {
          buffer,
          mimetype: 'video/mp4',
          sizeBytes: buffer.length,
        };
      }),
    );
  }

  private async downloadViaTikWm(validatedUrl: string, session: SandboxSession): Promise<string> {
    const res = await fetch('https://www.tikwm.com/api/', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'Mei-Bot/1.0',
      },
      body: new URLSearchParams({ url: validatedUrl, hd: '1' }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new ExternalToolError(
        'tikwm',
        `TikWM HTTP ${res.status}`,
        '⚠️ No pude obtener el video de TikTok en este momento.',
      );
    }

    const payload = (await res.json()) as TikWmApiResponse;
    if (payload.code !== 0 || !payload.data) {
      throw new ExternalToolError(
        'tikwm',
        `TikWM API error: ${payload.msg ?? 'unknown'}`,
        '⚠️ No pude descargar ese TikTok (puede ser privado, borrado o restringido).',
      );
    }

    if (payload.data.images && payload.data.images.length > 0 && !payload.data.play) {
      throw new ValidationError(
        'TikTok photo slideshow unsupported',
        '⚠️ Ese enlace de TikTok es un carrusel de fotos, no un video.',
      );
    }

    // Prefer HD when known to fit under maxVideoBytes; otherwise fall back to standard play stream
    let chosenUrl: string | undefined;
    if (
      payload.data.hdplay &&
      (!payload.data.hd_size || payload.data.hd_size <= this.maxVideoBytes)
    ) {
      chosenUrl = payload.data.hdplay;
    } else if (payload.data.play) {
      chosenUrl = payload.data.play;
    }

    if (!chosenUrl) {
      throw new ExternalToolError(
        'tikwm',
        'TikWM returned no video stream URL',
        '⚠️ No encontré un flujo de video descargable en ese enlace de TikTok.',
      );
    }

    const normalizedUrl = chosenUrl.startsWith('/')
      ? `https://www.tikwm.com${chosenUrl}`
      : chosenUrl;

    return this.downloadSafeStreamToFile(normalizedUrl, session.filePath('mp4'));
  }

  private async downloadViaFxTwitter(validatedUrl: string, session: SandboxSession): Promise<string> {
    const parsed = new URL(validatedUrl);
    const match = /^\/([^/]+)\/status\/(\d+)/.exec(parsed.pathname);
    if (!match) {
      throw new ExternalToolError(
        'fxtwitter',
        'URL is not a direct X/Twitter status URL',
        '⚠️ No pude descargar ese video de X/Twitter. Asegúrate de copiar el enlace directo del tweet.',
      );
    }

    const apiUrl = `https://api.fxtwitter.com/${encodeURIComponent(match[1]!)}/status/${match[2]!}`;
    const res = await fetch(apiUrl, {
      headers: { 'user-agent': 'Mei-Bot/1.0' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new ExternalToolError(
        'fxtwitter',
        `FxTwitter HTTP ${res.status}`,
        '⚠️ No pude descargar ese video de X/Twitter (puede ser privado o borrado).',
      );
    }

    const payload = (await res.json()) as FxTwitterApiResponse;
    const video = payload.tweet?.media?.videos?.[0];
    const mp4Variants = (video?.variants ?? [])
      .filter((v) => v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));

    const mediaUrl = mp4Variants[0]?.url ?? video?.url;
    if (!mediaUrl) {
      throw new ValidationError(
        'Tweet contains no downloadable video',
        '⚠️ Esa publicación de X/Twitter no contiene un video descargable.',
      );
    }

    return this.downloadSafeStreamToFile(mediaUrl, session.filePath('mp4'));
  }

  private normalizeInstagramUrl(validatedUrl: string): string {
    const parsed = new URL(validatedUrl);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'ddinstagram.com' ||
      host === 'www.ddinstagram.com' ||
      host === 'instagramez.com' ||
      host === 'www.instagramez.com' ||
      host === 'kkinstagram.com' ||
      host === 'www.kkinstagram.com' ||
      host === 'm.instagram.com'
    ) {
      parsed.hostname = 'www.instagram.com';
    }
    return parsed.toString();
  }

  private async downloadViaInstagramEmbed(
    canonicalIgUrl: string,
    session: SandboxSession,
  ): Promise<string> {
    const parsed = new URL(canonicalIgUrl);
    const match = /^\/(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/.exec(parsed.pathname);
    if (!match) {
      throw new ExternalToolError(
        'instagram',
        'Unsupported Instagram path for embed fallback',
        '⚠️ No pude descargar ese enlace de Instagram. Asegúrate de enviar un link público de Reel o video.',
      );
    }

    const kind = match[1] === 'reels' ? 'reel' : match[1]!;
    const shortcode = match[2]!;
    const embedUrl = `https://www.instagram.com/${kind}/${encodeURIComponent(shortcode)}/embed/captioned/`;

    const res = await fetch(embedUrl, {
      redirect: 'error',
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (!res.ok) {
      throw new ExternalToolError(
        'instagram',
        `Instagram embed HTTP ${res.status}`,
        '⚠️ No pude descargar ese video de Instagram (puede ser privado, restringido o requerir inicio de sesión).',
      );
    }

    const html = await res.text();
    const videoUrlMatch =
      /"video_url":"(https:\\\/\\\/[^"]+)"/.exec(html) ??
      /video_url&quot;:&quot;(https:\/\/[^&]+)&quot;/.exec(html);

    if (!videoUrlMatch?.[1]) {
      throw new ExternalToolError(
        'instagram',
        'No video_url found in Instagram embed',
        '⚠️ No encontré un video público descargable en ese enlace de Instagram (si es foto o cuenta privada no se puede descargar).',
      );
    }

    const rawMediaUrl = videoUrlMatch[1]
      .replace(/\\\//g, '/')
      .replace(/\\u0026/g, '&')
      .replace(/&amp;/g, '&');

    return this.downloadSafeStreamToFile(rawMediaUrl, session.filePath('mp4'));
  }

  /**
   * Fetches a remote video URL with manual redirect validation (anti-SSRF on every hop)
   * and strict streaming byte cap so oversized files cannot exhaust Termux RAM/storage.
   */
  private async downloadSafeStreamToFile(initialUrl: string, targetPath: string): Promise<string> {
    let currentUrl = await validatePublicHttpsMediaUrl(initialUrl, this.dnsResolver);
    let response: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const res = await fetch(currentUrl, {
        redirect: 'manual',
        headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Mei-Bot/1.0' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          throw new ExternalToolError(
            'http',
            'Redirect without Location header',
            '⚠️ El servidor de video devolvió una redirección inválida.',
          );
        }
        const resolved = new URL(location, currentUrl).toString();
        currentUrl = await validatePublicHttpsMediaUrl(resolved, this.dnsResolver);
        continue;
      }

      response = res;
      break;
    }

    if (!response || !response.ok || !response.body) {
      throw new ExternalToolError(
        'http',
        `Media download failed with status ${response?.status ?? 'none'}`,
        '⚠️ No pude descargar el archivo de video desde el servidor.',
      );
    }

    const contentLength = Number.parseInt(response.headers.get('content-length') ?? '0', 10);
    if (contentLength > this.maxVideoBytes) {
      const mb = Math.floor(this.maxVideoBytes / (1024 * 1024));
      throw new ValidationError(
        'Content-Length exceeds cap',
        `⚠️ Ese video pesa más del límite permitido (${mb} MB).`,
      );
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const reader = response.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > this.maxVideoBytes) {
          await reader.cancel();
          const mb = Math.floor(this.maxVideoBytes / (1024 * 1024));
          throw new ValidationError(
            'Stream exceeded maxVideoBytes',
            `⚠️ Ese video pesa más del límite permitido (${mb} MB).`,
          );
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }

    await writeFile(targetPath, Buffer.concat(chunks), { mode: 0o600 });
    return targetPath;
  }

  private async downloadViaYtDlp(
    validatedUrl: string,
    platform: VideoPlatform,
    session: SandboxSession,
  ): Promise<string> {
    const outputTemplate = join(session.dir, 'video.%(ext)s');
    const args = buildYtDlpArgs(outputTemplate, this.maxVideoBytes, validatedUrl, platform);

    try {
      await execFileAsync(this.ytDlpBin, args, {
        shell: false,
        cwd: session.dir,
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: session.dir,
          TMPDIR: session.dir,
          LANG: 'C.UTF-8',
        },
      });
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String((err as { code?: unknown }).code) : '';
      const stderr =
        err instanceof Error && 'stderr' in err ? String((err as { stderr?: unknown }).stderr) : '';

      if (code === 'ENOENT') {
        throw new ExternalToolError(
          'yt-dlp',
          'yt-dlp binary not installed',
          '⚠️ `yt-dlp` no está instalado en este dispositivo.',
        );
      }

      this.logger.warn({ platform, stderr: stderr.slice(0, 400) }, 'yt-dlp download failed');
      const lowerErr = stderr.toLowerCase();
      if (lowerErr.includes('larger than max-filesize') || lowerErr.includes('requested format is not available')) {
        const mb = Math.floor(this.maxVideoBytes / (1024 * 1024));
        throw new ValidationError(
          'Video exceeds max-filesize',
          `⚠️ Ese video pesa más del límite permitido (${mb} MB) o no tiene formato compatible.`,
        );
      }
      if (lowerErr.includes('does not pass filter')) {
        throw new ValidationError(
          'Livestream blocked by filter',
          '⚠️ No puedo descargar transmisiones en vivo (livestreams).',
        );
      }

      throw new ExternalToolError(
        'yt-dlp',
        `yt-dlp failed: ${stderr.slice(0, 200)}`,
        '⚠️ No pude descargar ese video (puede ser privado, borrado o protegido). Intenta con otro enlace.',
      );
    }

    return this.findDownloadedMedia(session.dir);
  }

  private async findDownloadedMedia(dir: string): Promise<string> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) {
        continue;
      }
      if (entry.name.startsWith('video.')) {
        return join(dir, entry.name);
      }
    }
    throw new ExternalToolError(
      'yt-dlp',
      'No media file produced by yt-dlp',
      '⚠️ No encontré ningún video descargable en ese enlace.',
    );
  }

  private async ensureWhatsAppCompatibleMp4(inputPath: string, outputPath: string): Promise<string> {
    const codec = await this.probeVideoCodec(inputPath);
    const isH264Mp4 = inputPath.endsWith('.mp4') && codec === 'h264';

    if (isH264Mp4) {
      try {
        await execFileAsync(
          this.ffmpegBin,
          ['-y', '-v', 'error', '-i', inputPath, '-c', 'copy', '-movflags', '+faststart', outputPath],
          { shell: false, timeout: 20_000, maxBuffer: 512 * 1024 },
        );
        return outputPath;
      } catch {
        return inputPath;
      }
    }

    try {
      await execFileAsync(
        this.ffmpegBin,
        [
          '-y',
          '-v',
          'error',
          '-i',
          inputPath,
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '25',
          '-pix_fmt',
          'yuv420p',
          '-vf',
          'scale=trunc(iw/2)*2:trunc(ih/2)*2',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          outputPath,
        ],
        { shell: false, timeout: FFMPEG_REMUX_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      );
      return outputPath;
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : 'unknown' },
        'FFmpeg compatibility transcode failed; returning original file',
      );
      return inputPath;
    }
  }

  private async probeVideoCodec(inputPath: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(
        this.ffprobeBin,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name',
          '-of',
          'csv=p=0',
          inputPath,
        ],
        { shell: false, timeout: 10_000, maxBuffer: 64 * 1024 },
      );
      return stdout.trim().toLowerCase() || null;
    } catch {
      return null;
    }
  }
}
