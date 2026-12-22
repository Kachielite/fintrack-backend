import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { parseEmail, scoreSample, type EmailInput, type Expected } from '../src/modules/email-parser';

// Synthetic alerts from fictional banks in 14 countries (no real personal data).
// Real-email samples stay in parser-lab/samples/real, which is gitignored.
interface Fixture {
  email: Omit<EmailInput, 'receivedAt'> & { receivedAt: string };
  expected: Expected;
}
const fixtures: Fixture[] = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'email-parser', 'synthetic.json'), 'utf8'),
);

describe('email parser on synthetic alerts', () => {
  for (const f of fixtures) {
    test(f.email.id, () => {
      const result = parseEmail({ ...f.email, receivedAt: new Date(f.email.receivedAt) });
      const score = scoreSample(result, f.expected);
      const wrong = score.filter((s) => !s.ok).map((s) => `${s.field}: got ${JSON.stringify(s.got)}, want ${JSON.stringify(s.expected)}`);
      assert.deepEqual(wrong, [], `${f.email.id} status=${result.status} issues=${result.issues.join(',')}`);
    });
  }

  test('auto-save safety: every "ok" result is fully correct', () => {
    for (const f of fixtures) {
      const result = parseEmail({ ...f.email, receivedAt: new Date(f.email.receivedAt) });
      if (result.status !== 'ok') continue;
      assert.ok(scoreSample(result, f.expected).every((s) => s.ok), `${f.email.id} was "ok" but not fully correct`);
    }
  });

  test('holderName input marks a transfer to the holder as an own-account transfer', () => {
    const result = parseEmail({
      id: 'holder-name',
      from: 'alerts@harborbank.example.ng',
      subject: 'Debit Alert',
      receivedAt: new Date('2026-03-10T09:00:00Z'),
      text: 'Account Number: ****1234\nAmount: NGN 5,000.00\nDescription: TRF//FRM ADA OBI TO ADA OBI\nDate: 10-Mar-2026\nAvailable Balance: NGN 20,000.00',
      holderName: 'Ada Obi',
    });
    assert.equal(result.own_transfer, true);
    assert.equal(result.merchant, 'Own account transfer');
  });
});
