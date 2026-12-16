import { del, list, put } from "@vercel/blob";

export const PREVIEW_MEDIA_PREFIX = "pr-review-agent/preview-checks/";

export interface PreviewMediaUploader {
  upload(name: string, bytes: Uint8Array, contentType: string): Promise<string>;
}

/**
 * Public Vercel Blob storage: GitHub can only render images it can fetch
 * without credentials. Paths carry a random folder plus Blob's random suffix,
 * so links are unguessable but viewable by anyone who has them.
 */
export function blobUploader(input: { token: string; owner: string; repo: string; pullNumber: number; sha: string }): PreviewMediaUploader {
  const folder = `${PREVIEW_MEDIA_PREFIX}${safe(input.owner)}/${safe(input.repo)}/${input.pullNumber}/${input.sha.slice(0, 12)}-${crypto.randomUUID()}`;
  return {
    async upload(name, bytes, contentType) {
      const blob = await put(`${folder}/${safe(name)}`, Buffer.from(bytes), {
        access: "public",
        token: input.token,
        contentType,
        addRandomSuffix: true,
        cacheControlMaxAge: 60 * 60 * 24 * 30,
      });
      return blob.url;
    },
  };
}

/** Best-effort retention: delete preview media older than `days`. */
export async function deleteExpiredPreviewMedia(token: string, days: number, now = new Date()): Promise<number> {
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = now.getTime() - days * 24 * 60 * 60 * 1000;
  let cursor: string | undefined;
  let deleted = 0;
  for (let page = 0; page < 10; page += 1) {
    const result = await list({ prefix: PREVIEW_MEDIA_PREFIX, token, limit: 1000, ...(cursor ? { cursor } : {}) });
    const expired = result.blobs.filter((blob) => blob.uploadedAt.getTime() < cutoff).map((blob) => blob.url);
    if (expired.length) {
      await del(expired, { token });
      deleted += expired.length;
    }
    if (!result.hasMore || !result.cursor) break;
    cursor = result.cursor;
  }
  return deleted;
}

export function contentTypeFor(file: string): string {
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".gif")) return "image/gif";
  if (file.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}

function safe(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/gu, "-");
}
