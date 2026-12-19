import { FEATURES } from '../../../functions/utils/features.js';
import { WALLET_STOP_BELOW_INR } from '@shared/billing.js';
import { useStudio, inr, dateShort, ago, Loading, ErrorLine, Section } from './common.jsx';

// Short names for the "Features on" card.
const SHORT = {
  media: 'Media', voices: 'Voices', premiumVoices: 'Premium voices', backgrounds: 'Backgrounds', apiKeys: 'Access keys', publish: 'Publishing',
  shots: 'News shots', reels: 'Reels', sourcing: 'Sourcing', callPoint: 'Call Point', billing: 'Billing', team: 'Team',
};
const shortInvoice = (n) => String(n || '').split('/').pop();

function Stat({ label, value, sub, tone, onClick }) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={`card p-4 text-left ${onClick ? 'transition hover:border-line-strong hover:shadow-sm' : ''}`}
    >
      <p className="text-xs font-semibold uppercase tracking-wider text-ink-muted">{label}</p>
      <p className={`mt-1.5 text-2xl font-bold tabular-nums ${tone === 'warn' ? 'text-warn' : tone === 'bad' ? 'text-bad' : 'text-ink'}`}>{value}</p>
      {sub && <p className="mt-1 truncate text-xs text-ink-soft" title={typeof sub === 'string' ? sub : undefined}>{sub}</p>}
    </Tag>
  );
}

export default function OverviewTab({ orgId, overview: ov, goTab, tabKeys = [] }) {
  const act = useStudio('activity', orgId, { limit: 20 });
  const on = new Set(ov.on || []);
  const cards = [];

  if (ov.media) {
    const reelsOnly = on.has('reels') && !on.has('shots');
    cards.push(reelsOnly
      ? { key: 'm', label: 'Listing reels made', value: ov.media.total, sub: ov.media.last_at_ms ? `last one ${dateShort(ov.media.last_at_ms)}` : 'none yet', tab: 'media' }
      : { key: 'm', label: 'Videos made this month', value: ov.media.this_month, sub: `${ov.media.total} in all${ov.media.last_at_ms ? ` · last ${dateShort(ov.media.last_at_ms)}` : ''}`, tab: 'media' });
  }
  if (ov.published) cards.push({ key: 'p', label: 'Published this month', value: ov.published.this_month, sub: 'to X, Instagram and YouTube', tab: 'accounts' });
  if (ov.wallet) {
    const bal = ov.wallet.balance_inr;
    const stop = ov.wallet.stop_below_inr ?? WALLET_STOP_BELOW_INR;
    cards.push({ key: 'w', label: 'Wallet balance', value: inr(bal), sub: `Stops new work below ${inr(stop)}`, tone: bal < stop ? 'bad' : undefined, tab: 'billing' });
  }
  if (ov.invoices) {
    const n = ov.invoices.pending;
    cards.push(n
      ? { key: 'i', label: 'Pending invoices', value: `${n} · ${inr(ov.invoices.pending_inr)}`, sub: ov.invoices.pending_numbers.map(shortInvoice).join(', '), tone: 'warn', tab: 'billing' }
      : { key: 'i', label: 'Pending invoices', value: '0', sub: 'All paid', tab: 'billing' });
  }
  if (cards.length < 4) {
    const list = FEATURES.filter((f) => f.key !== 'studio' && on.has(f.key)).map((f) => SHORT[f.key] || f.label);
    cards.push({ key: 'f', label: 'Features on', value: list.length, sub: list.join(' · ') || 'Ask Bosun to switch parts on' });
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.slice(0, 4).map((c) => (
          <Stat key={c.key} label={c.label} value={c.value} sub={c.sub} tone={c.tone} onClick={c.tab && tabKeys.includes(c.tab) ? () => goTab(c.tab) : undefined} />
        ))}
      </div>

      <Section title="Recent activity" subtitle="Changes made in Studio by your team and by Bosun.">
        {act.loading && !act.data ? <Loading /> : act.error ? <ErrorLine>{act.error}</ErrorLine> : !act.data?.items?.length ? (
          <p className="text-sm text-ink-muted">Nothing yet. Changes to voices, keys, connections and settings will show here.</p>
        ) : (
          <ul className="divide-y divide-line">
            {act.data.items.map((a) => (
              <li key={a.id} className="flex items-start justify-between gap-4 py-2.5">
                <div className="min-w-0">
                  <p className="text-sm text-ink">{a.detail || a.action}</p>
                  <p className="text-xs text-ink-muted">{a.by?.email || 'Bosun'}</p>
                </div>
                <span className="shrink-0 text-xs text-ink-muted" title={a.atMs ? new Date(a.atMs).toLocaleString('en-IN') : undefined}>{ago(a.atMs)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
