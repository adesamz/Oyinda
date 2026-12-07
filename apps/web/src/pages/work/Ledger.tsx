import { useQuery } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { dateTime, humanize, money } from '../../lib/format';
import { Alert, Empty, ErrorAlert, Loading, PageHeader, Panel } from '../../components/ui';

type Account = { code: string; name: string; kind: string; balanceMinor: number };
type Entry = { side: 'DEBIT' | 'CREDIT'; amountMinor: number; counterparty: string | null; reference: string; narrative: string; createdAt: string };

export default function Ledger() {
  const q = useQuery({ queryKey: ['ledger'], queryFn: () => api.get<{ mode: string; accounts: Account[]; settlementEntries: Entry[] }>('/api/ledger/accounts') });
  return (
    <>
      <PageHeader title="Virtual ledger" sub="Demonstration general ledger for loan disbursements. Nothing here moves real money." />
      <Alert tone="info">Every payout is posted as a balanced journal: the facility's loan balance rises and the virtual settlement account pays the vendor. Journals cannot be edited or deleted.</Alert>
      {q.isLoading ? <Loading /> : q.error ? <ErrorAlert error={q.error} /> : (
        <>
          <Panel flush title="Accounts">
            {!q.data!.accounts.length ? <Empty title="No ledger accounts yet" /> : (
              <div className="table-wrap"><table className="data"><thead><tr><th>Code</th><th>Account</th><th>Type</th><th className="num">Balance</th></tr></thead>
                <tbody>{q.data!.accounts.map((a) => <tr key={a.code}><td className="mono small">{a.code}</td><td className="small">{a.name}</td><td className="small">{humanize(a.kind)}</td><td className="num">{money(a.balanceMinor)}</td></tr>)}</tbody></table></div>
            )}
          </Panel>
          <Panel flush title="Settlement account: latest entries">
            {!q.data!.settlementEntries.length ? <Empty title="No settlement activity yet" /> : (
              <div className="table-wrap"><table className="data"><thead><tr><th>When</th><th>Journal</th><th>Narrative</th><th>Counterparty</th><th>Side</th><th className="num">Amount</th></tr></thead>
                <tbody>{q.data!.settlementEntries.map((e, i) => <tr key={`${e.reference}-${i}`}><td className="small">{dateTime(e.createdAt)}</td><td className="mono xs">{e.reference}</td><td className="small">{e.narrative}</td><td className="small">{e.counterparty ?? '—'}</td><td className="small">{humanize(e.side)}</td><td className="num">{money(e.amountMinor)}</td></tr>)}</tbody></table></div>
            )}
          </Panel>
        </>
      )}
    </>
  );
}
