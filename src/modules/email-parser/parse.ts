import { extractStructure } from './structure';
import { classifyLabel, normalizeLabel, type LabelField } from './labels';
import { findMoney, parseBareAmount, senderTld, statedCurrency, type Money, type MoneyContext } from './money';
import { findDates, receivedDate } from './dates';
import { cleanMerchant } from './merchant';
import type { EmailInput, Field, Pair, ParseResult, TxType } from './types';

/**
 * Parse one bank alert with no bank-specific rules:
 *   1. structure: label/value pairs from tables and "Label: value" lines
 *   2. sentences: "You spent $12.40 at BLUE BOTTLE on Dec 18" style alerts
 *   3. validation: decide whether to trust it, flag it for review, or give up
 */
export function parseEmail(email: EmailInput): ParseResult {
  const { pairs, text: bodyText } = extractStructure(email);
  const subject = email.subject ?? '';
  const text = `${subject}\n${bodyText}`;
  const sources: ParseResult['sources'] = {};
  const r: ParseResult = { is_transaction: true, sources, issues: [], status: 'ok', pairs };

  const ctx: MoneyContext = { tld: senderTld(email.from) };
  const byField = groupPairs(pairs);
  const currencyPair = byField.currency?.[0]?.value.match(/\b[A-Z]{3}\b/)?.[0];
  ctx.statedCurrency = currencyPair ?? statedCurrency(text);

  if (looksNonTransactional(subject, text)) {
    return { ...r, is_transaction: false, status: 'not_transaction', issues: ['non_transaction_keywords'] };
  }

  // ---------- 1. structure ----------
  let amountMoney: Money | undefined;
  for (const p of byField.amount ?? []) {
    const money = findMoney(p.value, ctx)[0];
    if (money) {
      amountMoney = money;
      break;
    }
    const bare = parseBareAmount(p.value, ctx.statedCurrency);
    if (bare != null) {
      amountMoney = { amount: bare, currency: currencyPair, currencyGuessed: !currencyPair, index: 0, end: 0, raw: p.value };
      break;
    }
  }
  if (amountMoney) sources.amount = 'structure';

  for (const p of byField.balance ?? []) {
    const money = findMoney(p.value, ctx)[0];
    const n = money?.amount ?? parseBareAmount(p.value, ctx.statedCurrency);
    if (n != null) {
      r.balance = n;
      sources.balance = 'structure';
      break;
    }
  }

  for (const p of byField.type ?? []) {
    const t = typeFromWords(p.value, 1);
    if (t) {
      r.type = t;
      sources.type = 'structure';
      break;
    }
  }

  // Text the email itself tells us is NOT the merchant: the account holder's name,
  // the branch, reference numbers. Descriptions are often padded with exactly these.
  const noise = [
    ...(byField.self ?? []).map((p) => p.value),
    ...(byField.ignore ?? []).map((p) => p.value),
    ...(byField.reference ?? []).map((p) => p.value),
    ...(byField.account ?? []).map((p) => p.value),
    ...[...text.matchAll(/\b(?:dear|hello|hi|hola|olá|bonjour|hallo|ciao|beste)\s+([^,\n!]{3,60})[,!\n]/gi)].map((m) => m[1]),
  ].filter((v) => v.trim().length >= 3);

  let ownTransferInferred = false;
  const holder = holderTokens(byField.self?.[0]?.value ?? email.holderName ?? greetingName(text));

  const merchantPairs = (byField.merchant ?? []).sort((a, b) => merchantRank(a.label) - merchantRank(b.label));
  for (const p of merchantPairs) {
    const kind = narrationKind(p.value, holder, noise);
    if (kind === 'own_transfer' || kind === 'own_transfer_inferred') r.own_transfer = true;
    if (kind === 'own_transfer_inferred') ownTransferInferred = true;
    const m =
      kind === 'own_transfer' || kind === 'own_transfer_inferred'
        ? 'Own account transfer'
        : kind === 'fx'
          ? 'Currency conversion'
          : cleanMerchant(stripHolder(p.value, holder), noise);
    if (m) {
      r.merchant = m;
      sources.merchant = 'structure';
      break;
    }
  }

  let dateAmbiguous = false;
  for (const p of byField.date ?? []) {
    const d = findDates(p.value, email.receivedAt, preferMonthFirst(ctx))[0];
    if (d) {
      r.date = d.date;
      dateAmbiguous = d.ambiguous;
      sources.date = 'structure';
      break;
    }
  }

  for (const p of byField.account ?? []) {
    const mask = accountMask(p.value) ?? p.value.match(/(\d{4})\s*$/)?.[1];
    if (mask) {
      r.account_mask = mask;
      sources.account_mask = 'structure';
      break;
    }
  }

  for (const p of byField.reference ?? []) {
    const ref = p.value.trim().split(/\s+/)[0];
    if (ref && ref.length >= 4 && /\d/.test(ref)) {
      r.reference = ref;
      sources.reference = 'structure';
      break;
    }
  }

  // ---------- 2. sentences ----------
  const allMoney = findMoney(text, ctx);
  if (!amountMoney) {
    amountMoney = pickTransactionAmount(text, allMoney);
    if (amountMoney) sources.amount = 'sentence';
  }
  if (r.balance == null) {
    const bal = allMoney.find((m) => m !== amountMoney && isNear(text, m.index, BALANCE_WORDS, 35));
    if (bal) {
      r.balance = bal.amount;
      sources.balance = 'sentence';
    }
  }
  if (!r.type) {
    const t = (amountMoney?.sign != null ? (amountMoney.sign < 0 ? 'debit' : 'credit') : null) ?? typeFromText(subject, bodyText);
    if (t) {
      r.type = t;
      sources.type = amountMoney?.sign != null ? 'sign' : 'sentence';
    }
  }
  if (!r.merchant && amountMoney) {
    // The amount often appears twice (subject + body); only one of them usually names the merchant.
    const mentions = [amountMoney, ...allMoney.filter((x) => x.amount === amountMoney!.amount && x.index !== amountMoney!.index)];
    for (const mention of mentions) {
      const m = merchantNearAmount(text, mention, noise);
      if (m) {
        r.merchant = m;
        sources.merchant = 'sentence';
        break;
      }
    }
  }
  if (!r.date) {
    const dates = findDates(text, email.receivedAt, preferMonthFirst(ctx));
    const d = dates.find((x) => !x.ambiguous) ?? dates[0];
    if (d) {
      r.date = d.date;
      dateAmbiguous = d.ambiguous;
      sources.date = 'sentence';
    }
  }
  if (!r.account_mask) {
    const mask = accountMask(text);
    if (mask) {
      r.account_mask = mask;
      sources.account_mask = 'sentence';
    }
  }

  // ---------- 3. validation ----------
  // A real alert reports something that happened to an account: a labelled amount, a balance,
  // an account number, or wording like "has been debited". A fee notice or a newsletter that
  // merely mentions prices ("our fee of $1.50") has none of these.
  const evidence =
    sources.amount === 'structure' || r.balance != null || r.account_mask != null || COMPLETED_EVENT.test(text);
  if (!evidence) {
    return { ...r, is_transaction: false, status: 'not_transaction', issues: ['no_transaction_evidence'] };
  }
  if (!amountMoney) {
    return { ...r, is_transaction: true, status: 'fail', issues: ['no_amount'] };
  }
  r.amount = amountMoney.amount;
  r.currency = amountMoney.currency ?? ctx.statedCurrency;
  if (r.currency) sources.currency = amountMoney.currency ? sources.amount : 'context';

  if (!r.currency) r.issues.push('currency_missing');
  else if (amountMoney.currencyGuessed && !ctx.statedCurrency) r.issues.push('currency_guessed');
  if (!r.type) r.issues.push('type_unknown');
  if (!r.date) {
    r.date = receivedDate(email.receivedAt);
    sources.date = 'received_at';
    r.issues.push('date_from_received');
  } else if (dateAmbiguous) r.issues.push('date_ambiguous');
  if (!r.merchant) r.issues.push('merchant_missing');
  // Ask once; the app can then remember this provider as one of the user's own accounts.
  if (ownTransferInferred) r.issues.push('own_transfer_unconfirmed');
  if (r.balance != null && r.balance === r.amount) {
    r.issues.push('balance_equals_amount');
    r.balance = undefined;
  }

  r.status = r.issues.length === 0 ? 'ok' : 'review';
  return r;
}

// ---------- helpers ----------

const COMPLETED_EVENT =
  /\b(?:has|have|had)\s+been\s+(?:debited|credited|charged|deducted|withdrawn|deposited|paid|received|sent|transferred|reversed|refunded)\b|\b(?:was|were)\s+(?:debited|credited|charged|deducted|withdrawn|deposited|declined|approved|made|used)\b|\byou(?:'ve| have)?\s+(?:spent|paid|received|sent|withdrew|transferred)\s+(?:a\s+)?(?:payment|transfer|money|funds|pix|[A-Z]{3}\b|\p{Sc}|\d)|\byou made an?\s+(?:\S+\s+)?(?:transaction|purchase|payment)\b|\b(?:debit|credit|transaction|payment|purchase|card)\s+(?:alert|notification|confirmation|receipt)\b|\bconfirmed\.|\bmoney (?:in|out)\b|\bpaid (?:to|from)\b|recebeu|recibiste|se ha realizado|cargo en|a été effectué|wurde\s+(?:belastet|gutgeschrieben|ausgeführt)|ご利用|利用金額|تم\s+(?:خصم|إيداع)/iu;

function greetingName(text: string): string | undefined {
  return text.match(/\b(?:dear|hello|hi|hola|olá|bonjour|hallo|ciao|beste)\s+([^,\n!]{3,60})[,!\n]/i)?.[1];
}

/** "DERRICK ONYEKACHI MADUMERE" → ["derrick", "onyekachi", "madumere"]. Single-word greetings ("Hi Alex") give too little to match safely. */
function holderTokens(name: string | undefined): string[] {
  const t = (name ?? '').toLowerCase().split(/[^\p{L}]+/u).filter((w) => w.length >= 2 && !/^(customer|valued|sir|madam|client|user)$/.test(w));
  return t.length >= 2 ? t : [];
}

/**
 * Finds the holder's name in a description even when the bank truncates it:
 * "DERRICK ONYEKACHI MADUMERE", "DERRICK ONYEKACHI MAD", "... TO DER".
 * Returns [start, end) token ranges.
 */
function holderRuns(tokens: string[], holder: string[]): [number, number][] {
  if (!holder.length) return [];
  const runs: [number, number][] = [];
  const isPrefix = (tok: string, of: string) => tok.length >= 3 && of.startsWith(tok);
  for (let i = 0; i < tokens.length; i++) {
    let k = 0;
    while (i + k < tokens.length && k < holder.length) {
      const tok = tokens[i + k].toLowerCase();
      const full = tok === holder[k];
      // only the last matched token may be truncated
      if (full || (isPrefix(tok, holder[k]) && (i + k + 1 >= tokens.length || tokens[i + k + 1].toLowerCase() !== holder[k + 1]))) {
        k++;
        if (!full) break;
      } else break;
    }
    const prevWord = (tokens[i - 1] ?? '').toLowerCase();
    const afterTransferWord = /^(to|frm|from|ben|beo)$/.test(prevWord);
    if (k >= 2 || (k === 1 && afterTransferWord)) {
      runs.push([i, i + k]);
      i += k - 1;
    }
  }
  return runs;
}

function stripHolder(value: string, holder: string[]): string {
  const tokens = value.split(/\s+/);
  const runs = holderRuns(tokens, holder);
  return tokens.filter((_, idx) => !runs.some(([a, b]) => idx >= a && idx < b)).join(' ');
}

const TRANSFER_WORDS = /\b(?:trf|tfr|transfer|trans|frm|nip|nibss|mobile trf|mb trf|ib trf|own account|self)\b/i;
const FX_WORDS = /\b(?:fx|fcy|forex|bdc)\b.*\b(?:sale|sell|purchase|buy|conversion|exchange)\b|\bcurrency (?:conversion|exchange)\b|\bconversion to \p{L}+|\bfx conversion\b/iu;

/** Some narrations describe what kind of movement it was rather than who was paid. */
type NarrationKind = 'own_transfer' | 'own_transfer_inferred' | 'fx' | null;

function narrationKind(value: string, holder: string[], noise: string[]): NarrationKind {
  if (FX_WORDS.test(value)) return 'fx';
  if (holderRuns(value.split(/[\s/]+/).filter(Boolean), holder).length === 0) return null;

  // Remove the holder's name, the branch/reference noise, ids and channel words; see what is left.
  let v = value.replace(/\//g, ' ');
  for (const n of [...noise].sort((a, b) => b.length - a.length)) if (n.trim().length >= 3) v = v.split(n.trim()).join(' ');
  const rest = stripHolder(v, holder)
    .split(/\s+/)
    .filter(
      (w) =>
        w &&
        !/^(?:trf|tfr|transfer|frm|from|to|mobile|mb|ib|nip|nibss|own|account|self|web|pymt|ref|-)$/i.test(w) &&
        !/\d{4,}/.test(w) &&
        !(w.length >= 10 && /\d/.test(w)),
    );

  if (TRANSFER_WORDS.test(value)) {
    // "TRF//FRM DERRICK ... TO DER": transfer wording plus nothing name-like besides the holder.
    if (rest.length === 0 || (rest.length === 1 && rest[0].length <= 4)) return 'own_transfer';
    return null;
  }
  // "GFS DERRICK ONYEKACHI MADUMER <id>": a short provider code, then the holder's own name, no other party.
  // Usually funding the holder's own wallet, but "KFC DERRICK ..." would look the same, so it needs a confirmation.
  if (rest.length === 1 && rest[0].length <= 5 && !/^(?:pos|atm|web|pymt|card|purchase|payment|charge|fee|sms|vat)$/i.test(rest[0])) {
    return 'own_transfer_inferred';
  }
  return null;
}

function groupPairs(pairs: Pair[]): Partial<Record<LabelField, Pair[]>> {
  const out: Partial<Record<LabelField, Pair[]>> = {};
  for (const p of pairs) {
    const f = classifyLabel(p.label);
    if (!f) continue;
    (out[f] ??= []).push(p);
  }
  return out;
}

/** Lower = better merchant source. A named payee beats a free-text description. */
function merchantRank(label: string): number {
  const n = normalizeLabel(label);
  if (/merchant|payee|beneficiary|recipient|receiver|comercio|establecimiento|estabelecimento|favorecido|commerçant|bénéficiaire|händler|empfänger|esercente|begunstigde|penerima|利用先|加盟店|التاجر|المستفيد/.test(n)) return 0;
  if (/sender|payer|from|auftraggeber|pagador|émetteur/.test(n)) return 1;
  if (/description|narration|narrative|details|remark|particulars|concepto|descripción|descrição|libellé|verwendungszweck|buchungstext|causale|omschrijving|keterangan|摘要/.test(n)) return 2;
  return 3;
}

function preferMonthFirst(ctx: MoneyContext): boolean {
  // Month-first dates are essentially a US (and a few neighbours) habit.
  const tld = ctx.tld?.split('.').pop();
  return (ctx.statedCurrency === 'USD' && (!tld || tld === 'com' || tld === 'us')) || tld === 'us';
}

const NON_TX_SUBJECT =
  /\b(otp|one[- ]time (?:password|pin|code)|verification code|security code|passcode|statement|e-?statement|newsletter|promo(?:tion)?|offer|webinar|survey|feedback|rate your|update your|password|login alert|sign[- ]in|new device|terms and conditions|privacy)\b|código de verificación|code de vérification|bestätigungscode|kontoauszug|extrato|relevé/i;


function looksNonTransactional(subject: string, text: string): boolean {
  if (!NON_TX_SUBJECT.test(subject)) return false;
  // "Statement" or "offer" in the subject, but the body still reads like a single transaction alert? Keep it.
  return !/\b(has been|was|were)\s+(debited|credited|charged)\b|\byou (spent|paid|received|sent)\b/i.test(text);
}

const BALANCE_WORDS = /(balance|bal\.?|avl|avail(?:able)?|ledger|saldo(?: disponível| disponible)?|solde|kontostand|残高|الرصيد|baki|limit|credit line)(?:\s+(?:is|was|of|now|remains|:))*[\s:=]*$/i;
const TX_NEAR_WORDS =
  /(debit(?:ed)?|credit(?:ed)?|spent|spend|purchase(?: of)?|paid|payment(?: of)?|charged?|withdraw(?:n|al)(?: of)?|sent|received|receive|deposit(?:ed)?(?: of)?|refund(?:ed)?(?: of)?|transfer(?:red)?(?: of)?|amount|amt|for|of|cargo(?: de)?|compra(?: de| por)?|abono(?: de)?|pago(?: de)?|por|de|pix de|recebeu|zahlung(?: von)?|betrag|über|paiement(?: de)?|achat(?: de)?|montant|virement(?: de)?|confirmed\.?|paid|利用金額|金額)[\s:]*$/i;

function isNear(text: string, index: number, re: RegExp, window: number): boolean {
  return re.test(text.slice(Math.max(0, index - window), index).replace(/\s+/g, ' '));
}

function pickTransactionAmount(text: string, money: Money[]): Money | undefined {
  let best: { m: Money; score: number } | undefined;
  for (const m of money) {
    let score = 0;
    if (isNear(text, m.index, BALANCE_WORDS, 30)) score -= 10;
    if (/(fee|charge|commission|vat|tax|levy|limit)[\s:]*(of\s*)?$/i.test(text.slice(Math.max(0, m.index - 20), m.index))) score -= 3;
    if (isNear(text, m.index, TX_NEAR_WORDS, 30)) score += 5;
    if (m.sign != null) score += 1;
    score -= m.index / 5000; // earlier is slightly better
    if (!best || score > best.score) best = { m, score };
  }
  return best && best.score > -5 ? best.m : undefined;
}

const PREPS =
  /(?:^|\s)(at|@|to|from|with|in|chez|bei|an|von|en|em|para|de|paid to|sent to|received from|towards)\s+/gi;
const STOP =
  // English plus the verbs and prepositions that follow a merchant name in other languages:
  // fr "a été / est / le", es "ha sido / fue / el", pt "foi / em / às", de "wurde / ist / am", it "è stato", nl "werd", id "telah"
  /\s+(?:on|at|using|via|with|ref|reference|date|card|from your|in your|has|was|is|available|avl|new|into|a été|a ete|est|le|ha sido|se ha|fue|el|foi|em|às|wurde|ist|am|vom|è stato|e stato|werd|telah|pada)(?=\s|$)|\s+\d{1,2}[/.-]\d|[.;,\n(]\s|[;,\n(]|\.$|$/i;
/** Words that mean the "merchant" we found is really the user's own account or card. */
const NOT_A_MERCHANT = /^(?:your|my|the)?\s*(?:account|acct|a\/c|card|chequing|checking|savings|cheque|wallet)\b|^(?:you|your)$/i;

function merchantNearAmount(text: string, money: Money, noise: string[]): string | undefined {
  // Look after the amount, clause by clause: "debited from your account XX42 at CARREFOUR on ..."
  const after = text.slice(money.end, money.end + 160).split(/(?<=[.!?])\s|\n/)[0];
  for (const m of after.matchAll(PREPS)) {
    const rest = after.slice((m.index ?? 0) + m[0].length);
    const cand = rest.slice(0, rest.search(STOP) >= 0 ? rest.search(STOP) : rest.length).trim();
    if (!cand || NOT_A_MERCHANT.test(cand)) continue;
    const cleaned = cleanMerchant(cand, noise);
    if (cleaned && !/^\d+$/.test(cleaned) && !NOT_A_MERCHANT.test(cleaned)) return cleaned;
  }
  // "STARBUCKS charged $5.20" / "Paid to JAVA HOUSE: Ksh 500"
  const before = text.slice(Math.max(0, money.index - 80), money.index);
  const b = before.match(/(?:at|to|from|chez|bei|en|em)\s+([A-Z0-9][A-Z0-9&'.\- *]{2,50})[\s:,-]*(?:for|of|charged|debited)?\s*$/);
  if (b) return cleanMerchant(b[1], noise);
  return undefined;
}

const DEBIT_WORDS =
  /\b(debit(?:ed)?|dr|spent|spend|purchase[ds]?|paid|charged?|withdraw(?:n|al)|sent|transfer(?:red)? to|outgoing|outward|pos|atm|card payment|you made an? (?:\S+ )?(?:transaction|purchase|payment)|transaction (?:with|at)|card was used|used your card|authori[sz]ed|approved)\b|cargo|compra|retiro|pago (realizado|con)|débito|debito|abbuchung|lastschrift|belastung|achat|paiement|retrait|prélèvement|pagamento|saque|enviad[oa]|addebito|afschrijving|pembelian|dikurangi|umetuma|paid to|ご利用|引落|出金|خصم/i;
const CREDIT_WORDS =
  /\b(credit(?:ed)?(?! card)|cr|received|receive|deposit(?:ed)?|refund(?:ed)?|reversal|reversed|incoming|inward|salary|payroll)\b|abono|depósito|deposito|recibid[oa]|recebeu|recebid[oa]|crédito(?! de)|gutschrift|eingang|zahlungseingang|crédit(?! de)|virement reçu|reçu|accredito|ricevut[oa]|bijschrijving|bijgeschreven|ontvangen|diterima|masuk|umepokea|入金|إيداع/i;

function typeFromWords(s: string, weight: number): TxType | null {
  const d = s.search(DEBIT_WORDS);
  const c = s.search(CREDIT_WORDS);
  if (d < 0 && c < 0) return null;
  if (c < 0) return 'debit';
  if (d < 0) return 'credit';
  return weight && d <= c ? 'debit' : 'credit';
}

function typeFromText(subject: string, body: string): TxType | null {
  return typeFromWords(subject, 1) ?? typeFromWords(body.slice(0, 600), 1);
}

const MASK_RE =
  /(?:ending(?:\s+in|\s+with)?|ends?\s+(?:in|with)|terminad[ao]\s+en|final(?:izado)?\s+(?:em|en)|se terminant par|endend auf|[x*•.]{2,}|a\/c(?:\s*no\.?)?\s*[x*•.]*|acct?\.?\s*(?:no\.?)?\s*[x*•.]*|account\s*(?:no\.?|number)?\s*[x*•.]*|card\s*(?:no\.?)?\s*[x*•.]*|tarjeta\s*[x*•.]*|cartão\s*[x*•.]*|carte\s*[x*•.]*|karte\s*[x*•.]*)\s*(\d{3,4})\b(?!\s*[.,]\d)/i;

function accountMask(s: string): string | undefined {
  return s.match(MASK_RE)?.[1];
}

export type { Field };
