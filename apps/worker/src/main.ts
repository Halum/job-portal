import { loadConfig, secretValues, type Config } from '@job-portal/config';
import { createLogger, logProcessFailures } from '@job-portal/shared';
import { composeApp } from './compose';
import { startWorker } from './worker';

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  // A ConfigError names the setting, never its value.
  createLogger({ name: 'worker' }).fatal({ event: 'process.start_failed', err }, 'start failed');
  process.exit(1);
}
const logger = createLogger({
  level: config.logLevel,
  name: 'worker',
  secrets: secretValues(config),
});
logProcessFailures(logger);

try {
  const app = await composeApp(config, logger);

  const worker = await startWorker({
    redisUrl: config.redisUrl,
    pipeline: app.pipeline,
    userId: app.user.id,
    sources: app.sourceIds,
    mail: app.mailSchedule,
    goneCold: { intervalMinutes: config.goneColdIntervalMinutes, run: app.goneCold.run },
    logger,
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      logger.info({ event: 'process.shutdown', signal }, 'shutting down');
      void worker.close().then(async () => {
        await app.close();
        process.exit(0);
      });
    });
  }
} catch (err) {
  logger.fatal({ event: 'process.start_failed', err }, 'start failed');
  process.exit(1);
}
