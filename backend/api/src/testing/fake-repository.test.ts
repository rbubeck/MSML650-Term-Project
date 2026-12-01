import { describe, expect, it } from 'vitest';
import { FakeSessionRepository } from './fakes.js';
import { describeSessionRepositoryConformance } from './repository-conformance.js';

describeSessionRepositoryConformance('in-memory fake', () => new FakeSessionRepository());

describe('FakeSessionRepository test helpers', () => {
  it('still supports seeding a session with only the original fields', async () => {
    const repository = new FakeSessionRepository();
    repository.add('sess-seeded', {
      ownerId: 'owner',
      languageCode: 'en-US',
      state: 'STREAMING',
      streamEpoch: 3,
    });

    const result = await repository.getSession('owner', 'sess-seeded');

    expect(result.status).toBe('FOUND');
    expect(repository.sessions.get('sess-seeded')?.streamEpoch).toBe(3);
  });

  it('rejects every operation when failWith is set', async () => {
    const repository = new FakeSessionRepository();
    repository.failWith = new Error('storage down');
    await expect(repository.getSession('owner', 'sess')).rejects.toThrow('storage down');
    await expect(repository.listSessions('owner', { limit: 1 })).rejects.toThrow('storage down');
  });
});
