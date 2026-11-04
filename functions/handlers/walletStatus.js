/**
 * POST /walletStatus — the customer platform asks "may I start billed work right now?".
 *
 * Founder 2026-11-04: below ₹0 NOTHING runs — not just Bosun's own lanes (utils/walletGate.js) but the
 * Bosun-billed work that runs on the customer's servers too (WhatsApp sends, auto-posting, voice calls).
 * The platform calls this before such work (caching the answer ~60 s) and refuses with a low-balance
 * message when `halted` is true. Same rule as every Bosun lane: `walletHalts` (balance < 0, waived by
 * `agent_work` in billingPaused, or by the named `service` when one is passed).
 *
 * Request  { orgId, service? }  signed `${timestamp}.${rawBody}` with the org relay secret (as usageMeter)
 * Response { ok, halted, balance }
 */
import { onRequest } from 'firebase-functions/v2/https';
import { getFirestore } from 'firebase-admin/firestore';
import { verifyCustomerSignature, logReject } from '../utils/customerAuth.js';
import { walletHalts } from '../utils/walletGate.js';

export const walletStatus = onRequest({ region: 'asia-south1', cors: false }, async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  const raw = req.rawBody ? req.rawBody.toString('utf8') : '';
  let body;
  try { body = JSON.parse(raw || '{}'); } catch { res.status(400).json({ error: 'invalid JSON' }); return; }
  const orgId = String(body.orgId || '').trim();
  if (!orgId) { res.status(400).json({ error: 'orgId required' }); return; }

  const db = getFirestore();
  const secretSnap = await db.collection('orgSecrets').doc(orgId).get();
  const secret = secretSnap.exists ? secretSnap.data()?.sourcing?.secret : null;
  if (!secret) { logReject('walletStatus', { orgId, status: 403, reason: 'org-has-no-sourcing-secret' }); res.status(403).json({ error: 'not configured' }); return; }
  const auth = verifyCustomerSignature(raw, req.get('x-bosun-signature'), req.get('x-bosun-timestamp'), secret);
  if (!auth.ok) { logReject('walletStatus', { orgId, status: 401, reason: auth.reason }); res.status(401).json({ error: 'bad signature' }); return; }

  const snap = await db.collection('organisations').doc(orgId).get();
  if (!snap.exists) { res.status(404).json({ error: 'unknown org' }); return; }
  const org = snap.data();
  const service = body.service ? String(body.service) : null;
  res.status(200).json({ ok: true, halted: walletHalts(org, service), balance: Number(org.balance) || 0 });
});
