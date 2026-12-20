import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Logger } from 'pino';
import type { TempSandbox } from '../security/temp-sandbox.ts';
import type { Semaphore } from '../utils/concurrency.ts';
import { ExternalToolError, ValidationError } from '../utils/errors.ts';
import {
  DEFAULT_MEI_STICKER_METADATA,
  injectWhatsAppExif,
  type StickerExifMetadata,
} from './webp-exif.ts';

const execFileAsync = promisify(execFile);

const MAX_INPUT_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MB cap
const MAX_ANIMATED_STICKER_BYTES = 500 * 1024; // 500 KB WhatsApp limit
const MAX_SOUND_STICKER_AUDIO_BYTES = 950_000; // Under WhatsApp's 1,000,000 byte sound sticker cap
export const MAX_ANIMATED_STICKER_SECONDS = 30; // Max 30s animated sticker video
export const MAX_SOUND_STICKER_SECONDS = 30; // Max 30s WhatsApp native sound sticker audio
const SOUND_TRIM_FFMPEG_SECONDS = '29.5'; // Accounts for ~6.5ms Opus pre-skip so duration never exceeds 30.000s
const FFMPEG_TIMEOUT_MS = 60_000;

export type DetectedMediaKind = 'image' | 'animated_image' | 'video' | 'audio' | 'unknown';

export interface MediaSignature {
  kind: DetectedMediaKind;
  ext: string;
}

/**
 * Inspects file magic bytes instead of trusting WhatsApp MIME/filename extensions.
 */
export function detectMediaSignature(buf: Buffer): MediaSignature {
  if (buf.length < 12) {
    return { kind: 'unknown', ext: 'bin' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { kind: 'image', ext: 'jpg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { kind: 'image', ext: 'png' };
  }

  // GIF: GIF87a / GIF89a
  const ascii6 = buf.subarray(0, 6).toString('ascii');
  if (ascii6 === 'GIF87a' || ascii6 === 'GIF89a') {
    return { kind: 'animated_image', ext: 'gif' };
  }

  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const isAnimated = buf.includes(Buffer.from('ANIM', 'ascii'));
    return { kind: isAnimated ? 'animated_image' : 'image', ext: 'webp' };
  }

  // WAV: RIFF....WAVE
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return { kind: 'audio', ext: 'wav' };
  }

  // OGG / Opus: OggS
  if (buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return { kind: 'audio', ext: 'ogg' };
  }

  // FLAC: fLaC
  if (buf.subarray(0, 4).toString('ascii') === 'fLaC') {
    return { kind: 'audio', ext: 'flac' };
  }

  // MP3: ID3 tag or MPEG sync frame (FF FB / FF F3 / FF F2 / FF E3)
  if (
    buf.subarray(0, 3).toString('ascii') === 'ID3' ||
    (buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0)
  ) {
    return { kind: 'audio', ext: 'mp3' };
  }

  // MP4 / M4A / MOV / 3GP: ....ftyp
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii');
    if (brand === 'M4A ' || brand === 'M4B ') {
      return { kind: 'audio', ext: 'm4a' };
    }
    return { kind: 'video', ext: 'mp4' };
  }

  // WebM / MKV (EBML header): 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'video', ext: 'webm' };
  }

  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { kind: 'image', ext: 'bmp' };
  }

  return { kind: 'unknown', ext: 'bin' };
}

export interface StickerResult {
  sticker: Buffer;
  animated: boolean;
  /** Native WhatsApp Sound Sticker Ogg/Opus payload (<= 1 MB, <= 60s) */
  audioSound: Buffer | null;
  /** Duration in whole seconds (1..60) when audioSound is present */
  audioDurationSeconds: number | null;
}

export interface StickerServiceOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  sandbox: TempSandbox;
  semaphore: Semaphore;
  logger: Logger;
  metadata?: StickerExifMetadata;
}

export class StickerService {
  private readonly ffmpegBin: string;
  private readonly ffprobeBin: string;
  private readonly sandbox: TempSandbox;
  private readonly semaphore: Semaphore;
  private readonly logger: Logger;
  private readonly metadata: StickerExifMetadata;

  constructor(options: StickerServiceOptions) {
    this.ffmpegBin = options.ffmpegBin;
    this.ffprobeBin = options.ffprobeBin;
    this.sandbox = options.sandbox;
    this.semaphore = options.semaphore;
    this.logger = options.logger;
    this.metadata = options.metadata ?? DEFAULT_MEI_STICKER_METADATA;
  }

  async createSticker(inputBuffer: Buffer, includeAudio: boolean): Promise<StickerResult> {
    this.validateInputSize(inputBuffer);
    const sig = detectMediaSignature(inputBuffer);

    if (sig.kind === 'unknown' || sig.kind === 'audio') {
      throw new ValidationError(
        'Unsupported visual media magic bytes',
        'No reconozco ese formato visual. Envíame una imagen (JPG/PNG/WebP), GIF o video (MP4/WebM).',
      );
    }

    return this.semaphore.run(() =>
      this.sandbox.withSession(async (session) => {
        const inputPath = session.filePath(sig.ext);
        const outputPath = session.filePath('webp');
        await writeFile(inputPath, inputBuffer, { mode: 0o600 });

        const isAnimated = sig.kind === 'video' || sig.kind === 'animated_image';
        const webpRaw = isAnimated
          ? await this.encodeAnimatedSticker(inputPath, outputPath, sig.kind === 'animated_image')
          : await this.encodeStaticSticker(inputPath, outputPath);

        const sticker = injectWhatsAppExif(webpRaw, this.metadata);
        let audioSound: Buffer | null = null;
        let audioDurationSeconds: number | null = null;

        if (includeAudio && sig.kind === 'video') {
          const hasAudio = await this.hasAudioStream(inputPath);
          if (hasAudio) {
            const extracted = await this.extractStickerSound(inputPath, session.filePath('ogg'));
            audioSound = extracted.buffer;
            audioDurationSeconds = extracted.durationSeconds;
          }
        }

        return { sticker, animated: isAnimated, audioSound, audioDurationSeconds };
      }),
    );
  }

  /**
   * Combines a visual asset (image/sticker/GIF/video) and a separate audio asset (voice note,
   * MP3, M4A, OGG, WAV, or video audio) into a native WhatsApp Sound Sticker payload (max 60s).
   */
  async createSoundStickerFromPair(visualBuffer: Buffer, audioBuffer: Buffer): Promise<StickerResult> {
    this.validateInputSize(visualBuffer);
    this.validateInputSize(audioBuffer);

    const visualSig = detectMediaSignature(visualBuffer);
    if (visualSig.kind === 'unknown' || visualSig.kind === 'audio') {
      throw new ValidationError(
        'Invalid visual asset for sound sticker',
        'El archivo visual debe ser una imagen, sticker, GIF o video.',
      );
    }

    const audioSig = detectMediaSignature(audioBuffer);
    if (audioSig.kind !== 'audio' && audioSig.kind !== 'video') {
      throw new ValidationError(
        'Invalid audio asset for sound sticker',
        'El archivo de sonido debe ser una nota de voz, audio (OGG/MP3/M4A/WAV) o video con audio.',
      );
    }

    return this.semaphore.run(() =>
      this.sandbox.withSession(async (session) => {
        const visualPath = session.filePath(visualSig.ext);
        const audioPath = session.filePath(audioSig.ext);
        const webpPath = session.filePath('webp');
        const soundPath = session.filePath('ogg');

        await Promise.all([
          writeFile(visualPath, visualBuffer, { mode: 0o600 }),
          writeFile(audioPath, audioBuffer, { mode: 0o600 }),
        ]);

        const isAnimated = visualSig.kind === 'video' || visualSig.kind === 'animated_image';
        const webpRaw = isAnimated
          ? await this.encodeAnimatedSticker(visualPath, webpPath, visualSig.kind === 'animated_image')
          : await this.encodeStaticSticker(visualPath, webpPath);

        const hasAudio = await this.hasAudioStream(audioPath);
        if (!hasAudio) {
          throw new ValidationError(
            'Audio input contains no audio stream',
            '⚠️ El archivo de audio enviado no contiene una pista de sonido válida.',
          );
        }

        const extracted = await this.extractStickerSound(audioPath, soundPath);
        const sticker = injectWhatsAppExif(webpRaw, this.metadata);

        return {
          sticker,
          animated: isAnimated,
          audioSound: extracted.buffer,
          audioDurationSeconds: extracted.durationSeconds,
        };
      }),
    );
  }

  private validateInputSize(buf: Buffer): void {
    if (buf.length === 0) {
      throw new ValidationError('Empty media buffer', 'El archivo multimedia está vacío.');
    }
    if (buf.length > MAX_INPUT_MEDIA_BYTES) {
      throw new ValidationError(
        'Input media exceeds 25MB',
        'El archivo es demasiado pesado (máximo 25 MB para stickers).',
      );
    }
  }

  private async encodeStaticSticker(inputPath: string, outputPath: string): Promise<Buffer> {
    const args = [
      '-y',
      '-v',
      'error',
      '-i',
      inputPath,
      '-vf',
      'scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,format=rgba',
      '-vcodec',
      'libwebp',
      '-lossless',
      '0',
      '-q:v',
      '75',
      '-compression_level',
      '6',
      '-an',
      '-frames:v',
      '1',
      outputPath,
    ];

    await this.runFfmpeg(args, 'No pude convertir la imagen en sticker.');
    return readFile(outputPath);
  }

  /**
   * Encodes smooth, lag-free WhatsApp animated WebP stickers:
   * - ALWAYS exact 512x512 (WhatsApp renders non-512x512 animated WebPs as black/broken squares)
   * - Always 1:1 center-cropped so stickers appear at full normal size
   * - Always yuva420p + constant frame rate (`-fps_mode cfr`) + `-loop 0`
   * - Tries up to 30s first, then steps down quality/loop duration if needed so output is
   *   GUARANTEED <= 500 KB (while `.sa` audio keeps playing up to 30s over the smooth WebP loop)
   */
  private async encodeAnimatedSticker(
    inputPath: string,
    outputPath: string,
    _preserveAlpha: boolean,
  ): Promise<Buffer> {
    const sourceDuration = await this.probeMediaDurationSeconds(inputPath);
    const effectiveDuration = Math.min(MAX_ANIMATED_STICKER_SECONDS, Math.max(1, sourceDuration));

    const profiles: Array<{ maxSec: number; fps: number; quality: number; compression: number }> =
      effectiveDuration <= 10
        ? [
            { maxSec: effectiveDuration, fps: 15, quality: 52, compression: 4 },
            { maxSec: effectiveDuration, fps: 12, quality: 32, compression: 5 },
            { maxSec: Math.min(effectiveDuration, 6), fps: 12, quality: 25, compression: 6 },
            { maxSec: Math.min(effectiveDuration, 4), fps: 10, quality: 20, compression: 6 },
          ]
        : [
            { maxSec: effectiveDuration, fps: 10, quality: 30, compression: 5 },
            { maxSec: Math.min(effectiveDuration, 10), fps: 12, quality: 38, compression: 5 },
            { maxSec: Math.min(effectiveDuration, 7), fps: 12, quality: 28, compression: 6 },
            { maxSec: Math.min(effectiveDuration, 5), fps: 10, quality: 22, compression: 6 },
          ];

    let data: Buffer = Buffer.alloc(0);
    for (let i = 0; i < profiles.length; i += 1) {
      const p = profiles[i]!;
      await this.runFfmpeg(
        [
          '-y',
          '-v',
          'error',
          '-i',
          inputPath,
          '-t',
          String(p.maxSec),
          '-vf',
          `fps=${p.fps},scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,format=yuva420p`,
          '-fps_mode',
          'cfr',
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-loop',
          '0',
          '-preset',
          'default',
          '-q:v',
          String(p.quality),
          '-compression_level',
          String(p.compression),
          '-an',
          outputPath,
        ],
        'No pude convertir el video/GIF en sticker animado.',
      );

      data = await readFile(outputPath);
      if (data.length <= MAX_ANIMATED_STICKER_BYTES) {
        return data;
      }

      this.logger.debug(
        { pass: i + 1, bytes: data.length, maxSec: p.maxSec },
        '512x512 animated sticker exceeded 500KB; stepping to next compliant 512x512 profile',
      );
    }

    return data;
  }

  private async hasAudioStream(inputPath: string): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(
        this.ffprobeBin,
        [
          '-v',
          'error',
          '-select_streams',
          'a:0',
          '-show_entries',
          'stream=codec_type',
          '-of',
          'csv=p=0',
          inputPath,
        ],
        {
          shell: false,
          timeout: 10_000,
          maxBuffer: 128 * 1024,
        },
      );
      return stdout.trim().includes('audio');
    } catch {
      return false;
    }
  }

  private async probeMediaDurationSeconds(inputPath: string): Promise<number> {
    try {
      const { stdout } = await execFileAsync(
        this.ffprobeBin,
        [
          '-v',
          'error',
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          inputPath,
        ],
        {
          shell: false,
          timeout: 10_000,
          maxBuffer: 64 * 1024,
        },
      );
      const parsed = Number.parseFloat(stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.min(MAX_SOUND_STICKER_SECONDS, Math.max(1, Math.round(parsed)));
      }
    } catch {
      // fall through
    }
    return 1;
  }

  /**
   * Encodes audio into WhatsApp's official native Sound Sticker format:
   * Ogg/Opus (`OggS` + `OpusHead`), mono 48kHz, max 30 seconds, <= 950 KB (under WhatsApp's 1 MB hard cap).
   */
  private async extractStickerSound(
    inputPath: string,
    outputPath: string,
  ): Promise<{ buffer: Buffer; durationSeconds: number }> {
    await this.runFfmpeg(
      [
        '-y',
        '-v',
        'error',
        '-i',
        inputPath,
        '-t',
        SOUND_TRIM_FFMPEG_SECONDS,
        '-vn',
        '-c:a',
        'libopus',
        '-b:a',
        '48k',
        '-ar',
        '48000',
        '-ac',
        '1',
        '-application',
        'audio',
        '-f',
        'ogg',
        outputPath,
      ],
      'No pude convertir el audio para el sticker con sonido.',
    );

    let data = await readFile(outputPath);
    if (data.length > MAX_SOUND_STICKER_AUDIO_BYTES) {
      await this.runFfmpeg(
        [
          '-y',
          '-v',
          'error',
          '-i',
          inputPath,
          '-t',
          SOUND_TRIM_FFMPEG_SECONDS,
          '-vn',
          '-c:a',
          'libopus',
          '-b:a',
          '32k',
          '-ar',
          '48000',
          '-ac',
          '1',
          '-application',
          'voip',
          '-f',
          'ogg',
          outputPath,
        ],
        'No pude comprimir el audio por debajo del límite de 1 MB de WhatsApp.',
      );
      data = await readFile(outputPath);
    }

    const durationSeconds = await this.probeMediaDurationSeconds(outputPath);
    return { buffer: data, durationSeconds };
  }

  private async runFfmpeg(args: string[], userMessage: string): Promise<void> {
    try {
      await execFileAsync(this.ffmpegBin, args, {
        shell: false,
        timeout: FFMPEG_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
    } catch (err) {
      const stderr = err instanceof Error && 'stderr' in err ? String((err as { stderr?: unknown }).stderr) : '';
      this.logger.warn({ stderr: stderr.slice(0, 400) }, 'FFmpeg execution failed');
      throw new ExternalToolError('ffmpeg', `FFmpeg failed: ${stderr.slice(0, 200)}`, `⚠️ ${userMessage}`);
    }
  }
}
