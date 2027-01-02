import { Search as Magnifier, ImageOff } from 'lucide-react';
import { useState } from 'react';
import { imageSources } from '../productImages';

const control = {
  background: '#FAF7F2', color: '#2B1E16', padding: '9px 14px', fontSize: 14,
  border: '1px solid #C86A28', borderRadius: 8, cursor: 'pointer',
};
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, margin: '16px 0' };

export function Search({ label, value, onSearch }) {
  return (
    <form role="search" className="search" onSubmit={event => {
      event.preventDefault();
      onSearch(event.currentTarget.elements.query.value.trim());
    }}>
      <input type="search" aria-label={label} placeholder={label} maxLength={100} name="query"
        defaultValue={value} />
      <button type="submit" aria-label="Search"><Magnifier size={18} /></button>
      {value && <button type="button" style={control} onClick={() => onSearch('')}>Clear</button>}
    </form>
  );
}

export function Pages({ label, page, pages, onPage }) {
  if (!(pages > 1)) return null;
  const button = (text, step, disabled) => (
    <button type="button" disabled={disabled} onClick={() => onPage(page + step)}
      style={{ ...control, opacity: disabled ? .5 : 1, cursor: disabled ? 'default' : 'pointer' }}>{text}</button>
  );
  return (
    <nav aria-label={label} style={{ ...row, justifyContent: 'center', color: '#2B1E16' }}>
      {button('Previous', -1, page <= 1)}
      <span aria-live="polite">Page {page} of {pages}</span>
      {button('Next', 1, page >= pages)}
    </nav>
  );
}

export function ProductImage({ src, thumbnail, priority, ...props }) {
  const [failed, setFailed] = useState(null);
  const [unavailable, setUnavailable] = useState(null);
  const sources = failed === src ? { src } : imageSources(src, thumbnail);
  if (unavailable === src) return <span className="missing-image" role="img" aria-label={props.alt + ' — image unavailable'}
    style={thumbnail ? { width:60, height:60 } : undefined}><ImageOff size={thumbnail ? 22 : 32} /></span>;
  return <img {...props} {...sources} decoding="async" loading={priority ? 'eager' : 'lazy'}
    onError={() => sources.srcSet ? setFailed(src) : setUnavailable(src)} />;
}
