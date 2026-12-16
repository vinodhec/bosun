import { useEffect, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import Navbar from '../components/Navbar.jsx';
import { useActiveOrg } from '../hooks/useActiveOrg.jsx';
import { useStudio, Loading, ErrorLine } from '../components/studio/common.jsx';
import OverviewTab from '../components/studio/OverviewTab.jsx';
import MediaTab from '../components/studio/MediaTab.jsx';
import CatalogueTab from '../components/studio/CatalogueTab.jsx';
import SourcingTab from '../components/studio/SourcingTab.jsx';
import AccountsTab from '../components/studio/AccountsTab.jsx';
import BillingTab from '../components/studio/BillingTab.jsx';
import TeamTab from '../components/studio/TeamTab.jsx';

/**
 * Studio: everything one organisation has with Bosun (what was made, voices and backgrounds,
 * sourcing, connections, bills, team). Scoped to the active org; switching org in the Navbar
 * remounts every tab (key={orgId}) so all data is fetched again for the new org. Tabs are shown
 * only for the parts switched on for the org (overview.on from the `studio` callable).
 */
function tabsFor(ov) {
  const on = new Set(ov?.on || []);
  const tabs = [{ key: 'overview', label: 'Overview' }];
  if (on.has('media')) tabs.push({ key: 'media', label: 'Media' });
  if (on.has('voices') || on.has('backgrounds')) tabs.push({ key: 'voices', label: 'Voices & backgrounds' });
  if (on.has('sourcing')) tabs.push({ key: 'sourcing', label: 'Sourcing' });
  // The signing secret exists for orgs whose own platform calls Bosun (sourcing, reels, Call Point).
  if (on.has('apiKeys') || on.has('publish') || on.has('sourcing') || on.has('reels') || on.has('callPoint')) {
    tabs.push({ key: 'accounts', label: 'Accounts & API' });
  }
  if (on.has('billing') && ov?.can_see_billing) tabs.push({ key: 'billing', label: 'Billing' });
  if (on.has('team')) tabs.push({ key: 'team', label: 'Team' });
  return tabs;
}

// The one-line summary under the title ("Listing reels, voices, sourcing ... for MaadiVeedu.").
function subtitleFor(ov) {
  const on = new Set(ov?.on || []);
  const parts = [];
  if (on.has('reels')) parts.push('listing reels');
  else if (on.has('shots') || on.has('media')) parts.push('videos');
  if (on.has('voices') || on.has('backgrounds')) parts.push('voices');
  if (on.has('sourcing')) parts.push('sourcing');
  if (on.has('apiKeys') || on.has('publish')) parts.push('connections');
  if (on.has('billing') && ov?.can_see_billing) parts.push('bills');
  if (on.has('team')) parts.push('team');
  if (!parts.length) return `Everything Bosun does for ${ov?.org?.name || 'your organisation'}.`;
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0];
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} for ${ov?.org?.name || 'your organisation'}.`;
}

function StudioBody({ orgId }) {
  const ov = useStudio('overview', orgId);
  const [params, setParams] = useSearchParams();
  const tabs = useMemo(() => tabsFor(ov.data), [ov.data]);
  const wanted = params.get('tab') || 'overview';
  const tab = tabs.some((t) => t.key === wanted) ? wanted : 'overview';
  const pick = (k) => setParams(k === 'overview' ? {} : { tab: k }, { replace: true });

  if (ov.loading && !ov.data) return <Loading label="Opening Studio" />;
  if (ov.error) {
    return (
      <div className="card space-y-3 p-6">
        <ErrorLine>{ov.error}</ErrorLine>
        <button type="button" className="btn btn-outline btn-sm" onClick={ov.reload}>Try again</button>
      </div>
    );
  }
  const data = ov.data;
  const props = { orgId, overview: data, onChanged: ov.reload, goTab: pick, tabKeys: tabs.map((t) => t.key) };

  return (
    <>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-ink sm:text-3xl">Studio</h1>
          <p className="mt-1 text-sm text-ink-soft">{subtitleFor(data)}</p>
        </div>
        {data.role && (
          <span className="text-xs text-ink-muted">
            You are {data.operator ? 'a Bosun operator' : `${['admin', 'owner'].includes(data.role) ? 'an' : 'a'} ${data.role}`} here
            {!data.can_manage && ' · some settings are for owners and admins'}
          </span>
        )}
      </div>

      <div className="-mx-4 mb-6 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <div role="tablist" className="flex min-w-max gap-1 border-b border-line">
          {tabs.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => pick(t.key)}
              className={`-mb-px whitespace-nowrap border-b-2 px-3.5 py-2.5 text-sm font-semibold transition ${
                tab === t.key ? 'border-brand-600 text-brand-700' : 'border-transparent text-ink-soft hover:text-ink'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel">
        {tab === 'overview' && <OverviewTab {...props} />}
        {tab === 'media' && <MediaTab {...props} />}
        {tab === 'voices' && <CatalogueTab {...props} />}
        {tab === 'sourcing' && <SourcingTab {...props} />}
        {tab === 'accounts' && <AccountsTab {...props} />}
        {tab === 'billing' && <BillingTab {...props} />}
        {tab === 'team' && <TeamTab {...props} />}
      </div>
    </>
  );
}

export default function Studio() {
  const { org, orgId, loading } = useActiveOrg();
  useEffect(() => { document.title = org?.name ? `Studio · ${org.name} · Bosun` : 'Studio · Bosun'; }, [org?.name]);

  return (
    <div className="page-bg min-h-screen">
      <Navbar balance={org?.balance ?? null} />
      <main className="container-app max-w-6xl py-8">
        {loading || org === undefined ? (
          <Loading label="Opening Studio" />
        ) : !orgId ? (
          <div className="card space-y-2 p-6">
            <h1 className="text-lg font-semibold text-ink">No organisation yet</h1>
            <p className="text-sm text-ink-soft">Studio opens once Bosun adds you to your organisation. Ask the person who invited you, or write to Bosun.</p>
            <Link to="/dashboard" className="btn btn-outline btn-sm inline-flex">Back to dashboard</Link>
          </div>
        ) : (
          // key: a different org is a different Studio; every tab mounts fresh and loads again.
          <StudioBody key={orgId} orgId={orgId} />
        )}
      </main>
    </div>
  );
}
