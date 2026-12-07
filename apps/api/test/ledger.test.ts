import { beforeAll, describe, expect, it } from 'vitest';
import { db, getApp, idem, staffLogin, type Client } from './helpers.js';
import { q } from '../src/db/pool.js';
import { balanceOf, ensureSettlement, fundSettlement, postJournal, SETTLEMENT } from '../src/modules/ledger/service.js';

let app: Awaited<ReturnType<typeof getApp>>;
let checker: Client;
let analyst: Client;

beforeAll(async () => {
  app = await getApp();
  checker = await staffLogin(app, 'demo.creditops');
  analyst = await staffLogin(app, 'demo.analyst');
});

describe('Virtual ledger (demonstration only)', () => {
  it('requires a session and the disbursement checker permission', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/ledger/accounts' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/ledger/funding', payload: {} })).statusCode).toBe(401);
    expect((await analyst.get('/api/ledger/accounts')).status).toBe(403);
    expect((await analyst.post('/api/ledger/funding', { amountMinor: 100, narrative: 'Not permitted', idempotencyKey: idem() })).status).toBe(403);
  });

  it('funding adds to the settlement account once per idempotency key', async () => {
    await ensureSettlement(db());
    const before = await balanceOf(db(), SETTLEMENT);
    const key = idem();
    const body = { amountMinor: 2_500_000_00, narrative: 'Demonstration top-up', idempotencyKey: key };
    const first = await checker.post('/api/ledger/funding', body);
    expect(first.status).toBe(201);
    expect(first.body.data.settlementBalanceMinor).toBe(before + 2_500_000_00);
    const again = await checker.post('/api/ledger/funding', body);
    expect(again.body.data.settlementBalanceMinor).toBe(before + 2_500_000_00);
  });

  it('rejects funding that is not a positive whole amount', async () => {
    expect((await checker.post('/api/ledger/funding', { amountMinor: 0, narrative: 'Zero funding', idempotencyKey: idem() })).status).toBe(400);
    expect((await checker.post('/api/ledger/funding', { amountMinor: 10.5, narrative: 'Fractional funding', idempotencyKey: idem() })).status).toBe(400);
  });

  it('writes an audit record for each funding', async () => {
    const rows = await q<any>(db(), `SELECT metadata FROM audit_log WHERE action='VIRTUAL_FUNDING_POSTED' ORDER BY occurred_at DESC LIMIT 1`);
    expect(rows[0].metadata.amountMinor).toBeGreaterThan(0);
  });

  it('refuses to post an unbalanced journal', async () => {
    await expect(postJournal(db(), {
      reference: `TEST:UNBALANCED:${idem()}`,
      narrative: 'Unbalanced test journal',
      legs: [{ account: SETTLEMENT, side: 'DEBIT', amountMinor: 100 }, { account: SETTLEMENT, side: 'CREDIT', amountMinor: 50 }],
    })).rejects.toThrow(/not balanced/);
  });

  it('every journal balances: total debits equal total credits', async () => {
    await fundSettlement(db(), { amountMinor: 1_000_00, narrative: 'Balance check top-up', idempotencyKey: idem() });
    const r = await q<any>(db(), `SELECT COALESCE(sum(amount_minor) FILTER (WHERE side='DEBIT'),0)::bigint AS d, COALESCE(sum(amount_minor) FILTER (WHERE side='CREDIT'),0)::bigint AS c FROM ledger_entry`);
    expect(Number(r[0].d)).toBe(Number(r[0].c));
  });

  it('posted entries cannot be changed or deleted', async () => {
    await expect(q(db(), 'UPDATE ledger_entry SET amount_minor = 1')).rejects.toThrow(/insert-only/);
    await expect(q(db(), 'DELETE FROM ledger_journal')).rejects.toThrow(/insert-only/);
  });

  it('settlement balance is the sum of its entries', async () => {
    const accounts = (await checker.get('/api/ledger/accounts')).body.data.accounts;
    const settlement = accounts.find((a: any) => a.code === SETTLEMENT);
    expect(settlement.balanceMinor).toBe(await balanceOf(db(), SETTLEMENT));
  });
});
