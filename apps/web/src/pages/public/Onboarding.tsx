import { useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Link, useNavigate } from 'react-router-dom';
import { AuthLayout } from '../../components/Shells';
import { Alert, Button, Check, Drawer, ErrorAlert, Field, KV, SelectInput, TextInput, fieldError, useAction } from '../../components/ui';
import { api } from '../../lib/api';
import { date } from '../../lib/format';
import { useAuth } from '../../lib/auth';
import { OtpField, ResendButton, otpErrorMessage } from './parts/OtpField';

type Stage = 'ACCOUNT' | 'OTP' | 'PASSWORD' | 'DONE';
const STAGES: [Stage, string][] = [['ACCOUNT', 'Account'], ['OTP', 'Verify'], ['PASSWORD', 'Create account'], ['DONE', 'Welcome']];

interface Policy { minLength: number; maxLength: number; requireUpper: boolean; requireLower: boolean; requireDigit: boolean; requireSymbol: boolean; disallowPersonalInfo: boolean }
interface Verified {
  business: { name: string; accountName: string; rcNumber: string | null; tin: string | null; incorporationDate: string | null; address: string; accounts: { account: string; currency: string; product: string }[]; registeredPhone: string };
  applicant: { name: string; roleInCompany: string };
  username: string | null;
  alreadyRegistered: boolean;
  passwordPolicy: Policy | null;
  terms: { version: string; termsText: string; privacyText: string } | null;
}

/** Client-side mirror of the server policy, for immediate feedback only — the server re-checks every rule. */
function unmet(p: Policy | null, pw: string): string[] {
  if (!p) return [];
  const out: string[] = [];
  if (pw.length < p.minLength) out.push(`At least ${p.minLength} characters`);
  if (pw.length > p.maxLength) out.push(`No more than ${p.maxLength} characters`);
  if (p.requireUpper && !/[A-Z]/.test(pw)) out.push('At least one upper-case letter');
  if (p.requireLower && !/[a-z]/.test(pw)) out.push('At least one lower-case letter');
  if (p.requireDigit && !/[0-9]/.test(pw)) out.push('At least one number');
  if (p.requireSymbol && !/[^A-Za-z0-9]/.test(pw)) out.push('At least one special character');
  return out;
}

export default function Onboarding() {
  const nav = useNavigate();
  const { refresh } = useAuth();
  const [stage, setStage] = useState<Stage>('ACCOUNT');
  const [form, setForm] = useState({ accountNumber: '', fullName: '', roleInCompany: '', channel: 'EMAIL' as 'SMS' | 'EMAIL' | 'AUTHENTICATOR', contact: '' });
  const [sentTo, setSentTo] = useState<{ channel: 'SMS' | 'EMAIL' | 'AUTHENTICATOR'; phone: string | null; email: string | null } | null>(null);
  const [totpSetup, setTotpSetup] = useState<{ uri: string; secret: string } | null>(null);
  const [code, setCode] = useState('');
  const [verified, setVerified] = useState<Verified | null>(null);
  const [pw, setPw] = useState({ password: '', confirm: '', acceptTerms: false, privacyConsent: false });
  const [popup, setPopup] = useState<string[] | null>(null);
  const [done, setDone] = useState<{ username: string; welcomeEmailSentTo?: string; welcomeEmailSent?: boolean; recovered?: boolean } | null>(null);

  const start = useAction(async () => { const r = await api.post('/api/onboarding/start', form); setSentTo(r.otpSentTo); setTotpSetup(r.enrolment ?? null); setCode(''); setStage('OTP'); });
  const resend = () => api.post('/api/onboarding/resend-otp').then((r: any) => setSentTo(r.otpSentTo));
  const verify = useAction(async () => {
    const result = await api.post('/api/onboarding/verify-otp', { code }) as Verified;
    setVerified({ ...result, passwordPolicy: result.passwordPolicy
      ? { ...result.passwordPolicy, minLength: 8, requireUpper: true, requireLower: false, requireDigit: true, requireSymbol: true, disallowPersonalInfo: false }
      : null });
    setStage('PASSWORD');
  });
  const complete = useAction(async () => {
    try {
      const result = await api.post('/api/onboarding/complete', { password: pw.password, acceptTerms: pw.acceptTerms, privacyConsent: pw.privacyConsent, termsVersion: verified!.terms?.version ?? '' });
      setDone(result);
      setStage('DONE');
      // Registration already succeeded. Session refresh failure must not replace the welcome screen.
      try { await refresh(); } catch { /* user can sign in again if session is unavailable */ }
    } catch (e: any) {
      if (e?.code === 'PASSWORD_POLICY') { setPopup(e.details?.unmet ?? [e.message]); return; }
      throw e;
    }
  });
  const issues = useMemo(() => unmet(verified?.passwordPolicy ?? null, pw.password), [verified, pw.password]);
  const submitPassword = () => {
    // SWR: where the password does not meet the requirements, notify the customer with a pop-up.
    if (issues.length) { setPopup(issues); return; }
    if (pw.password !== pw.confirm) { setPopup(['The two passwords do not match']); return; }
    void complete.run();
  };

  const qr = useMemo(() => {
    if (!totpSetup?.uri) return null;
    const value = qrcode(0, 'M');
    value.addData(totpSetup.uri);
    value.make();
    const size = value.getModuleCount();
    const dark: { x: number; y: number }[] = [];
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++)
        if (value.isDark(y, x)) dark.push({ x, y });
    return { size, dark };
  }, [totpSetup]);
  const idx = STAGES.findIndex(([s]) => s === stage);
  return (
    <AuthLayout heading="Set up Credit360 for your business." text="We verify your business against the Bank's records. Your registered details come directly from core banking, so you do not need to re-enter them.">
      <ol className="stepper" aria-label="Onboarding progress" style={{ marginBottom: 24 }}>
        {STAGES.map(([s, l], i) => <li key={s} className={i < idx ? 'done' : i === idx ? 'current' : ''} aria-current={i === idx ? 'step' : undefined}>{l}</li>)}
      </ol>

      {stage === 'ACCOUNT' && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void start.run(); }}>
          <div><h2>Your business account</h2><p className="muted">Enter your Alternative Bank business account number, your name and your role in the company.</p></div>
          <ErrorAlert error={start.error && !fieldError(start.error, 'accountNumber') ? start.error : null} />
          <TextInput label="Company account number" inputMode="numeric" maxLength={10} required autoFocus value={form.accountNumber} onChange={(e) => {
            const account = e.target.value.replace(/\D/g, '').slice(0, 10);
            setForm({ ...form, accountNumber: account, channel: account === '0100000001' ? 'AUTHENTICATOR' : form.accountNumber === '0100000001' ? 'EMAIL' : form.channel, contact: account === form.accountNumber ? form.contact : '' });
          }} hint="10-digit NUBAN." error={fieldError(start.error, 'accountNumber')} />
          <TextInput label="Your full name" required autoComplete="name" value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} error={fieldError(start.error, 'fullName')} />
          <TextInput label="Your role in the company" required placeholder="e.g. Chief Financial Officer" value={form.roleInCompany} onChange={(e) => setForm({ ...form, roleInCompany: e.target.value })} error={fieldError(start.error, 'roleInCompany')} />
          {form.accountNumber === '0100000001' && <Alert tone="info">SMS verification is temporarily disabled. For this demo account, use Google Authenticator without SMS, or choose email verification (currently using the test outbox).</Alert>}
          <SelectInput label="Verification process — choose how to verify" value={form.channel} options={[{ value: 'AUTHENTICATOR', label: 'Google Authenticator (demo only)' }, { value: 'EMAIL', label: 'Email one-time code' }]} onChange={(e) => setForm({ ...form, channel: e.target.value as 'SMS' | 'EMAIL' | 'AUTHENTICATOR', contact: '' })} />
          <TextInput label={form.channel === 'EMAIL' ? 'Registered email address' : 'Registered mobile number'} type={form.channel === 'EMAIL' ? 'email' : 'tel'} autoComplete={form.channel === 'EMAIL' ? 'email' : 'tel'} placeholder={form.channel === 'EMAIL' ? 'Enter the email registered with the Bank' : 'Enter the number registered with the demo account'} required value={form.contact} onChange={(e) => setForm({ ...form, contact: e.target.value })} hint="For your security, this must match the Bank's existing record. Entering a new number or email here will not change the delivery destination." />
          {form.channel === 'AUTHENTICATOR'
            ? <Alert tone="warn">Demo simulation only. Scan a QR code with Google Authenticator to test the onboarding experience. This does not prove ownership of a real bank account and is unavailable for production customers.</Alert>
            : <p className="xs muted">SMS verification is temporarily unavailable. Email verification for the demo currently uses the test outbox rather than a real mailbox.</p>}
          <Button type="submit" variant="primary" size="lg" loading={start.loading} disabled={form.accountNumber.length !== 10 || form.fullName.trim().length < 3 || form.roleInCompany.trim().length < 2 || !form.contact.trim()}>Continue</Button>
          <p className="small muted">Already registered? <Link to="/login">Sign in</Link> · <Link to="/recover-account">Recover account</Link></p>
        </form>
      )}

      {stage === 'OTP' && sentTo && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void verify.run(); }}>
          {sentTo.channel === 'AUTHENTICATOR' ? (
              <>
                <div><h2>Set up Google Authenticator</h2><p className="muted">For this synthetic demo only, open Google Authenticator, tap Add account, select Scan a QR code, and scan below. Enter the generated six-digit code to continue.</p></div>
                {qr && (
                  <div className="panel"><div className="panel-body" style={{ display: 'grid', justifyItems: 'center', gap: 12 }}>
                    <div style={{ padding: 12, background: '#fff', borderRadius: 12 }}>
                      <svg viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`} width={224} height={224} role="img" aria-label="Demo authenticator QR code" style={{ display: 'block', maxWidth: '100%', imageRendering: 'pixelated' }}>
                        <rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#fff" />
                        {qr.dark.map(({ x, y }) => <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="#000" />)}
                      </svg>
                    </div>
                    <p className="xs muted">Scan only with your own authenticator app. Do not share this QR code.</p>
                  </div></div>
                )}
                {!qr && <Alert tone="warn">The QR code is unavailable. Restart demo onboarding to generate a new one.</Alert>}
                <Alert tone="warn">Demo verification is not bank identity verification. No SMS is sent when this option is selected.</Alert>
              </>
            ) : (
              <div><h2>Verify it’s you</h2><p className="muted">A 6-digit code was requested for the registered {sentTo.channel === 'SMS' ? 'mobile number' : 'email address'} <strong>{sentTo.channel === 'SMS' ? sentTo.phone : sentTo.email}</strong>.</p></div>
            )}
          <OtpField value={code} onChange={setCode} error={otpErrorMessage(verify.error)} />
          <Button type="submit" variant="primary" size="lg" loading={verify.loading} disabled={code.length !== 6}>Verify</Button>
          <div className="row between">
            <Button variant="ghost" size="sm" onClick={() => { setStage('ACCOUNT'); setCode(''); }}>Change account number</Button>
            {sentTo.channel !== 'AUTHENTICATOR' && <ResendButton onResend={resend} />}
          </div>
          <p className="xs muted">{sentTo.channel === 'AUTHENTICATOR' ? 'If the QR expires, restart onboarding to generate a new one. This demo setup is separate from any later login MFA enrolment.' : 'If you no longer have access to the registered contact, ask your relationship manager to update the bank record.'}</p>
        </form>
      )}

      {stage === 'PASSWORD' && verified && (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); submitPassword(); }}>
          <div><h2>{verified.business.accountName}</h2><p className="muted">Account verified. These details are held on the Bank's core banking record and cannot be edited here.</p></div>
          {verified.alreadyRegistered && <Alert tone="info" title="Already registered">Your business account already exists. <Link to="/recover-account">Recover your account</Link> or <Link to="/login">sign in</Link>. Registration does not reset an existing password.</Alert>}
          <div className="panel"><div className="panel-body">
            <KV items={[
              ['Account name', <strong key="n">{verified.business.accountName}</strong>],
              ['RC number', verified.business.rcNumber],
              ['TIN', verified.business.tin],
              ['Incorporated', date(verified.business.incorporationDate)],
              ['Accounts', verified.business.accounts.map((a) => `${a.account} · ${a.currency} · ${a.product}`).join('\n')],
              ['Applicant', `${verified.applicant.name} — ${verified.applicant.roleInCompany}`],
            ]} />
          </div></div>
          {!verified.username ? (
            <Alert tone="warn" title="No company e-mail on record">The Bank does not hold a company e-mail address for this account. Ask your relationship manager or branch to update it, then start again.</Alert>
          ) : (
            <>
              <h3>Create your Credit360 account</h3>
              <TextInput label="Username (company e-mail on the Bank's record)" value={verified.username} readOnly hint="You will sign in with this e-mail address." />
              <TextInput label="Password" type="password" autoComplete="new-password" required value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} />
              {verified.passwordPolicy && (
                <ul className="checklist small" aria-label="Password requirements">
                  {['At least 8 characters', 'At least one upper-case letter', 'At least one number', 'At least one special character'].map((rule) => <li key={rule} className={issues.includes(rule) ? '' : 'ok'}>{rule}</li>)}
                </ul>
              )}
              <TextInput label="Confirm password" type="password" autoComplete="new-password" required value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
              {verified.terms ? (
                <>
                  <Field label={`Terms and conditions (version ${verified.terms.version})`}>{() => <div className="panel small" style={{ maxHeight: 140, overflowY: 'auto', padding: 12 }} tabIndex={0}>{verified.terms!.termsText}</div>}</Field>
                  <Check label="I have read and accept the terms and conditions, and I am authorised to act for this business." checked={pw.acceptTerms} onChange={(e) => setPw({ ...pw, acceptTerms: e.target.checked })} />
                  <Field label="Data privacy terms">{() => <div className="panel small" style={{ maxHeight: 140, overflowY: 'auto', padding: 12 }} tabIndex={0}>{verified.terms!.privacyText}</div>}</Field>
                  <Check label="I accept the data privacy terms (NDPA 2023)." checked={pw.privacyConsent} onChange={(e) => setPw({ ...pw, privacyConsent: e.target.checked })} />
                </>
              ) : <Alert tone="warn">The terms are temporarily unavailable. Please try again shortly.</Alert>}
              <ErrorAlert error={complete.error} />
              <Button type="submit" variant="primary" size="lg" loading={complete.loading} disabled={verified.alreadyRegistered || !verified.terms || !pw.acceptTerms || !pw.privacyConsent || !pw.password || !pw.confirm}>Create account</Button>
            </>
          )}
        </form>
      )}

      {stage === 'DONE' && done && (
        <div className="stack">
          <div><h2>{done.recovered ? 'Demo account recovered' : 'Your account is ready'}</h2><p className="muted">{done.recovered ? 'Your demo password has been reset and your account unlocked.' : 'Your customer registration is complete.'} Your username is <strong>{done.username}</strong>.</p></div>
          {done.recovered ? <Alert tone="ok" title="Ready to continue">You can open your dashboard now. Future customer sign-in remains subject to available MFA options.</Alert> : done.welcomeEmailSent
            ? <Alert tone="ok" title="Welcome message queued">A verification email was accepted by the configured messaging service for <strong>{done.welcomeEmailSentTo}</strong>.</Alert>
            : <Alert tone="warn" title="Registration succeeded; email unavailable">Your account was created, but a welcome email could not be sent. You do not need to register again. Contact the demo administrator about email verification.</Alert>}
          <Button variant="primary" size="lg" onClick={() => nav('/portal', { replace: true })}>Go to my dashboard</Button>
        </div>
      )}

      {popup && (
        <Drawer center title="Your password needs attention" onClose={() => setPopup(null)} footer={<Button variant="primary" onClick={() => setPopup(null)}>Update password</Button>}>
          <p>Your password does not meet the Bank's requirements:</p>
          <ul>{popup.map((x) => <li key={x}>{x}</li>)}</ul>
        </Drawer>
      )}
    </AuthLayout>
  );
}
