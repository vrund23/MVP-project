// frontend/src/App.jsx
import React, { useEffect, useState } from 'react';
import api, { forgetAccess, isStaging, logoutTimeout, sessionState } from './api';
import { stagingHost } from './storefront';
import { Brand, Ornament, PolicyLinks } from './components/Brand';
import { LogOut, MonitorOff } from 'lucide-react';
import AuthPage from './components/AuthPage';
import OwnerView from './components/OwnerView';
import CustomerView from './components/CustomerView';

// ─── Brand Tokens ─────────────────────────────────────────────────────────────
const C = {
  headerBg:   '#2B1E16',
  headerText: '#FAF7F2',
  gold:       '#D4AF37',
  danger:     '#B71C1C',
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
  const [initial] = useState(sessionState);
  const [checking, setChecking] = useState(Boolean(initial.id && !initial.ending));
  const [unavailable, setUnavailable] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [retryLogout, setRetryLogout] = useState(initial.ending);

  useEffect(() => {
    let active = true;
    let otherTabTimer;
    localStorage.removeItem('m_token');
    localStorage.removeItem('m_user'); // Retire the old cached role and profile.
    const clear = () => {
      setCurrentUser(null);
      setUnavailable(false);
      setChecking(false);
    };
    const sync = event => {
      if (event.key !== 'm_session' && event.key !== null) return;
      clearTimeout(otherTabTimer);
      const { id, ending } = sessionState();
      if (id && !ending) return window.location.reload();
      forgetAccess();
      clear();
      setRetryLogout(null);
      setSigningOut(Boolean(ending));
      // The tab that started sign-out clears the marker on success.
      if (ending) otherTabTimer = setTimeout(() => {
        setSigningOut(false);
        setRetryLogout(ending);
      }, logoutTimeout);
    };
    window.addEventListener('session-expired', clear);
    window.addEventListener('storage', sync);
    if (initial.id && !initial.ending) {
      api.restore().then(({ user }) => {
        if (active && initial.id === localStorage.getItem('m_session')) setCurrentUser(user);
      }).catch(error => {
        if (active && error.status !== 401 && initial.id === localStorage.getItem('m_session')) setUnavailable(true);
      }).finally(() => { if (active) setChecking(false); });
    }
    return () => {
      active = false;
      clearTimeout(otherTabTimer);
      window.removeEventListener('session-expired', clear);
      window.removeEventListener('storage', sync);
    };
  }, [initial]);

  const handleLogout = async (all = false) => {
    if (signingOut) return;
    setSigningOut(true);
    setRetryLogout(null);
    setCurrentUser(null);
    setUnavailable(false);
    try {
      await api.logout(all);
    } catch {
      setRetryLogout(all ? 'logout-all' : 'logout');
    } finally {
      setSigningOut(false);
    }
  };

  if (checking || unavailable) {
    return (
      <main className="session-page"><Ornament />
        <p role="status">{checking ? 'Checking your session…' : 'Unable to check your session.'}</p>
        {unavailable && <>
          <button onClick={() => window.location.reload()}>Retry</button>
          <button onClick={() => handleLogout()}>Sign Out</button>
        </>}
      </main>
    );
  }

  // ── Unauthenticated ─────────────────────────────────────────────────────────
  if (!currentUser) {
    return <AuthPage signingOut={signingOut} onLoginSuccess={user => {
      setRetryLogout(null);
      setCurrentUser(user);
    }}>
      {signingOut && <p role="status">Signing out…</p>}
      {retryLogout && <div role="alert" style={{ color: C.danger, marginBottom: 16 }}>
        <p>We couldn't confirm sign-out{retryLogout === 'logout-all' ? ' on all devices' : ''}.
          {' '}Check your connection and retry.</p>
        <button type="button" onClick={() => handleLogout(retryLogout === 'logout-all')}>
          Retry sign-out
        </button>
      </div>}
    </AuthPage>;
  }

  const isOwner = currentUser.role === 'owner';

  return (
    <div className="store">
      <header className="masthead">
        <Brand />
        <div className="identity">
          <span className="monogram" aria-hidden="true">{currentUser.name?.slice(0, 1)}</span>
          <span>{currentUser.name}<small>{isOwner ? 'Owner' : 'Customer'}</small></span>
        </div>
        <div className="session-actions">
          <button type="button" onClick={() => handleLogout(true)}><MonitorOff size={16} /> Sign out everywhere</button>
          <button type="button" onClick={() => handleLogout()}><LogOut size={16} /> Sign Out</button>
        </div>
      </header>
      <main>{isOwner ? <OwnerView user={currentUser} /> : <CustomerView user={currentUser} />}</main>
      <PolicyLinks />
    </div>
  );
}
