import {
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, S3ServiceException,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Artifact } from './contracts.js';
import { HttpError } from './errors.js';

export const PRESIGN_SECONDS = 15 * 60;
const checksumBase64 = (hex: string) => Buffer.from(hex, 'hex').toString('base64');

export class S3Bucket {
  constructor(private readonly s3: S3Client, private readonly bucket: string) {}

  async *objects() {
    const abortSignal = AbortSignal.timeout(8000);
    let token: string | undefined;
    do {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, ContinuationToken: token }), { abortSignal });
      for (const item of page.Contents ?? []) {
        if (!item.Key || item.Size === undefined || !Number.isSafeInteger(item.Size) || item.Size < 0) {
          throw new HttpError(503, 'bucket_inventory_unavailable');
        }
        yield { key: item.Key, bytes: item.Size };
      }
      if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === token)) {
        throw new HttpError(503, 'bucket_inventory_unavailable');
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async get(objectKey: string) {
    const url = await getSignedUrl(this.s3, new GetObjectCommand({
      Bucket: this.bucket, Key: objectKey, ResponseCacheControl: 'private, no-store', ResponseContentDisposition: 'attachment',
    }), { expiresIn: PRESIGN_SECONDS });
    return { url, objectKey, expiresIn: PRESIGN_SECONDS, headers: {}, warning: null };
  }

  async put(artifact: Artifact, warning: 'bucket_soft_limit' | null) {
    const checksum = checksumBase64(artifact.sha256);
    const headers = {
      'content-length': String(artifact.bytes),
      'x-amz-checksum-sha256': checksum,
      'if-none-match': '*',
    };
    const url = await getSignedUrl(this.s3, new PutObjectCommand({
      Bucket: this.bucket, Key: artifact.objectKey, ContentLength: artifact.bytes, ChecksumSHA256: checksum, IfNoneMatch: '*',
    }), {
      expiresIn: PRESIGN_SECONDS,
      signableHeaders: new Set(Object.keys(headers)),
      unhoistableHeaders: new Set(['x-amz-checksum-sha256']),
    });
    return { url, objectKey: artifact.objectKey, expiresIn: PRESIGN_SECONDS, headers, warning };
  }

  async verify(artifact: Artifact) {
    await this.checkedHead(artifact);
  }

  async deleteVerified(artifact: Artifact) {
    const response = await this.checkedHead(artifact).catch((error) => {
      if (error instanceof HttpError && error.code === 'artifact_object_missing') return undefined;
      throw error;
    });
    if (!response) return;
    if (!response.ETag || !/^"[^"\r\n]+"$/.test(response.ETag)) {
      throw new HttpError(409, 'artifact_etag_unavailable');
    }
    await this.s3.send(new DeleteObjectCommand({
      Bucket: this.bucket, Key: artifact.objectKey, IfMatch: response.ETag,
    }), { abortSignal: AbortSignal.timeout(8000) });
  }

  private async checkedHead(artifact: Artifact) {
    try {
      const response = await this.s3.send(new HeadObjectCommand({
        Bucket: this.bucket, Key: artifact.objectKey, ChecksumMode: 'ENABLED',
      }), { abortSignal: AbortSignal.timeout(8000) });
      if (response.ContentLength !== artifact.bytes || response.ChecksumSHA256 !== checksumBase64(artifact.sha256)) {
        throw new HttpError(409, 'artifact_metadata_mismatch');
      }
      return response;
    } catch (error) {
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
        throw new HttpError(409, 'artifact_object_missing');
      }
      throw error;
    }
  }
}
