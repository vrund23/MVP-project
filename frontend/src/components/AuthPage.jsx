// frontend/src/components/AuthPage.jsx
import React, { useState } from 'react';
import { api } from '../api';

import { ArrowRight, Eye, EyeOff, LockKeyhole, Mail, Phone, UserRound } from 'lucide-react';
import { Showcase, Ornament, PolicyLinks } from './Brand';
import './auth.css';

export default function AuthPage({ onLoginSuccess, signingOut, children }) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [form, setForm] = useState({
    name: '', email: '', password: '',
    phone: '', role: 'customer', ownerPasscode: '',
  });
  const [visible, setVisible] = useState(false);
  const [factor, setFactor] = useState(null);
  const [code, setCode] = useState('');
  const [passcodeRequired, setPasscodeRequired] = useState(false);
  const [error, setError]   = useState('');
  const [loading, setLoading] = useState(false);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const switchMode = m => {
    if (loading) return;
    setMode(m);
    setVisible(false);
    setError('');
    setFactor(null);
    setCode('');
    setPasscodeRequired(false);
    setForm(f => ({ ...f, password: '', ownerPasscode: '' }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (signingOut || loading) return;
    setError('');
    setLoading(true);
    try {
      let res;
      if (factor) {
        setCode('');
        res = await api.verifyMfa({ challengeId: factor.challengeId, code: code.trim().toLowerCase() });
      } else if (mode === 'register') {
        res = await api.register({
          name:  form.name,
          email: form.email,
          password: form.password,
          phone: form.phone || undefined,
          role:  form.role,
          // ownerPasscode is only sent (and validated) when role === 'owner'
          ...(form.role === 'owner' ? { ownerPasscode: form.ownerPasscode } : {}),
        });
      } else {
        res = await api.login({ email: form.email, password: form.password,
          ...(passcodeRequired && { ownerPasscode: form.ownerPasscode }) });
      }

      if (res.needsPasscode) {
        setPasscodeRequired(true);
        return;
      }
      if (res.challengeId) {
        setForm(f => ({ ...f, password: '', ownerPasscode: '' }));
        setFactor(res);
        return;
      }
      if (!res?.sessionId || !res.token || !res.user?.id || !['owner', 'customer'].includes(res.user.role)) {
        throw new Error('Unable to start your session.');
      }
      if (res.recoveryCodes) {
        setFactor({ recoveryCodes: res.recoveryCodes, user: res.user });
        setCode('');
        return;
      }
      onLoginSuccess(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const registering = mode === 'register';
  const phase = factor?.recoveryCodes ? 'recovery' : factor ? 'verify' : mode;
  return (
    <main className="access">
      <Showcase />
      <div className="auth-panel">
        <div className={'auth-content ' + phase} key={phase}>
          <Ornament />
          {children}
          {factor?.recoveryCodes ? (
            <section>
              <h1>Save your recovery codes</h1>
              <p>Keep these in a private password manager. Each code works once and is shown only here.</p>
              <div className="recovery-grid">{factor.recoveryCodes.map(value => <code key={value}>{value}</code>)}</div>
              <button className="primary" onClick={() => onLoginSuccess(factor.user)}>I’ve saved my codes <ArrowRight /></button>
            </section>
          ) : factor ? (
            <form onSubmit={handleSubmit}>
              <h1>{factor.setupKey ? 'Set up owner verification' : 'Verify owner sign-in'}</h1>
              {factor.setupKey ? <>
                <p>Add a time-based account for M Chocolates in your authenticator app. Enter this setup key privately.</p>
                <code>{factor.setupKey}</code>
              </> : <p>Use your authenticator or one unused recovery code.</p>}
              <p>Complete verification within five minutes.</p>
              <label>Verification code
                <input autoFocus autoComplete="one-time-code" value={code} required maxLength={32}
                  onChange={e => setCode(e.target.value)} />
              </label>
              {error && <p role="alert">{error}</p>}
              <button type="submit" disabled={loading} className="primary">{loading ? 'Verifying…' : 'Verify'}</button>
              <button type="button" disabled={loading} onClick={() => switchMode('login')} className="text-link">Back to sign in</button>
            </form>
          ) : <>
            <h1>{registering ? 'Create account' : 'Welcome back'}</h1>
            <p className="auth-intro">{registering ? 'Join M Chocolates & Cakes.' : 'Sign in to your account to continue.'}</p>
            <form onSubmit={handleSubmit}>
              {registering && <label>Full name
                <span className="field"><UserRound /><input required type="text" value={form.name}
                  onChange={set('name')} placeholder="Your full name" autoComplete="name" /></span>
              </label>}
              <label>Email address
                <span className="field"><Mail /><input required type="email" value={form.email} onChange={set('email')}
                  placeholder="you@example.com" autoComplete="email" /></span>
              </label>
              <div>
                <label htmlFor="account-password">Password</label>
                <div className="field"><LockKeyhole />
                  <input id="account-password" required type={visible ? 'text' : 'password'}
                    value={form.password} onChange={set('password')} placeholder="Enter your password"
                    minLength={registering ? 12 : 6} autoComplete={registering ? 'new-password' : 'current-password'} />
                  <button type="button" aria-label={visible ? 'Hide password' : 'Show password'}
                    onClick={() => setVisible(v => !v)}>{visible ? <EyeOff /> : <Eye />}</button>
                </div>
                {registering && <small>Use at least 12 characters, up to 72 UTF-8 bytes.</small>}
              </div>
              {registering && <>
                <label>Phone <span>(optional)</span>
                  <span className="field"><Phone /><input type="tel" value={form.phone} onChange={set('phone')}
                    placeholder="+91 98765 43210" autoComplete="tel" /></span>
                </label>
                <label>Account type
                  <select value={form.role} onChange={set('role')}>
                    <option value="customer">Customer — Storefront Access</option>
                    <option value="owner">Owner — Kitchen Dashboard</option>
                  </select>
                </label>
                {form.role === 'owner' && <label>Owner passcode
                  <input required type="password" value={form.ownerPasscode} onChange={set('ownerPasscode')}
                    placeholder="Bakery registration passcode" />
                  <small>Only one owner account can exist. Contact the bakery admin for the passcode.</small>
                </label>}
              </>}
              {passcodeRequired && <label>Owner setup passcode
                <input type="password" autoComplete="off" required value={form.ownerPasscode} onChange={set('ownerPasscode')} />
                <small>Required once to enroll your authenticator.</small>
              </label>}
              {error && <p role="alert">{error}</p>}
              <button className="primary" type="submit" disabled={loading || signingOut}>
                {loading ? 'Please wait…' : registering ? 'Create Account' : 'Sign In'} <ArrowRight />
              </button>
            </form>
            <p className="switch">{registering ? 'Already have an account?' : 'New here?'}{' '}
              <button type="button" className="text-link" onClick={() => switchMode(registering ? 'login' : 'register')}>
                {registering ? 'Sign In' : 'Create Account'}
              </button>
            </p>
            <PolicyLinks />
          </>}
        </div>
      </div>
    </main>
  );
}
