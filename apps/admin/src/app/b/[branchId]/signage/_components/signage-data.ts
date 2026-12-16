// Browser reads and writes of the Screens pages. The signage tables are newer than the generated
// types (regenerated at wave close), hence the casts.
import { getBrowserClient } from '@favornoms/database/client';
import { SIGNAGE_IMAGE_MAX_BYTES } from '@favornoms/shared';
import { shrinkImage, ShrinkImageError, type ShrunkImage } from '@/lib/shrink-image';

const BUCKET = 'signage';

export type SignageTable = 'signage_screens' | 'signage_playlists' | 'signage_slides';
export const signageTable = (name: SignageTable) => getBrowserClient().from(name as never);

export function signageImageUrl(path: string): string {
  return getBrowserClient().storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}

/** A failed pick or upload; `code` is its signage.json `errors` key. */
export class ScreenImageError extends Error {
  constructor(readonly code: 'image_too_big' | 'image_unreadable' | 'image_upload') {
    super(code);
    this.name = 'ScreenImageError';
  }
}

/** A picked photo shrunk for a TV (§4.7: 1920 px WebP, at most 1 MB). Throws ScreenImageError. */
export async function shrinkForScreen(file: Blob): Promise<ShrunkImage> {
  try {
    return await shrinkImage(file, {
      maxEdge: 1920,
      type: 'image/webp',
      quality: 0.8,
      maxBytes: SIGNAGE_IMAGE_MAX_BYTES,
    });
  } catch (e) {
    throw new ScreenImageError(e instanceof ShrinkImageError && e.code === 'image_too_big' ? 'image_too_big' : 'image_unreadable');
  }
}

/** Uploads to signage/<branchId>/<uuid>.<ext> and returns that path. Throws ScreenImageError. */
export async function uploadScreenImage(branchId: string, image: ShrunkImage): Promise<string> {
  const path = `${branchId}/${crypto.randomUUID()}.${image.ext}`;
  // No upsert: the path is always new. The storage policy refuses the 31st image of a branch.
  const { error } = await getBrowserClient()
    .storage.from(BUCKET)
    .upload(path, image.blob, { upsert: false, cacheControl: '31536000', contentType: image.type });
  if (error) {
    console.error('[signage] image upload failed', error);
    throw new ScreenImageError('image_upload');
  }
  return path;
}

/**
 * Deletes those of `paths` no slide of the branch points at any more, and returns how many went.
 * A failed check deletes nothing: an image still on a screen must never disappear.
 */
export async function removeUnusedImages(branchId: string, paths: string[]): Promise<number> {
  const wanted = [...new Set(paths)].filter((p) => p.startsWith(`${branchId}/`));
  if (wanted.length === 0) return 0;
  const { data, error } = await signageTable('signage_slides')
    .select('content')
    .eq('branch_id', branchId)
    .in('content->>image_path', wanted);
  if (error) {
    console.error('[signage] image use check failed', error);
    return 0;
  }
  const used = new Set(
    ((data ?? []) as Array<{ content: { image_path?: unknown } | null }>).map((r) => r.content?.image_path),
  );
  const unused = wanted.filter((p) => !used.has(p));
  if (unused.length === 0) return 0;
  const { data: removed, error: rmErr } = await getBrowserClient().storage.from(BUCKET).remove(unused);
  if (rmErr) {
    console.error('[signage] image removal failed', rmErr);
    return 0;
  }
  return removed?.length ?? 0;
}
