import { inject, injectable } from 'tsyringe';
import express, { Request } from 'express';
import {
  BaseController,
  Controller,
  Get,
  Post,
  Patch,
} from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import { adminAuthMiddleware } from '@/middleware/admin.middleware';
import { IAdminService } from './admin.service';
import {
  AdminDateRangeSchema,
  AdminLoginSchema,
  AdminChangePasswordSchema,
} from './admin.dto';

/**
 * @swagger
 * tags:
 *   name: Admin
 *   description: Internal admin analytics and auth (JWT Bearer required except POST /admin/auth/login)
 */

/**
 * @swagger
 * components:
 *   securitySchemes:
 *     AdminBearer:
 *       type: http
 *       scheme: bearer
 *       bearerFormat: JWT
 */

@injectable()
@Controller('/admin')
class AdminController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.ADMIN) router: express.Router,
    @inject('IAdminService') private service: IAdminService,
  ) {
    // Skip JWT check for the login endpoint only
    router.use((req, _res, next) => {
      if (req.path === '/auth/login' && req.method === 'POST') return next();
      return adminAuthMiddleware(req, _res, next);
    });
    super(router);
  }

  /**
   * @swagger
   * /admin/auth/login:
   *   post:
   *     tags: [Admin]
   *     summary: Admin login — returns a short-lived JWT
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [email, password]
   *             properties:
   *               email: { type: string, format: email }
   *               password: { type: string }
   *     responses:
   *       '200':
   *         description: Admin JWT issued
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminAuthToken'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Post('/auth/login', { validate: AdminLoginSchema })
  async login(req: Request) {
    const { email, password } = req.body as { email: string; password: string };
    const data = await this.service.login(email, password);
    return { success: true, data };
  }

  /**
   * @swagger
   * /admin/auth/logout:
   *   post:
   *     tags: [Admin]
   *     summary: Admin logout — stateless, discard token client-side
   *     security:
   *       - AdminBearer: []
   *     responses:
   *       '200':
   *         description: Logged out
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 success: { type: boolean, example: true }
   *                 message: { type: string, example: 'Logged out.' }
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   */
  @Post('/auth/logout')
  async logout(_req: Request) {
    return { success: true, message: 'Logged out.' };
  }

  /**
   * @swagger
   * /admin/auth/me:
   *   get:
   *     tags: [Admin]
   *     summary: Return the authenticated admin's id and email
   *     security:
   *       - AdminBearer: []
   *     responses:
   *       '200':
   *         description: Admin info
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminMe'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/auth/me')
  async getMe(req: Request) {
    const adminId = (req as any).adminId as number;
    const data = await this.service.getMe(adminId);
    return { success: true, data };
  }

  /**
   * @swagger
   * /admin/auth/me/password:
   *   patch:
   *     tags: [Admin]
   *     summary: Change the authenticated admin's password
   *     security:
   *       - AdminBearer: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [current_password, new_password]
   *             properties:
   *               current_password: { type: string }
   *               new_password: { type: string, minLength: 8 }
   *     responses:
   *       '200':
   *         description: Password changed
   *         content:
   *           application/json:
   *             schema:
   *               type: object
   *               properties:
   *                 success: { type: boolean, example: true }
   *                 message: { type: string, example: 'Password updated.' }
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Patch('/auth/me/password', { validate: AdminChangePasswordSchema })
  async changePassword(req: Request) {
    const adminId = (req as any).adminId as number;
    const { current_password, new_password } = req.body as { current_password: string; new_password: string };
    await this.service.changePassword(adminId, current_password, new_password);
    return { success: true, message: 'Password updated.' };
  }

  /**
   * @swagger
   * /admin/overview:
   *   get:
   *     tags: [Admin]
   *     summary: System-wide overview snapshot
   *     security:
   *       - AdminBearer: []
   *     responses:
   *       '200':
   *         description: Overview stats
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminOverview'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/overview')
  async getOverview(_req: Request) {
    return { success: true, data: await this.service.getOverview() };
  }

  /**
   * @swagger
   * /admin/ingestion/health:
   *   get:
   *     tags: [Admin]
   *     summary: Email ingestion pipeline health
   *     security:
   *       - AdminBearer: []
   *     responses:
   *       '200':
   *         description: Ingestion health stats
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminIngestionHealth'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/ingestion/health')
  async getIngestionHealth(_req: Request) {
    return { success: true, data: await this.service.getIngestionHealth() };
  }

  /**
   * @swagger
   * /admin/ingestion/timeline:
   *   get:
   *     tags: [Admin]
   *     summary: Daily ingestion volumes over a date range
   *     security:
   *       - AdminBearer: []
   *     parameters:
   *       - in: query
   *         name: from
   *         schema: { type: string, format: date-time }
   *       - in: query
   *         name: to
   *         schema: { type: string, format: date-time }
   *     responses:
   *       '200':
   *         description: Ingestion timeline buckets
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminIngestionTimeline'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/ingestion/timeline')
  async getIngestionTimeline(req: Request) {
    const range = AdminDateRangeSchema.parse(req.query);
    return { success: true, data: await this.service.getIngestionTimeline(range) };
  }

  /**
   * @swagger
   * /admin/transactions/volume:
   *   get:
   *     tags: [Admin]
   *     summary: Transaction volume breakdown by bank, currency, and category
   *     security:
   *       - AdminBearer: []
   *     parameters:
   *       - in: query
   *         name: from
   *         schema: { type: string, format: date-time }
   *       - in: query
   *         name: to
   *         schema: { type: string, format: date-time }
   *     responses:
   *       '200':
   *         description: Transaction volume report
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminTransactionVolume'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/transactions/volume')
  async getTransactionVolume(req: Request) {
    const range = AdminDateRangeSchema.parse(req.query);
    return { success: true, data: await this.service.getTransactionVolume(range) };
  }

  /**
   * @swagger
   * /admin/users/stats:
   *   get:
   *     tags: [Admin]
   *     summary: User growth, retention, and onboarding funnel stats
   *     security:
   *       - AdminBearer: []
   *     responses:
   *       '200':
   *         description: User statistics
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminUserStats'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/users/stats')
  async getUserStats(_req: Request) {
    return { success: true, data: await this.service.getUserStats() };
  }

  /**
   * @swagger
   * /admin/ai/usage:
   *   get:
   *     tags: [Admin]
   *     summary: AI token usage and cost breakdown over a date range
   *     security:
   *       - AdminBearer: []
   *     parameters:
   *       - in: query
   *         name: from
   *         schema: { type: string, format: date-time }
   *       - in: query
   *         name: to
   *         schema: { type: string, format: date-time }
   *     responses:
   *       '200':
   *         description: AI usage report
   *         content:
   *           application/json:
   *             schema:
   *               $ref: '#/components/schemas/AdminAiUsage'
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   *       '500':
   *         $ref: '#/components/responses/InternalServerError'
   */
  @Get('/ai/usage')
  async getAiUsage(req: Request) {
    const range = AdminDateRangeSchema.parse(req.query);
    return { success: true, data: await this.service.getAiUsage(range) };
  }
}

export default AdminController;
