import 'reflect-metadata';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import BankService from '../src/modules/bank/bank.service';
import { BadRequestException } from '../src/common/exception';

const GTB = { id: 3, name: 'GTBank', shortCode: 'gtb', isActive: true, knownSenderEmails: ['gens@gtbank.com'] };
const ZENITH = { id: 4, name: 'Zenith Bank', shortCode: 'zenith', isActive: true, knownSenderEmails: [] };

function makeService(opts: { exact?: typeof GTB | null; addSender?: (u: number, d: unknown) => Promise<unknown> } = {}) {
  const sharedWrites: unknown[] = [];
  const added: [number, unknown][] = [];
  const bankRepository = {
    findBySenderEmail: async () => (opts.exact ? { bank: opts.exact } : null),
    findAll: async () => [GTB, ZENITH],
    upsertByShortCode: async (d: unknown) => { sharedWrites.push(d); return { id: 99, ...(d as object) }; },
    create: async (d: unknown) => { sharedWrites.push(d); return d; },
    update: async (_id: number, d: unknown) => { sharedWrites.push(d); return d; },
  };
  const trackedSenderService = {
    addSender: opts.addSender ?? (async (u: number, d: unknown) => { added.push([u, d]); return {}; }),
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const service = new BankService(bankRepository as any, trackedSenderService as any);
  return { service, sharedWrites, added };
}

describe('report-sender only tracks the sender for the reporting user', () => {
  test('a known bank address is tracked for the user, linked to that bank', async () => {
    const { service, sharedWrites, added } = makeService({ exact: GTB });
    assert.deepEqual(await service.reportSender(7, 'GeNs@GTBank.com'), { matched: true, bankName: 'GTBank' });
    assert.deepEqual(added, [[7, { sender: 'gens@gtbank.com', bank_id: 3 }]]);
    assert.deepEqual(sharedWrites, []);
  });

  test('a new address with a bank name links to the existing bank without adding the address to it', async () => {
    const { service, sharedWrites, added } = makeService();
    assert.deepEqual(await service.reportSender(7, 'alerts@zenith-new.com', 'zenith'), { matched: false, bankName: 'Zenith Bank' });
    assert.deepEqual(added, [[7, { sender: 'alerts@zenith-new.com', bank_id: 4 }]]);
    assert.deepEqual(sharedWrites, []);
  });

  test('an unknown bank name creates no bank; the sender is tracked unlinked', async () => {
    const { service, sharedWrites, added } = makeService();
    assert.deepEqual(await service.reportSender(7, 'alerts@tinybank.io', 'Tiny Bank'), { matched: false, bankName: null });
    assert.deepEqual(added, [[7, { sender: 'alerts@tinybank.io', bank_id: undefined }]]);
    assert.deepEqual(sharedWrites, []);
  });

  test("tracked-sender validation errors reach the caller (e.g. a personal mail domain)", async () => {
    const { service } = makeService({
      addSender: async () => { throw new BadRequestException('gmail.com is a personal email provider.'); },
    });
    await assert.rejects(service.reportSender(7, '@gmail.com'), (e: Error) => e instanceof BadRequestException);
  });
});
