/**
 * Owners (G1) and buyers (G2) against the frozen baseline, for every autopilot run report.
 *
 * Input: the customer site's `weekly` report (IST weeks, Monday to Sunday, newest first, the current
 * one to date) and the goals in `marketing_goals`. All arithmetic is here; a model only ever reads
 * the finished lines. All cities = the sum of the city buckets, the way the baseline was counted.
 *
 * Each total is split in three, and the parts always add up to it:
 *   tagged   came with a link of ours (utm_campaign starts with `mk-`, see marketingLinks.js)
 *   unknown  no UTM tag at all
 *   other    someone else's tag (ChatGPT adds chatgpt.com by itself): never counted as ours
 */
import { isOurCampaign } from './marketingLinks.js';

export const GOAL_METRICS = {
  G1: { label: 'Owners', field: 'selfPostingOwners' },
  G2: { label: 'Buyers', field: 'genuineBuyers' },
};
export const WEEKLY_REQUEST = { report: 'weekly', weeks: 2 };

const UNKNOWN = 'unknown';
const DAY_MS = 86400000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const inText = (text, re) => num(Number(String(text || '').match(re)?.[1] ?? NaN));
const round1 = (n) => Math.round(n * 10) / 10;
const dayMonth = (d) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;

/**
 * The frozen baseline of a goal: { value, longValue, realAbove, unknown, sources }, null where not
 * on file. The stored goal wins, field first and then its text. What it lacks comes from the seed,
 * but only while both hold the same baseline value.
 */
export function baselineOf(goal, seedGoal = null) {
  const b = goal?.baseline || {};
  const value = num(b.value);
  const seed = value !== null && seedGoal?.baseline?.value === value ? seedGoal.baseline : {};
  return {
    value,
    longValue: num(b.longValue) ?? inText(b.text, /(\d+(?:\.\d+)?) over 8 weeks/i) ?? num(seed.longValue),
    realAbove: num(b.realAbove) ?? inText(b.text, /growth only above (\d+(?:\.\d+)?)/i) ?? num(seed.realAbove),
    unknown: num(b.unknown) ?? num(seed.unknown),
    sources: b.sources || seed.sources || {},
  };
}

/** One week of one metric over all cities. Throws when the report does not carry the metric. */
export function splitWeek(week, field) {
  const cities = Object.values(week?.cities || {});
  if (!cities.length) throw new Error('week has no cities');
  let total = 0;
  let tagged = 0;
  let unknown = 0;
  const sources = Object.create(null);
  for (const c of cities) {
    if (num(c?.[field]) === null || !c.bySource || !c.byCampaign) throw new Error(`week has no ${field}`);
    total += c[field];
    for (const [k, v] of Object.entries(c.byCampaign)) if (isOurCampaign(k)) tagged += num(v?.[field]) ?? 0;
    for (const [k, v] of Object.entries(c.bySource)) {
      const n = num(v?.[field]) ?? 0;
      if (k === UNKNOWN) unknown += n;
      else if (n) sources[k] = (sources[k] || 0) + n;
    }
  }
  if (tagged > total) throw new Error(`${field} parts do not add up`);
  // A link that lost its utm_source but kept our campaign is in both splits: it is ours.
  unknown = Math.min(unknown, total - tagged);
  const other = total - tagged - unknown;
  // A list, not a map: a tag is text from a link, and some texts are not allowed as Firestore field names.
  const top = Object.entries(sources).map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count || (a.source < b.source ? -1 : 1)).slice(0, 10);
  return { total, tagged, unknown, other, sources: top };
}

const parts = (s) => `${s.total} total = ${s.tagged} tagged + ${s.unknown} unknown + ${s.other} other tags`;

function goalLine(r) {
  const b = r.baseline;
  const out = [`${r.label} (${r.goalId}), this week from ${dayMonth(r.thisWeek.from)}, day ${r.thisWeek.day} of 7: ${parts(r.thisWeek)}.`];
  if (r.lastWeek) out.push(`Last full week: ${parts(r.lastWeek)}${r.change === null ? '' : `, ${r.change === 0 ? 'same as' : `${Math.abs(r.change)} ${r.change > 0 ? 'above' : 'below'}`} baseline`}.`);
  if (b.value === null) out.push('Baseline: not on file.');
  else {
    const extra = [
      ...(b.longValue === null ? [] : [`8-week average ${b.longValue}`]),
      ...(b.unknown === null ? [] : [b.unknown === b.value ? 'all unknown' : `${b.unknown} unknown`]),
      ...Object.entries(b.sources).map(([k, n]) => `${k} ${n}`),
    ];
    out.push(`Baseline ${b.value} a week${extra.length ? ` (${extra.join(', ')})` : ''}.`);
  }
  if (b.realAbove !== null) {
    const real = r.realGrowth;
    out.push(`Real growth only above ${b.realAbove}: ${real.thisWeek ? 'yes, already this week' : real.lastWeek ? 'yes, last full week' : 'not yet'}.`);
  }
  return out.join(' ');
}

const notRead = (reason) => ({ ok: false, reason, goals: [], lines: [`Owners (G1) and buyers (G2) against baseline: not available this run (${reason}).`] });

/**
 * The report. Never throws: numbers that could not be read are said to be missing, never shown as 0.
 * { ok, goals: [{ goalId, label, baseline, thisWeek, lastWeek, change, realGrowth, line }], lines, caveats }
 */
export function buildGoalReport({ weekly, goals, seedGoals = [], date, error = '' }) {
  if (error) return notRead(error);
  try {
    const weeks = Array.isArray(weekly?.weeks) ? weekly.weeks : [];
    const now = weeks.find((w) => w?.from <= date && date <= w?.to);
    if (!now) return notRead('the weekly report has no current week');
    const last = weeks.filter((w) => w?.complete === true && w.to < now.from).sort((a, b) => (a.to < b.to ? 1 : -1))[0] || null;
    const rows = Object.entries(GOAL_METRICS).map(([goalId, { label, field }]) => {
      const baseline = baselineOf(goals.find((g) => g.goalId === goalId), seedGoals.find((g) => g.goalId === goalId));
      const thisWeek = { from: now.from, to: now.to, day: Math.round((Date.parse(date) - Date.parse(now.from)) / DAY_MS) + 1, ...splitWeek(now, field) };
      const lastWeek = last ? { from: last.from, to: last.to, ...splitWeek(last, field) } : null;
      const above = (w) => Boolean(w) && baseline.realAbove !== null && w.total > baseline.realAbove;
      const r = {
        goalId, label, baseline, thisWeek, lastWeek,
        change: lastWeek && baseline.value !== null ? round1(lastWeek.total - baseline.value) : null,
        realGrowth: baseline.realAbove === null ? null : { thisWeek: above(thisWeek), lastWeek: above(lastWeek) },
      };
      return { ...r, line: goalLine(r) };
    });
    const caveats = (Array.isArray(weekly.caveats) ? weekly.caveats : []).map((c) => String(c).slice(0, 300)).slice(0, 10);
    return { ok: true, goals: rows, lines: rows.map((r) => r.line), caveats };
  } catch (e) {
    return notRead(String(e?.message || e).slice(0, 120));
  }
}
