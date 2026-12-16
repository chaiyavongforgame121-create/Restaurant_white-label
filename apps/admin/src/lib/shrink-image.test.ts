import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShrinkImageError, fitWithin, shrinkImage } from './shrink-image';

describe('fitWithin', () => {
  it('scales a landscape photo to the long edge', () => {
    expect(fitWithin(4032, 3024, 2000)).toEqual({ width: 2000, height: 1500 });
  });

  it('scales a portrait photo to the long edge', () => {
    expect(fitWithin(3024, 4032, 2000)).toEqual({ width: 1500, height: 2000 });
  });

  it('never enlarges a photo that is already small', () => {
    expect(fitWithin(800, 600, 2000)).toEqual({ width: 800, height: 600 });
    expect(fitWithin(1920, 1080, 1920)).toEqual({ width: 1920, height: 1080 });
  });

  it('keeps a square square', () => {
    expect(fitWithin(2500, 2500, 2000)).toEqual({ width: 2000, height: 2000 });
  });
});

// The DOM pieces shrinkImage uses, faked: `encoder` decides what toBlob hands back.
function fakeBrowser(
  size: { width: number; height: number },
  encoder: (type: string, quality: number) => Blob | null,
) {
  const close = vi.fn();
  const calls: Array<{ type: string; quality: number }> = [];
  const ctx = {
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
    globalCompositeOperation: 'source-over',
    fillStyle: '',
    drawImage: vi.fn(),
    fillRect: vi.fn(),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toBlob: (cb: (b: Blob | null) => void, type: string, quality: number) => {
      calls.push({ type, quality });
      cb(encoder(type, quality));
    },
  };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ ...size, close })));
  vi.stubGlobal('document', { createElement: () => canvas });
  return { canvas, ctx, close, calls };
}

const bytes = (n: number, type: string) => new Blob([new Uint8Array(n)], { type });
const WEBP = { maxEdge: 1920, type: 'image/webp', quality: 0.8, maxBytes: 1_048_576 } as const;
const JPEG = { maxEdge: 2000, type: 'image/jpeg', quality: 0.85, maxBytes: 4 * 1_048_576 } as const;

describe('shrinkImage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('draws at the fitted size and encodes the asked type', async () => {
    const b = fakeBrowser({ width: 3840, height: 2160 }, (type) => bytes(500_000, type));
    const out = await shrinkImage(bytes(10, 'image/png'), WEBP);
    expect(out).toMatchObject({ type: 'image/webp', ext: 'webp', width: 1920, height: 1080 });
    expect([b.canvas.width, b.canvas.height]).toEqual([1920, 1080]);
    expect(b.ctx.drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 1920, 1080);
    expect(b.ctx.fillRect).not.toHaveBeenCalled();
    expect(b.close).toHaveBeenCalledOnce();
  });

  it('falls back to JPEG on white when the browser answers WebP with PNG', async () => {
    const b = fakeBrowser({ width: 1000, height: 1000 }, (type) =>
      bytes(200_000, type === 'image/webp' ? 'image/png' : type),
    );
    const out = await shrinkImage(bytes(10, 'image/png'), WEBP);
    expect(out).toMatchObject({ type: 'image/jpeg', ext: 'jpg' });
    expect(out.blob.type).toBe('image/jpeg');
    expect(b.ctx.globalCompositeOperation).toBe('destination-over');
    expect(b.ctx.fillStyle).toBe('#ffffff');
    expect(b.ctx.fillRect).toHaveBeenCalledWith(0, 0, 1000, 1000);
  });

  it('retries once at a lower quality when the first encode is too big', async () => {
    const b = fakeBrowser({ width: 4032, height: 3024 }, (type, q) => bytes(q > 0.7 ? 5_000_000 : 3_000_000, type));
    const out = await shrinkImage(bytes(10, 'image/jpeg'), JPEG);
    expect(out.blob.size).toBe(3_000_000);
    expect(b.calls.map((c) => c.type)).toEqual(['image/jpeg', 'image/jpeg']);
    expect(b.calls[0]!.quality).toBe(0.85);
    expect(b.calls[1]!.quality).toBeCloseTo(0.65);
  });

  it('gives up with image_too_big after the one retry', async () => {
    const b = fakeBrowser({ width: 4032, height: 3024 }, (type) => bytes(5_000_000, type));
    await expect(shrinkImage(bytes(10, 'image/jpeg'), JPEG)).rejects.toMatchObject({
      name: 'ShrinkImageError',
      code: 'image_too_big',
    });
    expect(b.calls).toHaveLength(2);
  });

  it('reports a file the browser cannot decode as source_unreadable', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      throw new Error('InvalidStateError');
    }));
    const err = await shrinkImage(bytes(10, 'image/heic'), JPEG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShrinkImageError);
    expect((err as ShrinkImageError).code).toBe('source_unreadable');
  });

  it('reports a failed encode as source_unreadable', async () => {
    const b = fakeBrowser({ width: 100, height: 100 }, () => null);
    await expect(shrinkImage(bytes(10, 'image/png'), JPEG)).rejects.toMatchObject({ code: 'source_unreadable' });
    expect(b.close).toHaveBeenCalledOnce();
  });
});
