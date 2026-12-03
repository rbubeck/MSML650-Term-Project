import {
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoControlRepository } from './aws/dynamo-control-repository.js';
import { createControlLambda } from './control-lambda.js';
import type { ApiGatewayEvent } from './http/events.js';

const now = new Date('2026-12-02T12:00:00Z');
const id = 'test-session';
const signRoute = 'POST /v1/sessions/{sessionId}/stream-url';
const saveRoute = 'POST /v1/sessions/{sessionId}/segments';
const createRoute = 'POST /v1/sessions';
const final = {
  streamEpoch: 1,
  resultId: 'result',
  startMs: 0,
  endMs: 10,
  text: 'Synthetic final',
};

function fixture() {
  const items = new Map<string, Record<string, unknown>>();
  const key = (table: string, item: Record<string, unknown>) =>
    JSON.stringify(
      table === 'sessions'
        ? [table, item['userId'], item['sessionKey']]
        : [table, item['sessionId'], item['segmentKey']],
    );
  const send = vi.fn(async (command: GetCommand | TransactWriteCommand | UpdateCommand) => {
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      return { Item: items.get(key(TableName ?? '', Key ?? {})) };
    }
    if (command instanceof UpdateCommand) {
      const { TableName, Key } = command.input;
      const item = items.get(key(TableName ?? '', Key ?? {}));
      if (!item || (item['state'] !== 'CREATED' && item['state'] !== 'STREAMING')) {
        throw Object.assign(new Error('conditional failure'), {
          name: 'ConditionalCheckFailedException',
        });
      }
      item['state'] = 'STREAMING';
      item['streamEpoch'] = Number(item['streamEpoch']) + 1;
      return { Attributes: { ...item } };
    }
    for (const entry of command.input.TransactItems ?? []) {
      const put = entry.Put;
      if (put) items.set(key(put.TableName ?? '', put.Item ?? {}), put.Item ?? {});
    }
    return {};
  });
  const clock = { now: () => now };
  const repository = new DynamoControlRepository(
    { send } as unknown as Pick<DynamoDBDocumentClient, 'send'>,
    { sessions: 'sessions', segments: 'segments' },
    clock,
  );
  const sign = vi.fn(
    async () =>
      'wss://transcribestreaming.us-east-2.amazonaws.com:8443/stream-transcription-websocket?synthetic=1',
  );
  const handler = createControlLambda({
    config: { region: 'us-east-2', expirySeconds: 60, allowedLanguageCodes: new Set(['en-US']) },
    repository,
    clock,
    signer: { sign },
    newId: () => id,
  });
  function call(
    routeKey: string,
    body?: unknown,
    requestKey = 'key',
    owner = 'owner',
    tokenUse = 'access',
  ) {
    const event: ApiGatewayEvent = {
      routeKey,
      headers: { 'idempotency-key': requestKey },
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
  return { call, create, upload, send, sign, transactions };
}

describe('durable shared Lambda', () => {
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

  it('does not touch storage or signing on unknown routes, ID tokens, and invalid requests', async () => {
    const f = fixture();
    expect((await f.call('POST /segments')).statusCode).toBe(404);
    expect((await f.call(saveRoute, { segments: [final] }, 'key', 'owner', 'id')).statusCode).toBe(
      401,
    );
    expect((await f.call(saveRoute, { segments: [final] }, 'bad,key')).statusCode).toBe(400);
    expect((await f.call(saveRoute, { segments: [final], userId: 'forged' })).statusCode).toBe(400);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
  });
});
