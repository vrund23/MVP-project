// frontend/src/components/AuthPage.jsx
import React, { useState } from 'react';
import { api } from '../api';

// ─── Brand Tokens ────────────────────────────────────────────────────────────
const C = {
  bg:        '#FAF7F2',
  dark:      '#2B1E16',
  medium:    '#3B2820',
  cta:       '#C86A28',
  gold:      '#D4AF37',
  border:    '#E8DDD5',
  error:     '#C0392B',
  errorBg:   '#FEF0EE',
  muted:     '#8A7060',
};

const inputStyle = {
  width: '100%',
  padding: '11px 14px',
  borderRadius: '8px',
  border: `1.5px solid ${C.border}`,
  background: '#FFFFFF',
  fontSize: '14px',
  color: C.dark,
  outline: 'none',
  boxSizing: 'border-box',
};

const labelStyle = {
  display: 'block',
  fontSize: '11px',
  fontWeight: '700',
  color: C.medium,
  marginBottom: '5px',
  textTransform: 'uppercase',
  letterSpacing: '0.6px',
};

const action = { width: '100%', marginTop: 14, padding: 13, background: C.cta, color: '#fff',
  border: 0, borderRadius: 10, cursor: 'pointer', fontWeight: 700 };

export default function AuthPage({ onLoginSuccess, signingOut, children }) {
  const [mode, setMode] = useState('login'); // 'login' | 'register'
  const [form, setForm] = useState({
    name: '', email: '', password: '',
    phone: '', role: 'customer', ownerPasscode: '',
  });
  const [factor, setFactor] = useState(null);
  const [code, setCode] = useState('');
  const [passcodeRequired, setPasscodeRequired] = useState(false);
  const [error, setError]   = useState('');
  const [loading, setLoading] = useState(false);

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const switchMode = m => {
    if (loading) return;
    setMode(m);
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

  return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'radial-gradient(ellipse at 50% 0%, #3B2820 0%, #1A0E09 70%)',
      padding: '24px',
    }}>
      <div style={{ width: '100%', maxWidth: '420px' }}>

        {/* ── Brand Mark ──────────────────────────────────────────────────── */}
        <div style={{ textAlign: 'center', marginBottom: '28px' }}>
          <div style={{ fontSize: '38px', lineHeight: 1, marginBottom: '8px' }}>🍫</div>
          <h1 style={{
            color: C.bg, fontSize: '24px', fontWeight: '700',
            margin: '0 0 6px', letterSpacing: '0.5px',
          }}>
            M Chocolates &amp; Cakes
          </h1>
          <p style={{
            color: C.gold, fontSize: '11px', letterSpacing: '2.5px',
            textTransform: 'uppercase', margin: 0,
          }}>
            Artisanal · Bespoke · Handcrafted
          </p>
        </div>

        {/* ── Card ────────────────────────────────────────────────────────── */}
        <div style={{
          background: C.bg,
          borderRadius: '16px',
          padding: '32px 28px',
          boxShadow: '0 24px 64px rgba(0,0,0,0.45)',
        }}>
          {children}

          {factor?.recoveryCodes ? (
            <section style={{ color: C.dark }}>
              <h2>Save your recovery codes</h2>
              <p>Keep these in a private password manager. Each works once. They will only appear here once.</p>
              {factor.recoveryCodes.map(value => <code key={value} style={{ display: 'block', overflowWrap: 'anywhere', lineHeight: 2 }}>{value}</code>)}
              <button style={action} onClick={() => onLoginSuccess(factor.user)}>I’ve saved my codes</button>
            </section>
          ) : factor ? (
            <form onSubmit={handleSubmit} style={{ color: C.dark }}>
              <h2>{factor.setupKey ? 'Set up owner verification' : 'Verify owner sign-in'}</h2>
              {factor.setupKey ? <>
                <p>Add a time-based account for M Chocolates in your authenticator app. Enter this setup key privately.</p>
                <code style={{ display: 'block', overflowWrap: 'anywhere', padding: 10, background: '#EDE5DC' }}>{factor.setupKey}</code>
              </> : <p>Use your authenticator or one unused recovery code.</p>}
              <p>Complete verification within five minutes.</p>
              <label style={labelStyle}>Verification code
                <input autoFocus autoComplete="one-time-code" value={code} required maxLength={32}
                  style={inputStyle} onChange={e => setCode(e.target.value)} />
              </label>
              {error && <p role="alert" style={{ color: C.error }}>{error}</p>}
              <button type="submit" disabled={loading} style={action}>{loading ? 'Verifying…' : 'Verify'}</button>
              <button type="button" disabled={loading} onClick={() => switchMode('login')}
                style={{ ...action, background: C.dark }}>Back to sign in</button>
            </form>
          ) : <>
          {/* Mode Toggle Pill */}
          <div style={{
            display: 'flex',
            background: '#EDE5DC',
            borderRadius: '10px',
            padding: '4px',
            marginBottom: '24px',
          }}>
            {[
              { id: 'login',    label: 'Sign In' },
              { id: 'register', label: 'Create Account' },
            ].map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => switchMode(m.id)}
                style={{
                  flex: 1,
                  padding: '9px',
                  borderRadius: '7px',
                  border: 'none',
                  background:  mode === m.id ? C.dark  : 'transparent',
                  color:       mode === m.id ? C.bg    : C.muted,
                  fontWeight:  mode === m.id ? '700'   : '500',
                  fontSize: '13px',
                  cursor: 'pointer',
                }}
              >
                {m.label}
              </button>
            ))}
          </div>

          {/* Error Banner */}
          {error && (
            <div style={{
              background: C.errorBg, color: C.error,
              border: '1px solid #F5C6CB',
              padding: '10px 14px', borderRadius: '8px',
              fontSize: '13px', marginBottom: '18px',
            }}>
              {error}
            </div>
          )}

          {/* Form */}
          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>

            {mode === 'register' && (
              <div>
                <label style={labelStyle}>Full Name</label>
                <input required type="text" value={form.name} onChange={set('name')}
                  placeholder="e.g. Ananya Sharma" autoComplete="name" style={inputStyle} />
              </div>
            )}

            <div>
              <label style={labelStyle}>Email Address</label>
              <input required type="email" value={form.email} onChange={set('email')}
                placeholder="you@example.com" autoComplete="email" style={inputStyle} />
            </div>

            <div>
              <label style={labelStyle}>Password</label>
              <input required type="password" value={form.password} onChange={set('password')}
                placeholder="••••••••" minLength={mode === 'register' ? 12 : 6}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                style={inputStyle} />
              {mode === 'register' && <small>Use at least 12 characters, up to 72 UTF-8 bytes.</small>}
            </div>

            {mode === 'register' && (
              <>
                <div>
                  <label style={labelStyle}>Phone <span style={{ fontWeight: '400', textTransform: 'none', letterSpacing: 0 }}>(optional)</span></label>
                  <input type="tel" value={form.phone} onChange={set('phone')}
                    placeholder="+91 98765 43210" autoComplete="tel" style={inputStyle} />
                </div>

                <div>
                  <label style={labelStyle}>Account Type</label>
                  <select value={form.role} onChange={set('role')}
                    style={{ ...inputStyle, cursor: 'pointer', background: '#fff' }}>
                    <option value="customer">Customer — Storefront Access</option>
                    <option value="owner">Owner — Kitchen Dashboard</option>
                  </select>
                </div>

                {form.role === 'owner' && (
                  <div>
                    <label style={labelStyle}>Owner Passcode</label>
                    <input required type="password" value={form.ownerPasscode}
                      onChange={set('ownerPasscode')}
                      placeholder="Bakery registration passcode"
                      style={inputStyle} />
                    <p style={{ fontSize: '11px', color: C.muted, marginTop: '4px' }}>
                      Only one owner account can exist. Contact the bakery admin for the passcode.
                    </p>
                  </div>
                )}
              </>
            )}

            {passcodeRequired && <label style={labelStyle}>Owner setup passcode
              <input type="password" autoComplete="off" required style={inputStyle}
                value={form.ownerPasscode} onChange={set('ownerPasscode')} />
              <span style={{textTransform: 'none'}}>Required once to enroll your authenticator.</span>
            </label>}
            {/* CTA */}
            <button
              type="submit"
              disabled={loading || signingOut}
              style={{
                marginTop: '6px',
                padding: '13px',
                background: loading || signingOut ? '#B08060' : C.cta,
                color: '#FFFFFF',
                border: 'none',
                borderRadius: '10px',
                fontWeight: '700',
                fontSize: '15px',
                cursor: loading || signingOut ? 'not-allowed' : 'pointer',
                letterSpacing: '0.3px',
              }}
            >
              {loading
                ? 'Please wait…'
                : mode === 'login' ? 'Sign In' : 'Create Account'}
            </button>
          </form>

          {/* Switch Mode Link */}
          <p style={{ textAlign: 'center', marginTop: '18px', fontSize: '12px', color: C.muted }}>
            {mode === 'login' ? "Don't have an account?" : 'Already have an account?'}{' '}
            <button
              type="button"
              onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
              style={{
                background: 'none', border: 'none', color: C.cta,
                cursor: 'pointer', fontWeight: '700', fontSize: '12px', padding: 0,
              }}
            >
              {mode === 'login' ? 'Register here' : 'Sign in instead'}
            </button>
          </p>
          </>}
        </div>

        {/* Footer tagline */}
        <p style={{ textAlign: 'center', marginTop: '20px', fontSize: '11px', color: 'rgba(250,247,242,0.4)', letterSpacing: '0.5px' }}>
          Freshly baked with love. Delivered with care.
        </p>
      </div>
    </div>
  );
}
