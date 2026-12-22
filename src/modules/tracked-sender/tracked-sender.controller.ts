import { inject, injectable } from 'tsyringe';
import express, { Request } from 'express';
import { BaseController, Controller, Delete, Get, Patch, Post } from '@/common/decorators/controller.decorator';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import { IAuthenticatedRequest } from '@/common/types/interface';
import { BadRequestException } from '@/common/exception';
import TrackedSenderService, { ITrackedSenderService } from './tracked-sender.service';
import { AddSenderDTO, AddSenderSchema, PickBanksDTO, PickBanksSchema, UpdateSenderDTO, UpdateSenderSchema } from './tracked-sender.dto';

function userIdOf(req: Request): number {
  return (req as unknown as IAuthenticatedRequest).user?.id as number;
}

function intParam(req: Request, name: string): number {
  const v = parseInt(req.params[name] as string, 10);
  if (!Number.isInteger(v) || v <= 0) throw new BadRequestException(`Invalid ${name}`);
  return v;
}

/**
 * The bank senders whose emails Vela reads for the signed-in user.
 * Email from any other sender is ignored.
 */
@injectable()
@Controller('/tracked-senders')
class TrackedSenderController extends BaseController {
  constructor(
    @inject(ROUTER_TOKENS.TRACKED_SENDER) router: express.Router,
    @inject(TrackedSenderService) private readonly service: ITrackedSenderService,
  ) {
    super(router);
  }

  /**
   * @swagger
   * /tracked-senders:
   *   get:
   *     tags: [Tracked Senders]
   *     summary: List the bank senders Vela reads email from for this user
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       '200':
   *         description: Tracked senders, oldest first
   *       '401':
   *         $ref: '#/components/responses/Unauthorized'
   */
  @Get('/')
  async list(req: Request) {
    return await this.service.listSenders(userIdOf(req));
  }

  /**
   * @swagger
   * /tracked-senders/banks:
   *   post:
   *     tags: [Tracked Senders]
   *     summary: Track every known alert sender of the picked banks
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [bank_ids]
   *             properties:
   *               bank_ids:
   *                 type: array
   *                 items: { type: integer }
   *                 example: [1, 4]
   *     responses:
   *       '201':
   *         description: The user's full tracked-sender list
   *       '400':
   *         $ref: '#/components/responses/BadRequest'
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   */
  @Post('/banks', { validate: PickBanksSchema, statusCode: 201 })
  async pickBanks(req: Request) {
    const { bank_ids } = req.body as PickBanksDTO;
    return await this.service.pickBanks(userIdOf(req), bank_ids);
  }

  /**
   * @swagger
   * /tracked-senders/banks/{bankId}:
   *   delete:
   *     tags: [Tracked Senders]
   *     summary: Stop tracking every sender of a bank
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: bankId
   *         required: true
   *         schema: { type: integer }
   *     responses:
   *       '200':
   *         description: Removed
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   */
  @Delete('/banks/:bankId')
  async removeBank(req: Request) {
    return await this.service.removeBank(userIdOf(req), intParam(req, 'bankId'));
  }

  /**
   * @swagger
   * /tracked-senders:
   *   post:
   *     tags: [Tracked Senders]
   *     summary: Track a sender by hand (a bank that isn't listed)
   *     description: Accepts a full address (alerts@bank.com) or a domain (bank.com). Whole personal-mail domains such as gmail.com are refused.
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [sender]
   *             properties:
   *               sender: { type: string, example: alerts@mybank.com }
   *               bank_id: { type: integer, example: 3 }
   *     responses:
   *       '201':
   *         description: The tracked sender
   *       '400':
   *         $ref: '#/components/responses/BadRequest'
   */
  @Post('/', { validate: AddSenderSchema, statusCode: 201 })
  async add(req: Request) {
    return await this.service.addSender(userIdOf(req), req.body as AddSenderDTO);
  }

  /**
   * @swagger
   * /tracked-senders/{id}:
   *   patch:
   *     tags: [Tracked Senders]
   *     summary: Turn a tracked sender on or off
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: integer }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required: [enabled]
   *             properties:
   *               enabled: { type: boolean }
   *     responses:
   *       '200':
   *         description: The updated sender
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   */
  @Patch('/:id', { validate: UpdateSenderSchema })
  async update(req: Request) {
    const { enabled } = req.body as UpdateSenderDTO;
    return await this.service.setEnabled(intParam(req, 'id'), userIdOf(req), enabled);
  }

  /**
   * @swagger
   * /tracked-senders/{id}:
   *   delete:
   *     tags: [Tracked Senders]
   *     summary: Stop tracking a sender
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: integer }
   *     responses:
   *       '200':
   *         description: Removed
   *       '404':
   *         $ref: '#/components/responses/NotFound'
   */
  @Delete('/:id')
  async remove(req: Request) {
    return await this.service.removeSender(intParam(req, 'id'), userIdOf(req));
  }
}

export default TrackedSenderController;
