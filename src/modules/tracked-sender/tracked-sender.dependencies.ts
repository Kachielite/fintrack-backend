import express from 'express';
import { container } from 'tsyringe';
import TrackedSenderController from './tracked-sender.controller';
import TrackedSenderService from './tracked-sender.service';
import TrackedSenderRepositoryImpl from './tracked-sender.repository';
import { ROUTER_TOKENS } from '@/common/constants/router.tokens';

export async function registerTrackedSenderDependencies(): Promise<void> {
  container.register<express.Router>(ROUTER_TOKENS.TRACKED_SENDER, {
    useFactory: () => express.Router(),
  });

  container.registerSingleton('ITrackedSenderRepository', TrackedSenderRepositoryImpl);
  container.registerSingleton<TrackedSenderService>(TrackedSenderService);
  container.registerSingleton<TrackedSenderController>(TrackedSenderController);
}
