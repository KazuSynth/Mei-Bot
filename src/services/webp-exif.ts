import { ValidationError } from '../utils/errors.ts';

export interface StickerExifMetadata {
  packId?: string;
  packName: string;
  packPublisher: string;
  emojis?: string[];
}

export const DEFAULT_MEI_STICKER_METADATA: StickerExifMetadata = {
  packId: 'com.meibot.teselia.stickers',
  packName: 'Mei ✨',
  packPublisher: 'Mei • Teselia',
  emojis: ['✨', '⚡'],
};

/**
 * Builds the WhatsApp-compatible EXIF TIFF payload containing sticker pack JSON.
 */
export function buildWhatsAppExifPayload(meta: StickerExifMetadata): Buffer {
  const json = JSON.stringify({
    'sticker-pack-id': meta.packId ?? 'com.meibot.teselia.stickers',
    'sticker-pack-name': meta.packName,
    'sticker-pack-publisher': meta.packPublisher,
    emojis: meta.emojis ?? ['✨'],
  });
  const jsonBytes = Buffer.from(json, 'utf8');

  const header = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, // Little-endian TIFF header ("II*")
    0x08, 0x00, 0x00, 0x00, // Offset to first IFD (8)
    0x01, 0x00,             // Number of directory entries (1)
    0x41, 0x57,             // Tag 0x5741 (WhatsApp custom EXIF tag)
    0x07, 0x00,             // Type: UNDEFINED (7)
    0x00, 0x00, 0x00, 0x00, // Count (filled below)
    0x16, 0x00, 0x00, 0x00, // Offset to JSON data (22)
  ]);
  header.writeUInt32LE(jsonBytes.length, 14);

  return Buffer.concat([header, jsonBytes]);
}

interface RiffChunk {
  fourcc: string;
  data: Buffer;
}

function parseWebpChunks(webp: Buffer): RiffChunk[] {
  if (
    webp.length < 12 ||
    webp.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    webp.subarray(8, 12).toString('ascii') !== 'WEBP'
  ) {
    throw new ValidationError('Invalid WebP header', 'No pude procesar el archivo WebP del sticker.');
  }

  const chunks: RiffChunk[] = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const fourcc = webp.subarray(offset, offset + 4).toString('ascii');
    const size = webp.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + size;
    if (dataEnd > webp.length) {
      break;
    }
    chunks.push({ fourcc, data: Buffer.from(webp.subarray(dataStart, dataEnd)) });
    offset = dataEnd + (size % 2); // RIFF chunks are padded to even byte boundaries
  }

  return chunks;
}

function encodeChunk(fourcc: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, 'ascii');
  header.writeUInt32LE(data.length, 4);
  if (data.length % 2 === 1) {
    return Buffer.concat([header, data, Buffer.from([0x00])]);
  }
  return Buffer.concat([header, data]);
}

function readCanvasSizeFromSimpleChunk(chunk: RiffChunk): { width: number; height: number; hasAlpha: boolean } {
  if (chunk.fourcc === 'VP8 ' && chunk.data.length >= 10) {
    // VP8 keyframe starts with 3-byte frame tag + 3-byte start code 9d 01 2a + 2x uint16LE
    const width = chunk.data.readUInt16LE(6) & 0x3fff;
    const height = chunk.data.readUInt16LE(8) & 0x3fff;
    return { width: width || 512, height: height || 512, hasAlpha: false };
  }
  if (chunk.fourcc === 'VP8L' && chunk.data.length >= 5) {
    // Byte 0 is signature 0x2f; next 4 bytes pack width-1 (14b), height-1 (14b), alpha (1b)
    const bits = chunk.data.readUInt32LE(1);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    const hasAlpha = ((bits >> 28) & 0x1) === 1;
    return { width, height, hasAlpha };
  }
  return { width: 512, height: 512, hasAlpha: true };
}

function writeUInt24LE(buf: Buffer, value: number, offset: number): void {
  const clamped = Math.max(0, Math.min(0xffffff, value));
  buf[offset] = clamped & 0xff;
  buf[offset + 1] = (clamped >> 8) & 0xff;
  buf[offset + 2] = (clamped >> 16) & 0xff;
}

/**
 * Pure-TypeScript WebP EXIF injector (zero C++ native addons, works identically on Arch & Termux).
 * Supports both static (VP8/VP8L/VP8X) and animated (VP8X + ANIM + ANMF) WebP stickers.
 */
export function injectWhatsAppExif(
  webpBuffer: Buffer,
  meta: StickerExifMetadata = DEFAULT_MEI_STICKER_METADATA,
): Buffer {
  const chunks = parseWebpChunks(webpBuffer);
  if (chunks.length === 0) {
    throw new ValidationError('Empty WebP chunks', 'El sticker WebP generado está vacío.');
  }

  // Strip any pre-existing EXIF chunk so we replace it cleanly
  const filtered = chunks.filter((c) => c.fourcc !== 'EXIF');
  const first = filtered[0];

  if (first && first.fourcc === 'VP8X' && first.data.length >= 10) {
    // Set EXIF bit (bit 3 => 0x08) in VP8X flags byte 0
    const updatedVp8x = Buffer.from(first.data);
    updatedVp8x[0] = (updatedVp8x[0] ?? 0) | 0x08;
    filtered[0] = { fourcc: 'VP8X', data: updatedVp8x };
  } else {
    const primary = filtered.find((c) => c.fourcc === 'VP8 ' || c.fourcc === 'VP8L') ?? first!;
    const { width, height, hasAlpha } = readCanvasSizeFromSimpleChunk(primary);
    const hasAlphChunk = filtered.some((c) => c.fourcc === 'ALPH');

    const vp8x = Buffer.alloc(10);
    let flags = 0x08; // EXIF present
    if (hasAlpha || hasAlphChunk) {
      flags |= 0x10; // Alpha present
    }
    vp8x[0] = flags;
    writeUInt24LE(vp8x, width - 1, 4);
    writeUInt24LE(vp8x, height - 1, 7);

    filtered.unshift({ fourcc: 'VP8X', data: vp8x });
  }

  const exifData = buildWhatsAppExifPayload(meta);
  filtered.push({ fourcc: 'EXIF', data: exifData });

  const body = Buffer.concat(filtered.map((c) => encodeChunk(c.fourcc, c.data)));
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 4, 'ascii');
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write('WEBP', 8, 4, 'ascii');

  return Buffer.concat([riffHeader, body]);
}
