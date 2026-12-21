import { env } from '../config/env.js';
import { getPool, tx } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { SYSTEM } from '../modules/audit/audit.js';
import { bootstrapAdministrator } from '../modules/identity/bootstrap.js';
import { initialiseDemoStaffPasswords, localStaffAuth } from '../modules/identity/staff-credentials.js';
import { seedBaseline, seedDemoUsers } from './baseline.js';
import { describeError, recordStage, seedDemoData } from './demo.js';

export interface InitialisationResult { ok: boolean; incomplete: string[] }

/**
 * Start-up initialisation, in order:
 *   1. migrations (and the Supabase Data API lockdown)                 — must succeed
 *   2. with seedDemo: baseline configuration                            — must succeed
 *   3. with seedDemo, outside production only: DEMO staff, their temporary passwords (interim sign-in), DEMO data
 *   4. first-administrator bootstrap, when BOOTSTRAP_ADMIN_USERNAME is set
 * Steps 3 and 4 are optional: a failure there is recorded in initialisation_state and reported as INCOMPLETE, and the
 * application still starts. Log lines carry no passwords, tokens, links or connection strings.
 */
export async function initialise(opts: { seedDemo: boolean }, log: (m: string) => void = (m) => console.log(`[init] ${m}`)): Promise<InitialisationResult> {
  const e = env();
  const db = getPool();
  const incomplete: string[] = [];
  await migrate((m) => log(m));

  // A production deployment must never connect to a DEMO/UAT database, even when
  // SEED_DEMO_DATA is disabled. Refuse startup rather than reading or modifying
  // a shared database containing staging staff or customers.
  if (e.APP_ENV === 'production') {
    const demo = await db.query(
      `SELECT
        (SELECT count(*)::int FROM app_user WHERE is_demo) AS demo_staff,
        (SELECT count(*)::int FROM customer WHERE is_demo) AS demo_customers`,
    );
    const counts = demo.rows[0] as { demo_staff: number; demo_customers: number };
    if (counts.demo_staff > 0 || counts.demo_customers > 0) {
      throw new Error('Production database isolation check failed: this database contains DEMO staff or customers. Configure a separate production database.');
    }
    if (opts.seedDemo) {
      throw new Error('Production configuration invalid: SEED_DEMO_DATA must be false. Configure a dedicated production database without DEMO data.');
    }
    log('production isolation verified: no DEMO staff or customers');
  }

  if (opts.seedDemo) {
    await tx((c) => seedBaseline(c));
    log('baseline configuration seeded');
    if (e.APP_ENV === 'production') {
      log('REFUSED: SEED_DEMO_DATA is ignored in production; no DEMO users or data were created');
      await recordStage(db, 'demo', 'SKIPPED', 'refused in production');
    } else {
      await tx((c) => seedDemoUsers(c));
      log('DEMO staff accounts present');
      if (localStaffAuth()) {
        if (e.DEMO_STAFF_PASSWORD) {
          try {
            const n = await tx((c) => initialiseDemoStaffPasswords(c, { ...SYSTEM, label: 'DEMO seed' }, e.DEMO_STAFF_PASSWORD!, { exclude: e.BOOTSTRAP_ADMIN_USERNAME ? [e.BOOTSTRAP_ADMIN_USERNAME] : [] }));
            log(`DEMO staff temporary passwords: ${n ? `set for ${n} account(s) that had none` : 'no account needed one'}`);
            await recordStage(db, 'demo:staff-passwords', 'COMPLETE', `${n} initialised`);
          } catch (err) {
            incomplete.push('demo:staff-passwords');
            await recordStage(db, 'demo:staff-passwords', 'FAILED', describeError(err));
            log(`DEMO staff temporary passwords FAILED: ${describeError(err)}`);
          }
        } else {
          log('DEMO staff temporary passwords not set: DEMO_STAFF_PASSWORD is empty (staff sign in through activation links only)');
        }
      }
      try {
        const r = await seedDemoData(db);
        for (const s of r.stages.filter((x) => x.status === 'FAILED')) { incomplete.push(s.stage); log(`DEMO data stage ${s.stage} FAILED: ${s.detail}`); }
        log(r.complete ? 'DEMO data complete' : 'DEMO data INCOMPLETE (see above; the next start resumes)');
      } catch (err) {
        incomplete.push('demo:data');
        await recordStage(db, 'demo:data', 'FAILED', describeError(err));
        log(`DEMO data FAILED: ${describeError(err)}`);
      }
    }
  }

  try {
    const b = await bootstrapAdministrator();
    if (b.status !== 'NOT_CONFIGURED') {
      await recordStage(db, 'bootstrap-admin', b.status === 'FAILED' ? 'FAILED' : b.status === 'SKIPPED' ? 'SKIPPED' : 'COMPLETE', b.detail);
      log(`administrator bootstrap ${b.status}: ${b.detail}`);
      if (b.status === 'FAILED') incomplete.push('bootstrap-admin');
    }
  } catch (err) {
    incomplete.push('bootstrap-admin');
    await recordStage(db, 'bootstrap-admin', 'FAILED', describeError(err));
    log(`administrator bootstrap FAILED: ${describeError(err)}`);
  }

  log(incomplete.length ? `INCOMPLETE: ${incomplete.join(', ')}. The application starts; fix the cause and restart to resume.` : 'complete');
  return { ok: !incomplete.length, incomplete };
}
