// Shrinks a picked photo in the browser before upload: phone photos are 4-12 MB, while the AI menu
// import takes JPEGs of at most 4 MB and signage images at most 1 MB. Shared by both.

export type ShrinkImageType = 'image/jpeg' | 'image/webp';

/** The caller maps these to its own `<namespace>.errors.<code>` message. */
export type ShrinkImageErrorCode = 'source_unreadable' | 'image_too_big';

export class ShrinkImageError extends Error {
  readonly code: ShrinkImageErrorCode;

  constructor(code: ShrinkImageErrorCode) {
    super(code);
    this.name = 'ShrinkImageError';
    this.code = code;
  }
}

export interface ShrinkImageOptions {
  /** Longest side of the result, in pixels. */
  maxEdge: number;
  type: ShrinkImageType;
  quality: number;
  maxBytes: number;
}

export interface ShrunkImage {
  blob: Blob;
  /** JPEG when WebP was asked for and the browser cannot encode it: name and upload by this. */
  type: ShrinkImageType;
  ext: 'jpg' | 'webp';
  width: number;
  height: number;
}

/** The one retry when the first encode is over maxBytes. */
const RETRY_QUALITY_DROP = 0.2;
const MIN_QUALITY = 0.4;

/** The size that fits within maxEdge on its long side, same aspect ratio, never enlarged. */
export function fitWithin(w: number, h: number, maxEdge: number): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

function encode(canvas: HTMLCanvasElement, type: ShrinkImageType, quality: number): Promise<Blob | null> {
  // Safari answers a WebP request with a PNG, so the blob's own type is the only reliable test.
  return new Promise((resolve) =>
    canvas.toBlob((b) => resolve(b && b.type === type ? b : null), type, quality),
  );
}

/** Browser only. Throws ShrinkImageError. */
export async function shrinkImage(file: Blob, opts: ShrinkImageOptions): Promise<ShrunkImage> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    // HEIC outside Safari, a broken file, a PDF picked as a photo.
    throw new ShrinkImageError('source_unreadable');
  }

  const { width, height } = fitWithin(bmp.width, bmp.height, opts.maxEdge);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  try {
    if (!ctx) throw new ShrinkImageError('source_unreadable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, width, height);
  } finally {
    bmp.close();
  }

  let type = opts.type;
  let blob = type === 'image/webp' ? await encode(canvas, type, opts.quality) : null;
  if (!blob) {
    type = 'image/jpeg';
    // JPEG has no alpha: paint white behind, or transparent pixels turn black.
    ctx.globalCompositeOperation = 'destination-over';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    blob = await encode(canvas, type, opts.quality);
  }
  if (blob && blob.size > opts.maxBytes) {
    blob = await encode(canvas, type, Math.max(MIN_QUALITY, opts.quality - RETRY_QUALITY_DROP));
  }
  if (!blob) throw new ShrinkImageError('source_unreadable');
  if (blob.size > opts.maxBytes) throw new ShrinkImageError('image_too_big');
  return { blob, type, ext: type === 'image/webp' ? 'webp' : 'jpg', width, height };
}
