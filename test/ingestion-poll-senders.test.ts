import 'reflect-metadata';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { google } from 'googleapis';
import IngestionService from '../src/modules/ingestion/ingestion.service';
import syncEventBus from '../src/common/lib/sync-event-bus';

// pollConnection with Gmail and every repository faked: checks that Gmail is
// only ever asked for the user's tracked bank senders.

type ListParams = { q?: string; labelIds?: string[]; maxResults?: number };

describe('pollConnection fetches only tracked senders', () => {
  const originalGmail = google.gmail;
  let listCalls: ListParams[];

  beforeEach(() => {
    listCalls = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (google as any).gmail = () => ({
      users: {
        messages: {
          list: async (params: ListParams) => {
            listCalls.push(params);
            return { data: { messages: [{ id: 'msg-1' }] } };
          },
        },
      },
    });
  });

  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (google as any).gmail = originalGmail;
  });

  function makeService(senders: { sender: string; enabled: boolean }[]) {
    const service = Object.create(IngestionService.prototype) as IngestionService;
    const fetched: string[] = [];
    const notifications: unknown[] = [];
    Object.assign(service as unknown as Record<string, unknown>, {
      connectionRepository: {
        findByIdOnly: async (id: number) => ({ id, userId: 5, gmailLabelId: null }),
        updateBackfillPending: async () => undefined,
        updateLastSynced: async () => undefined,
      },
      trackedSenderRepository: { findEnabledByUser: async () => senders.filter((s) => s.enabled) },
      emailConnectionService: { getOAuth2Client: async () => ({}) },
      userRepository: { findById: async () => ({ id: 5, planTier: 'free' }) },
      ingestionRepository: { isAlreadyProcessedForUser: async () => false },
      notificationService: { create: async (n: unknown) => { notifications.push(n); } },
      budgetService: { checkBudgetAlerts: async () => undefined },
      fetchAndProcessMessage: async (_g: unknown, _c: number, id: string) => { fetched.push(id); return null; },
    });
    return { service, fetched, notifications };
  }

  test('a scheduled poll asks Gmail for the tracked senders only, with no label', async () => {
    const { service, fetched } = makeService([
      { sender: 'alerts@harborbank.example.ng', enabled: true },
      { sender: '@savannabank.example.co.ke', enabled: true },
      { sender: 'old@offbank.example.com', enabled: false },
    ]);
    await service.pollConnection(1, 'cron');

    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0].q, 'from:(alerts@harborbank.example.ng OR savannabank.example.co.ke)');
    assert.equal(listCalls[0].labelIds, undefined);
    assert.deepEqual(fetched, ['msg-1']);
  });

  test('a manual sync adds the plan\'s history window to the sender query', async () => {
    const { service } = makeService([{ sender: 'alerts@harborbank.example.ng', enabled: true }]);
    await service.pollConnection(1, 'manual');

    assert.match(listCalls[0].q ?? '', /^from:\(alerts@harborbank\.example\.ng\) after:\d{4}\/\d{2}\/\d{2}$/);
  });

  test('with no tracked senders nothing is fetched and the app is told to pick banks', async () => {
    const { service, fetched, notifications } = makeService([]);
    const events: { event: string; data: { code?: string } }[] = [];
    const listener = (e: { event: string; data: { code?: string } }) => events.push(e);
    syncEventBus.on('sync:1', listener);
    try {
      await service.pollConnection(1, 'manual');
    } finally {
      syncEventBus.off('sync:1', listener);
    }

    assert.equal(listCalls.length, 0);
    assert.deepEqual(fetched, []);
    assert.deepEqual(notifications, []);
    assert.equal(events[events.length - 1]?.data.code, 'NO_TRACKED_SENDERS');
  });
});
