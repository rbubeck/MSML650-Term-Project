import { createHash } from 'node:crypto';
import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient, TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { ControlRepository } from '../control-lambda.js';
import type { AllocateStreamResult, Clock } from '../ports.js';
import {
  sessionSchema,
  uploadSegmentsResponseSchema,
  type Session,
} from '@live-transcription/contracts';

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Item = Record<string, unknown>;
type Key = Record<string, string>;
type Tables = { sessions: string; segments: string };

const LIMIT = 4;
const RECEIPT_SECONDS = 24 * 60 * 60;
const conflict = { status: 'STATE_CONFLICT' } as const;
const missing = { status: 'NOT_FOUND' } as const;
const ok = <T>(value: T) => ({ status: 'OK' as const, value });
const nowSeconds = (now: Date) => Math.floor(now.getTime() / 1000);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function sessionKey(owner: string, id: string) {
  return { userId: owner, sessionKey: id };
}

function epochKey(owner: string, id: string, epoch: number) {
  return sessionKey(owner, `epoch#${hash(id)}#${epoch}`);
}

function receiptKey(owner: string, operation: 'create' | 'save', id: string, key: string) {
  return sessionKey(owner, `receipt#${operation}#${hash([id, key])}`);
}

function publicSession(item: Item): Session {
  return sessionSchema.parse({
    sessionId: item['sessionId'],
    title: item['title'],
    languageCode: item['languageCode'],
    state: item['state'],
    streamEpoch: item['streamEpoch'],
    createdAt: item['createdAt'],
    updatedAt: item['updatedAt'],
    ...(item['completedAt'] !== undefined ? { completedAt: item['completedAt'] } : {}),
  });
}

function errorName(error: unknown): unknown {
  return error instanceof Error ? error.name : undefined;
}

function retryableTransaction(error: unknown): boolean {
  if (errorName(error) === 'TransactionConflictException') return true;
  if (!(error instanceof Error) || error.name !== 'TransactionCanceledException') return false;
  const reasons = (error as Error & { CancellationReasons?: Array<{ Code?: string }> })
    .CancellationReasons;
  return (
    !reasons?.length ||
    reasons.every(
      ({ Code }) =>
        Code === 'None' || Code === 'ConditionalCheckFailed' || Code === 'TransactionConflict',
    )
  );
}

// Checks and puts use distinct keys. Duplicate finals use a ConditionCheck, never an overwrite.
export class DynamoControlRepository implements ControlRepository {
  constructor(
    private readonly client: Pick<DynamoDBDocumentClient, 'send'>,
    private readonly tables: Tables,
    private readonly clock: Clock,
  ) {
    if (!tables.sessions || !tables.segments || tables.sessions === tables.segments) {
      throw new Error('Invalid control storage configuration.');
    }
  }

  private async get(TableName: string, Key: Key): Promise<Item | undefined> {
    return (await this.client.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item;
  }

  private async owned(owner: string, id: string): Promise<Session | undefined> {
    const item = await this.get(this.tables.sessions, sessionKey(owner, id));
    if (item?.['kind'] !== 'SESSION' || item['state'] === 'DELETING') return undefined;
    return publicSession(item);
  }

  private async write(items: Write[]): Promise<boolean> {
    try {
      await this.client.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (error) {
      if (!retryableTransaction(error)) throw error;
      return false;
    }
  }

  private receiptWrite(key: Key, fingerprint: string, response: unknown, now: number): Write {
    return {
      Put: {
        TableName: this.tables.sessions,
        Item: { ...key, kind: 'RECEIPT', expiresAt: now + RECEIPT_SECONDS, fingerprint, response },
        ConditionExpression: 'attribute_not_exists(sessionKey) OR expiresAt <= :now',
        ExpressionAttributeValues: { ':now': now },
      },
    };
  }

  private writableCheck(owner: string, id: string, minimumEpoch?: number): Write {
    return {
      ConditionCheck: {
        TableName: this.tables.sessions,
        Key: sessionKey(owner, id),
        ConditionExpression:
          '#kind = :session AND #state = :streaming' +
          (minimumEpoch === undefined ? '' : ' AND streamEpoch >= :epoch'),
        ExpressionAttributeNames: { '#kind': 'kind', '#state': 'state' },
        ExpressionAttributeValues: {
          ':session': 'SESSION',
          ':streaming': 'STREAMING',
          ...(minimumEpoch === undefined ? {} : { ':epoch': minimumEpoch }),
        },
      },
    };
  }

  async createSession({
    ownerId,
    key,
    request,
    session,
    now,
  }: Parameters<ControlRepository['createSession']>[0]) {
    const receipt = receiptKey(ownerId, 'create', '', key);
    const fingerprint = hash([request.languageCode, request.title ?? null]);
    const time = nowSeconds(now);
    for (let attempt = 0; attempt < LIMIT; attempt++) {
      const prior = await this.get(this.tables.sessions, receipt);
      if (typeof prior?.['expiresAt'] === 'number' && prior['expiresAt'] > time) {
        if (prior['fingerprint'] !== fingerprint) return conflict;
        const value = sessionSchema.parse(prior['response']);
        return (await this.owned(ownerId, value.sessionId)) ? ok(value) : missing;
      }
      if (
        await this.write([
          {
            Put: {
              TableName: this.tables.sessions,
              Item: { ...sessionKey(ownerId, session.sessionId), ...session, kind: 'SESSION' },
              ConditionExpression: 'attribute_not_exists(sessionKey)',
            },
          },
          this.receiptWrite(receipt, fingerprint, session, time),
        ])
      )
        return ok(session);
    }
    throw new Error('Session transaction did not settle.');
  }

  async allocateStreamEpoch(ownerId: string, id: string): Promise<AllocateStreamResult> {
    try {
      const result = await this.client.send(
        new UpdateCommand({
          TableName: this.tables.sessions,
          Key: sessionKey(ownerId, id),
          ConditionExpression: '#kind = :session AND (#state = :created OR #state = :streaming)',
          UpdateExpression:
            'SET #state = :streaming, streamEpoch = streamEpoch + :one, updatedAt = :now',
          ExpressionAttributeNames: { '#state': 'state', '#kind': 'kind' },
          ExpressionAttributeValues: {
            ':session': 'SESSION',
            ':created': 'CREATED',
            ':streaming': 'STREAMING',
            ':one': 1,
            ':now': this.clock.now().toISOString(),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      const session = publicSession(result.Attributes ?? {});
      return {
        status: 'ALLOCATED',
        streamEpoch: session.streamEpoch,
        languageCode: session.languageCode,
      };
    } catch (error) {
      if (errorName(error) !== 'ConditionalCheckFailedException') throw error;
      return (await this.owned(ownerId, id)) ? conflict : missing;
    }
  }

  async recordIssuance(ownerId: string, id: string, epoch: number) {
    for (let attempt = 0; attempt < LIMIT; attempt++) {
      if (
        await this.write([
          this.writableCheck(ownerId, id, epoch),
          {
            Put: {
              TableName: this.tables.sessions,
              Item: {
                ...epochKey(ownerId, id, epoch),
                kind: 'ISSUED_EPOCH',
                sessionId: id,
                streamEpoch: epoch,
              },
              ConditionExpression: 'attribute_not_exists(sessionKey)',
            },
          },
        ])
      )
        return 'ISSUED' as const;
      const session = await this.owned(ownerId, id);
      if (!session) return 'NOT_FOUND' as const;
      if (session.state !== 'STREAMING' || session.streamEpoch < epoch)
        return 'STATE_CONFLICT' as const;
    }
    throw new Error('Epoch transaction did not settle.');
  }

  async saveSegments({
    ownerId,
    sessionId,
    key,
    segments,
    now,
  }: Parameters<ControlRepository['saveSegments']>[0]) {
    const receipt = receiptKey(ownerId, 'save', sessionId, key);
    const finals = segments.map((segment) => ({
      segment,
      key: { sessionId, segmentKey: `final#${segment.streamEpoch}#${hash(segment.resultId)}` },
      fingerprint: hash([segment.startMs, segment.endMs, segment.text]),
    }));
    const fingerprint = hash(finals.map(({ key, fingerprint }) => [key.segmentKey, fingerprint]));
    const time = nowSeconds(now);
    for (let attempt = 0; attempt < LIMIT; attempt++) {
      const session = await this.owned(ownerId, sessionId);
      if (!session) return missing;
      const prior = await this.get(this.tables.sessions, receipt);
      if (typeof prior?.['expiresAt'] === 'number' && prior['expiresAt'] > time) {
        return prior['fingerprint'] === fingerprint
          ? ok(uploadSegmentsResponseSchema.parse(prior['response']))
          : conflict;
      }
      if (session.state !== 'STREAMING') return conflict;
      const epochs = [...new Set(segments.map(({ streamEpoch }) => streamEpoch))].map((epoch) =>
        epochKey(ownerId, sessionId, epoch),
      );
      const issued = await Promise.all(epochs.map((key) => this.get(this.tables.sessions, key)));
      if (issued.some((item) => item?.['kind'] !== 'ISSUED_EPOCH')) return conflict;

      const existing = await Promise.all(
        finals.map(({ key }) => this.get(this.tables.segments, key)),
      );
      if (existing.some((item, i) => item && item['fingerprint'] !== finals[i]?.fingerprint))
        return conflict;
      const value = uploadSegmentsResponseSchema.parse({
        results: finals.map(({ segment }, i) => ({
          streamEpoch: segment.streamEpoch,
          resultId: segment.resultId,
          status: existing[i] ? 'DUPLICATE' : 'SAVED',
        })),
      });
      const writes: Write[] = finals.map(({ key, segment, fingerprint }, i) =>
        existing[i]
          ? {
              ConditionCheck: {
                TableName: this.tables.segments,
                Key: key,
                ConditionExpression: 'fingerprint = :hash',
                ExpressionAttributeValues: { ':hash': fingerprint },
              },
            }
          : {
              Put: {
                TableName: this.tables.segments,
                Item: {
                  ...key,
                  ...segment,
                  fingerprint,
                  provenance: 'client-uploaded',
                  savedAt: now.toISOString(),
                },
                ConditionExpression: 'attribute_not_exists(segmentKey)',
              },
            },
      );
      if (
        await this.write([
          this.writableCheck(ownerId, sessionId),
          ...epochs.map((Key): Write => ({
            ConditionCheck: {
              TableName: this.tables.sessions,
              Key,
              ConditionExpression: '#kind = :issued',
              ExpressionAttributeNames: { '#kind': 'kind' },
              ExpressionAttributeValues: { ':issued': 'ISSUED_EPOCH' },
            },
          })),
          ...writes,
          this.receiptWrite(receipt, fingerprint, value, time),
        ])
      )
        return ok(value);
    }
    throw new Error('Final upload transaction did not settle.');
  }
}
