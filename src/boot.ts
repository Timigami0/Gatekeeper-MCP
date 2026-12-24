/** Boot check: load the configuration and exit non-zero when it is refused. */
import { loadConfig } from './config/env.js';
import { createLogger } from './log/logger.js';

const logger = createLogger();

try {
  loadConfig(process.env);
  logger.info('configuration accepted');
} catch (error) {
  logger.error('boot failed', { error });
  process.exitCode = 1;
}
