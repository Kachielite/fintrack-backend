import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSender, matchTrackedSender, gmailFromQuery } from '../src/modules/tracked-sender/tracked-sender.matching';
import TrackedSenderService, { MAX_TRACKED_SENDERS_PER_USER } from '../src/modules/tracked-sender/tracked-sender.service';
import { ITrackedSender } from '../src/modules/tracked-sender/tracked-sender.interface';

describe('normalizeSender', () => {
  test('accepts addresses and domains in the usual shapes', () => {
    assert.equal(normalizeSender(' Alerts@HarborBank.example.ng '), 'alerts@harborbank.example.ng');
    assert.equal(normalizeSender('Harbor Bank <alerts@harborbank.example.ng>'), 'alerts@harborbank.example.ng');
    assert.equal(normalizeSender('harborbank.example.ng'), '@harborbank.example.ng');
    assert.equal(normalizeSender('@harborbank.example.ng'), '@harborbank.example.ng');
  });

  test('rejects things that are neither', () => {
    for (const bad of ['', 'not an email', 'a@b', '@', 'alerts@', 'bank']) assert.equal(normalizeSender(bad), null, bad);
  });
});

describe('matchTrackedSender', () => {
  const s = (sender: string, enabled = true) => ({ sender, enabled });

  test('exact address wins over a domain', () => {
    const exact = s('alerts@bank.example.com');
    assert.equal(matchTrackedSender([s('@bank.example.com'), exact], 'Alerts@Bank.example.com'), exact);
  });

  test('a domain covers its subdomains but not look-alikes', () => {
    const dom = s('@bank.example.com');
    assert.equal(matchTrackedSender([dom], 'noreply@mail.bank.example.com'), dom);
    assert.equal(matchTrackedSender([dom], 'noreply@notbank.example.com'), null);
    assert.equal(matchTrackedSender([dom], 'noreply@bank.example.com.evil.io'), null);
  });

  test('disabled senders never match', () => {
    assert.equal(matchTrackedSender([s('alerts@bank.example.com', false)], 'alerts@bank.example.com'), null);
  });

  test('builds a Gmail from: query from enabled senders', () => {
    assert.equal(
      gmailFromQuery([s('alerts@a.example.com'), s('@b.example.com'), s('x@c.example.com', false)]),
      'from:(alerts@a.example.com OR b.example.com)',
    );
    assert.equal(gmailFromQuery([]), null);
  });
});

describe('TrackedSenderService', () => {
  const BANKS = [
    { id: 1, name: 'Harbor Bank', shortCode: 'harbor', isActive: true, knownSenderEmails: ['Alerts@HarborBank.example.ng'], knownSenderDomains: ['harborbank.example.ng'] },
    { id: 2, name: 'Quiet Bank', shortCode: 'quiet', isActive: true, knownSenderEmails: [], knownSenderDomains: [] },
  ];

  function makeService(existing: Partial<ITrackedSender>[] = []) {
    const rows: ITrackedSender[] = existing.map((e, i) => ({
      id: i + 1, userId: 5, bankId: null, sender: '', source: 'manual', enabled: true,
      createdAt: new Date(), updatedAt: new Date(), ...e,
    } as ITrackedSender));
    let requeued = 0;
    const repo = {
      findAllByUser: async () => rows.map((r) => ({ ...r, bankName: BANKS.find((b) => b.id === r.bankId)?.name ?? null, bankLogoUrl: null })),
      upsert: async (d: { userId: number; bankId: number | null; sender: string; source: ITrackedSender['source'] }) => {
        const hit = rows.find((r) => r.sender === d.sender);
        if (hit) { hit.enabled = true; return hit; }
        const row = { id: rows.length + 1, ...d, enabled: true, createdAt: new Date(), updatedAt: new Date() };
        rows.push(row);
        return row;
      },
    };
    const bankRepo = {
      findById: async (id: number) => BANKS.find((b) => b.id === id) ?? null,
      findBySenderEmail: async (email: string) => (email.endsWith('@harborbank.example.ng') ? { bank: BANKS[0], source: 'domain' } : null),
    };
    const ingestionRepo = { requeueUnknownSenderForUser: async () => { requeued++; return 0; } };
    let synced = 0;
    const connectionRepo = { findAllByUser: async () => [] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const service = new TrackedSenderService(repo as any, bankRepo as any, ingestionRepo as any, connectionRepo as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (service as any).syncHistory = async () => { synced++; };
    return { service, rows, requeued: () => requeued, synced: () => synced };
  }

  test('picking a bank tracks its known address and domain, then requeues skipped email and syncs history', async () => {
    const { service, rows, requeued, synced } = makeService();
    const list = await service.pickBanks(5, [1]);
    assert.deepEqual(rows.map((r) => [r.sender, r.bankId, r.source]), [
      ['alerts@harborbank.example.ng', 1, 'picked'],
      ['@harborbank.example.ng', 1, 'picked'],
    ]);
    assert.equal(list[0].bank_name, 'Harbor Bank');
    assert.equal(requeued(), 1);
    assert.equal(synced(), 1);
  });

  test('picking the same bank twice adds nothing new', async () => {
    const { service, rows } = makeService();
    await service.pickBanks(5, [1]);
    await service.pickBanks(5, [1]);
    assert.equal(rows.length, 2);
  });

  test('an unknown bank is a 404 and a bank with no known sender is a 400', async () => {
    const { service } = makeService();
    await assert.rejects(service.pickBanks(5, [99]), (e: { statusCode?: number; status?: number }) => (e.statusCode ?? e.status) === 404);
    await assert.rejects(service.pickBanks(5, [2]), /Add it manually/);
  });

  test('a manual sender is normalized and linked to the bank that owns its domain', async () => {
    const { service } = makeService();
    const dto = await service.addSender(5, { sender: 'Harbor <News@HarborBank.example.ng>' });
    assert.equal(dto.sender, 'news@harborbank.example.ng');
    assert.equal(dto.bank_id, 1);
    assert.equal(dto.source, 'manual');
  });

  test('a manual sender for an unlisted bank is kept with no bank', async () => {
    const { service } = makeService();
    const dto = await service.addSender(5, { sender: 'alerts@tinybank.example.co.ke' });
    assert.equal(dto.bank_id, null);
  });

  test('whole personal-mail domains are refused, single addresses there are fine', async () => {
    const { service } = makeService();
    await assert.rejects(service.addSender(5, { sender: 'gmail.com' }), /personal email provider/);
    const dto = await service.addSender(5, { sender: 'mybank.alerts@gmail.com' });
    assert.equal(dto.sender, 'mybank.alerts@gmail.com');
  });

  test('rejects garbage and enforces the per-user cap', async () => {
    const { service } = makeService(
      Array.from({ length: MAX_TRACKED_SENDERS_PER_USER }, (_, i) => ({ sender: `a${i}@x.example.com` })),
    );
    await assert.rejects(service.addSender(5, { sender: 'not an email' }), /Enter an email address/);
    await assert.rejects(service.addSender(5, { sender: 'new@x.example.com' }), /up to 50/);
  });
});
