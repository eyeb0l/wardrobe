import sharp from 'sharp';

const artwork = async (color, index) => `data:image/png;base64,${(await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#eee8de"/><path d="${index === 4 ? 'M105 65 Q150 35 185 80 L280 280 L230 340 L145 145 L80 120Z' : index === 5 ? 'M155 55 H245 L255 135 L310 345 H90 L145 135Z' : index === 1 || index === 3 ? 'M140 65 H260 L285 345 H220 L200 165 L180 345 H115Z' : 'M135 70 L175 55 Q200 82 225 55 L265 70 L320 150 L280 180 L255 150 L260 330 H140 L145 150 L120 180 L80 150Z'}" fill="${color}"/></svg>`)).png().toBuffer()).toString('base64')}`;
export const photos = await Promise.all(['#35495a', '#c5b79a', '#827455', '#a76e58', '#b68d63', '#755e69'].map(artwork));

export function wardrobeSeed({ rust = 'ready', scarf = 'shared', dress = false, variation = true, history = true } = {}) {
  const initial = [
    { id: 'navy', name: 'Navy blouse', part: 'upperbody', color: '#35495a', image: photos[0] },
    { id: 'stone', name: 'Stone trousers', part: 'lowerbody', color: '#c5b79a', image: photos[1] },
    { id: 'olive', name: 'Olive shirt', part: 'upperbody', color: '#827455', image: photos[2], availability: 'laundry' },
    { id: 'rust', name: 'Rust skirt', part: 'lowerbody', color: '#a76e58', image: photos[3], availability: rust },
    ...(scarf ? [{ id: 'solo', name: 'Silk scarf', part: 'accessories_up', color: scarf === 'own' ? '#b68d63' : '#a76e58', image: photos[scarf === 'own' ? 4 : 3] }] : []),
    ...(dress ? [{ id: 'dress', name: 'Plum dress', part: 'dresses', color: '#755e69', image: photos[5] }] : []),
  ].map(item => ({ ...item, tags: [], revision: item.id }));
  const saved = [
    { id: 'navy-look', name: 'An easy morning', garmentIds: ['navy', 'stone'], image: photos[0], occasion: ['casual'] },
    { id: 'olive-look', name: 'Olive afternoon', garmentIds: ['olive', 'stone'], image: photos[2], occasion: ['casual'] },
    { id: 'rust-look', name: 'Dinner in rust', garmentIds: ['navy', 'rust'], image: photos[3], occasion: ['dinner'] },
    ...(variation ? [{ id: 'navy-variation', name: 'Navy for work', garmentIds: ['navy', 'stone'], image: photos[0], imageKind: 'cutouts', occasion: ['work'] }] : []),
  ].map(outfit => ({ ...outfit, status: 'accepted', reason: 'Familiar wardrobe pieces.', favourite: true }));
  if (history) {
    saved[0].wearHistory = [{ id: crypto.randomUUID(), date: '2026-09-01', garmentIds: ['navy'], createdAt: '2026-09-01T12:00:00Z' }];
    saved[1].wearHistory = [{ id: crypto.randomUUID(), date: '2026-09-10', garmentIds: ['stone'], createdAt: '2026-09-10T12:00:00Z' }];
    if (saved[3]) saved[3].wearHistory = [{ id: crypto.randomUUID(), date: '2026-09-01', garmentIds: ['navy'], createdAt: '2026-09-01T12:00:00Z' }];
  }
  return { photos, initial, saved };
}

export async function sharedWardrobeReply(route, state) {
  const p = new URL(route.request().url()).pathname, method = route.request().method();
  if (method === 'GET') {
    if (p === '/api/import/wardrobe') return state.failRead ? { status: 503, json: { error: 'Wardrobe unavailable. Try again.' } } : { json: state.items };
    if (p === '/api/import/jobs') return { json: [] };
    if (p === '/api/import/config' || p === '/api/outfits/config') return { json: { ready: false, hasApiKey: false, modelReferences: [] } };
    if (p === '/api/outfits/discovery/config') return { json: { ready: false, enabled: false } };
    if (p === '/api/outfits/jobs') return { json: { jobs: [] } };
    if (p === '/api/outfits') return state.failCollection ? { status: 503, json: { error: 'Collection unavailable.' } } : { json: { outfits: state.outfits, garmentWears: state.garmentWears, plans: state.plans, plansRevision: state.plansRevision } };
  }
  if (p === '/api/outfits/plans' && method === 'POST') {
    const body = route.request().postDataJSON(); state.posts?.push(body);
    if (state.planGate) { const gate = state.planGate; state.planGate = null; gate.started.resolve(); await gate.release.promise; }
    if (state.failWrite) return { status: 503, json: { error: 'Could not save your plan. Try again.' } };
    if (state.conflict || body.revision !== state.plansRevision) return { status: 409, json: { error: 'Your plans changed on another device. Refresh and try again.' } };
    state.plans = state.plans.filter(plan => plan.date !== body.date && plan.date !== body.fromDate);
    if (body.outfitId !== null) state.plans.push({ date: body.date, outfitId: body.outfitId });
    state.plansRevision = crypto.randomUUID();
    return { json: { plans: state.plans, plansRevision: state.plansRevision } };
  }
  return null;
}
