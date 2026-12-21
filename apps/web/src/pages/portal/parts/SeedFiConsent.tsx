import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../lib/api';
import { Alert, Button, Check, ErrorAlert, Panel, SelectInput, TextInput, useAction } from '../../../components/ui';

/** Purpose-specific permission, separate from the BVN/NIN identity-verification declaration. */
export function SeedFiConsentPanel({ facilityId, customerId }: { facilityId: string; customerId: string }) {
  const people = useQuery({ queryKey: ['identity', customerId],
    queryFn: () => api.get<any>(`/api/customers/${customerId}/identity`) });
  const [partyId, setPartyId] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [gender, setGender] = useState('');
  const [consent, setConsent] = useState(false);
  const [authority, setAuthority] = useState(false);
  const [saved, setSaved] = useState(false);
  const record = useAction(async () => {
    await api.post(`/api/facilities/${facilityId}/seedfi-consent`, {
      partyId, phoneNumber, gender, consent: true, authorityConfirmed: true,
      wordingVersion: 'SEEDFI_SCORE_V1',
    });
    setSaved(true);
    setPhoneNumber('');
    setConsent(false);
    setAuthority(false);
  });
  const revoke = useAction(async () => {
    await api.post(`/api/facilities/${facilityId}/seedfi-consent/revoke`, { partyId });
    setSaved(false);
  });
  const permitted = (people.data?.people ?? []).filter((p:any) => p.partyId);
  return <Panel title="Permission for SeedFi credit scoring">
    <p className="small muted">Separate from identity verification. Your Bank may request a SeedFi Seed Score for a named promoter as part of a financing assessment. This is an advisory signal and does not make an automatic approval decision.</p>
    <SelectInput label="Promoter" value={partyId} onChange={(e) => { setPartyId(e.target.value); setSaved(false); }}
      placeholder="Choose the person" options={permitted.map((p:any) => ({ value: p.partyId, label: p.name }))} />
    <div className="grid cols-2">
      <TextInput label="Promoter phone number" value={phoneNumber} onChange={(e) => setPhoneNumber(e.target.value)} placeholder="080..." />
      <SelectInput label="Gender on applicant record" value={gender} onChange={(e) => setGender(e.target.value)}
        placeholder="Select" options={[{value:'male',label:'Male'}, {value:'female',label:'Female'}]} />
    </div>
    <Check checked={consent} onChange={(e) => setConsent(e.target.checked)}
      label="I explicitly authorise the Bank to share this promoter's necessary identity details with SeedFi for a Seed Score in connection with this financing request." />
    <Check checked={authority} onChange={(e) => setAuthority(e.target.checked)}
      label="I confirm I am authorised to provide this permission for the named promoter and have informed them about this credit check." />
    <div className="row">
      <Button variant="primary" loading={record.loading} disabled={!partyId || !/^(?:0[789][01]\d{8}|\+234[789][01]\d{8})$/.test(phoneNumber) || !gender || !consent || !authority} onClick={() => record.run()}>
        Record consent
      </Button>
      <Button loading={revoke.loading} disabled={!partyId} onClick={() => revoke.run()}>Withdraw permission</Button>
    </div>
    {saved && <Alert tone="ok">Credit-scoring permission has been recorded for the selected promoter.</Alert>}
    <ErrorAlert error={record.error ?? revoke.error} />
  </Panel>;
}
