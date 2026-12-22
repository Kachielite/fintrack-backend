import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import IngestionService, {
  formatGmailAfterDate,
  resolveBackfillWindowDays,
} from '../src/modules/ingestion/ingestion.service';

// Helpers under test never touch injected dependencies, so a bare prototype
// instance is enough without faking IngestionService's constructor.
function makeBareIngestionService(): IngestionService {
  return Object.create(IngestionService.prototype) as IngestionService;
}

describe('formatGmailAfterDate', () => {
  test('formats a UTC date as Gmail\'s after: YYYY/MM/DD shape', () => {
    const date = new Date(Date.UTC(2026, 6, 4)); // July 4, 2026
    assert.equal(formatGmailAfterDate(date), '2026/07/04');
  });

  test('zero-pads single-digit month and day', () => {
    const date = new Date(Date.UTC(2026, 0, 5)); // January 5, 2026
    assert.equal(formatGmailAfterDate(date), '2026/01/05');
  });
});

describe('resolveBackfillWindowDays', () => {
  test('free tier resolves to the 2-month retention window in days', () => {
    assert.equal(resolveBackfillWindowDays('free'), 60);
  });

  test('paid/unlimited tier resolves to the safety cap, not unbounded', () => {
    const days = resolveBackfillWindowDays('paid');
    assert.ok(days > 60, 'paid tier should get more history than free tier');
    assert.ok(Number.isFinite(days), 'paid tier must still be a bounded number of days');
  });
});

describe('scheduleNextPollChunk (chunk-chain cutoff pinning)', () => {
  test('carries connectionId, source, pageToken, and backfillCutoffDate verbatim into the follow-up poll', () => {
    const originalSetTimeout = global.setTimeout;
    let capturedCallback: (() => void) | undefined;
    let capturedDelay: number | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (global as any).setTimeout = (cb: () => void, delay: number) => {
      capturedCallback = cb;
      capturedDelay = delay;
      return 0 as unknown as NodeJS.Timeout;
    };

    const service = makeBareIngestionService();
    const calls: unknown[][] = [];
    // Own-property assignment shadows the prototype method, so the arrow
    // function inside scheduleNextPollChunk's setTimeout fallback (which
    // closes over `this.pollConnection`) picks up this spy instead of the
    // real implementation, without needing to fake any of its dependencies.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).pollConnection = async (...args: unknown[]) => {
      calls.push(args);
    };

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (service as any).scheduleNextPollChunk(42, 'manual', 'next-page-token-abc', '2026/07/04');

      assert.ok(capturedCallback, 'expected the chunk delay to be scheduled via setTimeout');
      assert.equal(capturedDelay, 60_000);

      capturedCallback!();

      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0], [42, 'manual', 'next-page-token-abc', '2026/07/04']);
    } finally {
      global.setTimeout = originalSetTimeout;
    }
  });
});

describe('sweepRetryableMessages', () => {
  function makeService(retryable: { connectionId: number; gmailMessageId: string }[]) {
    const service = makeBareIngestionService();
    const fetchCalls: { connectionId: number; messageId: string }[] = [];
    const markProcessedCalls: unknown[] = [];

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).ingestionRepository = {
      findRetryableEmails: async () => retryable,
      markProcessed: async (data: unknown) => {
        markProcessedCalls.push(data);
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).connectionRepository = {
      findByIdOnly: async (id: number) => ({ id, gmailLabelId: 'Label_1', userId: 1 }),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).emailConnectionService = {
      getOAuth2Client: async () => ({}),
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).fetchAndProcessMessage = async (_gmail: unknown, connectionId: number, messageId: string) => {
      fetchCalls.push({ connectionId, messageId });
      return null;
    };

    return { service, fetchCalls, markProcessedCalls };
  }

  test('groups retryable messages by connection and reprocesses each one', async () => {
    const { service, fetchCalls } = makeService([
      { connectionId: 1, gmailMessageId: 'msg-a' },
      { connectionId: 1, gmailMessageId: 'msg-b' },
      { connectionId: 2, gmailMessageId: 'msg-c' },
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).sweepRetryableMessages();

    assert.equal(fetchCalls.length, 3);
    assert.deepEqual(
      fetchCalls.filter((c) => c.connectionId === 1).map((c) => c.messageId).sort(),
      ['msg-a', 'msg-b'],
    );
    assert.deepEqual(
      fetchCalls.filter((c) => c.connectionId === 2).map((c) => c.messageId),
      ['msg-c'],
    );
  });

  test('does nothing when there are no retryable messages', async () => {
    const { service, fetchCalls } = makeService([]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).sweepRetryableMessages();

    assert.equal(fetchCalls.length, 0);
  });

  test('a per-message failure marks it failed but does not stop the rest of the sweep', async () => {
    const { service, fetchCalls, markProcessedCalls } = makeService([
      { connectionId: 1, gmailMessageId: 'msg-fails' },
      { connectionId: 1, gmailMessageId: 'msg-ok' },
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).fetchAndProcessMessage = async (_gmail: unknown, connectionId: number, messageId: string) => {
      fetchCalls.push({ connectionId, messageId });
      if (messageId === 'msg-fails') throw new Error('boom');
      return null;
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).sweepRetryableMessages();

    assert.equal(fetchCalls.length, 2, 'both messages should have been attempted');
    assert.equal(markProcessedCalls.length, 1, 'only the failing message gets marked failed');
  });

  test('retries a connection that has no Gmail label (fetching is by sender now)', async () => {
    const { service, fetchCalls } = makeService([{ connectionId: 1, gmailMessageId: 'msg-a' }]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).connectionRepository = {
      findByIdOnly: async (id: number) => ({ id, gmailLabelId: null, userId: 1 }),
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).sweepRetryableMessages();

    assert.equal(fetchCalls.length, 1);
  });

  test('skips a connection that no longer exists', async () => {
    const { service, fetchCalls } = makeService([{ connectionId: 1, gmailMessageId: 'msg-a' }]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).connectionRepository = { findByIdOnly: async () => null };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (service as any).sweepRetryableMessages();

    assert.equal(fetchCalls.length, 0);
  });
});
