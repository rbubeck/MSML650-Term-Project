import {
  BatchGetCommand,
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamApi } from '../../../frontend/src/services/teamApi.js';
import { LiveSession } from '../../../frontend/src/services/liveSession.js';

afterEach(() => {
  vi.unstubAllGlobals();
});
import { DynamoControlRepository } from './aws/dynamo-control-repository.js';
import type { TranscriptStore } from './aws/s3-transcript-store.js';
import { createControlLambda } from './control-lambda.js';
import type { ApiGatewayEvent } from './http/events.js';

const now = new Date('2026-12-02T12:00:00Z');
const id = 'test-session';
const signRoute = 'POST /v1/sessions/{sessionId}/stream-url';
const saveRoute = 'POST /v1/sessions/{sessionId}/segments';
const createRoute = 'POST /v1/sessions';
const completeRoute = 'POST /v1/sessions/{sessionId}/complete';
const deleteRoute = 'DELETE /v1/sessions/{sessionId}';
const final = {
  streamEpoch: 1,
  resultId: 'result',
  startMs: 0,
  endMs: 10,
  text: 'Synthetic final',
};

it('pages the owner’s History index in order and hides stale deletion entries', async () => {
  const session = (sessionId: string, createdAt: string, state = 'CREATED') => ({
    userId: 'owner',
    sessionKey: `session#${sessionId}`,
    sessionId,
    title: sessionId,
    historySortKey: `${createdAt}#${sessionId}`,
    kind: 'SESSION',
    state,
    streamEpoch: 0,
    languageCode: 'en-US',
    createdAt,
    updatedAt: createdAt,
  });
  const newest = session('newest', '2026-12-03T12:00:00.000Z');
  const deleting = session('deleting', '2026-12-02T12:00:00.000Z', 'DELETING');
  const older = session('older', '2026-12-01T12:00:00.000Z');
  const last = {
    userId: deleting.userId,
    sessionKey: deleting.sessionKey,
    historySortKey: deleting.historySortKey,
  };
  const send = vi
    .fn()
    .mockResolvedValueOnce({ Items: [newest, deleting], LastEvaluatedKey: last })
    .mockResolvedValueOnce({ Responses: { sessions: [deleting, newest] } })
    .mockResolvedValueOnce({ Items: [older] })
    .mockResolvedValueOnce({ Responses: { sessions: [older] } });
  const repository = new DynamoControlRepository(
    { send } as unknown as Pick<DynamoDBDocumentClient, 'send'>,
    { sessions: 'sessions', segments: 'segments', historyIndex: 'sessions-by-created-at' },
    { now: () => now },
  );
  const first = await repository.listSessions('owner', { limit: 2 });
  if (first.status !== 'OK' || !first.value.nextCursor) throw new Error('Expected another page.');
  expect(first.value.items.map(({ sessionId }) => sessionId)).toEqual(['newest']);
  expect(send.mock.calls[0]?.[0]).toBeInstanceOf(QueryCommand);
  expect(send.mock.calls[0]?.[0].input).toMatchObject({
    IndexName: 'sessions-by-created-at',
    ScanIndexForward: false,
    Limit: 2,
  });
  expect(send.mock.calls[1]?.[0]).toBeInstanceOf(BatchGetCommand);
  expect(send.mock.calls[1]?.[0].input.RequestItems.sessions.ConsistentRead).toBe(true);
  await expect(
    repository.listSessions('other', { limit: 2, cursor: first.value.nextCursor }),
  ).resolves.toEqual({ status: 'INVALID_INPUT' });
  const next = await repository.listSessions('owner', { limit: 2, cursor: first.value.nextCursor });
  expect(next).toMatchObject({ status: 'OK', value: { items: [{ sessionId: 'older' }] } });
  expect(send.mock.calls[2]?.[0].input.ExclusiveStartKey).toEqual(last);
});

function fixture(summaryEnabled = true) {
  const items = new Map<string, Record<string, unknown>>();
  const key = (table: string, item: Record<string, unknown>) =>
    JSON.stringify(
      table === 'sessions'
        ? [table, item['userId'], item['sessionKey']]
        : [table, item['sessionId'], item['segmentKey']],
    );
  const send = vi.fn(
    async (
      command:
        | GetCommand
        | QueryCommand
        | TransactWriteCommand
        | UpdateCommand
        | DeleteCommand
        | BatchWriteCommand,
    ) => {
      if (command instanceof DeleteCommand) {
        const { TableName, Key } = command.input;
        const recordKey = key(TableName ?? '', Key ?? {});
        const item = items.get(recordKey);
        if (item?.['kind'] !== 'SESSION' || item['state'] !== 'DELETING') {
          throw Object.assign(new Error('conditional failure'), {
            name: 'ConditionalCheckFailedException',
          });
        }
        items.delete(recordKey);
        return {};
      }

      if (command instanceof BatchWriteCommand) {
        for (const [table, requests] of Object.entries(command.input.RequestItems ?? {})) {
          for (const request of requests) {
            if (request.DeleteRequest?.Key) {
              items.delete(key(table, request.DeleteRequest.Key));
            }
          }
        }
        return { UnprocessedItems: {} };
      }
      if (command instanceof GetCommand) {
        const { TableName, Key } = command.input;
        return { Item: items.get(key(TableName ?? '', Key ?? {})) };
      }
      if (command instanceof QueryCommand) {
        const { TableName, ExpressionAttributeValues, ExclusiveStartKey } = command.input;
        if (command.input.ProjectionExpression === '#sk') {
          const partition = TableName === 'sessions' ? 'userId' : 'sessionId';
          const sort = TableName === 'sessions' ? 'sessionKey' : 'segmentKey';
          return {
            Items: [...items.values()]
              .filter(
                (row) =>
                  row[partition] === ExpressionAttributeValues?.[':id'] &&
                  typeof row[sort] === 'string' &&
                  String(row[sort]).startsWith(String(ExpressionAttributeValues?.[':prefix'])),
              )
              .slice(0, 25)
              .map((row) => ({ [sort]: row[sort] })),
          };
        }

        if (TableName === 'sessions' && command.input.ProjectionExpression === 'sessionKey') {
          return {
            Items: [...items.values()]
              .filter(
                (row) =>
                  row['userId'] === ExpressionAttributeValues?.[':owner'] &&
                  String(row['sessionKey']).startsWith(
                    String(ExpressionAttributeValues?.[':prefix']),
                  ) &&
                  (row['response'] as { sessionId?: string } | undefined)?.sessionId ===
                    ExpressionAttributeValues?.[':id'],
              )
              .map((row) => ({ sessionKey: row['sessionKey'] })),
          };
        }

        if (TableName === 'sessions') {
          return {
            Items: [...items.values()].filter(
              (row) =>
                row['userId'] === ExpressionAttributeValues?.[':owner'] &&
                typeof row['sessionKey'] === 'string' &&
                row['sessionKey'].startsWith(String(ExpressionAttributeValues?.[':prefix'])) &&
                row['state'] !== 'DELETING',
            ),
          };
        }
        const finals = [...items.values()].filter(
          (item) =>
            item['sessionId'] === ExpressionAttributeValues?.[':id'] &&
            typeof item['segmentKey'] === 'string' &&
            item['segmentKey'].startsWith(String(ExpressionAttributeValues?.[':prefix'])),
        );
        const index = ExclusiveStartKey
          ? finals.findIndex((item) => item['segmentKey'] === ExclusiveStartKey['segmentKey']) + 1
          : 0;
        const row = finals[index];
        if (!row) return { Items: [] };
        const {
          streamEpoch,
          resultId,
          startMs,
          endMs,
          text,
          provenance,
          sessionId,
          segmentKey,
          source,
          speakerTurns,
          streamOffsetMs,
        } = row;
        return {
          Items: [
            {
              streamEpoch,
              resultId,
              startMs,
              endMs,
              text,
              provenance,
              ...(source ? { source } : {}),
              ...(speakerTurns ? { speakerTurns } : {}),
              ...(streamOffsetMs === undefined ? {} : { streamOffsetMs }),
            },
          ],
          ...(index + 1 < finals.length ? { LastEvaluatedKey: { sessionId, segmentKey } } : {}),
        };
      }
      if (command instanceof UpdateCommand) {
        const { TableName, Key, ExpressionAttributeValues } = command.input;
        const item = items.get(key(TableName ?? '', Key ?? {}));
        const conditionalFailure = () =>
          Object.assign(new Error('conditional failure'), {
            name: 'ConditionalCheckFailedException',
          });

        if (typeof ExpressionAttributeValues?.[':title'] === 'string') {
          if (
            !item ||
            item['kind'] !== 'SESSION' ||
            item['state'] === 'DELETING' ||
            item['title'] === ExpressionAttributeValues[':title']
          )
            throw conditionalFailure();
          item['title'] = ExpressionAttributeValues[':title'];
          item['updatedAt'] = ExpressionAttributeValues[':now'];
          return { Attributes: { ...item } };
        }

        if (ExpressionAttributeValues?.[':deleting'] === 'DELETING') {
          if (!item || item['kind'] !== 'SESSION' || item['state'] === 'DELETING') {
            throw conditionalFailure();
          }
          item['state'] = 'DELETING';
          return {};
        }

        if (ExpressionAttributeValues?.[':deleted'] === true) {
          if (
            !item ||
            (item['response'] as { sessionId?: string } | undefined)?.sessionId !==
              ExpressionAttributeValues[':id']
          ) {
            throw conditionalFailure();
          }
          item['deleted'] = true;
          delete item['response'];
          delete item['fingerprint'];
          return {};
        }

        const exporting = ExpressionAttributeValues?.[':exported'] === true;
        if (
          !item ||
          (exporting
            ? item['state'] !== 'COMPLETED'
            : item['state'] !== 'CREATED' && item['state'] !== 'STREAMING')
        ) {
          throw Object.assign(new Error('conditional failure'), {
            name: 'ConditionalCheckFailedException',
          });
        }
        if (exporting) {
          item['transcriptExported'] = true;
          return {};
        }
        if (ExpressionAttributeValues?.[':completed']) {
          item['state'] = 'COMPLETED';
          item['completedAt'] = ExpressionAttributeValues[':now'];
        } else {
          item['state'] = 'STREAMING';
          item['streamEpoch'] = Number(item['streamEpoch']) + 1;
        }
        item['updatedAt'] = ExpressionAttributeValues?.[':now'];
        return { Attributes: { ...item } };
      }
      for (const entry of command.input.TransactItems ?? []) {
        const put = entry.Put;
        if (put) items.set(key(put.TableName ?? '', put.Item ?? {}), put.Item ?? {});
      }
      return {};
    },
  );
  let currentTime = now;
  const clock = { now: () => currentTime };
  const repository = new DynamoControlRepository(
    { send } as unknown as Pick<DynamoDBDocumentClient, 'send'>,
    { sessions: 'sessions', segments: 'segments' },
    clock,
  );
  const sign = vi.fn(
    async () =>
      'wss://transcribestreaming.us-east-2.amazonaws.com:8443/stream-transcription-websocket?synthetic=1',
  );
  const writeTranscript = vi.fn<TranscriptStore['write']>(async (_id, _text, canWrite) =>
    canWrite(),
  );
  const summarize = vi.fn<(text: string) => Promise<string>>(
    async () => 'Overview: The team discussed next steps.',
  );
  const removeTranscript = vi.fn<TranscriptStore['remove']>(async () => {});
  const savedSummaries = new Map<string, string>();
  const readSummary = vi.fn(async (sessionId: string) => savedSummaries.get(sessionId) ?? null);
  const writeSummary = vi.fn<TranscriptStore['write']>(async (sessionId, text, canWrite) => {
    if (!(await canWrite())) return false;
    if (!savedSummaries.has(sessionId)) savedSummaries.set(sessionId, text);
    return true;
  });
  const removeSummary = vi.fn(async (sessionId: string) => {
    savedSummaries.delete(sessionId);
  });

  const handler = createControlLambda({
    config: { region: 'us-east-2', expirySeconds: 60, allowedLanguageCodes: new Set(['en-US']) },
    repository,
    clock,
    signer: { sign },
    newId: () => id,
    transcripts: { write: writeTranscript, remove: removeTranscript },
    summaries: { read: readSummary, write: writeSummary, remove: removeSummary },
    ...(summaryEnabled ? { summarize } : {}),
  });
  function call(
    routeKey: string,
    body?: unknown,
    requestKey: string | null = 'key',
    owner = 'owner',
    tokenUse = 'access',
  ) {
    const event: ApiGatewayEvent = {
      routeKey,
      ...(requestKey === null ? {} : { headers: { 'idempotency-key': requestKey } }),
      pathParameters: { sessionId: id },
      requestContext: { authorizer: { jwt: { claims: { sub: owner, token_use: tokenUse } } } },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    return handler(event);
  }
  const create = () => call(createRoute, { languageCode: 'en-US' });
  const upload = (segments = [final], requestKey = 'key', owner = 'owner') =>
    call(saveRoute, { segments }, requestKey, owner);
  const transactions = () =>
    send.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd instanceof TransactWriteCommand);
  const setTime = (time: Date) => {
    currentTime = time;
  };
  const history = (routeKey: string, owner: string, query: Record<string, string> = {}) =>
    handler({
      routeKey,
      pathParameters: { sessionId: id },
      queryStringParameters: query,
      requestContext: { authorizer: { jwt: { claims: { sub: owner, token_use: 'access' } } } },
    });
  function connectFrontend() {
    const baseUrl = 'https://api.integration.example';

    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const parts = url.pathname.split('/').filter(Boolean);
      const sessionId = parts[2];

      const routePath = sessionId
        ? '/v1/sessions/{sessionId}' + (parts[3] ? '/' + parts[3] : '')
        : '/v1/sessions';

      const owner =
        request.headers.get('authorization') === 'Bearer owner-token' ? 'owner' : 'other';

      const body = await request.text();

      const result = await handler({
        routeKey: request.method + ' ' + routePath,
        headers: Object.fromEntries(request.headers.entries()),
        ...(sessionId ? { pathParameters: { sessionId: decodeURIComponent(sessionId) } } : {}),
        queryStringParameters: Object.fromEntries(url.searchParams),
        requestContext: {
          authorizer: {
            jwt: { claims: { sub: owner, token_use: 'access' } },
          },
        },
        ...(body ? { body } : {}),
      });

      return new Response(result.statusCode === 204 ? null : result.body, {
        status: result.statusCode,
        headers: result.headers,
      });
    });

    return {
      ownerApi: new TeamApi(baseUrl, async () => 'owner-token'),
      otherApi: new TeamApi(baseUrl, async () => 'other-token'),
    };
  }

  return {
    call,
    create,
    upload,
    send,
    sign,
    transactions,
    setTime,
    writeTranscript,
    history,
    connectFrontend,
    removeTranscript,
    savedSummaries,
    readSummary,
    writeSummary,
    removeSummary,
    summarize,
    items,
  };
}

describe('durable shared Lambda', () => {
  it('summarizes only saved finals from an owned completed session', async () => {
    const f = fixture();
    const route = 'POST /v1/sessions/{sessionId}/summary';
    const { ownerApi, otherApi } = f.connectFrontend();
    await f.create();
    expect((await f.call(route, undefined, null)).statusCode).toBe(409);
    await f.call(signRoute);
    await f.upload();
    await f.call(completeRoute, {}, null);
    expect((await f.call(route, undefined, null, 'other')).statusCode).toBe(404);
    expect((await f.call(route, { text: 'Untrusted override' }, null)).statusCode).toBe(400);
    await expect(otherApi.getSummary(id)).resolves.toBeNull();
    expect(f.readSummary).not.toHaveBeenCalled();
    await expect(ownerApi.getSummary(id)).resolves.toBeNull();
    expect(f.summarize).not.toHaveBeenCalled();

    const response = await f.call(route, undefined, null);
    expect(response.statusCode).toBe(200);
    expect(response.headers?.['Cache-Control']).toBe('no-store');
    expect(JSON.parse(response.body)).toEqual({
      sessionId: id,
      summary: 'Overview: The team discussed next steps.',
    });
    const text = 'Overview: The team discussed next steps.';
    expect(f.savedSummaries.get(id)).toBe(text);
    await expect(ownerApi.getSummary(id)).resolves.toBe(text);
    await expect(ownerApi.generateSummary(id)).resolves.toBe(text);
    await expect(otherApi.getSummary(id)).resolves.toBeNull();
    expect(f.summarize).toHaveBeenCalledExactlyOnceWith(final.text);
    expect(f.writeSummary).toHaveBeenCalledTimes(1);
    expect((await f.call(deleteRoute, undefined, null)).statusCode).toBe(204);
    expect(f.removeSummary).toHaveBeenCalledExactlyOnceWith(id);
    expect(f.savedSummaries.has(id)).toBe(false);
    await expect(ownerApi.getSummary(id)).resolves.toBeNull();
  });

  it('excludes empty transcripts and returns a safe error for model failure', async () => {
    const route = 'POST /v1/sessions/{sessionId}/summary';
    const empty = fixture();
    await empty.create();
    await empty.call(completeRoute, {}, null);
    expect((await empty.call(route, undefined, null)).statusCode).toBe(409);
    expect(empty.summarize).not.toHaveBeenCalled();

    const f = fixture();
    await f.create();
    await f.call(signRoute);
    await f.upload();
    await f.call(completeRoute, {}, null);
    f.summarize.mockRejectedValueOnce(new Error('Provider error with sensitive content'));
    const failure = await f.call(route, undefined, null);
    expect(failure.statusCode).toBe(503);
    expect(failure.body).not.toContain('sensitive content');
  });

  it('enforces the summary input bound and discards results when a session is deleted', async () => {
    const route = 'POST /v1/sessions/{sessionId}/summary';
    const disabled = fixture(false);
    expect((await disabled.call(route, undefined, null)).statusCode).toBe(503);

    const large = fixture();
    await large.create();
    await large.call(signRoute);
    for (let batch = 0; batch < 2; batch++) {
      const finals = Array.from({ length: 25 }, (_, i) => ({
        ...final,
        resultId: `large-${batch}-${i}`,
        text: 'x'.repeat(2000),
      }));
      expect((await large.upload(finals, `large-${batch}`)).statusCode).toBe(200);
    }
    await large.call(completeRoute, {}, null);
    expect((await large.call(route, undefined, null)).statusCode).toBe(400);
    expect(large.summarize).not.toHaveBeenCalled();

    const f = fixture();
    await f.create();
    await f.call(signRoute);
    await f.upload();
    await f.call(completeRoute, {}, null);
    f.summarize.mockImplementationOnce(async () => {
      await f.call(deleteRoute, undefined, null);
      return 'Summary from the deleted transcript.';
    });
    const result = await f.call(route, undefined, null);
    expect(result.statusCode).toBe(404);
    expect(f.writeSummary).not.toHaveBeenCalled();
    expect(result.body).not.toContain('Summary from the deleted transcript.');
  });

  it('renames an owned session and rejects foreign, invalid and deleted sessions', async () => {
    const f = fixture();
    await f.create();
    const route = 'PATCH /v1/sessions/{sessionId}';
    const { ownerApi, otherApi } = f.connectFrontend();
    await expect(otherApi.renameSession(id, { title: 'Foreign' })).rejects.toThrow('404');
    expect((await f.call(route, { title: ' ' }, null)).statusCode).toBe(400);
    expect((await f.call(route, { title: 'x', userId: 'owner' }, null)).statusCode).toBe(400);
    expect((await f.call(route, { title: 'x' }, null, 'owner', 'id')).statusCode).toBe(401);
    await expect(
      ownerApi.renameSession(id, { title: '  Project meeting  ' }),
    ).resolves.toMatchObject({ title: 'Project meeting', sessionId: id });
    expect((await ownerApi.listSessions()).items[0]?.title).toBe('Project meeting');
    expect((await ownerApi.getSession(id)).title).toBe('Project meeting');
    await expect(ownerApi.renameSession(id, { title: 'Project meeting' })).resolves.toMatchObject({
      title: 'Project meeting',
    });
    expect((await f.call(deleteRoute, undefined, null)).statusCode).toBe(204);
    await expect(ownerApi.renameSession(id, { title: 'Cannot restore' })).rejects.toThrow('404');
  });

  it('signs mono diarization and retains source and speaker attribution in history and export', async () => {
    const f = fixture();
    await f.create();
    expect((await f.call(signRoute, { channels: 2, speakerDiarization: true })).statusCode).toBe(
      400,
    );
    expect((await f.call(signRoute)).statusCode).toBe(200);
    expect(f.sign).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ speakerDiarization: true }),
    );
    const second = await f.call(signRoute, { speakerDiarization: true });
    expect(f.sign).toHaveBeenLastCalledWith(expect.objectContaining({ speakerDiarization: true }));
    expect(JSON.parse(second.body)).toMatchObject({ streamEpoch: 2, channels: 1 });

    const mic = {
      ...final,
      source: 'microphone',
      streamOffsetMs: 0,
      text: 'Hello. Yes.',
      speakerTurns: [
        { offset: 0, startMs: final.startMs, speaker: 0 },
        { offset: 7, startMs: final.endMs, speaker: 1 },
      ],
    };
    const system = {
      ...final,
      streamEpoch: 2,
      streamOffsetMs: 5,
      source: 'system',
      text: 'Playback. Agreed.',
      speakerTurns: [
        { offset: 0, startMs: final.startMs, speaker: 0 },
        { offset: 10, startMs: final.endMs, speaker: 1 },
      ],
    };
    const malformed = { ...mic, speakerTurns: [{ offset: 1, startMs: final.startMs, speaker: 0 }] };
    expect((await f.upload([malformed])).statusCode).toBe(400);
    expect((await f.upload([mic, system])).statusCode).toBe(200);

    const duplicate = await f.upload([mic], 'duplicate-key');
    expect(JSON.parse(duplicate.body)).toMatchObject({ results: [{ status: 'DUPLICATE' }] });
    const changedSpeaker = {
      ...mic,
      speakerTurns: [{ offset: 0, startMs: final.startMs, speaker: 2 }],
    };
    const conflict = await f.upload([changedSpeaker], 'changed-key');
    expect(conflict.statusCode).toBe(409);
    const changedOffset = { ...system, streamOffsetMs: 6 };
    expect((await f.upload([changedOffset], 'offset-conflict')).statusCode).toBe(409);

    const detail = await f.history('GET /v1/sessions/{sessionId}', 'owner');
    expect(JSON.parse(detail.body).segments.items).toMatchObject([mic, system]);

    expect((await f.call(completeRoute, {}, null)).statusCode).toBe(200);
    expect(f.writeTranscript).toHaveBeenCalledWith(
      id,
      [
        '[0.000s] Microphone: Hello. Yes.',
        '[0.005s] Speaker 1: Playback.',
        '[0.015s] Speaker 2: Agreed.',
      ].join('\n'),
      expect.any(Function),
    );
  });

  it('pages saved history in transcript order and limits it to the owner', async () => {
    const f = fixture();
    await f.create();
    await f.call(signRoute);
    await f.call(signRoute);
    await f.upload([
      { ...final, streamEpoch: 2, text: 'Second' },
      { ...final, text: 'First' },
    ]);
    const list = 'GET /v1/sessions';
    const detail = 'GET /v1/sessions/{sessionId}';
    expect(JSON.parse((await f.history(list, 'owner')).body).items).toHaveLength(1);
    expect(JSON.parse((await f.history(list, 'other')).body).items).toEqual([]);
    expect((await f.history(detail, 'other')).statusCode).toBe(404);
    const first = await f.history(detail, 'owner', { limit: '1' });
    expect(first.statusCode).toBe(200);
    const { segments } = JSON.parse(first.body);
    expect(segments.items).toMatchObject([{ text: 'First', provenance: 'client-uploaded' }]);
    const next = await f.history(detail, 'owner', { limit: '1', cursor: segments.nextCursor });
    expect(JSON.parse(next.body).segments.items).toMatchObject([{ text: 'Second' }]);
    expect((await f.history(list, 'owner', { cursor: segments.nextCursor })).statusCode).toBe(400);

    const ownerRows = [...f.items.values()].filter((row) => row['userId'] === 'owner');
    expect(ownerRows.some((row) => row['kind'] === 'ISSUED_EPOCH')).toBe(true);
    expect(ownerRows.some((row) => row['kind'] === 'RECEIPT')).toBe(true);
    expect(
      ownerRows.filter(
        (row) => row['kind'] === 'SESSION' && String(row['sessionKey']).startsWith('session#'),
      ),
    ).toHaveLength(1);
  });

  it('completes an owned session once and closes it to new streaming and saves', async () => {
    const f = fixture();
    await f.create();
    expect((await f.call(signRoute)).statusCode).toBe(200);
    expect((await f.call(completeRoute, { userId: 'forged' }, null)).statusCode).toBe(400);
    expect((await f.call(completeRoute, {}, null, 'other')).statusCode).toBe(404);

    const first = await f.call(completeRoute, {}, null);
    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body)).toMatchObject({
      state: 'COMPLETED',
      completedAt: now.toISOString(),
    });
    f.setTime(new Date(now.getTime() + 1000));
    const retry = await f.call(completeRoute, undefined, null);
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toBe(first.body);
    expect(f.writeTranscript).toHaveBeenCalledExactlyOnceWith(id, '', expect.any(Function));
    expect((await f.call(signRoute)).statusCode).toBe(409);
    expect((await f.upload()).statusCode).toBe(409);
  });

  it('exports saved finals from every page in spoken order and retries an S3 failure', async () => {
    const f = fixture();
    await f.create();
    await f.call(signRoute);
    await f.call(signRoute);
    const finals = [
      { ...final, streamEpoch: 2, text: 'third' },
      { ...final, resultId: 'b', startMs: 5, text: 'second' },
      { ...final, resultId: 'a', startMs: 5, text: 'first' },
    ];
    expect((await f.upload(finals)).statusCode).toBe(200);
    f.writeTranscript.mockRejectedValueOnce(new Error('synthetic S3 failure'));

    const failed = await f.call(completeRoute, {}, null);
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain('synthetic S3 failure');
    f.setTime(new Date(now.getTime() + 1000));
    const completed = await f.call(completeRoute, {}, null);
    expect(completed.statusCode).toBe(200);
    expect(JSON.parse(completed.body).completedAt).toBe(now.toISOString());
    expect(f.writeTranscript.mock.calls.map(([sessionId, text]) => [sessionId, text])).toEqual([
      [id, 'first\nsecond\nthird'],
      [id, 'first\nsecond\nthird'],
    ]);
  });

  it('creates, signs, and saves under the same session, and rejects another owner', async () => {
    const f = fixture();
    expect((await f.create()).statusCode).toBe(201);
    expect((await f.create()).statusCode).toBe(201);
    expect(f.transactions()).toHaveLength(1);
    expect(
      (await f.call(createRoute, { languageCode: 'en-US', title: 'Different' })).statusCode,
    ).toBe(409);
    expect((await f.call(signRoute, undefined, 'key', 'other')).statusCode).toBe(404);
    const signed = await f.call(signRoute);
    expect(signed.statusCode).toBe(200);
    expect(signed.headers['Cache-Control']).toBe('no-store');
    expect((await f.upload([final], 'key', 'other')).statusCode).toBe(404);
    const saved = await f.upload();
    expect(saved.statusCode).toBe(200);
    expect(saved.body).toContain('SAVED');
    expect((await f.upload()).body).toBe(saved.body);
    expect(f.transactions()).toHaveLength(3);
    const writes = f.transactions()[2]?.input.TransactItems ?? [];
    expect(writes).toHaveLength(4);
    expect(writes.filter((item) => item.ConditionCheck)).toHaveLength(2);
    expect(writes.some((item) => item.Put?.Item?.['provenance'] === 'client-uploaded')).toBe(true);
    expect(writes.some((item) => item.Put?.Item?.['kind'] === 'RECEIPT')).toBe(true);
    expect((await f.upload([final], 'new-key')).body).toContain('DUPLICATE');
    const count = f.transactions().length;
    expect(
      (
        await f.upload(
          [
            { ...final, resultId: 'new' },
            { ...final, text: 'Conflict' },
          ],
          'conflict-key',
        )
      ).statusCode,
    ).toBe(409);
    expect(f.transactions()).toHaveLength(count);
    expect((await f.upload([{ ...final, text: 'Conflict' }])).statusCode).toBe(409);
  });

  it('rejects a skipped epoch after signing fails and accepts a later successful epoch', async () => {
    const f = fixture();
    await f.create();
    f.sign.mockRejectedValueOnce(new Error('synthetic secret'));
    const failed = await f.call(signRoute);
    expect(failed.statusCode).toBe(502);
    expect(failed.body).not.toContain('synthetic secret');
    expect(f.transactions()).toHaveLength(1);
    expect((await f.call(signRoute)).body).toContain('"streamEpoch":2');
    expect((await f.upload()).statusCode).toBe(409);
    expect((await f.upload([{ ...final, streamEpoch: 2 }])).statusCode).toBe(200);
  });

  it('accepts a delayed final across reconnect and avoids acknowledging a failed transaction', async () => {
    const f = fixture();
    await f.create();
    const urls = await Promise.all([f.call(signRoute), f.call(signRoute)]);
    expect(urls.map(({ body }) => JSON.parse(body).streamEpoch).sort()).toEqual([1, 2]);
    const implementation = f.send.getMockImplementation();
    if (!implementation) throw new Error('Missing fake DynamoDB implementation.');
    f.send.mockImplementation(async (command) => {
      if (command instanceof TransactWriteCommand) throw new Error('Synthetic database failure');
      return implementation(command);
    });
    const failed = await f.upload();
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toContain('Synthetic database failure');
    f.send.mockImplementation(implementation);
    expect((await f.upload()).body).toContain('SAVED');
  });

  it('denies a second delete, a retried delete, and a reused create key after deletion', async () => {
    const f = fixture();
    await f.create();

    const first = await f.call(deleteRoute, undefined, null);
    expect(first.statusCode).toBe(204);

    expect((await f.call(deleteRoute, undefined, null)).statusCode).toBe(404);
    expect((await f.call(deleteRoute, undefined, null, 'other')).statusCode).toBe(404);

    expect((await f.history('GET /v1/sessions/{sessionId}', 'owner')).statusCode).toBe(404);
    expect((await f.call(completeRoute, {}, null)).statusCode).toBe(404);
    expect((await f.call(signRoute)).statusCode).toBe(404);

    const reusedKey = await f.create();
    expect(reusedKey.statusCode).toBe(409);
    expect(JSON.parse(reusedKey.body).error.code).toBe('STATE_CONFLICT');
  });

  it('deletes a STREAMING session and cuts off further signing and uploads', async () => {
    const f = fixture();
    await f.create();
    expect((await f.call(signRoute)).statusCode).toBe(200);

    const deleted = await f.call(deleteRoute, undefined, null);
    expect(deleted.statusCode).toBe(204);

    expect((await f.call(signRoute)).statusCode).toBe(404);
    expect((await f.upload()).statusCode).toBe(404);
    expect((await f.history('GET /v1/sessions', 'owner')).body).toContain('"items":[]');
  });

  it('does not touch storage or signing on unknown routes, ID tokens, and invalid requests', async () => {
    const f = fixture();
    expect((await f.call('POST /segments')).statusCode).toBe(404);
    expect((await f.call(deleteRoute, {}, null)).statusCode).toBe(400);
    expect((await f.call(saveRoute, { segments: [final] }, 'key', 'owner', 'id')).statusCode).toBe(
      401,
    );
    expect((await f.call(saveRoute, { segments: [final] }, 'bad,key')).statusCode).toBe(400);
    expect((await f.call(saveRoute, { segments: [final], userId: 'forged' })).statusCode).toBe(400);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });
});

describe('Cross-package persistence lifecycle', () => {
  it('INT-014: creates, saves, completes, and reopens a session', async () => {
    const f = fixture();
    const { ownerApi } = f.connectFrontend();

    let keyNumber = 0;
    const live = new LiveSession(ownerApi, () => `integration-key-${++keyNumber}`);

    const sessionId = await live.ensure();
    const capability = await ownerApi.requestStreamCapability(sessionId);

    expect(capability.sessionId).toBe(sessionId);
    expect(capability.streamEpoch).toBe(1);

    const report = vi.fn();

    live.saveFinal(
      {
        ...final,
        streamEpoch: capability.streamEpoch,
        resultId: 'first-final',
        text: 'First synthetic sentence.',
      },
      report,
    );

    live.saveFinal(
      {
        ...final,
        streamEpoch: capability.streamEpoch,
        resultId: 'second-final',
        startMs: 20,
        endMs: 40,
        text: 'Second synthetic sentence.',
      },
      report,
    );

    await live.settle();

    expect(live.hasUnsavedFinals).toBe(false);
    expect(report.mock.calls.filter(([phase]) => phase === 'save-acknowledged')).toHaveLength(2);

    await expect(ownerApi.completeSession(sessionId, {})).resolves.toMatchObject({
      state: 'COMPLETED',
    });

    const reopenedApi = f.connectFrontend().ownerApi;

    const history = await reopenedApi.listSessions();
    expect(history.items).toHaveLength(1);
    expect(history.items[0]).toMatchObject({
      sessionId,
      state: 'COMPLETED',
    });

    const detail = await reopenedApi.getSession(sessionId);

    expect(detail.sessionId).toBe(sessionId);
    expect(detail.segments.items.map(({ text }) => text)).toEqual([
      'First synthetic sentence.',
      'Second synthetic sentence.',
    ]);

    expect(f.writeTranscript).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      'First synthetic sentence.\nSecond synthetic sentence.',
      expect.any(Function),
    );
  });

  it('INT-015: isolates ownership and removes deleted sessions from history', async () => {
    const f = fixture();
    const { ownerApi, otherApi } = f.connectFrontend();

    const session = await ownerApi.createSession({ languageCode: 'en-US' }, 'integration-create');

    const sessionId = session.sessionId;
    const capability = await ownerApi.requestStreamCapability(sessionId);

    await ownerApi.uploadFinalSegments(
      sessionId,
      {
        segments: [
          {
            ...final,
            streamEpoch: capability.streamEpoch,
          },
        ],
      },
      'integration-save',
    );

    await ownerApi.completeSession(sessionId, {});

    expect((await otherApi.listSessions()).items).toEqual([]);

    await expect(otherApi.getSession(sessionId)).rejects.toThrow('404');

    await expect(otherApi.deleteSession(sessionId)).rejects.toThrow('404');

    expect(f.removeTranscript).not.toHaveBeenCalled();

    expect((await ownerApi.getSession(sessionId)).segments.items).toHaveLength(1);

    await expect(ownerApi.deleteSession(sessionId)).resolves.toBeNull();

    expect(f.removeTranscript).toHaveBeenCalledExactlyOnceWith(sessionId);

    expect((await ownerApi.listSessions()).items).toEqual([]);

    await expect(ownerApi.getSession(sessionId)).rejects.toThrow('404');

    const remainingRecords = [...f.items.values()];

    expect(
      remainingRecords.some(
        (row) =>
          row['sessionId'] === sessionId &&
          (String(row['segmentKey']).startsWith('final#') || row['kind'] === 'ISSUED_EPOCH'),
      ),
    ).toBe(false);

    expect(
      remainingRecords.some((row) => row['kind'] === 'SESSION' && row['sessionKey'] === sessionId),
    ).toBe(false);
  });
});
