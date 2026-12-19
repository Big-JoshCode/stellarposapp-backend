import { createServer } from 'node:http';
import { app } from '@/app';
import { config } from '@/config/config';
import { attachRealtime, closeRealtime } from '@/services/realtime';
import { startPaymentConfirmationWorker } from '@/services/paymentConfirmation';
import { startPaymentWatcher, stopPaymentWatcher } from '@/services/paymentWatcher';
import { startBackupSchedule, stopBackupSchedule } from '@/utils/backup';
import { closeDatabase, connectDatabase, startWalCheckpoint, stopWalCheckpoint } from '@/utils/database';
import { logger } from '@/utils/logger';
import { connectRedis } from '@/utils/redis';
import { closeQueues, flushQueues, setupQueues } from '@/utils/queue';
import { createShutdown } from '@/utils/shutdown';
import { startEmailWorker } from '@/services/email.service';
import { flushOutbox, startOutboxWorker, stopOutboxWorker } from '@/services/outbox.service';
import { startSettlementSchedule, stopSettlementSchedule } from '@/services/settlement.service';

export { app };

export const server = createServer(app);

async function start(): Promise<void> {
  logger.info(`Stellar network: ${config.stellar.network} (Horizon ${config.stellar.horizonUrl})`);
  await connectDatabase();
  const redis = await connectRedis();
  if (config.redis.url) {
    const pong = await redis.ping();
    if (pong !== 'PONG') {
      throw new Error(`Redis PING failed: unexpected response ${String(pong)}`);
    }
    logger.info('Redis connected (PING ok)');
  }
  setupQueues();
  startEmailWorker();
  startOutboxWorker();
  startPaymentConfirmationWorker();
  attachRealtime(server);
  startPaymentWatcher();
  startBackupSchedule();
  startWalCheckpoint();
  startSettlementSchedule();

  server.listen(config.port, () => {
    logger.info(`StellarPOS API listening on http://localhost:${config.port} (${config.env})`);
  });
}

const shutdown = createShutdown({
  server,
  timeoutMs: config.shutdown.timeoutMs,
  flushTimeoutMs: config.shutdown.timeoutMs,
  stopBackground: () => {
    stopPaymentWatcher();
    stopBackupSchedule();
    stopWalCheckpoint();
    stopSettlementSchedule();
    stopOutboxWorker();
  },
  flushJobs: async (timeoutMs) => {
    const start = Date.now();
    const queueRemaining = await flushQueues(timeoutMs);
    const elapsed = Date.now() - start;
    await flushOutbox(Math.max(0, timeoutMs - elapsed));
    return queueRemaining;
  },
  release: async () => {
    await closeRealtime();
    closeQueues();
    closeDatabase();
  },
  exit: (code) => process.exit(code),
  log: (message) => logger.info(message),
  warn: (message) => logger.warn(message),
});

if (require.main === module) {
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  start().catch((err: Error) => {
    logger.error(`Failed to start: ${err.message}`, { stack: err.stack });
    process.exit(1);
  });
}
