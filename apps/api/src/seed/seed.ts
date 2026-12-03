/**
 * Developer and CI seeding: migrations, baseline configuration, and (outside production) DEMO users and data.
 * Strict: exits 1 if anything is incomplete, so a broken seed is never mistaken for a working one.
 */
import { loadEnvFile } from '../config/dotenv.js';
loadEnvFile();
const { closePool } = await import('../db/pool.js');
const { initialise } = await import('./initialise.js');
const { describeError } = await import('./demo.js');
let code = 0;
try {
  const r = await initialise({ seedDemo: true }, (m) => console.log(m));
  if (!r.ok) code = 1;
  else console.log('DEMO / NON-PRODUCTION users and data seeded');
} catch (err) {
  console.error(`seed failed: ${describeError(err)}`);
  code = 1;
}
await closePool().catch(() => undefined);
process.exit(code);
