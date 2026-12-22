import { useState } from 'react';
import { Alert, Button, Check, ErrorAlert, Panel, useAction } from '../../../components/ui';
import { api } from '../../../lib/api';

/** Business consent for SeedFi to retrieve and analyse its Alternative Bank statement. Separate from Seed Score and Periculum. */
export function SeedFiStatementConsentPanel({ facilityId }: { facilityId: string }) {
  const [consent, setConsent] = useState(false);
  const [authority, setAuthority] = useState(false);
  const [saved, setSaved] = useState(false);
  const record = useAction(async () => {
    await api.post(`/api/facilities/${facilityId}/seedfi-statement-consent`, {
      consent: true, authorityConfirmed: true, wordingVersion: 'SEEDFI_STATEMENT_V1',
    });
    setSaved(true); setConsent(false); setAuthority(false);
  });
  const revoke = useAction(async () => {
    await api.post(`/api/facilities/${facilityId}/seedfi-statement-consent/revoke`);
    setSaved(false);
  });
  return <Panel title="Permission for SeedFi statement and affordability analysis">
    <p className="small muted">
      With your permission, SeedFi may retrieve the last six months of your business's Alternative Bank account
      statement, using your account number, to analyse income and assess whether the requested financing is affordable.
      SeedFi's analysis is advisory only and will not automatically approve or decline financing.
      This permission is separate from SeedFi credit scoring and from Periculum.
    </p>
    <Check checked={consent} onChange={(e) => setConsent(e.target.checked)}
      label="I explicitly authorise SeedFi to retrieve and analyse the business's Alternative Bank statement for this application." />
    <Check checked={authority} onChange={(e) => setAuthority(e.target.checked)}
      label="I confirm I have authority to provide this permission on behalf of the business." />
    <div className="row">
      <Button variant="primary" loading={record.loading} disabled={!consent || !authority} onClick={() => record.run()}>
        Record SeedFi statement consent
      </Button>
      <Button loading={revoke.loading} onClick={() => revoke.run()}>Withdraw permission</Button>
    </div>
    {saved && <Alert tone="ok">SeedFi statement permission recorded.</Alert>}
    <ErrorAlert error={record.error ?? revoke.error} />
  </Panel>;
}
