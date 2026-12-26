// The owner edits a copy of a product. Visibility is changed separately.
export function makeEmptyVariant() {
  return {
    variantId: `v_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    subtype: '', label: '', weight: '', servings: '', price: '', stock: '', imageUrl: '',
  };
}

export function formFor(product = {}) {
  return {
    title: product.title ?? '',
    category: product.category ?? 'cakes',
    subcategory: product.subcategory ?? '',
    description: product.description ?? '',
    shelfLife: product.shelfLife ?? '',
    badge: product.badge ?? '',
    leadTimeHours: product.leadTimeHours ?? 0,
    dietaryTags: product.dietaryTags ?? ['eggless'],
    cocoaPercentage: product.cocoaPercentage ?? '',
    cakeLevels: product.cakeLevels ?? '',
    packagingType: product.packagingType ?? '',
    itemsIncluded: (product.itemsIncluded ?? []).join(', '),
    variants: product.variants?.map(({ variantId, subtype, label, weight, servings, price, stock, imageUrl }) =>
      ({ variantId, subtype, label, weight, servings: servings ?? '', price, stock, imageUrl })
    ) ?? [makeEmptyVariant()],
  };
}

function serialize(form) {
  const { category } = form;
  return {
    title: form.title, category, subcategory: form.subcategory, description: form.description,
    shelfLife: form.shelfLife, leadTimeHours: Number(form.leadTimeHours), dietaryTags: form.dietaryTags,
    badge: form.badge,
    cakeLevels: category === 'cakes' && form.cakeLevels !== '' ? Number(form.cakeLevels) : null,
    cocoaPercentage: category === 'chocolates' && form.cocoaPercentage !== '' ? Number(form.cocoaPercentage) : null,
    packagingType: category === 'hampers' ? form.packagingType : '',
    itemsIncluded: category === 'hampers' ? form.itemsIncluded.split(',').map(s => s.trim()).filter(Boolean) : [],
    variants: form.variants.map(v => ({ ...v, price: Number(v.price), stock: Number(v.stock) })),
  };
}

export function productPayload(form, original) {
  const payload = serialize(form);
  if (!original) {
    return Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== null && value !== ''));
  }
  // Omit unchanged fields and stock counts. Replaying an entire stale form
  // would otherwise overwrite purchases made while the owner was editing.
  const previous = serialize(formFor(original));
  for (const key of Object.keys(payload)) {
    if (JSON.stringify(payload[key]) === JSON.stringify(previous[key])) delete payload[key];
  }
  if (payload.variants) {
    const stock = new Map(previous.variants.map(v => [v.variantId, v.stock]));
    for (const variant of payload.variants) {
      if (stock.get(variant.variantId) === variant.stock) delete variant.stock;
    }
  }
  if (Object.keys(payload).length && original.updatedAt) payload.expectedUpdatedAt = original.updatedAt;
  return payload;
}