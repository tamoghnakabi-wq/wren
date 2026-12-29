'use client';

import { Copy, Download, KeyRound, Lock, Mail, Smartphone } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/client/api';
import { enrollFlow } from '@/lib/client/enroll';
import { formatRecoveryCode, mfaError, mfaInfo, sendEmailCode, verifyEmailCode, type MfaInfo } from '@/lib/client/mfa';
import { supabase } from '@/lib/client/supabase';
import { Badge, Button, Dialog, Input, Label, Skeleton, useConfirm, useToast } from '../ui';
import { useStepUp } from './step-up';

// Settings → Security: two-step sign-in. Authenticator apps and recovery codes are Supabase Auth
// MFA factors managed from the browser (Supabase itself requires an aal2 session to remove or
// replace them); email codes are Wren's (turned on and off through the API). Changes ask the user
// to confirm with their second step first.

interface Factor {
  id: string;
  friendly_name?: string;
  created_at: string;
}

async function loadSecurity() {
  const sb = supabase();
  const [info, f] = await Promise.all([mfaInfo(), sb.auth.mfa.listFactors()]);
  if (!info || f.error) throw new Error('Couldn’t load your sign-in settings.');
  const factors = ((f.data?.totp ?? []) as (Factor & { status: string })[]).filter((x) => x.status === 'verified');
  let codesLeft: { remaining: number; total: number } | null = null;
  if (info?.recoveryCodes) {
    const st = await sb.auth.mfa.recoveryCodes.getStatus();
    if (st.data) codesLeft = { remaining: st.data.remaining, total: st.data.total };
  }
  return { info, factors, codesLeft };
}

export function SecuritySettings({ section: Section, row: Row }: { section: React.ComponentType<{ title: string; subtitle?: string; children: React.ReactNode }>; row: React.ComponentType<{ title: string; body?: React.ReactNode; children?: React.ReactNode }> }) {
  const toast = useToast();
  const confirm = useConfirm();
  const stepUp = useStepUp();
  const [info, setInfo] = useState<MfaInfo | null>(null);
  const [factors, setFactors] = useState<Factor[]>([]);
  const [codesLeft, setCodesLeft] = useState<{ remaining: number; total: number } | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [changingPw, setChangingPw] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [emailOn, setEmailOn] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const [nonce, setNonce] = useState(0);
  const [failed, setFailed] = useState(false);
  const reload = useCallback(() => {
    setFailed(false);
    setNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadSecurity().then((r) => {
      if (cancelled) return;
      setInfo(r.info);
      setFactors(r.factors);
      setCodesLeft(r.codesLeft);
    }).catch(() => {
      if (!cancelled) {
        setInfo(null);
        setFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [nonce]);

  if (failed) {
    return (
      <Section title="Security" subtitle="Couldn’t load your sign-in settings.">
        <Button size="sm" variant="secondary" onClick={reload}>Try again</Button>
      </Section>
    );
  }

  if (!info) {
    return (
      <Section title="Security" subtitle="Two-step sign-in asks for a code after your password. Deleting your account and linking a computer ask for it again.">
        <div className="space-y-2 px-4 py-3.5">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-3.5 w-64" />
        </div>
        <div className="space-y-2 px-4 py-3.5">
          <Skeleton className="h-4 w-44" />
          <Skeleton className="h-3.5 w-56" />
        </div>
        <div className="space-y-2 px-4 py-3.5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3.5 w-60" />
        </div>
      </Section>
    );
  }
  const hasApp = factors.length > 0;

  async function removeFactor(f: Factor) {
    if (!(await stepUp())) return;
    // From Supabase, not from when this page loaded: another tab may have removed one meanwhile.
    const fresh = await loadSecurity().catch(() => null);
    const last = (fresh?.factors ?? factors).filter((x) => x.id !== f.id).length === 0;
    const ok = await confirm({
      title: 'Remove this authenticator app?',
      body: (fresh?.info.email ?? info?.email)
        ? `Signing in will still need a code sent by email.${last ? ' Your recovery codes will stop working.' : ''}`
        : last ? 'Signing in will only need your password again, and your recovery codes stop working.' : 'You can still sign in with your other authenticator app.',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    setBusy(f.id);
    try {
      const sb = supabase();
      // With the last app gone, the database removes the recovery codes in the same step (migration
      // 0010), so they're never the only factor left, even with two removals at once.
      const { error } = await sb.auth.mfa.unenroll({ factorId: f.id });
      if (error) throw new Error(mfaError(error));
      await sb.auth.refreshSession();
      toast('Authenticator app removed.', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
      reload();
    }
  }

  async function removeCodes() {
    if (!(await stepUp())) return;
    const ok = await confirm({ title: 'Remove your recovery codes?', body: 'Signing in will only need your password.', confirmLabel: 'Remove', danger: true });
    if (!ok) return;
    setBusy('codes');
    try {
      const r = await supabase().auth.mfa.recoveryCodes.unenroll();
      if (r.error && r.error.code !== 'mfa_factor_not_found') throw new Error(mfaError(r.error));
      await supabase().auth.refreshSession();
      toast('Recovery codes removed.', 'success');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
      reload();
    }
  }

  async function newCodes() {
    if (!(await stepUp())) return;
    setBusy('codes');
    try {
      const sb = supabase();
      const r = info?.recoveryCodes ? await sb.auth.mfa.recoveryCodes.regenerate() : await sb.auth.mfa.recoveryCodes.generate();
      if (r.error) throw new Error(mfaError(r.error));
      setCodes(r.data.codes);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
      reload();
    }
  }

  async function turnOffEmail() {
    const body = hasApp ? 'Signing in will ask for a code from your authenticator app instead.'
      : info?.recoveryCodes ? 'Signing in will ask for a recovery code instead.' : 'Signing in will only need your password.';
    const ok = await confirm({ title: 'Turn off email codes?', body, confirmLabel: 'Turn off', danger: true });
    if (!ok) return;
    setBusy('email');
    try {
      await api('/api/mfa/email', { method: 'DELETE' }); // asks to confirm with a code first if needed
      toast('Email codes turned off.', 'success');
    } catch (e) {
      if ((e as ApiError).code !== 'step_up_required') toast((e as Error).message, 'error');
    } finally {
      setBusy(null);
      reload();
    }
  }

  return (
    <>
      <Section title="Security" subtitle="Two-step sign-in asks for a code after your password. Deleting your account and linking a computer ask for it again.">
        <Row title="Password" body="Choose a new password for your Wren account.">
          <Button size="sm" variant="secondary" onClick={async () => (await stepUp()) && setChangingPw(true)}>
            <Lock className="h-4 w-4" aria-hidden /> Change
          </Button>
        </Row>
        <Row
          title="Authenticator app"
          body={
            hasApp ? (
              <span className="flex flex-col gap-1">
                {factors.map((f) => (
                  <span key={f.id} className="flex items-center gap-2">
                    <Smartphone className="h-3.5 w-3.5" aria-hidden /> {f.friendly_name || 'Authenticator app'}
                    <button type="button" className="underline underline-offset-2 hover:text-text disabled:opacity-50" disabled={busy === f.id} onClick={() => removeFactor(f)} aria-label={`Remove ${f.friendly_name || 'Authenticator app'}`}>
                      Remove
                    </button>
                  </span>
                ))}
              </span>
            ) : (
              'Get a code from an app like 1Password, Google Authenticator or Authy each time you sign in.'
            )
          }
        >
          {hasApp ? <Badge tone="success">On</Badge> : null}
          <Button size="sm" variant={hasApp ? 'secondary' : 'primary'} onClick={async () => (await stepUp()) && setEnrolling(true)} aria-label={hasApp ? 'Add another authenticator app' : 'Set up an authenticator app'}>
            {hasApp ? 'Add another' : 'Set up'}
          </Button>
        </Row>
        {hasApp && (
          <Row title="Recovery codes" body={codesLeft ? `${codesLeft.remaining} of ${codesLeft.total} left. Use one to sign in if you lose your phone.` : 'One-time codes for signing in if you lose your phone.'}>
            {codesLeft?.remaining === 0 && <Badge tone="warning">None left</Badge>}
            <Button size="sm" variant="secondary" loading={busy === 'codes'} onClick={newCodes} aria-label={codesLeft ? 'Get new recovery codes' : 'Create recovery codes'}>
              <KeyRound className="h-4 w-4" /> {codesLeft ? 'Get new codes' : 'Create codes'}
            </Button>
          </Row>
        )}
        {!hasApp && info.recoveryCodes && (
          <Row title="Recovery codes" body="Only recovery codes are left, so signing in still asks for one. Set up an authenticator app, or remove them.">
            <Badge tone="warning">No app</Badge>
            <Button size="sm" variant="secondary" loading={busy === 'codes'} onClick={removeCodes} aria-label="Remove recovery codes">
              Remove
            </Button>
          </Row>
        )}
        {(!hasApp || info.email) && (
          <Row
            title="Email codes"
            body={
              info.email
                ? hasApp
                  ? `Still on: signing in asks for a code sent to ${info.emailHint}, not your authenticator app. Turn them off to use the app.`
                  : `On. Signing in asks for a code sent to ${info.emailHint}.`
                : 'Get a code by email each time you sign in. An authenticator app is safer: it doesn’t depend on your email account.'
            }
          >
            {info.email ? <Badge tone={hasApp ? 'warning' : 'success'}>On</Badge> : null}
            <Button size="sm" variant="secondary" loading={busy === 'email'} onClick={() => (info.email ? turnOffEmail() : setEmailOn(true))} aria-label={info.email ? 'Turn off email codes' : 'Turn on email codes'}>
              <Mail className="h-4 w-4" /> {info.email ? 'Turn off' : 'Turn on'}
            </Button>
          </Row>
        )}
      </Section>
      {enrolling && (
        <EnrollDialog
          info={info}
          existing={factors}
          onClose={() => setEnrolling(false)}
          onDone={(c) => {
            setEnrolling(false);
            if (c) setCodes(c);
            reload();
          }}
        />
      )}
      {emailOn && (
        <EmailOnDialog
          hint={info.emailHint}
          onClose={() => {
            setEmailOn(false);
            reload();
          }}
        />
      )}
      {changingPw && <ChangePasswordDialog onClose={() => setChangingPw(false)} />}
      <Dialog open={!!codes} onClose={() => setCodes(null)} title="Save your recovery codes" footer={<Button onClick={() => setCodes(null)}>I’ve saved them</Button>}>
        {codes && <RecoveryCodes codes={codes} />}
      </Dialog>
    </>
  );
}

function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (password.length < 8) return setError('Use at least 8 characters.');
    if (password !== confirmPw) return setError('The two passwords don’t match.');
    setBusy(true);
    setError(null);
    try {
      await api('/api/account/password', { body: { password } });
      toast('Password updated.', 'success');
      onClose();
    } catch (err) {
      if ((err as ApiError).code !== 'step_up_required') setError((err as Error).message || 'Could not update password.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open busy={busy} onClose={onClose} title="Change password">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <Label htmlFor="pw-new">New password</Label>
          <Input id="pw-new" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={8} maxLength={200} required />
        </div>
        <div>
          <Label htmlFor="pw-confirm">Confirm new password</Label>
          <Input id="pw-confirm" type="password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} autoComplete="new-password" minLength={8} maxLength={200} required />
        </div>
        {error && (
          <p role="alert" className="rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            Save password
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RecoveryCodes({ codes }: { codes: string[] }) {
  const toast = useToast();
  const text = codes.map(formatRecoveryCode).join('\n');
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted">Each code signs you in once if you lose your authenticator app. Keep them somewhere safe, like a password manager. They won’t be shown again.</p>
      <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-xl border border-border bg-bg-subtle px-4 py-3 font-mono text-[13px]" aria-label="Recovery codes">
        {codes.map((c) => (
          <li key={c}>{formatRecoveryCode(c)}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() =>
            navigator.clipboard.writeText(text).then(
              () => toast('Copied.', 'success'),
              () => toast('Could not copy to clipboard.', 'error'),
            )
          }
        >
          <Copy className="h-4 w-4" /> Copy
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            const url = URL.createObjectURL(new Blob([`Wren recovery codes\n\n${text}\n`], { type: 'text/plain' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = 'wren-recovery-codes.txt';
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 10_000);
          }}
        >
          <Download className="h-4 w-4" /> Download
        </Button>
      </div>
    </div>
  );
}

/** Add an authenticator app: scan, enter a code, then (first app only) save recovery codes. */
function EnrollDialog({ info, existing, onClose, onDone }: { info: MfaInfo; existing: Factor[]; onClose: () => void; onDone: (codes: string[] | null) => void }) {
  const toast = useToast();
  const [factor, setFactor] = useState<{ id: string; qr: string; secret: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The setup's own state (verified yet? still open?) lives outside React's renders, so a step that
  // finishes late reads where things stand now, not what they were when it started (W-189).
  const [flow] = useState(() =>
    enrollFlow(
      {
        verify: async (factorId, c) => {
          const { error } = await supabase().auth.mfa.challengeAndVerify({ factorId, code: c.replace(/\s+/g, '') });
          if (error) throw new Error(mfaError(error));
        },
        verifiedFactors: async () => {
          const { data, error } = await supabase().auth.mfa.listFactors(); // asks Supabase, not the session
          if (error) throw new Error(mfaError(error));
          return data.totp.filter((f) => f.status === 'verified').map((f) => f.id);
        },
        // The session is aal2 by then, and the step-up from a moment ago covers this. If that ran out,
        // it fails instead of asking again (api's `retried`): each step has a deadline (W-192), and
        // the report then says email codes are still on, to turn off below.
        emailOff: () => api('/api/mfa/email', { method: 'DELETE' }, true).then(() => {}),
        emailOn: async () => {
          const now = await mfaInfo();
          if (!now) throw new Error('Couldn’t read two-step sign-in settings.');
          return now.email;
        },
        createRecoveryCodes: async () => {
          const r = await supabase().auth.mfa.recoveryCodes.generate();
          if (r.error) throw new Error(mfaError(r.error));
          return r.data.codes;
        },
        discard: async (factorId) => {
          // Only while Supabase still has it unfinished: a code whose answer was lost may have gone through.
          const sb = supabase();
          const { data } = await sb.auth.mfa.listFactors();
          if (data?.all.some((f) => f.id === factorId && f.status === 'unverified')) await sb.auth.mfa.unenroll({ factorId });
        },
        notify: (text, tone) => toast(text, tone),
      },
      { email: info.email, firstApp: !info.recoveryCodes && existing.length === 0 },
    ),
  );
  useEffect(() => () => flow.detach(), [flow]);

  // One enrollment per dialog, even if the effect runs twice (React's development mode does that).
  const started = useRef<Promise<{ id: string; qr: string; secret: string } | { error: string }> | null>(null);
  useEffect(() => {
    let cancelled = false;
    started.current ??= (async () => {
      const sb = supabase();
      // Leftovers from a setup that was never finished.
      const all = (await sb.auth.mfa.listFactors()).data?.all ?? [];
      for (const f of all) if (f.factor_type === 'totp' && f.status === 'unverified') await sb.auth.mfa.unenroll({ factorId: f.id });
      const names = new Set(all.filter((f) => f.status === 'verified').map((f) => f.friendly_name));
      let name = 'Authenticator app';
      for (let i = 2; names.has(name); i++) name = `Authenticator app ${i}`;
      const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: name, issuer: 'Wren' });
      return error ? { error: mfaError(error) } : { id: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
    })();
    started.current.then((r) => {
      if ('error' in r) {
        if (!cancelled) setError(r.error);
      } else if (flow.enrolled(r.id) && !cancelled) setFactor(r); // closed meanwhile: it's removed again
    });
    return () => {
      cancelled = true;
    };
  }, [flow]);

  async function verify(e: React.FormEvent) {
    e.preventDefault();
    if (!factor) return;
    setBusy(true);
    setError(null);
    try {
      // Verify, turn email codes off, create recovery codes, then re-read and report (lib/client/enroll.ts).
      const r = await flow.commit(code);
      if (r.status === 'retry') {
        setError(r.error);
        setCode('');
      } else if (r.status === 'done') onDone(r.codes);
      else if (r.status === 'timeout') onDone(null); // told the user; the settings are read again
    } finally {
      setBusy(false);
    }
  }

  // Refused while setup is finishing; removes the new app only if it was never verified.
  const close = () => {
    if (flow.close()) onClose();
  };

  return (
    <Dialog open busy={busy} onClose={close} title="Set up an authenticator app">
      <form onSubmit={verify} className="space-y-4">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted">
          <li>Open your authenticator app and add an account.</li>
          <li>Scan this code, or enter the key by hand.</li>
          <li>Enter the 6-digit code the app shows.</li>
        </ol>
        {factor ? (
          <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
            {/* eslint-disable-next-line @next/next/no-img-element -- a data: SVG from Supabase Auth */}
            <img src={factor.qr} alt="QR code to add Wren to your authenticator app" width={176} height={176} className="rounded-xl border border-border bg-white p-2" />
            <div className="min-w-0 text-[12.5px] text-muted">
              <p>Key</p>
              <p className="mt-0.5 font-mono text-[13px] break-words text-text select-all">{factor.secret.match(/.{1,4}/g)?.join(' ')}</p>
            </div>
          </div>
        ) : (
          !error && <p className="text-sm text-muted">Preparing…</p>
        )}
        <div>
          <Label htmlFor="enroll-code">Code from the app</Label>
          <Input id="enroll-code" value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={10} required className="font-mono tracking-widest" />
        </div>
        {error && (
          <p role="alert" className="rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" loading={busy} disabled={!factor}>
            Turn on
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** Turn on email codes: prove the inbox works with one first. */
function EmailOnDialog({ hint, onClose }: { hint: string; onClose: () => void }) {
  const toast = useToast();
  const [code, setCode] = useState('');
  const [note, setNote] = useState(`Sending a code to ${hint}…`);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const challenge = useRef<string | null>(null);

  useEffect(() => {
    sendEmailCode('enable').then(
      (r) => {
        challenge.current = r.challengeId;
        setNote(r.sent ? `We sent a code to ${hint}. Enter it to turn on email codes.` : `A code was sent to ${hint} a moment ago. Enter it to turn on email codes.`);
      },
      (e: ApiError) => setError(e.code === 'code_cooldown' ? 'A code was just sent from another tab or device. Close this and try again in a minute.' : e.message),
    );
  }, [hint]);

  return (
    <Dialog open onClose={onClose} busy={busy} title="Turn on email codes">
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            if (!challenge.current) throw new Error('No code was sent. Close this and try again.');
            const r = await verifyEmailCode(code, challenge.current, 'enable');
            // Say it's on only once the server says so.
            const now = r.purpose === 'enable' ? await mfaInfo() : null;
            if (!now?.email) throw new Error('Email codes couldn’t be turned on. Try again.');
            toast('Email codes are on.', 'success');
            onClose();
          } catch (err) {
            setError((err as Error).message);
            setCode('');
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="text-sm text-muted">{note}</p>
        <div>
          <Label htmlFor="email-on-code">Code from the email</Label>
          <Input id="email-on-code" value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={10} required autoFocus className="font-mono tracking-widest" />
        </div>
        {error && (
          <p role="alert" className="rounded-xl bg-danger-soft px-3 py-2 text-[13px] text-danger">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" loading={busy}>
            Turn on
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
