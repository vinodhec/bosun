/**
 * The org's Studio look, for pictures we make on its behalf (auto thumbnails, shots): the palette
 * of its default background, its brand name, and the background image itself when it is a PNG
 * (a frame with a transparent middle is drawn over the picture).
 */
import { ASSETS, backgroundList, defaultBackgroundNumber, paletteFor } from './catalogue.js';

export const ORGS = 'organisations';

export async function loadStudio(db, orgId) {
  const [orgSnap, assetSnap] = await Promise.all([
    db.collection(ORGS).doc(orgId).get(),
    db.collection(ASSETS).where('orgId', '==', orgId).get(),
  ]);
  const org = orgSnap.exists ? orgSnap.data() : null;
  return { org, studio: org?.studio || {}, assets: assetSnap.docs.map((d) => ({ id: d.id, ...d.data() })) };
}

export async function studioStyle(db, orgId, { readAsset = null, background = null } = {}) {
  const { studio, assets } = await loadStudio(db, orgId);
  const n = background?.number ?? defaultBackgroundNumber(studio, assets);
  const bg = backgroundList(assets).find((b) => b.number === n) || null;
  let overlay = null;
  if (bg && !bg.builtin && bg.contentType === 'image/png' && bg.storagePath && readAsset) {
    overlay = await readAsset(bg.storagePath).catch(() => null);
  }
  return { palette: paletteFor(bg), brandName: studio.brand?.name || '', overlay, background: bg };
}
