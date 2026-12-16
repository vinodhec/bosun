/**
 * Cloud Storage adapter for the Studio (kept tiny so library.js and the shot worker test against a
 * fake). Files are served by Firebase download-token URLs, like the listing reels.
 */
import { randomUUID } from 'node:crypto';

export const studioBucketName = () => process.env.STUDIO_BUCKET
  || `${process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT}.firebasestorage.app`;

export const downloadUrl = (bucketName, objectPath, token) =>
  `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/${encodeURIComponent(objectPath)}?alt=media&token=${token}`;

export function bucketStorage(bucket) {
  return {
    async stat(objectPath) {
      const f = bucket.file(objectPath);
      const [exists] = await f.exists();
      if (!exists) return null;
      const [m] = await f.getMetadata();
      return { bytes: Number(m.size) || 0, contentType: String(m.contentType || '').toLowerCase() };
    },
    async move(from, to, contentType) {
      const token = randomUUID();
      await bucket.file(from).move(to);
      await bucket.file(to).setMetadata({ contentType, cacheControl: 'public,max-age=31536000', metadata: { firebaseStorageDownloadTokens: token } });
      return { url: downloadUrl(bucket.name, to, token) };
    },
    async upload(objectPath, buffer, contentType) {
      const token = randomUUID();
      await bucket.file(objectPath).save(buffer, { resumable: false, contentType, metadata: { cacheControl: 'public,max-age=31536000', metadata: { firebaseStorageDownloadTokens: token } } });
      return { url: downloadUrl(bucket.name, objectPath, token) };
    },
    async uploadFile(objectPath, localPath, contentType) {
      const token = randomUUID();
      await bucket.upload(localPath, { destination: objectPath, resumable: false, contentType, metadata: { cacheControl: 'public,max-age=31536000', metadata: { firebaseStorageDownloadTokens: token } } });
      return { url: downloadUrl(bucket.name, objectPath, token) };
    },
    async read(objectPath) {
      const [buf] = await bucket.file(objectPath).download();
      return buf;
    },
  };
}
