import { randomUUID } from 'node:crypto';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';

export interface TranscriptStore {
  write(sessionId: string, text: string, canWrite: () => Promise<boolean>): Promise<boolean>;
  remove(sessionId: string): Promise<void>;
}

export interface SummaryStore extends TranscriptStore {
  read(sessionId: string): Promise<string | null>;
}

function preconditionFailed(error: unknown): boolean {
  return error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412;
}

export function createS3TranscriptStore(
  client: Pick<S3Client, 'send'>,
  bucket: string,
): TranscriptStore {
  return createTextStore(client, bucket, 'transcripts');
}

export function createS3SummaryStore(client: Pick<S3Client, 'send'>, bucket: string): SummaryStore {
  return createTextStore(client, bucket, 'summary');
}

function createTextStore(
  client: Pick<S3Client, 'send'>,
  bucket: string,
  prefix: 'transcripts' | 'summary',
): SummaryStore {
  const object = (sessionId: string) => ({
    Bucket: bucket,
    Key: `${prefix}/${encodeURIComponent(sessionId)}.txt`,
  });

  return {
    async read(sessionId) {
      try {
        const result = await client.send(new GetObjectCommand(object(sessionId)));
        if (!result.Body) throw new Error('Stored text has no body.');
        if (result.Metadata?.['export'] !== 'complete') {
          await result.Body.transformToByteArray();
          return null;
        }
        return await result.Body.transformToString('utf-8');
      } catch (error) {
        if (
          error instanceof S3ServiceException &&
          (error.name === 'NoSuchKey' || error.name === 'NotFound')
        ) {
          return null;
        }
        throw error;
      }
    },
    async write(sessionId, text, canWrite) {
      const target = object(sessionId);
      if (!(await canWrite())) return false;
      let etag: string | undefined;
      try {
        const reserved = await client.send(
          new PutObjectCommand({
            ...target,
            Body: Buffer.from(randomUUID()),
            ContentType: 'application/octet-stream',
            Metadata: { export: 'reserved' },
            ServerSideEncryption: 'AES256',
            IfNoneMatch: '*',
          }),
        );
        etag = reserved.ETag;
      } catch (error) {
        if (!preconditionFailed(error)) throw error;
        const existing = await client.send(new HeadObjectCommand(target));
        if (existing.Metadata?.['export'] === 'complete') return canWrite();
        if (existing.Metadata?.['export'] !== 'reserved') throw error;
        etag = existing.ETag;
      }
      if (!etag) throw new Error('Transcript reservation has no ETag.');

      // A deletion can remove this reservation. A stale writer must match its exact ETag.
      if (!(await canWrite())) {
        try {
          await client.send(new DeleteObjectCommand({ ...target, IfMatch: etag }));
        } catch (error) {
          if (!preconditionFailed(error)) throw error;
        }
        return false;
      }
      try {
        await client.send(
          new PutObjectCommand({
            ...target,
            Body: Buffer.from(text, 'utf8'),
            ContentType: 'text/plain; charset=utf-8',
            Metadata: { export: 'complete' },
            ServerSideEncryption: 'AES256',
            IfMatch: etag,
          }),
        );
      } catch (error) {
        if (!preconditionFailed(error)) throw error;
        const existing = await client.send(new HeadObjectCommand(target));
        if (existing.Metadata?.['export'] !== 'complete') throw error;
      }
      return true;
    },
    async remove(sessionId) {
      await client.send(new DeleteObjectCommand(object(sessionId)));
    },
  };
}
