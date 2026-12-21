import { useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Link, useNavigate } from 'react-router-dom';
import { AuthLayout } from '../../components/Shells';
import { Alert, Button, ErrorAlert, TextInput, useAction } from '../../components/ui';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { OtpField, otpErrorMessage } from './parts/OtpField';

type Stage = 'IDENTIFY' | 'VERIFY' | 'PASSWORD' | 'DONE';
const DEMO_ACCOUNT = '0100000001';

export default function RecoverAccount() {
  const nav = useNavigate();
  const { refresh } = useAuth();
  const [stage, setStage] = useState<Stage>('IDENTIFY');
  const [account, setAccount] = useState(DEMO_ACCOUNT);
  const [contact, setContact] = useState('');
  const [fullName, setFullName] = useState('');
  const [role, setRole] = useState('');
  const [setupUri, setSetupUri] = useState('');
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');

  const begin = useAction(async () => {
    const response = await api.post('/api/onboarding/start', {
      accountNumber: account, fullName, roleInCompany: role, contact,
      channel: 'AUTHENTICATOR', intent: 'RECOVER',
    });
    if (!response.enrolment?.uri) throw new Error('Authenticator setup was not returned.');
    setSetupUri(response.enrolment.uri);
    setStage('VERIFY');
  });
  const verify = useAction(async () => {
    const response = await api.post('/api/onboarding/verify-otp', { code });
    if (!response.alreadyRegistered) throw new Error('This account does not need recovery. Please register instead.');
    setUsername(response.username ?? '');
    setStage('PASSWORD');
  });
  const recover = useAction(async () => {
    await api.post('/api/onboarding/demo-recover', { password });
    setStage('DONE');
    try { await refresh(); } catch { /* A session refresh failure does not undo recovery. */ }
  });
  const checks = [
    { label: 'At least 8 characters', valid: password.length >= 8 },
    { label: 'One capital letter', valid: /[A-Z]/.test(password) },
    { label: 'One number', valid: /[0-9]/.test(password) },
    { label: 'One symbol', valid: /[^A-Za-z0-9]/.test(password) },
  ];
  const qr = useMemo(() => {
    if (!setupUri) return null;
    const image = qrcode(0, 'M');
    image.addData(setupUri);
    image.make();
    const size = image.getModuleCount();
    const dark: { x: number; y: number }[] = [];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (image.isDark(y, x)) dark.push({ x, y });
    return { size, dark };
  }, [setupUri]);

  return (
    <AuthLayout heading="Recover your Credit360 account." text="Already registered? Reset access from here, without starting a new business registration.">
      <div className="stack">
        <p className="small muted">Account recovery · {stage === 'IDENTIFY' ? 'Identify account' : stage === 'VERIFY' ? 'Verify' : stage === 'PASSWORD' ? 'New password' : 'Completed'}</p>
        {stage === 'IDENTIFY' && (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void begin.run(); }}>
            <h2>Recover existing account</h2>
            <Alert tone="warn">Google Authenticator recovery is currently available for the synthetic ABC Manufacturing demo account only. Real customer account recovery requires a bank-approved verification process.</Alert>
            <TextInput label="Business account number" required inputMode="numeric" maxLength={10} value={account} onChange={(e) => setAccount(e.target.value.replace(/\D/g, '').slice(0, 10))} />
            <TextInput label="Your full name" required value={fullName} onChange={(e) => setFullName(e.target.value)} />
            <TextInput label="Role in the business" required value={role} onChange={(e) => setRole(e.target.value)} />
            <TextInput label="Registered demo mobile number" type="tel" required value={contact} onChange={(e) => setContact(e.target.value)} />
            <ErrorAlert error={begin.error} />
            <Button type="submit" variant="primary" size="lg" loading={begin.loading} disabled={account !== DEMO_ACCOUNT || fullName.trim().length < 3 || role.trim().length < 2 || !contact.trim()}>Continue to authenticator</Button>
            <p className="small muted">Remember your password? <Link to="/login">Back to sign in</Link></p>
          </form>
        )}
        {stage === 'VERIFY' && (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void verify.run(); }}>
            <h2>Verify with Google Authenticator</h2>
            <p className="muted">Open Google Authenticator, scan this new demo QR code, and enter the current 6-digit code. No SMS will be sent.</p>
            {qr && <div className="panel"><div className="panel-body" style={{ display: 'grid', justifyItems: 'center' }}>
              <div style={{ padding: 12, background: '#fff', borderRadius: 12 }}>
                <svg viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`} width={224} height={224} role="img" aria-label="Demo recovery authenticator QR code" style={{ display: 'block', maxWidth: '100%' }}>
                  <rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#fff" />
                  {qr.dark.map(({ x, y }) => <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="#000" />)}
                </svg>
              </div>
            </div></div>}
            <OtpField value={code} onChange={setCode} error={otpErrorMessage(verify.error)} />
            <Button type="submit" variant="primary" size="lg" loading={verify.loading} disabled={code.length !== 6}>Verify account</Button>
            <Button variant="ghost" size="sm" onClick={() => { setStage('IDENTIFY'); setCode(''); }}>Start again</Button>
          </form>
        )}
        {stage === 'PASSWORD' && (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void recover.run(); }}>
            <h2>Set a new password</h2>
            {username && <p className="muted">Existing username: <strong>{username}</strong></p>}
            <TextInput label="New password" type="password" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            <ul className="checklist small" aria-label="Password requirements">{checks.map((c) => <li key={c.label} className={c.valid ? 'ok' : ''}>{c.label}</li>)}</ul>
            <TextInput label="Confirm new password" type="password" autoComplete="new-password" required value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            {password && confirm && password !== confirm && <Alert tone="warn">Passwords do not match.</Alert>}
            <ErrorAlert error={recover.error} />
            <Button type="submit" variant="primary" size="lg" loading={recover.loading} disabled={checks.some(c => !c.valid) || password !== confirm}>Reset password and unlock demo</Button>
          </form>
        )}
        {stage === 'DONE' && (
          <div className="stack">
            <h2>Account recovered</h2>
            <Alert tone="ok">Your demo password has been changed, and the previous account lock has been cleared. Your existing business registration remains unchanged.</Alert>
            <Button variant="primary" size="lg" onClick={() => nav('/portal', { replace: true })}>Open my dashboard</Button>
            <p className="small muted">If the session has expired, <Link to="/login">return to customer sign in</Link>.</p>
          </div>
        )}
      </div>
    </AuthLayout>
  );
}
