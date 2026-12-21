import { useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AuthLayout } from '../../components/Shells';
import { Alert, Button, ErrorAlert, TextInput, useAction } from '../../components/ui';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { SignedOutNotice } from '../../lib/session-timeout';
import { OtpField, ResendButton, otpErrorMessage } from './parts/OtpField';

export default function CustomerLogin() {
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string; reason?: string } };
  const { refresh } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [challenge, setChallenge] = useState<{ challengeId: string; otpSentTo: string; method?: 'SMS' | 'TOTP' | 'TOTP_ENROL'; enrolment?: { uri: string }; authenticatorLabel?: string } | null>(null);
  const [code, setCode] = useState('');
  const qr = useMemo(() => {
    if (challenge?.method !== 'TOTP_ENROL' || !challenge.enrolment?.uri) return null;
    const image = qrcode(0, 'M');
    image.addData(challenge.enrolment.uri);
    image.make();
    const size = image.getModuleCount();
    const dark: { x: number; y: number }[] = [];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (image.isDark(y, x)) dark.push({ x, y });
    return { size, dark };
  }, [challenge]);
  const start = useAction(async () => { setChallenge(await api.post('/api/auth/customer/login/start', { email, password })); setCode(''); });
  const verify = useAction(async () => {
    await api.post('/api/auth/customer/login/verify', { email, challengeId: challenge!.challengeId, code });
    setPassword('');
    await refresh();
    nav(loc.state?.from?.startsWith('/portal') ? loc.state.from : '/portal', { replace: true });
  });
  return (
    <AuthLayout heading="Welcome back." text="Sign in with your company e-mail and password, then verify your identity with your assigned security method.">
      {!challenge ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void start.run(); }}>
          <div><h2>Sign in</h2><p className="muted">Customer portal</p></div>
          <SignedOutNotice reason={loc.state?.reason} />
          <ErrorAlert error={start.error} />
          <TextInput label="Company e-mail address" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <TextInput label="Password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <Button type="submit" variant="primary" size="lg" loading={start.loading} disabled={!email || !password}>Continue</Button>
          <p className="small muted"><Link to="/recover-account">Forgot password or locked out?</Link></p>
          <p className="small muted">New to Credit360? <Link to="/onboarding">Register your business</Link></p>
        </form>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void verify.run(); }}>
          <div><h2>{challenge.method === 'TOTP_ENROL' ? 'Set up your Google Authenticator' : 'Enter your verification code'}</h2><p className="muted">{challenge.method === 'SMS' ? <>We sent a 6-digit code to <strong>{challenge.otpSentTo}</strong>.</> : challenge.method === 'TOTP_ENROL' ? `This is your one-time setup. Scan your unique QR code. Google Authenticator will automatically label it ${challenge.authenticatorLabel ?? 'Credit360 Customer'}. Enter the generated six-digit code and keep the entry for future sign-ins.` : `Find ${challenge.authenticatorLabel ?? 'your Credit360 customer account'} in Google Authenticator and enter its current six-digit code. You do not need to scan again; the QR is hidden after enrolment to keep your account secure.`}</p></div>
          {qr && (
            <div className="panel"><div className="panel-body" style={{ display: 'grid', justifyItems: 'center', gap: 12 }}>
              <div style={{ padding: 12, background: '#fff', borderRadius: 12 }}>
                <svg viewBox={`-4 -4 ${qr.size + 8} ${qr.size + 8}`} width={224} height={224} role="img" aria-label="Personal Google Authenticator QR code" style={{ display: 'block', maxWidth: '100%' }}>
                  <rect x={-4} y={-4} width={qr.size + 8} height={qr.size + 8} fill="#fff" />
                  {qr.dark.map(({ x, y }) => <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill="#000" />)}
                </svg>
              </div>
              <p className="xs muted">Your QR is private. Do not share it.</p>
            </div></div>
          )}
          {verify.error && (verify.error as any).status === 423 ? <Alert tone="danger" title="Sign-in locked">{(verify.error as any).message}</Alert> : null}
          <OtpField value={code} onChange={setCode} error={verify.error && (verify.error as any).status !== 423 ? otpErrorMessage(verify.error) : undefined} />
          <Button type="submit" variant="primary" size="lg" loading={verify.loading} disabled={code.length !== 6}>Sign in</Button>
          <div className="row between">
            <Button variant="ghost" size="sm" onClick={() => { setChallenge(null); setCode(''); setPassword(''); }}>Start again</Button>
            {challenge.method === 'SMS' && <ResendButton onResend={() => start.run()} />}
          </div>
        </form>
      )}
    </AuthLayout>
  );
}
