import express from 'express';
import { container } from 'tsyringe';
import EmailConnectionController from './email-connection.controller';
import EmailConnectionService from './email-connection.service';
import EmailConnectionRepositoryImpl from './email-connection.repository';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';
import cron from 'node-cron';
import logger from '@/common/lib/logger';

async function runLegacyMigration(): Promise<void> {
  try {
    const migrated = await container.resolve(EmailConnectionService).migrateLegacyConnections();
    if (migrated > 0) logger.info(`[EmailConnection] Moved ${migrated} connection(s) to read-only access`);
  } catch (err) {
    logger.error(`[EmailConnection] Read-only migration run failed - ${err}`);
  }
}

export async function registerEmailConnectionDependencies(): Promise<void> {
  container.register<express.Router>(ROUTER_TOKENS.EMAIL_CONNECTION, {
    useFactory: () => express.Router(),
  });

  container.registerSingleton('IEmailConnectionRepository', EmailConnectionRepositoryImpl);
  container.registerSingleton<EmailConnectionService>(EmailConnectionService);
  container.registerSingleton<EmailConnectionController>(EmailConnectionController);

  // One-time move of full-access connections to read-only. Runs shortly after
  // boot, then hourly as a safety net; once none are left it finds nothing.
  setTimeout(() => {
    void (async () => {
      await runLegacyMigration();
      // Connections made before push was configured get their first watch here.
      await container.resolve(EmailConnectionService).renewWatches().catch((err) =>
        logger.error(`[GmailPush] Initial watch setup failed - ${err}`),
      );
    })();
  }, 60 * 1000).unref();
  cron.schedule('20 * * * *', () => void runLegacyMigration());

  // Gmail push watches last at most 7 days: renew any ending within 2 days.
  cron.schedule('40 3 * * *', async () => {
    try {
      const n = await container.resolve(EmailConnectionService).renewWatches();
      if (n > 0) logger.info(`[GmailPush] Renewed ${n} watch(es)`);
    } catch (err) {
      logger.error(`[GmailPush] Watch renewal failed - ${err}`);
    }
  });
}
