import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { logout } from '../firebase/auth.js';
import { useAuth } from '../hooks/useAuth.js';
import { useActiveOrg } from '../hooks/useActiveOrg.jsx';
import { featureMap } from '../../functions/utils/features.js';
import BalanceBadge from './BalanceBadge.jsx';

export const ADMINS = (import.meta.env.VITE_ADMIN_EMAILS || 'vinodhec@gmail.com')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

// The services that tell two organisations apart, in the words the customer uses.
const MAIN_FEATURES = [
  ['shots', 'News shots'],
  ['reels', 'Reels'],
  ['sourcing', 'Sourcing'],
  ['callPoint', 'Call Point'],
  ['publish', 'Publishing'],
];
export function orgFeatureLine(org) {
  if (!org) return '';
  const on = featureMap(org);
  return MAIN_FEATURES.filter(([k]) => on[k]).map(([, label]) => label).slice(0, 3).join(' · ');
}
const initials = (name) => String(name || '?').replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

function OrgAvatar({ org }) {
  return (
    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-brand-600 text-xs font-bold text-white">
      {initials(org?.name)}
    </span>
  );
}

// The active organisation as a chip; with more than one membership it opens a small menu to switch.
function OrgSwitcher() {
  const { orgs, orgId, org, switchOrg } = useActiveOrg();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const many = orgs.length > 1;

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  if (!org) return null;
  const sub = many ? 'switch organisation' : orgFeatureLine(org);
  const chip = (
    <>
      <OrgAvatar org={org} />
      <span className="hidden min-w-0 text-left leading-tight md:block">
        <span className="block max-w-[14rem] truncate text-sm font-semibold text-ink">
          {org.name || 'Untitled'}{many && <span aria-hidden className="ml-1 text-ink-soft">▾</span>}
        </span>
        {sub && <span className="block max-w-[14rem] truncate text-xs text-ink-muted">{sub}</span>}
      </span>
    </>
  );

  if (!many) {
    return <span className="flex items-center gap-2 rounded-full border border-line bg-white py-1 pl-1 pr-1 md:pr-3">{chip}</span>;
  }
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch organisation"
        className="flex items-center gap-2 rounded-full border border-line bg-white py-1 pl-1 pr-1 transition hover:border-line-strong md:pr-3"
      >
        {chip}
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-50 mt-2 w-72 rounded-2xl border border-line bg-white p-1.5 shadow-lg">
          <p className="px-3 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-ink-muted">Switch organisation</p>
          {orgs.map((o) => {
            const current = o.id === orgId;
            const line = orgFeatureLine(o);
            return (
              <button
                key={o.id}
                type="button"
                role="menuitem"
                onClick={() => { setOpen(false); if (!current) switchOrg(o.id); }}
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition ${current ? 'bg-brand-50' : 'hover:bg-canvas'}`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-ink">{o.name || 'Untitled'}</span>
                  {line && <span className="block truncate text-xs text-ink-muted">{line}</span>}
                </span>
                {current && <span className="shrink-0 text-xs font-semibold text-brand-700">current</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function Navbar({ balance }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { orgs } = useActiveOrg();
  const isAdmin = !!user?.email && ADMINS.includes(user.email.toLowerCase());
  const member = !!user && orgs.length > 0;

  const linkCls = 'btn btn-ghost btn-sm font-medium';
  const navCls = ({ isActive }) => `${linkCls} ${isActive ? 'text-ink bg-brand-50' : ''}`;

  return (
    <header className="navbar">
      <div className="container-app flex h-16 max-w-6xl items-center justify-between gap-2">
        <Link to="/dashboard" className="flex items-center gap-3 font-bold text-lg text-ink hover:opacity-80 transition-opacity">
          <span className="logo-mark" aria-hidden>✦</span>
          <span className="hidden sm:inline">Bosun</span>
        </Link>
        <nav className="flex items-center gap-1.5 sm:gap-3">
          <span className="hidden sm:inline-flex"><BalanceBadge balance={balance} /></span>
          {member && (
            <NavLink to="/studio" className={navCls}>
              Studio
            </NavLink>
          )}
          {isAdmin && (
            <Link to="/admin" className={linkCls}>
              Admin
            </Link>
          )}
          {member && <OrgSwitcher />}
          <button onClick={() => logout().then(() => navigate('/'))} className={linkCls}>
            Sign out
          </button>
        </nav>
      </div>
    </header>
  );
}
