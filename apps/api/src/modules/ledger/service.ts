import type { Db } from '../../db/pool.js';
import { maybe, one, q } from '../../db/pool.js';
import { maskAccount } from '../../lib/mask.js';

/** VIRTUAL / DEMO general ledger. Nothing here moves real money. */
export const SETTLEMENT = 'VIRTUAL:SETTLEMENT';
const OPENING_EQUITY = 'VIRTUAL:EQUITY:OPENING';
const FUNDING_EQUITY = 'VIRTUAL:EQUITY:FUNDING';
const OPENING_BALANCE_MINOR = 100_000_000_000; // ₦1bn of virtual settlement funds for demonstrations

export type Leg = { account: string; side: 'DEBIT' | 'CREDIT'; amountMinor: number; counterparty?: string | null };

export async function ensureAccount(db: Db, code: string, name: string, kind: 'ASSET' | 'LIABILITY' | 'EQUITY') {
  await q(db, 'INSERT INTO ledger_account(code, name, kind) VALUES ($1,$2,$3) ON CONFLICT (code) DO NOTHING', [code, name, kind]);
}

/** Posts a balanced journal. Posting the same reference twice returns the existing journal (idempotent). */
export async function postJournal(db: Db, input: { reference: string; disbursementId?: string | null; narrative: string; legs: Leg[] }): Promise<string> {
  const debits = input.legs.filter((l) => l.side === 'DEBIT').reduce((s, l) => s + l.amountMinor, 0);
  const credits = input.legs.filter((l) => l.side === 'CREDIT').reduce((s, l) => s + l.amountMinor, 0);
  if (debits !== credits || debits === 0) throw new Error('Ledger journal is not balanced');
  const existing = await maybe<{ id: string }>(db, 'SELECT id FROM ledger_journal WHERE reference=$1', [input.reference]);
  if (existing) return existing.id;
  const j = await one<{ id: string }>(db, 'INSERT INTO ledger_journal(reference, disbursement_id, narrative) VALUES ($1,$2,$3) RETURNING id', [input.reference, input.disbursementId ?? null, input.narrative]);
  for (const l of input.legs) {
    await q(db, 'INSERT INTO ledger_entry(journal_id, account_code, side, amount_minor, counterparty) VALUES ($1,$2,$3,$4,$5)', [j.id, l.account, l.side, l.amountMinor, l.counterparty ?? null]);
  }
  return j.id;
}

/** Asset balance: debits less credits. */
export async function balanceOf(db: Db, code: string): Promise<number> {
  const r = await one<{ bal: number }>(db, `SELECT COALESCE(sum(CASE WHEN side='DEBIT' THEN amount_minor ELSE -amount_minor END),0)::bigint AS bal FROM ledger_entry WHERE account_code=$1`, [code]);
  return Number(r.bal);
}

/** Creates the virtual settlement account and funds it once. */
export async function ensureSettlement(db: Db) {
  await ensureAccount(db, OPENING_EQUITY, 'Opening capital (virtual)', 'EQUITY');
  await ensureAccount(db, SETTLEMENT, 'Settlement account (virtual)', 'ASSET');
  await postJournal(db, {
    reference: 'OPENING:SETTLEMENT',
    narrative: 'Virtual opening funding for demonstration disbursements',
    legs: [
      { account: SETTLEMENT, side: 'DEBIT', amountMinor: OPENING_BALANCE_MINOR },
      { account: OPENING_EQUITY, side: 'CREDIT', amountMinor: OPENING_BALANCE_MINOR },
    ],
  });
}

/** VIRTUAL funding: adds demo money to the settlement account (the company account used for disbursements). */
export async function fundSettlement(db: Db, input: { amountMinor: number; narrative: string; idempotencyKey: string }) {
  await ensureSettlement(db);
  await ensureAccount(db, FUNDING_EQUITY, 'Virtual funding received', 'EQUITY');
  return postJournal(db, {
    reference: `FUND:${input.idempotencyKey}`,
    narrative: input.narrative,
    legs: [
      { account: SETTLEMENT, side: 'DEBIT', amountMinor: input.amountMinor },
      { account: FUNDING_EQUITY, side: 'CREDIT', amountMinor: input.amountMinor },
    ],
  });
}

/** Payout: the facility's loan balance rises, and the virtual settlement account pays the vendor. */
export async function postDisbursementJournal(db: Db, d: { id: string; facilityId: string; amountMinor: number; beneficiaryName: string; beneficiaryAccount: string; narrative: string }) {
  const loan = `VIRTUAL:LOAN:${d.facilityId}`;
  await ensureSettlement(db);
  await ensureAccount(db, loan, `Virtual loan ${d.facilityId}`, 'ASSET');
  await postJournal(db, {
    reference: `DSB:${d.id}`,
    disbursementId: d.id,
    narrative: d.narrative,
    legs: [
      { account: loan, side: 'DEBIT', amountMinor: d.amountMinor },
      { account: SETTLEMENT, side: 'CREDIT', amountMinor: d.amountMinor, counterparty: `${d.beneficiaryName} ${maskAccount(d.beneficiaryAccount)}` },
    ],
  });
}

export async function accountsWithBalances(db: Db) {
  const accounts = await q<{ code: string; name: string; kind: string }>(db, 'SELECT code, name, kind FROM ledger_account ORDER BY code');
  const out = [];
  for (const a of accounts) out.push({ ...a, balanceMinor: await balanceOf(db, a.code) });
  return out;
}

export async function recentEntries(db: Db, code: string, limit = 20) {
  return q(db, `SELECT e.side, e.amount_minor AS "amountMinor", e.counterparty, j.reference, j.narrative, e.created_at AS "createdAt"
    FROM ledger_entry e JOIN ledger_journal j ON j.id = e.journal_id WHERE e.account_code=$1 ORDER BY e.created_at DESC LIMIT $2`, [code, limit]);
}
