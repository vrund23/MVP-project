// frontend/src/App.jsx
import React, { useEffect, useState } from 'react';
import api, { isStaging } from './api';
import { stagingHost } from './storefront';
import AuthPage from './components/AuthPage';
import OwnerView from './components/OwnerView';
import CustomerView from './components/CustomerView';

// ─── Brand Tokens ─────────────────────────────────────────────────────────────
const C = {
  headerBg:   '#2B1E16',
  headerText: '#FAF7F2',
  gold:       '#D4AF37',
  muted:      '#D7CCC8',
  danger:     '#B71C1C',
  dangerBg:   'rgba(183,28,28,0.15)',
};

export default function App() {
  if (!isStaging) return <Storefront />;
  const onBranch = window.location.hostname === stagingHost;
  return <>
    <aside style={{ background: C.headerBg, color: C.headerText, padding: 10, textAlign: 'center' }}>
      <strong style={{ color: C.gold }}>Staging</strong> · Use test accounts and test payments only.
      {!onBranch && <> Open the <a style={{ color: C.gold }} href={'https://' + stagingHost}>
        staging storefront</a> to sign in.</>}
    </aside>
    {onBranch && <Storefront />}
  </>;
}

function Storefront() {
  const [currentUser, setCurrentUser] = useState(null);
  const [checking, setChecking] = useState(() => Boolean(localStorage.getItem('m_session')));
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let active = true;
    localStorage.removeItem('m_token');
    const marker = localStorage.getItem('m_session');
    localStorage.removeItem('m_user'); // Retire the old cached role and profile.
    const clear = () => {
      setCurrentUser(null);
      setUnavailable(false);
      setChecking(false);
    };
    const sync = event => {
      if (event.key === 'm_session' || event.key === null) window.location.reload();
    };
    window.addEventListener('session-expired', clear);
    window.addEventListener('storage', sync);
    if (marker) {
      api.restore().then(({ user }) => {
        if (active && marker === localStorage.getItem('m_session')) setCurrentUser(user);
      }).catch(error => {
        if (active && error.status !== 401) setUnavailable(true);
      }).finally(() => { if (active) setChecking(false); });
    }
    return () => {
      active = false;
      window.removeEventListener('session-expired', clear);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const [logoutError, setLogoutError] = useState('');
  const handleLogout = async (all = false) => {
    setLogoutError('');
    try {
      await api.logout(all);
      setCurrentUser(null);
      setUnavailable(false);
    } catch {
      setLogoutError('Sign-out was not confirmed. Please retry.');
    }
  };

  if (checking || unavailable) {
    return (
      <main style={{ background: '#FAF7F2', color: C.headerBg, minHeight: '100vh', padding: 48 }}>
        <p role="status">{checking ? 'Checking your session…' : 'Unable to check your session.'}</p>
        {unavailable && <>
          {logoutError && <p role="alert">{logoutError}</p>}
          <button onClick={() => window.location.reload()}>Retry</button>
          <button onClick={() => handleLogout()}>Sign Out</button>
        </>}
      </main>
    );
  }

  // ── Unauthenticated ─────────────────────────────────────────────────────────
  if (!currentUser) {
    return <AuthPage onLoginSuccess={setCurrentUser} />;
  }

  const isOwner = currentUser.role === 'owner';

  // ── Authenticated Shell ─────────────────────────────────────────────────────
  return (
    <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', background: '#FAF7F2' }}>

      {/* ── Application Header ──────────────────────────────────────────────── */}
      <header style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '8px clamp(12px, 3vw, 28px)',
        minHeight: '56px',
        flexWrap: 'wrap',
        gap: 8,
        background: C.headerBg,
        color: C.headerText,
        flexShrink: 0,
        boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
        position: 'sticky',
        top: 0,
        zIndex: 200,
      }}>
        {/* Brand */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ fontSize: '22px', lineHeight: 1 }}>🍫</span>
          <div>
            <div style={{ fontSize: '15px', fontWeight: '700', letterSpacing: '0.5px', lineHeight: 1.2 }}>
              M Chocolates &amp; Cakes
            </div>
            <div style={{ fontSize: '10px', color: C.gold, letterSpacing: '1.5px', textTransform: 'uppercase' }}>
              {isOwner ? 'Owner Portal' : 'Artisanal Bakery'}
            </div>
          </div>
        </div>

        {/* User Info + Logout */}
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
          <div style={{ textAlign: 'right', maxWidth: 150, overflowWrap: 'anywhere' }}>
            <div style={{ fontSize: '13px', fontWeight: '600', color: C.headerText }}>
              {currentUser.name}
            </div>
            <div style={{ fontSize: '10px', color: C.gold, textTransform: 'uppercase', letterSpacing: '1px' }}>
              {currentUser.role}
            </div>
          </div>
          <button type="button" onClick={() => handleLogout(true)}
            style={{color: C.headerText, background: 'none', border: 0, cursor: 'pointer', fontSize: 12}}>
            Sign out everywhere
          </button>
          <button
            onClick={() => handleLogout()}
            style={{
              background: C.dangerBg,
              color: '#FF6B6B',
              border: '1px solid rgba(183,28,28,0.4)',
              padding: '6px 13px',
              borderRadius: '6px',
              cursor: 'pointer',
              fontWeight: '600',
              fontSize: '12px',
              letterSpacing: '0.3px',
            }}
          >
            Sign Out
          </button>
        </div>
      </header>
      {logoutError && <p role="alert">{logoutError}</p>}

      {/* ── Role-Gated View ──────────────────────────────────────────────────── */}
      <main style={{ flex: 1, minHeight: 0 }}>
        {isOwner
          ? <OwnerView user={currentUser} />
          : <CustomerView user={currentUser} />}
      </main>
    </div>
  );
}
