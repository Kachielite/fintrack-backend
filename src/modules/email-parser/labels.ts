/**
 * The label dictionary: maps the many ways banks name a field to one canonical field.
 * This is data, not parsing logic. When a bank uses a label we haven't seen,
 * the fix is one new entry here, not a new regex template.
 *
 * Patterns are tested against the normalized label (lowercased, punctuation and
 * extra spaces removed) and must match the whole label.
 */
export type LabelField =
  | 'amount'
  | 'currency'
  | 'type'
  | 'merchant'
  | 'date'
  | 'balance'
  | 'account'
  | 'reference'
  | 'self'
  | 'ignore';

const DICT: Record<LabelField, string[]> = {
  // Checked first: a label like "available balance amount" must not become the amount.
  balance: [
    '(current |available |avail |avl |ledger |closing |new |book |cleared |account )?(bal|balance)( amount| after transaction)?',
    'saldo( disponible| disponível| atual| actual| contable| dopo)?', // es, pt, it, de
    'solde( disponible)?', // fr
    'kontostand|verfügbarer betrag', // de
    'beschikbaar saldo', // nl
    '残高|ご利用可能額', // ja
    'الرصيد( المتاح)?', // ar
    'baki', // ms
  ],
  amount: [
    '(transaction |txn |trans |debit |credit |payment |purchase |transfer |total |charged |withdrawal )?(amount|amt)( debited| credited| charged| paid| transferred)?',
    '(the )?sum',
    'value',
    'importe|monto|valor( da compra| de la compra)?', // es, pt
    'montant', // fr
    'betrag|umsatz', // de
    'bedrag', // nl
    'importo', // it
    'jumlah|nominal', // id/ms
    'kiasi', // sw
    '(ご)?利用金額|金額|引落金額', // ja
    'المبلغ', // ar
  ],
  currency: ['currency|ccy|moneda|moeda|devise|währung|valuta|通貨|العملة'],
  type: [
    '(transaction |txn )?type|dr ?/ ?cr|nature of transaction',
    'tipo( de (transacción|operación|transação|movimiento))?',
    'type (de |d)?opération',
    'buchungsart|umsatzart',
    'jenis transaksi',
    '取引種別',
  ],
  merchant: [
    '(merchant|payee|beneficiary|recipient|receiver|sender|payer|counterparty|paid to|sent to|received from|from|to)( name| account name)?',
    '(transaction )?(description|narration|narrative|details|remarks?|particulars|memo|purpose)',
    'merchant details|terminal( name)?|location|where',
    'comercio|establecimiento|beneficiario|destinatario|concepto|descripción', // es
    'estabelecimento|favorecido|recebedor|pagador|descrição|loja', // pt
    'commerçant|bénéficiaire|libellé|émetteur', // fr
    'händler|empfänger|auftraggeber|verwendungszweck|buchungstext|zahlungsempfänger', // de
    'esercente|beneficiario|causale', // it
    'begunstigde|omschrijving|tegenrekening naam', // nl
    'penerima|keterangan|merchant', // id/ms
    '(ご)?利用先|加盟店|摘要', // ja
    'التاجر|المستفيد', // ar
  ],
  date: [
    '(transaction |txn |trans |value |posting |booking |effective |payment |purchase )?(date|time|date and time|date & time|date/time|date time)( of transaction)?',
    'time of transaction|transaction datetime|when',
    'fecha( de (operación|la operación|transacción|compra))?|fecha y hora', // es
    'data( da (transação|compra|operação))?|data e hora|data operazione', // pt, it
    "date (de l'opération|d'opération|de valeur)|le", // fr
    'buchungsdatum|datum|wertstellung|valuta datum', // de, nl
    'tanggal|tarikh|waktu', // id/ms
    'tarehe', // sw
    '(ご)?利用日(時)?|取引日', // ja
    'التاريخ', // ar
  ],
  account: [
    '(your |from |to |debit |credit |source )?(account|acct|a/c|ac|card)( number| no| num| ending( in)?)?',
    'cuenta|tarjeta|conta|cartão|compte|carte|konto|karte|iban|rekening|kartu|口座|カード|الحساب|البطاقة',
  ],
  reference: [
    '(transaction |txn |payment |upi |rrn |session )?(reference|ref|ref no|reference number|id|number|no)',
    'rrn|stan|auth(orisation|orization)? code|approval code|document number|confirmation( code| number)?',
    'referencia|referência|référence|referenz|riferimento|referensi|参照番号|المرجع',
  ],
  // The account holder's own name. Never a merchant; read only so it can be removed from descriptions.
  self: [
    '(account|acct|a/c|card) ?(name|holder|holder name)|customer name|name on card|account holder',
    'titular|nom du titulaire|titulaire|kontoinhaber|intestatario|rekeninghouder|nama nasabah|口座名義',
  ],
  ignore: ['(your |transaction |home |account |originating |domiciled )?branch( name| code| address)?|sort code|routing|swift|bic|phone|email|address|ifsc|channel|status'],
};

const ORDER: LabelField[] = [
  'self',
  'balance',
  'ignore',
  'currency',
  'type',
  'reference',
  'account',
  'amount',
  'date',
  'merchant',
];

const COMPILED = ORDER.map((field) => ({
  field,
  re: new RegExp(`^(?:${DICT[field].join('|')})$`, 'iu'),
}));

export function normalizeLabel(label: string): string {
  return label
    .normalize('NFKC')
    .replace(/[:：*#•·|]+/g, ' ')
    .replace(/[()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function classifyLabel(label: string): LabelField | null {
  const n = normalizeLabel(label);
  if (!n || n.length > 40) return null;
  for (const { field, re } of COMPILED) if (re.test(n)) return field;
  return null;
}

/** True if this text looks like a label we know (used to pair "label on one line, value on the next"). */
export function isKnownLabel(text: string): boolean {
  return classifyLabel(text) !== null;
}
