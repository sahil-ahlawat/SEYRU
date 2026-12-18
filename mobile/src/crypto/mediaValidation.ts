/**
 * Media validation & bounding policy (P06 / S04 / T05).
 * Enforced prior to decoding or encrypting media attachments.
 */

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_IMAGE_WIDTH = 4096;
export const MAX_IMAGE_HEIGHT = 4096;
export const MAX_IMAGE_PIXELS = 12_000_000;
export const MAX_MEDIA_DURATION_SECONDS = 60;

export type AllowedMediaKind = 'photo' | 'video' | 'voice';

export interface MediaDescriptor {
  kind: AllowedMediaKind;
  mimeType: string;
  byteLength: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  magicBytesHex: string;
}

const MAGIC_PREFIXES: Record<string, string[]> = {
  'image/jpeg': ['ffd8ff'],
  'image/png': ['89504e47'],
  'image/webp': ['52494646'],
  'video/mp4': ['000000'],
  'audio/mp4': ['000000'],
  'audio/ogg': ['4f676753'],
};

export function validateMediaDescriptor(desc: MediaDescriptor): { ok: true } | { ok: false; reason: string } {
  if (desc.byteLength <= 0 || desc.byteLength > MAX_ATTACHMENT_BYTES) {
    return { ok: false, reason: 'Media exceeds 25 MiB final size limit or is empty.' };
  }

  const prefixes = MAGIC_PREFIXES[desc.mimeType];
  if (!prefixes) {
    return { ok: false, reason: `Unsupported media type: ${desc.mimeType}` };
  }

  const normHex = desc.magicBytesHex.toLowerCase();
  if (!prefixes.some((p) => normHex.startsWith(p))) {
    return { ok: false, reason: 'File header does not match declared media type (possible polyglot).' };
  }

  if (desc.kind === 'photo') {
    const w = desc.width ?? 0;
    const h = desc.height ?? 0;
    if (w <= 0 || h <= 0 || w > MAX_IMAGE_WIDTH || h > MAX_IMAGE_HEIGHT || w * h > MAX_IMAGE_PIXELS) {
      return { ok: false, reason: 'Image dimensions exceed safe decoding bounds.' };
    }
  }

  if (desc.kind === 'video' || desc.kind === 'voice') {
    const dur = desc.durationSeconds ?? 0;
    if (dur <= 0 || dur > MAX_MEDIA_DURATION_SECONDS) {
      return { ok: false, reason: 'Media duration exceeds 60-second limit.' };
    }
  }

  return { ok: true };
}
