/**
 * Marketing goals — the per-org goal store the autopilot plans against.
 *
 * One doc per goal in `marketing_goals/{orgId}__{goalId}`, with `orgId` on the doc like the other
 * marketing_* collections. Server-only (default-deny rules); written by code and by the seed.
 *
 * Shape: { orgId, goalId, title, measure, unit, baseline: { value, high?, text,
 * longValue?, realAbove?, unknown?, sources? }, targets: [{ by:
 * 'YYYY-MM-DD', value, text }], order, status: 'open'|'done'|'dropped', createdAtMs, updatedAtMs,
 * boardSyncedAtMs }. `goalId` must be a board-safe id ([A-Za-z0-9_-]), since the board's goal doc id
 * is the same string.
 *
 * The seed for MaadiVeedu is plan sections 0c and 4a (founder session, 22 Dec 2026). On 23 Dec 2026 the
 * founder asked for figures with better than even odds: those are the targets, the earlier ones are the stretch. The targets are
 * hypotheses until Sagul sir says yes (plan section 0 point 4); they are data here, never code paths.
 */

export const GOALS_COL = 'marketing_goals';
export const GOAL_STATUSES = ['open', 'done', 'dropped'];
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

export const MAADIVEEDU_GOALS = [
  {
    goalId: 'G0', order: 0, title: 'Setup: accounts and connections',
    measure: 'Connections live (C0 to C9: board, jobs reach Vignesh, tracking, numbers, posting, ads, WhatsApp, Google)',
    unit: 'count', baseline: { value: 0, text: '0 of 10 live' }, targets: [],
  },
  {
    goalId: 'G1', order: 1, title: 'Owners posting themselves',
    measure: 'Distinct owners posting their own listing in a week (not staff-sourced)',
    unit: 'per_week',
    // Frozen 30 Dec 2026 (all cities, 4 weeks to 27 Dec): see marketingGoalReport.js#baselineOf.
    baseline: { value: 11.5, longValue: 17.5, realAbove: 18, unknown: 11.5, text: '11.5 a week (4 weeks to 27 Dec 2026); 17.5 over 8 weeks. Real growth only above 18' },
    targets: [
      { by: '2027-03-31', value: 20, text: '20 a week (stretch 30)' },
      { by: '2027-06-30', value: 35, text: '35 a week (stretch 50)' },
      { by: '2027-12-31', value: 50, text: '50 a week (stretch 80)' },
    ],
  },
  {
    goalId: 'G2', order: 2, title: 'Genuine buyers enquiring',
    measure: 'Distinct genuine buyers enquiring in a week',
    unit: 'per_week',
    baseline: { value: 64, longValue: 63, unknown: 36, sources: { 'chatgpt.com': 25 }, text: '64 a week (4 weeks to 27 Dec 2026); 63 over 8 weeks' },
    targets: [
      { by: '2027-03-31', value: 85, text: '85 a week (stretch 100)' },
      { by: '2027-06-30', value: 120, text: '120 a week (stretch 160)' },
      { by: '2027-12-31', value: 170, text: '170 a week (stretch 250)' },
    ],
  },
  {
    goalId: 'G3', order: 3, title: 'Fresh listings in focus cities',
    measure: 'Share of listings under 60 days old in Chennai, Thanjavur and Coimbatore (track the count too)',
    unit: 'percent', baseline: { value: 5, high: 14, text: '5-14%' },
    targets: [
      { by: '2027-03-31', value: 40, text: '40%' },
      { by: '2027-06-30', value: 60, text: '60%' },
      { by: '2027-12-31', value: 75, text: '75%' },
    ],
  },
  {
    goalId: 'G4', order: 4, title: 'Paid revenue',
    measure: 'Paid revenue a month on the platform (rupees)',
    unit: 'inr_per_month', baseline: { value: 1700, text: '~Rs 1,700 a month (6-month average)' },
    targets: [
      { by: '2027-03-31', value: 8000, text: 'Rs 8,000 a month (stretch Rs 15,000)' },
      { by: '2027-06-30', value: 18000, text: 'Rs 18,000 a month (stretch Rs 35,000)' },
      { by: '2027-12-31', value: 30000, text: 'Rs 30,000 a month (stretch Rs 60,000)' },
    ],
  },
];

/** Named seeds an org can point `marketing.autopilot.goalSeed` at. */
export const GOAL_SEEDS = { maadiveedu: MAADIVEEDU_GOALS };

export const goalDocId = (orgId, goalId) => `${orgId}__${goalId}`;

/** Strict shape check. Returns a list of problems (empty = valid). */
export function goalProblems(g) {
  const out = [];
  if (!g || typeof g !== 'object') return ['not-an-object'];
  if (!ID_RE.test(String(g.goalId || ''))) out.push('goalId');
  if (!String(g.title || '').trim()) out.push('title');
  if (!String(g.measure || '').trim()) out.push('measure');
  if (!Number.isFinite(Number(g.order))) out.push('order');
  if (g.status !== undefined && !GOAL_STATUSES.includes(g.status)) out.push('status');
  if (!Array.isArray(g.targets)) out.push('targets');
  else if (g.targets.some((t) => !/^\d{4}-\d{2}-\d{2}$/.test(String(t?.by || '')) || !Number.isFinite(Number(t?.value)))) out.push('targets');
  return out;
}

/** One line for the board's `target` field: "~11 a week now; 30 a week by 2027-03-31; ...". */
export function goalTargetText(g) {
  const parts = [];
  if (g.baseline?.text) parts.push(`${g.baseline.text} now`);
  for (const t of g.targets || []) parts.push(`${t.text || t.value} by ${t.by}`);
  return parts.join('; ').slice(0, 500);
}

/** The next target on or after an IST date (YYYY-MM-DD), or null. */
export function nextTarget(g, date) {
  return (g.targets || []).filter((t) => t.by >= date).sort((a, b) => (a.by < b.by ? -1 : 1))[0] || null;
}

/** The board's `upsert_goal` payload for a stored goal. */
export function toBoardGoal(g) {
  return { goalId: g.goalId, title: g.title, target: goalTargetText(g), order: Number(g.order) || 0, status: g.status || 'open' };
}

/** Write any goal from `goals` the org does not have yet. Never overwrites an existing goal. */
export async function seedGoals(db, orgId, goals) {
  const added = [];
  for (const g of goals) {
    const bad = goalProblems(g);
    if (bad.length) throw new Error(`goal ${g?.goalId}: ${bad.join(',')}`);
    const ref = db.collection(GOALS_COL).doc(goalDocId(orgId, g.goalId));
    const created = await db.runTransaction(async (tx) => {
      if ((await tx.get(ref)).exists) return false;
      tx.set(ref, { ...structuredClone(g), orgId, status: g.status || 'open', createdAtMs: Date.now(), updatedAtMs: Date.now(), boardSyncedAtMs: 0 });
      return true;
    });
    if (created) added.push(g.goalId);
  }
  return { added };
}

export async function listGoals(db, orgId, { status = null } = {}) {
  const snap = await db.collection(GOALS_COL).where('orgId', '==', orgId).get();
  return snap.docs
    .map((d) => d.data())
    .filter((g) => !status || g.status === status)
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

export async function setGoalStatus(db, orgId, goalId, status) {
  if (!GOAL_STATUSES.includes(status)) return { error: 'bad-status' };
  const ref = db.collection(GOALS_COL).doc(goalDocId(orgId, goalId));
  const snap = await ref.get();
  if (!snap.exists) return { error: 'not-found' };
  await ref.update({ status, updatedAtMs: Date.now() });
  return { ok: true };
}

/** Goals changed since they were last sent to the board. */
export const goalsNeedingSync = (goals) => goals.filter((g) => !(Number(g.boardSyncedAtMs) >= Number(g.updatedAtMs || 1)));

export async function markGoalSynced(db, orgId, goalId, atMs = Date.now()) {
  await db.collection(GOALS_COL).doc(goalDocId(orgId, goalId)).update({ boardSyncedAtMs: atMs });
}
