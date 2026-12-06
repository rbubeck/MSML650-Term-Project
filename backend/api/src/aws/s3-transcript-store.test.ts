import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchBucket,
  NoSuchKey,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { expect, it, vi } from 'vitest';
import { createS3SummaryStore } from './s3-transcript-store.js';

it('stores and reads only committed text at the per-session summary key', async () => {
  const send = vi
    .fn()
    .mockRejectedValueOnce(
      new NoSuchKey({ message: 'Object missing', $metadata: { httpStatusCode: 404 } }),
    )
    .mockResolvedValueOnce({ ETag: '"reservation"' })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({
      Metadata: { export: 'complete' },
      Body: { transformToString: async () => 'Saved summary' },
    })
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(
      new NoSuchBucket({ message: 'Bucket missing', $metadata: { httpStatusCode: 404 } }),
    );
  const store = createS3SummaryStore({ send: send as S3Client['send'] }, 'private-bucket');
  const target = { Bucket: 'private-bucket', Key: 'summary/session-1.txt' };

  await expect(store.read('session-1')).resolves.toBeNull();
  await expect(store.write('session-1', 'Saved summary', async () => true)).resolves.toBe(true);
  await expect(store.read('session-1')).resolves.toBe('Saved summary');
  await store.remove('session-1');
  await expect(store.read('session-1')).rejects.toBeInstanceOf(NoSuchBucket);

  const commands = send.mock.calls.map(([command]) => command);
  expect(commands[0]).toBeInstanceOf(GetObjectCommand);
  expect(commands[1]).toBeInstanceOf(PutObjectCommand);
  expect(commands[1].input).toMatchObject({
    ...target,
    IfNoneMatch: '*',
    Metadata: { export: 'reserved' },
  });
  expect(commands[2]).toBeInstanceOf(PutObjectCommand);
  expect(commands[2].input).toMatchObject({
    ...target,
    Body: Buffer.from('Saved summary'),
    IfMatch: '"reservation"',
    Metadata: { export: 'complete' },
    ServerSideEncryption: 'AES256',
  });
  expect(commands[3].input).toEqual(target);
  expect(commands[4]).toBeInstanceOf(DeleteObjectCommand);
  expect(commands[4].input).toEqual(target);
});
