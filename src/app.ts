import 'reflect-metadata';
import express, { Express, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import { container, inject, injectable } from 'tsyringe';
import { APP_TOKENS } from '@/common/constants/app.tokens';
import { CONSTANTS } from '@/common/configuration/constants';
import { applyMounts } from '@/common/utils/route-registry';
import { setupSwagger } from '@/common/lib/swagger';
import AuthenticationMiddleware from '@/middleware/authentication.middleware';
import {
  allExceptionHandler,
  resourceNotFoundHandler,
} from '@/middleware/global-exception.middleware';
import { rateLimiter, probeBlocker } from '@/middleware/traffic-filter.middleware';
import logger from '@/common/lib/logger';
import syncEventBus from '@/common/lib/sync-event-bus';
import { IEmailConnectionRepository } from '@/modules/email-connection/email-connection.repository';
import IngestionService, { IIngestionService } from '@/modules/ingestion/ingestion.service';
import { IAuthenticatedRequest } from '@/common/types/interface';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { getIngestionQueue } from '@/modules/ingestion/ingestion.queue';
import { HttpError } from '@/common/exception/http-error';
import { consumeOAuthState } from '@/modules/email-connection/oauth-state';
import { isGmailPushEnabled, parseGmailPushBody, verifyGmailPushToken } from '@/modules/email-connection/gmail-push';

@injectable()
class App {
  private app: Express;

  constructor(
    @inject(APP_TOKENS.EXPRESS_APP) app: Express,
    @inject(AuthenticationMiddleware) private authMiddleware: AuthenticationMiddleware,
  ) {
    this.app = app;
    this.initiateMiddleware();
    this.initiateRoutes();
    setupSwagger(this.app);
    this.initiateErrorHandler();
  }

  private initiateMiddleware(): void {
    this.app.set('trust proxy', 1);
    this.app.use(express.json());
    this.app.use(express.urlencoded({ extended: true }));
    this.app.use(helmet());
    this.app.use(cors({ origin: CONSTANTS.FRONTEND_ORIGIN, credentials: true }));
    this.app.use(rateLimiter);
    this.app.use(probeBlocker);
    this.app.use(this.authMiddleware.authenticate);
  }

  private initiateRoutes(): void {
    this.initiateOAuthCallbackRoute();
    this.initiateGmailPushRoute();
    this.initiateSyncSSERoute();
    this.initiateBullBoard();
    applyMounts(this.app);
  }

  private initiateBullBoard(): void {
    const queue = getIngestionQueue();
    if (!queue) return;

    const serverAdapter = new ExpressAdapter();
    serverAdapter.setBasePath('/api/admin/queues');

    createBullBoard({
      queues: [new BullMQAdapter(queue)],
      serverAdapter,
    });

    // Bull Board makes sub-requests (static assets, /api/queues) that don't carry
    // ?token=. We resolve this with a short-lived HttpOnly cookie: on the first
    // request that has a valid ?token= we set the cookie; every subsequent request
    // (assets, API calls) is authenticated via that cookie automatically.
    const COOKIE_NAME = 'bbs';
    const readSessionCookie = (req: Request): string | undefined => {
      const header = req.headers.cookie ?? '';
      const match = header.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`));
      return match?.[1];
    };

    const queueAuth = (req: Request, res: Response, next: NextFunction) => {
      const queryToken = req.query.token as string | undefined;
      const token = queryToken ?? readSessionCookie(req) ?? req.headers['authorization']?.replace('Bearer ', '');

      if (!token) {
        res.status(401).json({ message: 'Admin access denied.' });
        return;
      }
      try {
        const payload = jwt.verify(token, CONSTANTS.ADMIN_JWT_SECRET) as { role: string };
        if (payload.role !== 'admin') throw new Error();

        // Stamp a session cookie so the browser's asset/API sub-requests are authenticated.
        if (queryToken) {
          res.cookie(COOKIE_NAME, queryToken, {
            httpOnly: true,
            secure: true,
            sameSite: 'strict',
            maxAge: 4 * 60 * 60 * 1000, // 4 h — matches admin JWT TTL
          });
        }
        next();
      } catch {
        res.clearCookie(COOKIE_NAME);
        res.status(401).json({ message: 'Admin access denied.' });
      }
    };

    // Disable CSP for this route so Bull Board's UI assets load correctly.
    this.app.use(
      '/api/admin/queues',
      helmet({ contentSecurityPolicy: false }),
      queueAuth,
      serverAdapter.getRouter(),
    );

    logger.info('[BullBoard] Queue dashboard available at /api/admin/queues');
  }

  private initiateOAuthCallbackRoute(): void {
    const APP_DEEP_LINK = 'fintrack://oauth/gmail';

    this.app.get('/api/email-connections/google/callback', async (req: Request, res: Response) => {
      const { code, state, error } = req.query;

      if (error || !code || !state) {
        res.redirect(`${APP_DEEP_LINK}?error=${encodeURIComponent(String(error ?? 'oauth_failed'))}`);
        return;
      }

      try {
        let userId: number;
        try {
          userId = await consumeOAuthState(String(state));
        } catch (stateErr) {
          // Forged, expired or replayed state: never attach a Gmail account on it.
          logger.warn(`Gmail OAuth callback rejected - ${stateErr}`);
          res.redirect(`${APP_DEEP_LINK}?error=invalid_state`);
          return;
        }

        const EmailConnectionServiceClass = require('@/modules/email-connection/email-connection.service').default;
        const emailConnectionService = container.resolve<{ handleCallback(userId: number, data: { code: string; redirect_uri: string }): Promise<{ id: number }> }>(EmailConnectionServiceClass);

        const connection = await emailConnectionService.handleCallback(userId, {
          code: code as string,
          redirect_uri: CONSTANTS.GOOGLE_REDIRECT_URI,
        });

        const alreadyConnected = (connection as any).already_connected ? '1' : '0';
        res.redirect(`${APP_DEEP_LINK}?connection_id=${connection.id}&already_connected=${alreadyConnected}`);
      } catch (err) {
        logger.error(`Gmail OAuth server callback failed - ${err}`);
        // Preserve a machine-readable error code (e.g. PLAN_LIMIT_EMAIL_CONNECTIONS)
        // when the failure came from a known HttpError, so the app can show a
        // specific upgrade prompt instead of a generic failure toast. This is the
        // only path real users hit — the POST /google/callback controller route
        // exists but the app never calls it directly.
        const code = err instanceof HttpError && err.code ? err.code : 'callback_failed';
        res.redirect(`${APP_DEEP_LINK}?error=${encodeURIComponent(code)}`);
      }
    });
  }

  /**
   * Gmail push via Pub/Sub. Public (no user JWT): every request must carry
   * Pub/Sub's OIDC token for our audience and push service account. The body
   * names only a Gmail address; the sync it triggers fetches only that user's
   * tracked bank senders.
   */
  private initiateGmailPushRoute(): void {
    this.app.post('/api/webhooks/gmail', async (req: Request, res: Response) => {
      if (!isGmailPushEnabled()) {
        res.status(404).end();
        return;
      }
      if (!(await verifyGmailPushToken(req.headers.authorization))) {
        res.status(403).end();
        return;
      }
      // Acknowledge first: Pub/Sub retries anything slower or non-2xx, and a
      // malformed message would only be retried forever.
      res.status(204).end();
      const notice = parseGmailPushBody(req.body);
      if (!notice) return;
      try {
        const EmailConnectionServiceClass = require('@/modules/email-connection/email-connection.service').default;
        const service = container.resolve<{ handleGmailPush(emailAddress: string): Promise<number> }>(EmailConnectionServiceClass);
        await service.handleGmailPush(notice.emailAddress);
      } catch (err) {
        logger.error(`[GmailPush] Failed to handle push - ${err}`);
      }
    });
  }

  private initiateSyncSSERoute(): void {
    this.app.get('/api/email-connections/:id/sync-stream', async (req: Request, res: Response) => {
      const userId = (req as unknown as IAuthenticatedRequest).user?.id;
      if (!userId) {
        res.status(401).json({ message: 'Unauthorized' });
        return;
      }

      const connectionId = parseInt(req.params.id as string, 10);
      if (isNaN(connectionId)) {
        res.status(400).json({ message: 'Invalid connection id' });
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no'); // disable nginx proxy buffering
      res.flushHeaders();

      const sendEvent = (event: string, data: unknown) => {
        try {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        } catch {
          // client already disconnected
        }
      };

      sendEvent('connected', {});

      const channel = `sync:${connectionId}`;
      const busHandler = (payload: { event: string; data: unknown }) => {
        sendEvent(payload.event, payload.data);
        if (payload.event === 'done' || payload.event === 'error') {
          cleanup();
          res.end();
        }
      };

      const cleanup = () => syncEventBus.off(channel, busHandler);
      syncEventBus.on(channel, busHandler);
      req.on('close', cleanup);

      try {
        const connectionRepo = container.resolve<IEmailConnectionRepository>(
          'IEmailConnectionRepository',
        );
        const connection = await connectionRepo.findById(connectionId, userId);

        if (!connection || !connection.gmailLabelId) {
          sendEvent('error', { message: 'No connection or Gmail label configured' });
          cleanup();
          res.end();
          return;
        }

        const ingestionService = container.resolve<IIngestionService>(IngestionService);
        ingestionService.pollConnection(connectionId, 'manual').catch((err) => {
          logger.error(`SSE sync failed for connection ${connectionId} - ${err}`);
          sendEvent('error', { message: 'Sync failed' });
          cleanup();
          res.end();
        });
      } catch (err) {
        logger.error(`SSE setup failed for connection ${connectionId} - ${err}`);
        sendEvent('error', { message: 'Failed to start sync' });
        cleanup();
        res.end();
      }
    });
  }

  private initiateErrorHandler(): void {
    this.app.use(resourceNotFoundHandler);
    this.app.use(allExceptionHandler);
  }

  start(port: string): void {
    this.app.listen(parseInt(port, 10), () => {
      logger.info(`FinTrack API running on port ${port}`);
      logger.info(`Swagger docs: http://localhost:${port}/api-docs`);
    });
  }
}

export default App;
