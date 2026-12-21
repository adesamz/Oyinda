import { useState } from 'react';
import { Alert, Button, Check, ErrorAlert, Panel, useAction } from '../../../components/ui';
import { api } from '../../../lib/api';

/** Specific business-level disclosure consent, separate from SeedFi and identity verification. */
export function PericulumConsentPanel({ facilityId }: { facilityId: string }) {
  const [consent, setConsent] = useState(false);
  const [authority, setAuthority] = useState(false);
  const [saved, setSaved] = useState(false);
  const record = useAction(async () => {
    await api.post(`/api/facilities/${facilityId}/periculum-consent`, {
      consent: true, authorityConfirmed: true, wordingVersion: 'PERICULUM_STATEMENT_V1',
    });
    setSaved(true); setConsent(false); setAuthority(false);
  });
  const revoke = useAction(async () => {
    await api.post(`/api/facilities/${facilityId}/periculum-consent/revoke`);
    setSaved(false);
  });
  return <Panel title="Permission for Periculum statement analytics">
    <p className="small muted">
      With your permission, the Bank may securely share validated bank transaction dates, descriptions and
      amounts with Periculum Insights to analyse business cash flow, monthly credits and debits as part of
      this financing assessment. Periculum's analysis is advisory only and will not automatically approve or decline financing.
      This permission is separate from SeedFi credit scoring.
    </p>
    <Check checked={consent} onChange={(e) => setConsent(e.target.checked)}
      label="I explicitly authorise the Bank to share the business's validated bank transaction information with Periculum for this application." />
    <Check checked={authority} onChange={(e) => setAuthority(e.target.checked)}
      label="I confirm I have authority to provide this permission on behalf of the business." />
    <div className="row">
      <Button variant="primary" loading={record.loading} disabled={!consent || !authority} onClick={() => record.run()}>
        Record Periculum consent
      </Button>
      <Button loading={revoke.loading} onClick={() => revoke.run()}>Withdraw permission</Button>
    </div>
    {saved && <Alert tone="ok">Statement analytics permission recorded.</Alert>}
    <ErrorAlert error={record.error ?? revoke.error} />
  </Panel>;
}
