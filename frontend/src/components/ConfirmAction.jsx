import { useEffect, useRef, useState } from 'react';

const button = {
  color: '#2B1E16', background: 'transparent', border: '1px solid #2B1E16',
  borderRadius: 8, padding: '10px 16px', fontWeight: 600, cursor: 'pointer',
};

// Only the explicit action button may submit. Escape, backdrop and Back just dismiss.
export default function ConfirmAction({ title, action, children, allowReason, onDismiss, onConfirm }) {
  const dialog = useRef(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onConfirm(reason.trim());
      onDismiss();
    } catch (err) {
      setError(err.message || 'Unable to complete this action.');
      setBusy(false);
    }
  };

  return (
    <dialog ref={dialog} aria-labelledby="action-title"
      onCancel={event => { event.preventDefault(); if (!busy) onDismiss(); }}
      onClick={event => { if (event.target === dialog.current && !busy) onDismiss(); }}
      style={{ margin: 'auto', padding: 0, width: 'min(420px, 92vw)', border: 0, borderRadius: 14,
        background: '#FAF7F2', color: '#2B1E16', boxShadow: '0 12px 80px #2B1E1655' }}>
      <div style={{ padding: 24, borderTop: '4px solid #D4AF37' }}>
        <h2 id="action-title" style={{ fontSize: 21, margin: 0 }}>{title}</h2>
        <p style={{ marginTop: 10, marginBottom: 14 }}>{children}</p>
        {allowReason && <label>Reason (optional)
          <textarea value={reason} onChange={e => setReason(e.target.value)} disabled={busy}
            style={{ marginTop: 6, display: 'block', width: '100%', boxSizing: 'border-box' }} />
        </label>}
        {error && <p role="alert">{error}</p>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 20, flexWrap: 'wrap' }}>
          <button type="button" disabled={busy} onClick={onDismiss} style={button}>Back</button>
          <button type="button" disabled={busy} onClick={confirm}
            style={{ ...button, background: '#2B1E16', color: '#FAF7F2', borderColor: '#C86A28' }}>
            {busy ? 'Please wait…' : action}
          </button>
        </div>
      </div>
    </dialog>
  );
}