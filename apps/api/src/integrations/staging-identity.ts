import { IntegrationError, type IdentityAdapter, type IdentityLookup } from './types.js';
import { SANDBOX_IDENTITIES, SANDBOX_UNAVAILABLE } from './mock-data.js';
import { parsePericulumBvn, stagingPericulumClient } from './credit-intelligence.js';
import { createHash } from 'node:crypto';

/** Staging may send real BVNs to Periculum only with explicit, separate approval for real customer data. */
export const realBvnChecksEnabled = (source: NodeJS.ProcessEnv = process.env) =>
  source.APP_ENV === 'staging' && source.PERICULUM_REAL_STAGING_APPROVED === 'true' && !!stagingPericulumClient(source);

/**
 * Sandbox-first identity checks. The Credit360 sandbox identities (demo BVNs) always use the sandbox, exactly as
 * before. Any other BVN is checked with Periculum's BVN validation, but only in staging with real-data approval;
 * otherwise it behaves like the sandbox (not found). NIN always uses the sandbox.
 */
export class SandboxFirstIdentity implements IdentityAdapter {
  mode = 'MOCK' as const;
  provider = 'Credit360 identity sandbox';
  constructor(private sandbox: IdentityAdapter, private source: NodeJS.ProcessEnv = process.env) {}
  private isSandboxBvn(bvn: string) {
    return bvn === SANDBOX_UNAVAILABLE.bvn || SANDBOX_IDENTITIES.some((p) => p.bvn === bvn);
  }
  async lookupBvn(bvn: string): Promise<IdentityLookup> {
    if (this.isSandboxBvn(bvn) || !realBvnChecksEnabled(this.source)) return this.sandbox.lookupBvn(bvn);
    const client = stagingPericulumClient(this.source)!;
    const fallbackRef = `PER-BVN-${createHash('sha256').update(`periculum:${bvn}`).digest('hex').slice(0, 10).toUpperCase()}`;
    const source = { provider: 'Periculum BVN validation (staging)', mode: 'LIVE' as const };
    let raw: unknown;
    try {
      // Consent: identity verification records the customer's consent before any provider call.
      raw = await client.validateBvn(bvn, { consentRecorded: true, stagingApproved: true });
    } catch (e) {
      const m = e instanceof IntegrationError ? /HTTP (\d{3})\)(?:: (.*))?$/.exec(e.message) : null;
      const status = m?.[1];
      if (status && ['400', '404', '422'].includes(status))
        return { found: false, providerRef: fallbackRef, source, detail: `PERICULUM_HTTP_${status}${m?.[2] ? `:${m[2]}` : ''}` };
      throw e;
    }
    const rec = parsePericulumBvn(raw);
    // Diagnostic only: field NAMES of an unrecognised reply (never values), so the contract can be corrected.
    if (!rec) return { found: false, providerRef: fallbackRef, source, detail: `PERICULUM_UNRECOGNISED:${replyShape(raw)}` };
    return { found: true, record: { fullName: rec.fullName, dateOfBirth: rec.dateOfBirth }, providerRef: rec.reference ?? fallbackRef, source };
  }
  async lookupNin(nin: string) { return this.sandbox.lookupNin(nin); }
}

/** Field names only (no values), e.g. "status,message,data{firstName,lastName}". */
export function replyShape(raw: unknown): string {
  const names = (o: unknown) => o && typeof o === 'object' && !Array.isArray(o)
    ? Object.keys(o).slice(0, 20).map((k) => k.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40)) : [];
  const top = raw as Record<string, unknown> | null;
  return names(top).map((k) => {
    const v = top?.[k];
    return v && typeof v === 'object' && !Array.isArray(v) ? `${k}{${names(v).join(',')}}` : Array.isArray(v) ? `${k}[]` : k;
  }).join(',').slice(0, 400);
}
