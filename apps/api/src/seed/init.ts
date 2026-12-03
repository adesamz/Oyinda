/**
 * Container start-up initialisation (see initialise.ts). Exit 0 when the database is usable, even if optional DEMO
 * seeding or the administrator bootstrap is incomplete (reported in the log and initialisation_state); exit 1 only
 * when the database itself cannot be prepared.
 */
import { loadEnvFile } from '../config/dotenv.js';
loadEnvFile();
const { closePool } = await import('../db/pool.js');
const { initialise } = await import('./initialise.js');
const { describeError } = await import('./demo.js');
try {
  await initialise({ seedDemo: process.env.SEED_DEMO_DATA === 'true' });
  await closePool();
  process.exit(0);
} catch (err) {
  console.error(`[init] FATAL: the database could not be prepared: ${describeError(err)}`);
  await closePool().catch(() => undefined);
  process.exit(1);
}
