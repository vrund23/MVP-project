// Derive display URLs only. Keep the original upload URL in forms and orders.
export function imageSources(src, thumbnail = false) {
  const widths = thumbnail ? [64, 128, 192] : [320, 480, 640, 800, 1000];
  const fallback = { src };
  if (typeof src !== 'string') return fallback;
  const cloud = /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/(?=v\d+\/[\w./-]+$)/.test(src);
  const unsplash = /^https:\/\/images\.unsplash\.com\/photo-[\w-]+(?:\?[^#]*)?$/.test(src);
  if (!cloud && !unsplash) return fallback;
  const url = new URL(src);
  if (url.searchParams.has('s') || url.searchParams.has('signature')) return fallback;
  function sized(width) {
    if (cloud) return src.replace('/upload/', `/upload/c_limit,w_${width},f_auto,q_auto/`);
    url.searchParams.set('w', width);
    url.searchParams.set('auto', 'format');
    url.searchParams.set('q', '80');
    return url.href;
  }
  return {
    src: sized(thumbnail ? 128 : 640),
    srcSet: widths.map(width => sized(width) + ' ' + width + 'w').join(', '),
    sizes: thumbnail ? '60px' : '(max-width: 623px) calc(100vw - 40px), (max-width: 927px) 46vw, (max-width: 1200px) 31vw, 370px',
  };
}
