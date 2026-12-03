import { maybe, q, tx } from '../../db/pool.js';
import { env } from '../../config/env.js';
import { maskEmail } from '../../lib/mask.js';
import { audit, SYSTEM } from '../audit/audit.js';
import { issueStaffLink, localStaffAuth } from './staff-credentials.js';

const ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN'];
const actor = { ...SYSTEM, label: 'Credit360 start-up (administrator bootstrap)' };

export type BootstrapResult = { status: 'NOT_CONFIGURED' | 'COMPLETE' | 'SKIPPED' | 'FAILED'; detail: string };

/**
 * First-administrator bootstrap for interim staff sign-in (STAFF_AUTH_MODE=local), run at start-up.
 *
 * Nobody ever chooses or sees the administrator's password: while the account named by BOOTSTRAP_ADMIN_USERNAME has
 * never set one, a single-use activation link (72 hours) goes to its work e-mail through the messaging provider, exactly
 * as for any other staff member; MFA enrolment follows at first sign-in. A link already outstanding is not replaced, so
 * restarts do not spam or invalidate it. Runs in its own transaction, serialised across instances by an advisory lock.
 *
 * Break-glass only: the account is CREATED here (with SUPER_ADMIN) only when no administrator can sign in at all, and
 * only with BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_NAME supplied. Everything after that, including further
 * administrators and role changes, goes through the Control Centre and its maker-checker approval. Roles are never
 * added to an existing account here. Every action is audited; the link itself is never logged.
 */
export async function bootstrapAdministrator(): Promise<BootstrapResult> {
  const e = env();
  const username = e.BOOTSTRAP_ADMIN_USERNAME;
  if (!username) return { status: 'NOT_CONFIGURED', detail: 'BOOTSTRAP_ADMIN_USERNAME is not set' };
  if (!localStaffAuth()) return { status: 'SKIPPED', detail: 'Staff sign in with the directory (STAFF_AUTH_MODE=directory); no Credit360 password to bootstrap' };

  return tx(async (c) => {
    // One start-up at a time, so two instances cannot both create the account or both send links.
    await q(c, 'SELECT pg_advisory_xact_lock(7340101)');
    let user = await maybe<any>(c, `SELECT id, ad_username, email, status, password_hash FROM app_user WHERE lower(ad_username)=lower($1)`, [username]);

    if (!user) {
      const usable = await maybe<any>(c, `SELECT 1 FROM app_user u JOIN user_role r ON r.user_id=u.id WHERE r.role_code = ANY($1) AND u.status='ACTIVE' AND u.password_hash IS NOT NULL LIMIT 1`, [ADMIN_ROLES]);
      if (usable) return { status: 'SKIPPED', detail: `No account ${username}; an administrator can already sign in, so create further accounts from the Control Centre (maker-checker)` };
      if (!e.BOOTSTRAP_ADMIN_EMAIL || !e.BOOTSTRAP_ADMIN_NAME) return { status: 'FAILED', detail: `No account ${username}. To create the first administrator, also set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_NAME` };
      const [row] = await q<{ id: string }>(c, `INSERT INTO app_user(ad_username, display_name, email, business_unit_code, directorate_code, is_demo, source)
        SELECT $1, $2, $3, b.code, b.directorate_code, false, 'MANUAL' FROM (SELECT NULL) x LEFT JOIN business_unit b ON b.code='GAZELLE-ADMIN' RETURNING id`, [username, e.BOOTSTRAP_ADMIN_NAME, e.BOOTSTRAP_ADMIN_EMAIL]);
      await q(c, `INSERT INTO user_role(user_id, role_code) VALUES ($1, 'SUPER_ADMIN')`, [row!.id]);
      await audit(c, actor, { action: 'BOOTSTRAP_ADMIN_CREATED', entityType: 'app_user', entityId: row!.id, metadata: { username, roles: ['SUPER_ADMIN'], reason: 'no administrator able to sign in' } });
      user = { id: row!.id, ad_username: username, email: e.BOOTSTRAP_ADMIN_EMAIL, status: 'ACTIVE', password_hash: null };
    }

    if (user.status !== 'ACTIVE') return { status: 'FAILED', detail: `Account ${user.ad_username} is ${String(user.status).toLowerCase()}; it cannot be bootstrapped` };
    const roles = (await q<{ role_code: string }>(c, 'SELECT role_code FROM user_role WHERE user_id=$1', [user.id])).map((r) => r.role_code);
    if (!roles.some((r) => ADMIN_ROLES.includes(r))) return { status: 'FAILED', detail: `Account ${user.ad_username} is not an administrator; roles are only changed through the Control Centre` };
    if (user.password_hash) return { status: 'COMPLETE', detail: `Account ${user.ad_username} has already set its password` };

    const live = await maybe<{ expires_at: string }>(c, `SELECT expires_at FROM staff_credential_token WHERE user_id=$1 AND purpose='ACTIVATE' AND consumed_at IS NULL AND expires_at > now() ORDER BY expires_at DESC LIMIT 1`, [user.id]);
    if (live) return { status: 'SKIPPED', detail: `Activation link for ${user.ad_username} already sent to ${maskEmail(user.email)}; valid until ${new Date(live.expires_at).toISOString()}` };

    const link = await issueStaffLink(c, actor, user.id, 'ACTIVATE');
    await link.send();
    return { status: 'COMPLETE', detail: `Activation link for ${user.ad_username} sent to ${link.sentTo}; valid for 72 hours` };
  });
}
