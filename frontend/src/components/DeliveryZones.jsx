import { useEffect, useState } from 'react';
import api from '../api';
import { zoneDraft, zonePayload } from '../delivery';
import ConfirmAction from './ConfirmAction';

const button = {
  border: '1px solid #C86A28', borderRadius: 8, padding: '10px 16px',
  background: '#FAF7F2', color: '#2B1E16', fontWeight: 700, cursor: 'pointer',
};
const input = {
  width: '100%', border: '1px solid #B9A28E', color: '#2B1E16', background: '#fff',
  fontSize: 15, padding: 10, borderRadius: 8, marginTop: 6, fontWeight: 400,
};
const blank = { name: '', pincodes: '', enabled: true, fee: '', minimum: '', freeFrom: '' };

export default function DeliveryZones() {
  const [revision, setRevision] = useState(null);
  const [rows, setRows] = useState([]);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [confirm, setConfirm] = useState(null);

  function display(data) {
    setRows(data.zones.map(zoneDraft));
    setRevision(data.revision);
  }

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    api.getDeliveryZones()
      .then(result => { if (active) display(result.data); })
      .catch(err => { if (active) setError(err.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [refresh]);

  function edit(next) {
    setRows(next);
    setSaved(false);
    setError('');
  }

  async function save(event) {
    event.preventDefault();
    if (busy || revision === null) return;
    setError('');
    setSaved(false);
    try {
      const zones = zonePayload(rows);
      setBusy(true);
      const result = await api.saveDeliveryZones({ revision, zones });
      display(result.data);
      setSaved(true);
    } catch (err) {
      setError(err.status === 413 ? 'The list is too large. Shorten the zone names or combine similar zones.' : err.message);
    } finally {
      setBusy(false);
    }
  }

  const activePins = new Set(rows.filter(row => row.enabled)
    .flatMap(row => row.pincodes.split(/[,\s]+/).filter(pin => /^[1-9]\d{5}$/.test(pin))));
  return (
    <section style={{ maxWidth: 870, color: '#2B1E16' }}>
      <h2>Delivery zones</h2>
      <p style={{ margin: '8px 0 18px' }}>Group PIN codes that share a fee. Customers can always choose free pickup.</p>
      {confirm && <ConfirmAction title={confirm.title} action={confirm.action}
        onDismiss={() => setConfirm(null)} onConfirm={confirm.run}>{confirm.message}</ConfirmAction>}
      {busy && <p role="status">{revision === null ? 'Loading zones…' : 'Updating…'}</p>}
      <form onSubmit={save}>
        <fieldset disabled={busy || revision === null} style={{ border: 0, minWidth: 0 }}>
          {rows.map((row, index) => {
            const update = changes => edit(rows.map((r, i) => i === index ? { ...r, ...changes } : r));
            return <div key={index} style={{ background: '#fff', borderRadius: 14, padding: 20, marginBottom: 16,
              border: '1px solid #E8DDD5', borderLeft: '4px solid ' + (row.enabled ? '#D4AF37' : '#B9A28E') }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginBottom: 12 }}>
                <strong style={{ flex: 1 }}>Zone {index + 1}</strong>
                <label><input type="checkbox" checked={row.enabled} onChange={e => update({ enabled: e.target.checked })} /> Enabled</label>
                <button type="button" style={button} onClick={() => setConfirm({
                  title: 'Remove this zone?', action: 'Remove zone',
                  message: 'This takes effect when you save the list. Existing orders keep their original fees.',
                  run: () => edit(rows.filter((_, i) => i !== index)),
                })}>Remove</button>
              </div>
              <div style={{ display: 'grid', gap: 14, gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 190px), 1fr))' }}>
                <label>Zone name<input required maxLength={60} style={input} value={row.name}
                  onChange={e => update({ name: e.target.value })} /></label>
                <label style={{ gridColumn: '1 / -1' }}>PIN codes, separated by commas
                  <textarea required rows={2} style={{ ...input, resize: 'vertical' }} value={row.pincodes}
                    onChange={e => update({ pincodes: e.target.value })} /></label>
                {[['fee', 'Delivery fee (₹)'], ['minimum', 'Minimum order (₹)'], ['freeFrom', 'Free delivery from (₹)']].map(([field, label]) =>
                  <label key={field}>{label}<input required={field === 'fee'} inputMode="decimal" style={input}
                    placeholder={field === 'freeFrom' ? 'No threshold' : '0'} value={row[field]}
                    onChange={e => update({ [field]: e.target.value })} /></label>)}
              </div>
            </div>;
          })}
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <button type="button" style={button} onClick={() => edit([...rows, { ...blank }])}>+ Add zone</button>
            <button type="submit" style={{ ...button, background: '#2B1E16', color: '#FAF7F2' }}>Save zones</button>
            {revision !== null && <span>{activePins.size ? `${activePins.size} enabled PIN codes` : 'Pickup only'} · Changes apply on save</span>}
          </div>
        </fieldset>
      </form>
      {saved && <p role="status" style={{ marginTop: 14 }}>Delivery zones saved.</p>}
      {error && <div role="alert" style={{ color: '#9B351A', marginTop: 14 }}>
        <p>{error}</p>
        <button style={button} disabled={busy} onClick={() => setConfirm({
          title: 'Reload delivery zones?', message: 'Unsaved edits will be discarded.', action: 'Reload zones',
          run: () => setRefresh(n => n + 1),
        })}>Reload saved zones</button>
      </div>}
    </section>
  );
}
