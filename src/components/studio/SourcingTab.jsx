import { useStudio, inr, ago, dateTime, Loading, ErrorLine, Section, StatusPill } from './common.jsx';

const TRIGGER = { cron: 'Scheduled', manual: 'On request', admin: 'By Bosun', buyers: 'Buyers', buyer: 'Buyers' };
const triggerLabel = (t) => TRIGGER[t] || (/buyer/i.test(t) ? 'Buyers' : t ? t.charAt(0).toUpperCase() + t.slice(1) : 'Scheduled');
const statusTone = (s) => (/error|fail/i.test(s) ? 'bad' : /run|queue|start/i.test(s) ? 'warn' : 'good');
const statusLabel = (s) => (/error|fail/i.test(s) ? 'Did not finish' : /run|queue|start/i.test(s) ? 'Running' : 'Done');

export default function SourcingTab({ orgId }) {
  const res = useStudio('sourcing', orgId, { limit: 30 });
  if (res.loading && !res.data) return <Loading />;
  if (res.error) return <ErrorLine>{res.error}</ErrorLine>;
  const d = res.data;
  const showAmount = d.runs.some((r) => r.amount_inr !== undefined);

  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <Section
        className="lg:col-span-2"
        title="Sourcing"
        subtitle="Property owners and buyers found for you."
        action={<StatusPill tone={d.enabled ? 'good' : 'muted'}>{d.enabled ? 'On' : 'Off'}</StatusPill>}
      >
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink-muted">
              <th className="py-2 pr-3 font-semibold">Lane</th>
              <th className="py-2 pr-3 font-semibold">Status</th>
              <th className="py-2 font-semibold">Last run</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {d.lanes.map((l) => (
              <tr key={l.key}>
                <td className="py-2.5 pr-3 font-medium text-ink">{l.label}</td>
                <td className="py-2.5 pr-3"><StatusPill tone={l.on ? 'good' : 'muted'}>{l.on ? 'On' : 'Off'}</StatusPill></td>
                <td className="py-2.5 text-ink-soft" title={l.last_run_ms ? dateTime(l.last_run_ms) : undefined}>{l.last_run_ms ? ago(l.last_run_ms) : '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-3 text-xs text-ink-muted">To switch a lane on or off, or change the areas covered, ask Bosun.</p>
      </Section>

      <Section className="lg:col-span-3" title="Recent runs" subtitle="Each search, what it found and passed on to you, and what it cost.">
        {!d.runs.length ? (
          <p className="text-sm text-ink-muted">No runs yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line text-left text-xs uppercase tracking-wider text-ink-muted">
                  <th className="py-2 pr-3 font-semibold">When</th>
                  <th className="py-2 pr-3 font-semibold">Type</th>
                  <th className="py-2 pr-3 font-semibold">Areas</th>
                  <th className="py-2 pr-3 text-right font-semibold">Sent to you</th>
                  {showAmount && <th className="py-2 pr-3 text-right font-semibold">Cost</th>}
                  <th className="py-2 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {d.runs.map((r) => (
                  <tr key={r.id}>
                    <td className="whitespace-nowrap py-2 pr-3 text-ink-soft">{dateTime(r.started_at_ms)}</td>
                    <td className="py-2 pr-3">{triggerLabel(r.trigger)}</td>
                    <td className="max-w-[14rem] truncate py-2 pr-3 text-ink-soft" title={r.localities.join(', ')}>{r.localities.join(', ') || '-'}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{r.relayed}</td>
                    {showAmount && <td className="py-2 pr-3 text-right tabular-nums">{r.amount_inr !== undefined ? inr(r.amount_inr) : ''}</td>}
                    <td className="py-2"><StatusPill tone={statusTone(r.status)}>{statusLabel(r.status)}</StatusPill></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  );
}
