import type { ChatImageAttachment } from './chat-request-parser';

export const DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH = 8_000;

export type SupportedImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

const DATA_URI_PATTERN = /^data:image\/([a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i;

const DECLARED_FORMAT_MAP: Record<string, SupportedImageFormat> = {
  png: 'png',
  jpeg: 'jpeg',
  jpg: 'jpeg',
  gif: 'gif',
  webp: 'webp',
};

export class InvalidImageAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidImageAttachmentError';
  }
}

export function getPublicChatMaxMessageLength(): number {
  const raw = process.env.PUBLIC_CHAT_MAX_MESSAGE_LENGTH?.trim();
  if (!raw || !/^\d+$/.test(raw)) {
    return DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_PUBLIC_CHAT_MAX_MESSAGE_LENGTH;
}

export function detectImageFormat(buffer: Buffer): SupportedImageFormat | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a
  ) {
    return 'png';
  }

  // JPEG: FF D8 FF
  if (
    buffer.length >= 3
    && buffer[0] === 0xff
    && buffer[1] === 0xd8
    && buffer[2] === 0xff
  ) {
    return 'jpeg';
  }

  // GIF: GIF87a or GIF89a
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') {
      return 'gif';
    }
  }

  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12
    && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }

  return null;
}

export function validateImageDataUri(
  url: string,
): { ok: true; format: SupportedImageFormat; buffer: Buffer } | { ok: false; error: string } {
  const match = url.match(DATA_URI_PATTERN);
  if (!match) {
    return { ok: false, error: 'Image data URI must be a base64-encoded PNG, JPEG, GIF, or WebP image' };
  }

  const declaredSubtype = match[1].toLowerCase();
  const declaredFormat = DECLARED_FORMAT_MAP[declaredSubtype];
  if (!declaredFormat) {
    return { ok: false, error: `Unsupported image MIME type: image/${declaredSubtype}` };
  }

  const buffer = Buffer.from(match[2], 'base64');
  const detectedFormat = detectImageFormat(buffer);
  if (!detectedFormat) {
    return { ok: false, error: 'Unrecognized or unsupported image file content' };
  }

  if (detectedFormat !== declaredFormat) {
    return {
      ok: false,
      error: `Image content (${detectedFormat}) does not match declared MIME type (image/${declaredSubtype})`,
    };
  }

  return { ok: true, format: detectedFormat, buffer };
}

export function validateImageAttachments(
  attachments?: readonly ChatImageAttachment[],
): { ok: true } | { ok: false; error: string } {
  if (!attachments?.length) {
    return { ok: true };
  }

  for (const image of attachments) {
    if (image.url.startsWith('data:image/')) {
      const result = validateImageDataUri(image.url);
      if (!result.ok) {
        return result;
      }
    }
  }

  return { ok: true };
}
