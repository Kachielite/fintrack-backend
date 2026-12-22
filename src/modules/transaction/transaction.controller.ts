import { inject, injectable } from 'tsyringe';
import express, { Request } from 'express';
import {
  BaseController,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  RawResponse,
} from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import TransactionService, { ITransactionService } from './transaction.service';
import {
  CorrectTransactionSchema,
  TransactionQuerySchema,
  TransactionSummaryQuerySchema,
  ChartDataQuerySchema,
  ChartDataQueryDTO,
  CorrectTransactionDTO,
  TransactionQueryDTO,
  BulkCategorySchema,
  BulkCategoryDTO,
  MarkTransferSchema,
  MarkTransferDTO,
  UnmarkTransferSchema,
  UnmarkTransferDTO,
  CreateManualTransactionSchema,
  CreateManualTransactionDTO,
} from './transaction.dto';
import { IAuthenticatedRequest } from '@/common/types/interface';
import { BadRequestException } from '@/common/exception';
import { statementUpload } from '@/middleware/statement-upload.middleware';

@injectable()
@Controller('/transactions')
class TransactionController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.TRANSACTION) router: express.Router,
    @inject(TransactionService) private readonly service: ITransactionService,
  ) {
    super(router);
  }

  /**
   * @swagger
   * /transactions:
   *   get:
   *     tags: [Transactions]
   *     summary: List transactions with filters and pagination
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: query
   *         name: page
   *         schema:
   *           type: integer
   *           default: 1
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *       - in: query
   *         name: category
   *         schema:
   *           type: string
   *         description: Comma-separated list for multi-select (e.g. "groceries,transport")
   *         example: groceries
   *       - in: query
   *         name: currency
   *         schema:
   *           type: string
   *         description: Comma-separated list for multi-select (e.g. "NGN,USD")
   *         example: NGN
   *       - in: query
   *         name: bank_id
   *         schema:
   *           type: string
   *         description: Comma-separated list of bank IDs for multi-select (e.g. "1,2")
   *       - in: query
   *         name: account_id
   *         schema:
   *           type: string
   *         description: Comma-separated list of account IDs for multi-select (e.g. "1,2")
   *       - in: query
   *         name: status
   *         schema:
   *           type: string
   *           example: verified
   *       - in: query
   *         name: date_from
   *         schema:
   *           type: string
   *           format: date-time
   *       - in: query
   *         name: date_to
   *         schema:
   *           type: string
   *           format: date-time
   *       - in: query
   *         name: search
   *         schema:
   *           type: string
   *           example: Shoprite
   *       - in: query
   *         name: transaction_type
   *         schema:
   *           type: string
   *           enum: [debit, credit]
   *         description: debit for money out, credit for money in
   *       - in: query
   *         name: amount_min
   *         schema:
   *           type: number
   *           minimum: 0
   *         description: Inclusive lower bound on the amount in the user's reference currency (refAmount), sign ignored
   *       - in: query
   *         name: amount_max
   *         schema:
   *           type: number
   *           minimum: 0
   *         description: Inclusive upper bound on the amount in the user's reference currency (refAmount), sign ignored
   *     responses:
   *       '200':
   *         description: Paginated list of transactions
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/PaginatedTransactions'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/', { validate: { query: TransactionQuerySchema } })
  async listTransactions(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    return await this.service.listTransactions(userId, req.query as unknown as TransactionQueryDTO);
  }

  /**
   * @swagger
   * /transactions:
   *   post:
   *     tags: [Transactions]
   *     summary: Create a transaction directly (manual entry, bypassing email ingestion)
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             $ref: '#/components/schemas/CreateManualTransaction'
   *     responses:
   *       '201':
   *         description: The created transaction
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/Transaction'
   *       '400':
   *         $ref: '#/components/responses/BadRequest'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Post('/', { validate: CreateManualTransactionSchema, statusCode: 201 })
  async createManualTransaction(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    return await this.service.createManualTransaction(userId, req.body as CreateManualTransactionDTO);
  }

  /**
   * @swagger
   * /transactions/import:
   *   post:
   *     tags: [Transactions]
   *     summary: Bulk-import transactions from an uploaded bank statement (CSV, Excel .xlsx, PDF, or Word .docx)
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         multipart/form-data:
   *           schema:
   *             type: object
   *             required: [file]
   *             properties:
   *               file:
   *                 type: string
   *                 format: binary
   *                 description: The statement file. Supported types — CSV, XLSX, PDF, DOCX. Max 20MB.
   *               account_id:
   *                 type: string
   *                 description: >
   *                   Existing account to import into — its currency is used as
   *                   the fallback for rows with no detectable currency (instead
   *                   of the user's reference currency). Mutually exclusive with
   *                   currency/bank_id.
   *               currency:
   *                 type: string
   *                 description: >
   *                   Create/reuse an account with this currency to import into
   *                   (e.g. for a statement with no currency column, like M-Pesa).
   *                   Mutually exclusive with account_id.
   *               bank_id:
   *                 type: string
   *                 description: Optional bank to associate with a newly created account (only used alongside currency).
   *               label:
   *                 type: string
   *                 description: Optional label for a newly created account (only used alongside currency).
   *               account_number:
   *                 type: string
   *                 description: >
   *                   Optional account number for a newly created account (only used
   *                   alongside currency). Distinguishes two accounts at the same bank
   *                   in the same currency (checking vs. savings); without it they'd
   *                   dedupe into a single account.
   *     description: >
   *       Validates and parses the file synchronously (bad/unreadable files are
   *       rejected here, with a 400), then processes and imports the actual
   *       transactions in the background. Poll for new transactions or watch
   *       for an `import_complete` / `import_failed` notification instead of
   *       expecting a result in this response.
   *     responses:
   *       '202':
   *         description: File validated and accepted; import is running in the background
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/ImportQueued'
   *       '400':
   *         $ref: '#/components/responses/BadRequest'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Post('/import', { middleware: [statementUpload], statusCode: 202 })
  async importTransactions(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file) {
      throw new BadRequestException('No file was uploaded. Attach a file under the "file" field.');
    }

    const body = req.body as {
      account_id?: string;
      currency?: string;
      bank_id?: string;
      label?: string;
      account_number?: string;
    };
    const accountId = body.account_id ? parseInt(body.account_id, 10) : undefined;
    const currency = body.currency?.trim() || undefined;
    const bankId = body.bank_id ? parseInt(body.bank_id, 10) : undefined;
    const label = body.label?.trim() || undefined;
    const accountNumber = body.account_number?.trim() || undefined;
    if (accountId !== undefined && currency !== undefined) {
      throw new BadRequestException('Provide either account_id or currency, not both.');
    }

    const prepared = await this.service.prepareStatementImport(
      userId,
      {
        buffer: file.buffer,
        mimetype: file.mimetype,
        originalName: file.originalname,
      },
      accountId !== undefined || currency !== undefined
        ? { accountId, currency, bankId, label, accountNumber }
        : undefined,
    );
    await this.service.enqueueStatementImport(userId, prepared);
    return {
      status: 'processing',
      message: "Your statement is being imported — we'll notify you when it's done.",
    };
  }

  /**
   * @swagger
   * /transactions/summary:
   *   get:
   *     tags: [Transactions]
   *     summary: Monthly spending summary with category and currency breakdown
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: query
   *         name: year
   *         schema:
   *           type: integer
   *           example: 2026
   *       - in: query
   *         name: month
   *         schema:
   *           type: integer
   *           minimum: 1
   *           maximum: 12
   *           example: 5
   *     responses:
   *       '200':
   *         description: Transaction summary for the specified month
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/TransactionSummary'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/summary', { validate: { query: TransactionSummaryQuerySchema } })
  async getSummary(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const query = req.query as any;
    return await this.service.getSummary(userId, query.year, query.month);
  }

  /**
   * @swagger
   * /transactions/unverified:
   *   get:
   *     tags: [Transactions]
   *     summary: List transactions pending user verification
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '200':
   *         description: List of unverified transactions
   *         content:
   *           application/json:
   *             schema:
   *               type: array
   *               items:
   *                 $ref: '#/components/schemas/Transaction'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/unverified')
  async getUnverified(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    return await this.service.getUnverified(userId);
  }

  /**
   * @swagger
   * /transactions/export:
   *   get:
   *     tags: [Transactions]
   *     summary: Download all of the user's transactions as CSV
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '200':
   *         description: CSV file
   *         content:
   *           text/csv:
   *             schema:
   *               type: string
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/export')
  async exportTransactions(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const csv = await this.service.exportTransactionsCsv(userId);
    return new RawResponse(csv, 'text/csv', {
      'Content-Disposition': 'attachment; filename="transactions.csv"',
    });
  }

  @Get('/chart-data', { validate: { query: ChartDataQuerySchema } })
  async getChartData(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const query = req.query as ChartDataQueryDTO;
    return await this.service.getChartData(userId, query.period);
  }

  /**
   * @swagger
   * /transactions/daily-spend:
   *   get:
   *     tags: [Transactions]
   *     summary: Daily spend/income for one explicit month
   *     description: Unlike /chart-data's relative-to-today period, this takes a target year/month so a calendar view can page to any month.
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: query
   *         name: year
   *         schema:
   *           type: integer
   *           example: 2026
   *       - in: query
   *         name: month
   *         schema:
   *           type: integer
   *           minimum: 1
   *           maximum: 12
   *           example: 5
   *     responses:
   *       '200':
   *         description: Month totals plus a daily breakdown, all converted to the user's ref currency at the current exchange rate
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/DailySpendResponse'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/daily-spend', { validate: { query: TransactionSummaryQuerySchema } })
  async getDailySpend(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const query = req.query as any;
    return await this.service.getDailySpend(userId, query.year, query.month);
  }

  /**
   * @swagger
   * /transactions/{id}:
   *   get:
   *     tags: [Transactions]
   *     summary: Get a single transaction
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *           example: 42
   *     responses:
   *       '200':
   *         description: Transaction details
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/Transaction'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/:id')
  async getTransaction(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    return await this.service.getTransaction(id, userId);
  }

  /**
   * @swagger
   * /transactions/{id}:
   *   patch:
   *     tags: [Transactions]
   *     summary: Correct merchant, category, or amount on a transaction
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *           example: 42
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               merchant:
   *                 type: string
   *                 example: Shoprite Ikeja
   *               category:
   *                 type: string
   *                 example: groceries
   *               transaction_type:
   *                 type: string
   *                 example: debit
   *               amount:
   *                 type: number
   *                 example: -5200
   *               note:
   *                 type: string
   *                 nullable: true
   *                 maxLength: 500
   *                 description: The user's note. Empty string or null clears it. A note-only edit keeps the status.
   *                 example: Split with Ada
   *     responses:
   *       '200':
   *         description: Corrected transaction
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/Transaction'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Patch('/bulk-category', { validate: BulkCategorySchema })
  async bulkCorrectCategory(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    return await this.service.bulkCorrectCategory(userId, req.body as BulkCategoryDTO);
  }

  @Patch('/:id', { validate: CorrectTransactionSchema })
  async correctTransaction(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    return await this.service.correctTransaction(id, userId, req.body as CorrectTransactionDTO);
  }

  /**
   * @swagger
   * /transactions/{id}:
   *   delete:
   *     tags: [Transactions]
   *     summary: Delete a transaction
   *     description: >-
   *       Permanently removes the transaction. If it was one leg of a transfer pair,
   *       the other leg stays marked as a transfer and out of totals.
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *           example: 42
   *     responses:
   *       '200':
   *         description: Transaction deleted
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 message:
   *                   type: string
   *                   example: Transaction deleted
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Delete('/:id')
  async deleteTransaction(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    await this.service.deleteTransaction(id, userId);
    return { message: 'Transaction deleted' };
  }

  @Get('/:id/similar')
  async getSimilarTransactions(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    return await this.service.getSimilarTransactions(id, userId);
  }

  /**
   * @swagger
   * /transactions/{id}/mark-transfer:
   *   post:
   *     tags: [Transactions]
   *     summary: Manually mark a transaction as a transfer, excluding it from totals
   *     description: Optionally pair it with the other leg (linked_transaction_id); otherwise it's excluded alone.
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *           example: 42
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               linked_transaction_id:
   *                 type: integer
   *                 example: 43
   *               remember:
   *                 type: boolean
   *                 description: If true, remember this decision for future transactions between the same two accounts.
   *                 example: true
   *     responses:
   *       '200':
   *         description: Updated transaction
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/Transaction'
   *       '400':
   *         $ref: '#/components/responses/BadRequest'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Post('/:id/mark-transfer', { validate: MarkTransferSchema })
  async markTransfer(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    const { linked_transaction_id, remember } = req.body as MarkTransferDTO;
    return await this.service.markTransfer(userId, id, linked_transaction_id, remember);
  }

  /**
   * @swagger
   * /transactions/{id}/unmark-transfer:
   *   post:
   *     tags: [Transactions]
   *     summary: Undo a transfer mark, including it back in totals
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *           example: 42
   *     requestBody:
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               remember:
   *                 type: boolean
   *                 description: If true, remember this decision for future transactions between the same two accounts.
   *                 example: true
   *     responses:
   *       '200':
   *         description: Updated transaction
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/Transaction'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Post('/:id/unmark-transfer', { validate: UnmarkTransferSchema })
  async unmarkTransfer(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    const { remember } = req.body as UnmarkTransferDTO;
    return await this.service.unmarkTransfer(userId, id, remember);
  }

  /**
   * @swagger
   * /transactions/{id}/linked-transaction:
   *   get:
   *     tags: [Transactions]
   *     summary: Fetch the paired leg of a transfer, if any
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: integer
   *           example: 42
   *     responses:
   *       '200':
   *         description: The linked transaction, or null if this transaction isn't paired
   *         content:
   *           application/json:
   *             schema:
   *               nullable: true
   *               allOf:
   *                 - $ref: '#/components/schemas/Transaction'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/:id/linked-transaction')
  async getLinkedTransaction(req: Request) {
    const userId = (req as unknown as IAuthenticatedRequest).user?.id as number;
    const id = parseInt(req.params.id as string, 10);
    return await this.service.getLinkedTransaction(userId, id);
  }
}

export default TransactionController;
