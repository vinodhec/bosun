import { useAuth } from '../../hooks/useAuth.js';
import { useStudio, ago, dateTime, Loading, ErrorLine, Section, StatusPill } from './common.jsx';

const ROLE = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const ROLE_TONE = { owner: 'brand', admin: 'brand', member: 'muted' };
const ORDER = { owner: 0, admin: 1, member: 2 };
const initials = (m) => String(m.name || m.email || '?').replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

export default function TeamTab({ orgId }) {
  const { user } = useAuth();
  const res = useStudio('team', orgId);
  if (res.loading && !res.data) return <Loading />;
  if (res.error) return <ErrorLine>{res.error}</ErrorLine>;
  const members = [...res.data.members].sort((a, b) => (ORDER[a.role] - ORDER[b.role]) || (a.email || '').localeCompare(b.email || ''));

  return (
    <Section
      title="Team"
      subtitle="Owners and admins choose defaults, manage keys and connections, and see bills. Members can view and upload. To add someone or change a role, ask Bosun."
    >
      <ul className="divide-y divide-line">
        {members.map((m) => (
          <li key={m.uid} className="flex items-center gap-3 py-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-brand-100 text-xs font-bold text-brand-700">{initials(m)}</span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-ink">
                {m.name || m.email}
                {m.uid === user?.uid && <span className="ml-1.5 font-normal text-ink-muted">(you)</span>}
              </p>
              {m.name && m.email && <p className="truncate text-xs text-ink-muted">{m.email}</p>}
            </div>
            <span className="hidden text-xs text-ink-muted sm:inline" title={m.last_seen_ms ? dateTime(m.last_seen_ms) : undefined}>
              {m.last_seen_ms ? `Seen ${ago(m.last_seen_ms)}` : ''}
            </span>
            {m.bosun && <StatusPill>Bosun</StatusPill>}
            <StatusPill tone={ROLE_TONE[m.role]}>{ROLE[m.role] || m.role}</StatusPill>
          </li>
        ))}
      </ul>
    </Section>
  );
}
