import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { readStickerSound } from '../node_modules/@whiskeysockets/baileys/lib/Utils/sticker-sound.js';
import { TempSandbox } from '../src/security/temp-sandbox.ts';
import { detectMediaSignature, StickerService } from '../src/services/sticker-service.ts';
import { injectWhatsAppExif } from '../src/services/webp-exif.ts';
import { Semaphore } from '../src/utils/concurrency.ts';
import { createLogger } from '../src/utils/logger.ts';

const execFileAsync = promisify(execFile);

describe('StickerService & WebP EXIF (Real FFmpeg Integration)', () => {
  let workDir = '';

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'mei-sticker-test-'));
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('generates a static 512x512 WebP sticker with Mei EXIF metadata from PNG (.s)', async () => {
    const pngPath = join(workDir, 'sample.png');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x3399ff:s=300x200:d=1',
      '-frames:v',
      '1',
      pngPath,
    ]);
    const pngBuf = readFileSync(pngPath);
    assert.equal(detectMediaSignature(pngBuf).kind, 'image');

    const sandbox = new TempSandbox(join(workDir, 'sandbox-tmp'));
    const service = new StickerService({
      ffmpegBin: 'ffmpeg',
      ffprobeBin: 'ffprobe',
      sandbox,
      semaphore: new Semaphore(1),
      logger: createLogger('fatal'),
    });

    const result = await service.createSticker(pngBuf, false);
    assert.equal(result.animated, false);
    assert.equal(result.audioSound, null);
    assert.equal(result.sticker.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(result.sticker.subarray(8, 12).toString('ascii'), 'WEBP');
    assert.equal(result.sticker.includes(Buffer.from('VP8X', 'ascii')), true);
    assert.equal(result.sticker.includes(Buffer.from('EXIF', 'ascii')), true);
    assert.equal(result.sticker.includes(Buffer.from('Mei • Teselia', 'utf8')), true);
    assert.equal(result.sticker.includes(Buffer.from('Ciudad Engobe', 'utf8')), false);

    // Ensure zero temp files remain in sandbox
    assert.deepEqual(readdirSync(sandbox.getRoot()), []);
  });

  it('generates an animated WebP sticker (<500KB) + Opus OGG voice note from MP4 with audio (.sa)', async () => {
    const mp4Path = join(workDir, 'sample.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=duration=2:size=320x240:rate=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      mp4Path,
    ]);
    const mp4Buf = readFileSync(mp4Path);
    assert.equal(detectMediaSignature(mp4Buf).kind, 'video');

    const sandbox = new TempSandbox(join(workDir, 'sandbox-tmp'));
    const service = new StickerService({
      ffmpegBin: 'ffmpeg',
      ffprobeBin: 'ffprobe',
      sandbox,
      semaphore: new Semaphore(1),
      logger: createLogger('fatal'),
    });

    const result = await service.createSticker(mp4Buf, true);
    assert.equal(result.animated, true);
    assert.equal(result.sticker.length <= 500 * 1024, true);
    assert.equal(result.sticker.includes(Buffer.from('ANIM', 'ascii')), true);
    assert.equal(result.sticker.includes(Buffer.from('EXIF', 'ascii')), true);
    assert.equal(result.sticker.includes(Buffer.from('Mei • Teselia', 'utf8')), true);

    assert.ok(result.audioSound, 'Expected OGG/Opus sound sticker audio buffer for .sa');
    assert.equal(result.audioSound.subarray(0, 4).toString('ascii'), 'OggS');
    const parsedSound = await readStickerSound(result.audioSound);
    assert.equal(parsedSound.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(parsedSound.seconds >= 1 && parsedSound.seconds <= 30, true);
    assert.deepEqual(readdirSync(sandbox.getRoot()), []);
  });

  it('combines a static PNG image + OGG voice note into a native WhatsApp Sound Sticker (.sa pair)', async () => {
    const pngPath = join(workDir, 'img.png');
    const oggPath = join(workDir, 'voice.ogg');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0xff6699:s=256x256:d=1',
      '-frames:v',
      '1',
      pngPath,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=520:duration=2',
      '-c:a',
      'libopus',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-f',
      'ogg',
      oggPath,
    ]);

    const sandbox = new TempSandbox(join(workDir, 'sandbox-tmp'));
    const service = new StickerService({
      ffmpegBin: 'ffmpeg',
      ffprobeBin: 'ffprobe',
      sandbox,
      semaphore: new Semaphore(1),
      logger: createLogger('fatal'),
    });

    const result = await service.createSoundStickerFromPair(readFileSync(pngPath), readFileSync(oggPath));
    assert.equal(result.animated, false);
    assert.equal(result.sticker.includes(Buffer.from('EXIF', 'ascii')), true);
    assert.ok(result.audioSound);
    const parsedSound = await readStickerSound(result.audioSound);
    assert.equal(parsedSound.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(result.audioDurationSeconds, 2);
    assert.deepEqual(readdirSync(sandbox.getRoot()), []);
  });

  it('caps sound sticker audio to a maximum of 30 seconds and passes Baileys readStickerSound', async () => {
    const pngPath = join(workDir, 'img30.png');
    const longOggPath = join(workDir, 'long40s.ogg');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x22cc88:s=256x256:d=1',
      '-frames:v',
      '1',
      pngPath,
    ]);
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=330:duration=40',
      '-c:a',
      'libopus',
      '-b:a',
      '32k',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-f',
      'ogg',
      longOggPath,
    ]);

    const sandbox = new TempSandbox(join(workDir, 'sandbox-tmp'));
    const service = new StickerService({
      ffmpegBin: 'ffmpeg',
      ffprobeBin: 'ffprobe',
      sandbox,
      semaphore: new Semaphore(1),
      logger: createLogger('fatal'),
    });

    const result = await service.createSoundStickerFromPair(
      readFileSync(pngPath),
      readFileSync(longOggPath),
    );
    assert.ok(result.audioSound);
    assert.equal(result.audioSound.subarray(0, 4).toString('ascii'), 'OggS');
    assert.equal(result.audioSound.subarray(0, 512).includes('OpusHead'), true);
    assert.equal(result.audioSound.length <= 950_000, true);
    assert.equal(result.audioDurationSeconds, 30);
    const parsedSound = await readStickerSound(result.audioSound);
    assert.equal(parsedSound.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(parsedSound.seconds <= 30, true);
    assert.deepEqual(readdirSync(sandbox.getRoot()), []);
  });

  it('caps animated MP4 sticker + audio to 30s smooth CFR under 500KB (.sa 30s video+audio)', async () => {
    const longMp4Path = join(workDir, 'long35s.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x4477ff:s=320x180:d=35:r=15',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=35',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '48k',
      '-shortest',
      longMp4Path,
    ]);

    const sandbox = new TempSandbox(join(workDir, 'sandbox-tmp'));
    const service = new StickerService({
      ffmpegBin: 'ffmpeg',
      ffprobeBin: 'ffprobe',
      sandbox,
      semaphore: new Semaphore(1),
      logger: createLogger('fatal'),
    });

    const result = await service.createSticker(readFileSync(longMp4Path), true);
    assert.equal(result.animated, true);
    assert.equal(result.sticker.length <= 500 * 1024, true);
    // Verify exact 512x512 canvas in VP8X header (WhatsApp blacks out non-512x512 animated stickers)
    const vp8xIdx = result.sticker.indexOf(Buffer.from('VP8X', 'ascii'));
    assert.ok(vp8xIdx >= 12);
    const canvasW =
      (result.sticker[vp8xIdx + 12]! |
        (result.sticker[vp8xIdx + 13]! << 8) |
        (result.sticker[vp8xIdx + 14]! << 16)) +
      1;
    const canvasH =
      (result.sticker[vp8xIdx + 15]! |
        (result.sticker[vp8xIdx + 16]! << 8) |
        (result.sticker[vp8xIdx + 17]! << 16)) +
      1;
    assert.equal(canvasW, 512);
    assert.equal(canvasH, 512);
    assert.equal(result.sticker.includes(Buffer.from('ANIM', 'ascii')), true);
    assert.equal(result.sticker.includes(Buffer.from('EXIF', 'ascii')), true);
    assert.ok(result.audioSound);
    assert.equal(result.audioSound.length <= 950_000, true);
    assert.equal(result.audioDurationSeconds, 30);
    const parsedSound = await readStickerSound(result.audioSound);
    assert.equal(parsedSound.seconds <= 30, true);
    assert.deepEqual(readdirSync(sandbox.getRoot()), []);
  });

  it('rejects malformed or unsupported binary inputs safely', async () => {
    const sandbox = new TempSandbox(join(workDir, 'sandbox-tmp'));
    const service = new StickerService({
      ffmpegBin: 'ffmpeg',
      ffprobeBin: 'ffprobe',
      sandbox,
      semaphore: new Semaphore(1),
      logger: createLogger('fatal'),
    });

    await assert.rejects(() => service.createSticker(Buffer.from('not-a-valid-image-file'), false));
    assert.throws(() => injectWhatsAppExif(Buffer.from('INVALID')));
  });
});
