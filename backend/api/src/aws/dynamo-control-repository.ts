import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  BatchGetCommandInput,
  BatchWriteCommandInput,
  BatchWriteCommandOutput,
  DynamoDBDocumentClient,
  QueryCommandInput,
  QueryCommandOutput,
  TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { ControlRepository } from '../control-lambda.js';
import type { AllocateStreamResult, Clock } from '../ports.js';
import {
  compareTranscriptPositions,
  formatTranscriptExport,
  savedSegmentSchema,
  sessionSchema,
  uploadSegmentsResponseSchema,
  type GetSessionQuery,
  type ListSessionsQuery,
  type SavedSegment,
  type Session,
} from '@live-transcription/contracts';

type Write = NonNullable<TransactWriteCommandInput['TransactItems']>[number];
type Item = Record<string, unknown>;
type Key = Record<string, string>;
type Tables = { sessions: string; segments: string; historyIndex?: string | undefined };

const LIMIT = 4;
const RECEIPT_SECONDS = 24 * 60 * 60;
const FINAL_PREFIX = 'final#';
const CREATE_RECEIPT_PREFIX = 'receipt#create#';
const SESSION_PREFIX = 'session#';
const conflict = { status: 'STATE_CONFLICT' } as const;
const missing = { status: 'NOT_FOUND' } as const;
const invalid = { status: 'INVALID_INPUT' } as const;
const ok = <T>(value: T) => ({ status: 'OK' as const, value });
const nowSeconds = (now: Date) => Math.floor(now.getTime() / 1000);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function historyPage<T>(
  records: T[],
  query: { limit: number; cursor?: string | undefined },
  cursorFor: (record: T) => string,
) {
  const anchor =
    query.cursor === undefined
      ? -1
      : records.findIndex((record) => cursorFor(record) === query.cursor);
  if (query.cursor !== undefined && anchor === -1) return invalid;
  const items = records.slice(anchor + 1, anchor + 1 + query.limit);
  const last = items.at(-1);
  return ok(
    last !== undefined && anchor + 1 + items.length < records.length
      ? { items, nextCursor: cursorFor(last) }
      : { items },
  );
}

function sessionKey(owner: string, id: string) {
  return { userId: owner, sessionKey: id };
}

/** Key for the actual SESSION item, distinguishable by sort-key prefix from epoch/receipt rows. */
function sessionItemKey(owner: string, id: string) {
  return sessionKey(owner, SESSION_PREFIX + id);
}

function historyIndexKey(owner: string, payload: unknown) {
  if (!Array.isArray(payload) || payload.length !== 2) return undefined;
  const [sessionKey, historySortKey] = payload as unknown[];
  if (
    typeof sessionKey !== 'string' ||
    !sessionKey.startsWith(SESSION_PREFIX) ||
    typeof historySortKey !== 'string' ||
    !historySortKey.endsWith(`#${sessionKey.slice(SESSION_PREFIX.length)}`)
  )
    return undefined;
  return { userId: owner, sessionKey, historySortKey };
}

function historyIndexCursor(owner: string, cursor: string) {
  const prefix = `history1.${hash(owner)}.`;
  if (!cursor.startsWith(prefix)) return undefined;
  try {
    return historyIndexKey(
      owner,
      JSON.parse(Buffer.from(cursor.slice(prefix.length), 'base64url').toString('utf8')),
    );
  } catch {
    return undefined;
  }
}

function epochPrefix(id: string) {
  return `epoch#${hash(id)}#`;
}

function epochKey(owner: string, id: string, epoch: number) {
  return sessionKey(owner, epochPrefix(id) + epoch);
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
    const item = await this.get(this.tables.sessions, sessionItemKey(owner, id));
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
        Key: sessionItemKey(owner, id),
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
        if (prior['deleted'] === true || prior['fingerprint'] !== fingerprint) return conflict;
        const value = sessionSchema.parse(prior['response']);
        return (await this.owned(ownerId, value.sessionId)) ? ok(value) : missing;
      }
      if (
        await this.write([
          {
            Put: {
              TableName: this.tables.sessions,
              Item: {
                ...sessionItemKey(ownerId, session.sessionId),
                ...session,
                kind: 'SESSION',
                historySortKey: `${new Date(session.createdAt).toISOString()}#${session.sessionId}`,
              },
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
          Key: sessionItemKey(ownerId, id),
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

  async completeSession(ownerId: string, id: string, now: Date) {
    try {
      const { Attributes } = await this.client.send(
        new UpdateCommand({
          TableName: this.tables.sessions,
          Key: sessionItemKey(ownerId, id),
          ConditionExpression: '#kind = :session AND #state IN (:created, :streaming)',
          UpdateExpression: 'SET #state = :completed, completedAt = :now, updatedAt = :now',
          ExpressionAttributeNames: { '#kind': 'kind', '#state': 'state' },
          ExpressionAttributeValues: {
            ':session': 'SESSION',
            ':created': 'CREATED',
            ':streaming': 'STREAMING',
            ':completed': 'COMPLETED',
            ':now': now.toISOString(),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return { ...ok(publicSession(Attributes ?? {})), exported: false };
    } catch (error) {
      if (errorName(error) !== 'ConditionalCheckFailedException') throw error;
      const item = await this.get(this.tables.sessions, sessionItemKey(ownerId, id));
      if (item?.['kind'] !== 'SESSION' || item['state'] === 'DELETING') return missing;
      if (item['state'] !== 'COMPLETED') return conflict;
      return { ...ok(publicSession(item)), exported: item['transcriptExported'] === true };
    }
  }

  async listSessions(ownerId: string, query: ListSessionsQuery) {
    if (this.tables.historyIndex)
      return this.listIndexedSessions(ownerId, query, this.tables.historyIndex);
    const sessions: Session[] = [];
    let nextKey: QueryCommandInput['ExclusiveStartKey'];
    do {
      const page: QueryCommandOutput = await this.client.send(
        new QueryCommand({
          TableName: this.tables.sessions,
          KeyConditionExpression: 'userId = :owner AND begins_with(sessionKey, :prefix)',
          FilterExpression: '#state <> :deleting',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':owner': ownerId,
            ':prefix': SESSION_PREFIX,
            ':deleting': 'DELETING',
          },
          ConsistentRead: true,
          ...(nextKey ? { ExclusiveStartKey: nextKey } : {}),
        }),
      );
      for (const item of page.Items ?? []) sessions.push(publicSession(item));
      nextKey = page.LastEvaluatedKey;
    } while (nextKey);
    // UUID sort keys do not order sessions by time. Order the owner's records before paging.
    sessions.sort(
      (a, b) =>
        Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.sessionId.localeCompare(b.sessionId),
    );
    return historyPage(sessions, query, ({ sessionId }) =>
      hash(['history-list', ownerId, sessionId]),
    );
  }

  private async listIndexedSessions(ownerId: string, query: ListSessionsQuery, indexName: string) {
    const startKey =
      query.cursor === undefined ? undefined : historyIndexCursor(ownerId, query.cursor);
    if (query.cursor !== undefined && !startKey) return invalid;

    const table = this.tables.sessions;
    const page = await this.client.send(
      new QueryCommand({
        TableName: table,
        IndexName: indexName,
        KeyConditionExpression: 'userId = :owner',
        ExpressionAttributeValues: { ':owner': ownerId },
        ScanIndexForward: false,
        Limit: query.limit,
        ...(startKey ? { ExclusiveStartKey: startKey } : {}),
      }),
    );
    const keys = (page.Items ?? []).map((item) => {
      const key = historyIndexKey(ownerId, [item['sessionKey'], item['historySortKey']]);
      if (!key || item['userId'] !== ownerId) throw new Error('Invalid History index record.');
      return key;
    });
    const sessions = new Map<string, Session>();
    let unread: BatchGetCommandInput['RequestItems'] = keys.length
      ? {
          [table]: {
            Keys: keys.map(({ userId, sessionKey }) => ({ userId, sessionKey })),
            ConsistentRead: true,
          },
        }
      : undefined;
    for (let attempt = 0; unread?.[table]?.Keys?.length && attempt < LIMIT; attempt++) {
      const result = await this.client.send(new BatchGetCommand({ RequestItems: unread }));
      for (const item of result.Responses?.[table] ?? []) {
        if (
          item['userId'] === ownerId &&
          item['kind'] === 'SESSION' &&
          item['state'] !== 'DELETING' &&
          typeof item['sessionKey'] === 'string'
        ) {
          sessions.set(item['sessionKey'], publicSession(item));
        }
      }
      unread = result.UnprocessedKeys;
      if (unread?.[table]?.Keys?.length && attempt + 1 < LIMIT) await setTimeout(20 * 2 ** attempt);
    }
    if (unread?.[table]?.Keys?.length) throw new Error('History session reads did not settle.');

    const items = keys.flatMap(({ sessionKey }) => sessions.get(sessionKey) ?? []);
    const last = page.LastEvaluatedKey;
    return ok(
      last
        ? {
            items,
            nextCursor: `history1.${hash(ownerId)}.${Buffer.from(JSON.stringify([last['sessionKey'], last['historySortKey']])).toString('base64url')}`,
          }
        : { items },
    );
  }

  async getSession(ownerId: string, id: string, query: GetSessionQuery) {
    if (!(await this.owned(ownerId, id))) return missing;
    const finals = await this.readFinals(id);
    // A delete can hide the session while its segment pages are being read.
    const session = await this.owned(ownerId, id);
    if (!session) return missing;
    const page = historyPage(finals, query, ({ streamEpoch, resultId }) =>
      hash(['history-detail', ownerId, id, streamEpoch, resultId]),
    );
    return page.status === 'OK' ? ok({ ...session, segments: page.value }) : page;
  }

  async readCompletedTranscript(ownerId: string, id: string) {
    const session = await this.owned(ownerId, id);
    if (!session) return missing;
    if (session.state !== 'COMPLETED') return conflict;
    const finals = await this.readFinals(id);
    // A delete can hide the session while its final segments are being read.
    if (!(await this.canExportTranscript(ownerId, id))) return missing;
    return ok(formatTranscriptExport(finals));
  }

  private async readFinals(id: string): Promise<SavedSegment[]> {
    const finals: SavedSegment[] = [];
    let nextKey: QueryCommandInput['ExclusiveStartKey'];
    do {
      const page: QueryCommandOutput = await this.client.send(
        new QueryCommand({
          TableName: this.tables.segments,
          KeyConditionExpression: 'sessionId = :id AND begins_with(segmentKey, :prefix)',
          ExpressionAttributeValues: { ':id': id, ':prefix': FINAL_PREFIX },
          ProjectionExpression:
            'streamEpoch, resultId, startMs, endMs, #text, provenance, #source, speakerTurns, streamOffsetMs',
          ExpressionAttributeNames: { '#text': 'text', '#source': 'source' },
          ConsistentRead: true,
          ...(nextKey ? { ExclusiveStartKey: nextKey } : {}),
        }),
      );
      for (const item of page.Items ?? []) finals.push(savedSegmentSchema.parse(item));
      nextKey = page.LastEvaluatedKey;
    } while (nextKey);

    finals.sort(
      (a, b) =>
        compareTranscriptPositions(a, b) ||
        Buffer.compare(Buffer.from(a.resultId), Buffer.from(b.resultId)),
    );
    return finals;
  }

  async markTranscriptExported(ownerId: string, id: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tables.sessions,
        Key: sessionItemKey(ownerId, id),
        ConditionExpression: '#kind = :session AND #state = :completed',
        UpdateExpression: 'SET transcriptExported = :exported',
        ExpressionAttributeNames: { '#state': 'state', '#kind': 'kind' },
        ExpressionAttributeValues: {
          ':session': 'SESSION',
          ':completed': 'COMPLETED',
          ':exported': true,
        },
      }),
    );
  }

  async canExportTranscript(ownerId: string, id: string): Promise<boolean> {
    return (await this.owned(ownerId, id))?.state === 'COMPLETED';
  }

  async renameSession(ownerId: string, id: string, title: string, now: Date) {
    try {
      const { Attributes } = await this.client.send(
        new UpdateCommand({
          TableName: this.tables.sessions,
          Key: sessionItemKey(ownerId, id),
          ConditionExpression: '#kind = :session AND #state <> :deleting AND #title <> :title',
          UpdateExpression: 'SET #title = :title, updatedAt = :now',
          ExpressionAttributeNames: { '#kind': 'kind', '#state': 'state', '#title': 'title' },
          ExpressionAttributeValues: {
            ':session': 'SESSION',
            ':deleting': 'DELETING',
            ':title': title,
            ':now': now.toISOString(),
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return ok(publicSession(Attributes ?? {}));
    } catch (error) {
      if (errorName(error) !== 'ConditionalCheckFailedException') throw error;
      const existing = await this.owned(ownerId, id);
      return !existing ? missing : existing.title === title ? ok(existing) : conflict;
    }
  }

  async markSessionDeleting(ownerId: string, id: string): Promise<boolean> {
    const key = sessionItemKey(ownerId, id);
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tables.sessions,
          Key: key,
          ConditionExpression: '#kind = :session AND #state <> :deleting',
          UpdateExpression: 'SET #state = :deleting REMOVE historySortKey',
          ExpressionAttributeNames: { '#kind': 'kind', '#state': 'state' },
          ExpressionAttributeValues: { ':session': 'SESSION', ':deleting': 'DELETING' },
        }),
      );
      return true;
    } catch (error) {
      if (errorName(error) !== 'ConditionalCheckFailedException') throw error;
      const item = await this.get(this.tables.sessions, key);
      return item?.['kind'] === 'SESSION' && item['state'] === 'DELETING';
    }
  }

  async deleteSessionRecords(ownerId: string, id: string): Promise<boolean> {
    const key = sessionItemKey(ownerId, id);
    const item = await this.get(this.tables.sessions, key);
    if (item?.['kind'] !== 'SESSION' || item['state'] !== 'DELETING') return false;

    await this.deletePrefixedItems(
      this.tables.segments,
      'sessionId',
      id,
      'segmentKey',
      FINAL_PREFIX,
    );
    await this.deletePrefixedItems(
      this.tables.sessions,
      'userId',
      ownerId,
      'sessionKey',
      epochPrefix(id),
    );
    await this.scrubCreateReceipts(ownerId, id);
    try {
      await this.client.send(
        new DeleteCommand({
          TableName: this.tables.sessions,
          Key: key,
          ConditionExpression: '#kind = :session AND #state = :deleting',
          ExpressionAttributeNames: { '#kind': 'kind', '#state': 'state' },
          ExpressionAttributeValues: { ':session': 'SESSION', ':deleting': 'DELETING' },
        }),
      );
      return true;
    } catch (error) {
      if (errorName(error) !== 'ConditionalCheckFailedException') throw error;
      return false;
    }
  }

  private async deletePrefixedItems(
    table: string,
    partitionKey: 'sessionId' | 'userId',
    id: string,
    sortKey: 'segmentKey' | 'sessionKey',
    prefix: string,
  ): Promise<void> {
    // Once DELETING is set, no new finals or epochs can be added. Clear the first page repeatedly.
    while (true) {
      const { Items } = await this.client.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: '#pk = :id AND begins_with(#sk, :prefix)',
          ProjectionExpression: '#sk',
          ExpressionAttributeNames: { '#pk': partitionKey, '#sk': sortKey },
          ExpressionAttributeValues: { ':id': id, ':prefix': prefix },
          ConsistentRead: true,
          Limit: 25,
        }),
      );
      if (!Items?.length) return;
      let requests: NonNullable<BatchWriteCommandInput['RequestItems']>[string] = Items.map(
        (item) => {
          const sortValue = item[sortKey];
          if (typeof sortValue !== 'string') throw new Error('Invalid cleanup record key.');
          return { DeleteRequest: { Key: { [partitionKey]: id, [sortKey]: sortValue } } };
        },
      );
      for (let attempt = 0; ; attempt += 1) {
        const result: BatchWriteCommandOutput = await this.client.send(
          new BatchWriteCommand({ RequestItems: { [table]: requests } }),
        );
        requests = result.UnprocessedItems?.[table] ?? [];
        if (requests.length === 0) break;
        if (attempt + 1 >= LIMIT) throw new Error('DynamoDB did not delete all cleanup records.');
        await setTimeout(20 * 2 ** attempt);
      }
    }
  }

  private async scrubCreateReceipts(ownerId: string, id: string): Promise<void> {
    let nextKey: QueryCommandInput['ExclusiveStartKey'];
    do {
      const page: QueryCommandOutput = await this.client.send(
        new QueryCommand({
          TableName: this.tables.sessions,
          KeyConditionExpression: 'userId = :owner AND begins_with(sessionKey, :prefix)',
          FilterExpression: '#response.sessionId = :id',
          ProjectionExpression: 'sessionKey',
          ExpressionAttributeNames: { '#response': 'response' },
          ExpressionAttributeValues: {
            ':owner': ownerId,
            ':prefix': CREATE_RECEIPT_PREFIX,
            ':id': id,
          },
          ConsistentRead: true,
          ...(nextKey ? { ExclusiveStartKey: nextKey } : {}),
        }),
      );
      for (const row of page.Items ?? []) {
        const receipt = row['sessionKey'];
        if (typeof receipt !== 'string') throw new Error('Invalid create receipt key.');
        try {
          await this.client.send(
            new UpdateCommand({
              TableName: this.tables.sessions,
              Key: { userId: ownerId, sessionKey: receipt },
              ConditionExpression: '#response.sessionId = :id',
              UpdateExpression: 'SET #deleted = :deleted REMOVE #response, #fingerprint',
              ExpressionAttributeNames: {
                '#deleted': 'deleted',
                '#response': 'response',
                '#fingerprint': 'fingerprint',
              },
              ExpressionAttributeValues: { ':deleted': true, ':id': id },
            }),
          );
        } catch (error) {
          // The receipt can expire or be replaced while cleanup runs.
          if (errorName(error) !== 'ConditionalCheckFailedException') throw error;
        }
      }
      nextKey = page.LastEvaluatedKey;
    } while (nextKey);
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
      key: {
        sessionId,
        segmentKey: `${FINAL_PREFIX}${segment.streamEpoch}#${hash(segment.resultId)}`,
      },
      fingerprint: hash([
        segment.startMs,
        segment.endMs,
        segment.text,
        // Keep fingerprints for legacy items and receipts compatible.
        ...(segment.source || segment.speakerTurns ? [segment.source, segment.speakerTurns] : []),
        ...(segment.streamOffsetMs === undefined
          ? []
          : [{ streamOffsetMs: segment.streamOffsetMs }]),
      ]),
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
