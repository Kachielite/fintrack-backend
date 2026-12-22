import { injectable, inject } from 'tsyringe';
import OpenAI from 'openai';
import { CONSTANTS } from '@/common/configuration/constants';
import { InternalServerException } from '@/common/exception';
import logger from '@/common/lib/logger';
import { IAiUsageRepository } from '@/modules/admin/admin.repository';

/**
 * The AI calls Vela still makes, all user-initiated or minimal:
 * - statement upload: reading transactions from a PDF/text statement, and
 *   working out a CSV's columns;
 * - category fallback: picking a category from a merchant NAME only, when no
 *   learned or keyword rule matched. Email content never goes to AI.
 * Moved out of the retired parser-rule module.
 */

export interface CsvColumnMapping {
  dateColumn: string;
  dateFormat: string | null;
  merchantColumn: string;
  amountMode: 'single_signed' | 'single_unsigned_with_type' | 'debit_credit_split';
  amountColumn: string | null;
  typeColumn: string | null;
  debitColumn: string | null;
  creditColumn: string | null;
  currencyColumn: string | null;
  defaultCurrency: string | null;
  referenceColumn: string | null;
  balanceColumn: string | null;
}

export interface ExtractedStatementTransaction {
  date: string;
  merchant: string;
  amount: number;
  transactionType: 'debit' | 'credit';
  currency: string | null;
  reference: string | null;
  balance: number | null;
}

export interface IAiAssistService {
  inferCategoryFromText(merchant: string, description: string, allowedCategories: string[]): Promise<string | null>;
  detectCsvMapping(headers: string[], sampleRows: Record<string, string>[]): Promise<CsvColumnMapping | null>;
  extractTransactionsFromDocument(text: string, defaultCurrency: string): Promise<ExtractedStatementTransaction[] | null>;
}

@injectable()
class AiAssistService implements IAiAssistService {
  private openai: OpenAI;

  constructor(@inject('IAiUsageRepository') private aiUsageRepository: IAiUsageRepository) {
    this.openai = new OpenAI({ apiKey: CONSTANTS.OPENAI_API_KEY });
  }

  async inferCategoryFromText(
    merchant: string,
    description: string,
    allowedCategories: string[],
  ): Promise<string | null> {
    try {
      const allowed = Array.from(new Set(allowedCategories.map((s) => s.toLowerCase().trim()).filter(Boolean)));
      if (allowed.length === 0) return null;

      const response = await this.openai.chat.completions.create({
        model: CONSTANTS.OPENAI_MODEL_CLASSIFY,
        messages: [
          {
            role: 'system',
            content:
              'You classify a financial transaction category from merchant/description text. Return JSON only.',
          },
          {
            role: 'user',
            content: `Merchant: ${merchant || 'unknown'}
Description: ${description || 'unknown'}

Allowed category slugs:
${allowed.join(', ')}

Return JSON in this format:
{ "category": "<one allowed slug>" }

If none confidently matches, return:
{ "category": null }`,
          },
        ],
        response_format: { type: 'json_object' },
      });

      if (response.usage) {
        this.aiUsageRepository.log({
          operation: 'infer_category',
          promptTokens: response.usage.prompt_tokens,
          completionTokens: response.usage.completion_tokens,
          totalTokens: response.usage.total_tokens,
          modelUsed: CONSTANTS.OPENAI_MODEL_CLASSIFY,
        }).catch(() => null);
      }

      const raw = JSON.parse(response.choices[0].message.content || '{}');
      const category = String(raw.category || '').toLowerCase().trim();
      if (!category) return null;
      return allowed.includes(category) ? category : null;
    } catch (error) {
      if (this.isRateLimitError(error)) {
        logger.warn('Rate-limited while inferring category from merchant/description');
        return null;
      }
      logger.error(`Error inferring category from merchant/description - ${error}`);
      return null;
    }
  }

  async detectCsvMapping(
    headers: string[],
    sampleRows: Record<string, string>[],
  ): Promise<CsvColumnMapping | null> {
    try {
      if (headers.length === 0) return null;
      const sample = sampleRows
        .slice(0, 5)
        .map((row) => JSON.stringify(row))
        .join('\n');

      const response = await this.openai.chat.completions.create({
        model: CONSTANTS.OPENAI_MODEL_TEMPLATE,
        messages: [
          {
            role: 'system',
            content: `You analyze the structure of a CSV export of bank/financial transactions and identify which columns hold which data. Return JSON only.

Bank statement CSVs vary widely:
- Amount may be a single signed column (negative = debit), a single unsigned column paired with a type/direction column (e.g. "Debit"/"Credit" or "DR"/"CR"), or split into two separate columns (one for debits/withdrawals, one for credits/deposits).
- Dates can be in many formats — infer the day/month/year order and separator from the sample values.
- Not every CSV has a currency, reference, or balance column — these are optional. When there's no per-row currency column, look for a currency hint elsewhere — a symbol or code embedded in a column header (e.g. "Amt (NGN)", "Amount ($)") or in the sample values themselves — and report it as a single default currency for the whole file.
- If the file clearly isn't transaction data (e.g. it's something else entirely), set confident to false.`,
          },
          {
            role: 'user',
            content: `Column headers: ${JSON.stringify(headers)}

Sample rows (JSON, one per line):
${sample}

Return JSON in this exact format:
{
  "date_column": "<exact header name for the transaction date>",
  "date_format": "<a pattern like DD/MM/YYYY, MM/DD/YYYY, or YYYY-MM-DD describing the sample values, or null if unclear>",
  "merchant_column": "<exact header name for description/merchant/narration>",
  "amount_mode": "single_signed" | "single_unsigned_with_type" | "debit_credit_split",
  "amount_column": "<exact header name, or null>",
  "type_column": "<exact header name for a debit/credit indicator, or null>",
  "debit_column": "<exact header name for the debit/withdrawal amount column, or null>",
  "credit_column": "<exact header name for the credit/deposit amount column, or null>",
  "currency_column": "<exact header name, or null if not present>",
  "default_currency": "<ISO 4217 code guessed from header names/symbols/sample values when there's no currency_column, or null if you can't tell>",
  "reference_column": "<exact header name, or null>",
  "balance_column": "<exact header name, or null>",
  "confident": <true if this mapping is correct, false if the file doesn't look like transaction data>
}

Every column name in your response must exactly match one of the given headers, or be null.`,
          },
        ],
        response_format: { type: 'json_object' },
      });

      if (response.usage) {
        this.aiUsageRepository.log({
          operation: 'detect_csv_mapping',
          promptTokens: response.usage.prompt_tokens,
          completionTokens: response.usage.completion_tokens,
          totalTokens: response.usage.total_tokens,
          modelUsed: CONSTANTS.OPENAI_MODEL_TEMPLATE,
        }).catch(() => null);
      }

      const raw = JSON.parse(response.choices[0].message.content || '{}');
      if (!raw.confident) return null;

      const headerSet = new Set(headers);
      const resolveColumn = (value: unknown): string | null =>
        typeof value === 'string' && headerSet.has(value) ? value : null;

      const dateColumn = resolveColumn(raw.date_column);
      const merchantColumn = resolveColumn(raw.merchant_column);
      const amountColumn = resolveColumn(raw.amount_column);
      const debitColumn = resolveColumn(raw.debit_column);
      const creditColumn = resolveColumn(raw.credit_column);
      const amountMode: CsvColumnMapping['amountMode'] =
        raw.amount_mode === 'debit_credit_split' || raw.amount_mode === 'single_unsigned_with_type'
          ? raw.amount_mode
          : 'single_signed';

      if (!dateColumn || !merchantColumn) return null;
      if (amountMode === 'debit_credit_split' && !debitColumn && !creditColumn) return null;
      if (amountMode !== 'debit_credit_split' && !amountColumn) return null;

      return {
        dateColumn,
        dateFormat: typeof raw.date_format === 'string' ? raw.date_format : null,
        merchantColumn,
        amountMode,
        amountColumn,
        typeColumn: resolveColumn(raw.type_column),
        debitColumn,
        creditColumn,
        currencyColumn: resolveColumn(raw.currency_column),
        defaultCurrency:
          typeof raw.default_currency === 'string' && /^[A-Za-z]{3}$/.test(raw.default_currency)
            ? raw.default_currency.toUpperCase()
            : null,
        referenceColumn: resolveColumn(raw.reference_column),
        balanceColumn: resolveColumn(raw.balance_column),
      };
    } catch (error) {
      if (this.isRateLimitError(error)) {
        logger.warn('Rate-limited while detecting CSV column mapping');
        throw new InternalServerException('OpenAI rate limit reached while analyzing CSV');
      }
      logger.error(`Error detecting CSV column mapping - ${error}`);
      return null;
    }
  }

  /**
   * Bank statement PDFs/Word docs rarely extract as clean tabular text, so
   * unlike CSV/Excel (deterministic column-index parsing after one mapping
   * call) this reads every transaction line directly out of the raw text in
   * a single AI call. Returns null only on a hard failure (API/parse error);
   * a document with no recognizable transactions returns an empty array.
   */
  async extractTransactionsFromDocument(
    text: string,
    defaultCurrency: string,
  ): Promise<ExtractedStatementTransaction[] | null> {
    try {
      const trimmed = text.trim();
      if (!trimmed) return [];

      const response = await this.openai.chat.completions.create({
        model: CONSTANTS.OPENAI_MODEL_EXTRACTION,
        messages: [
          {
            role: 'system',
            content: `You extract every individual transaction line from bank statement text that was already extracted from a PDF or Word document, so spacing/line breaks may be irregular or tables may have collapsed into run-on lines. Return JSON only.

Rules:
- Extract EVERY transaction line visible in the text — do not summarize, deduplicate, or skip any.
- Never invent a transaction that isn't clearly present in the text.
- If you can't confidently read a line's date or amount, omit that line rather than guessing.
- Amounts are always positive numbers; sign is expressed separately via transaction_type.
- Ignore statement headers/footers, running totals, page numbers, and marketing text — only real transaction lines.`,
          },
          {
            role: 'user',
            content: `Default currency (use only when a line doesn't show its own currency): ${defaultCurrency}

Statement text:
${trimmed.substring(0, 20000)}

Return JSON in this exact format:
{
  "transactions": [
    {
      "date": "<ISO 8601 date or datetime, e.g. 2024-01-15>",
      "merchant": "<description/narration/counterparty, cleaned up>",
      "amount": <positive number, no currency symbols or commas>,
      "transaction_type": "debit" | "credit",
      "currency": "<ISO 4217 code if shown for this line, else null>",
      "reference": "<transaction reference/ID if present, else null>",
      "balance": <running balance after this line if shown, else null>
    }
  ]
}

If the text has no recognizable transactions, return { "transactions": [] }.`,
          },
        ],
        response_format: { type: 'json_object' },
      });

      if (response.usage) {
        this.aiUsageRepository.log({
          operation: 'extract_statement_document',
          promptTokens: response.usage.prompt_tokens,
          completionTokens: response.usage.completion_tokens,
          totalTokens: response.usage.total_tokens,
          modelUsed: CONSTANTS.OPENAI_MODEL_EXTRACTION,
        }).catch(() => null);
      }

      const raw = JSON.parse(response.choices[0].message.content || '{}');
      if (!Array.isArray(raw.transactions)) return [];

      const results: ExtractedStatementTransaction[] = [];
      for (const item of raw.transactions) {
        const amount = Number(item?.amount);
        const date = typeof item?.date === 'string' ? item.date : '';
        const merchant = typeof item?.merchant === 'string' ? item.merchant.trim() : '';
        const transactionType = item?.transaction_type === 'credit' ? 'credit' : 'debit';
        if (!date || !merchant || !isFinite(amount) || amount <= 0) continue;

        results.push({
          date,
          merchant,
          amount,
          transactionType,
          currency: typeof item?.currency === 'string' && item.currency.trim() ? item.currency.trim() : null,
          reference: typeof item?.reference === 'string' && item.reference.trim() ? item.reference.trim() : null,
          balance: item?.balance != null && isFinite(Number(item.balance)) ? Number(item.balance) : null,
        });
      }
      return results;
    } catch (error) {
      if (this.isRateLimitError(error)) {
        logger.warn('Rate-limited while extracting transactions from document text');
        throw new InternalServerException('OpenAI rate limit reached while analyzing this document');
      }
      logger.error(`Error extracting transactions from document text - ${error}`);
      return null;
    }
  }

  private isRateLimitError(error: unknown): boolean {
    const e = error as { status?: number; message?: string };
    return e?.status === 429 || (e?.message || '').includes('429');
  }
}

export default AiAssistService;
