import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useAuth } from './useAuth.js';
import { useOrgs } from './useOrgs.js';
import { setActiveOrg } from '../firebase/functions.js';

/**
 * The signed-in user's ACTIVE organisation, shared by every page (Navbar switcher, Dashboard,
 * Studio). One provider (mounted in App.jsx) holds the selection so a switch made in the Navbar
 * reloads whatever page is open.
 *
 * Behaviour is the Dashboard's original switcher, moved here unchanged: the user doc's
 * `activeOrgId` seeds the selection once; a switch selects locally at once (optimistic) and then
 * persists the choice with the `setActiveOrg` callable (a failure keeps the local selection).
 *
 * useActiveOrg() → { orgs, orgId, org, loading, switchOrg }
 *   org — undefined while loading, null when the user has no org, else the live org doc.
 */
const ActiveOrgContext = createContext(null);

export function ActiveOrgProvider({ children }) {
  const { user, loading: authLoading } = useAuth();
  const { orgs, activeOrgId, loading: orgsLoading } = useOrgs(user);
  const loading = authLoading || orgsLoading;
  const [selectedOrgId, setSelectedOrgId] = useState(null);

  // Signing out (or in as someone else) forgets the previous selection.
  const uid = user?.uid || null;
  useEffect(() => { setSelectedOrgId(null); }, [uid]);
  useEffect(() => { if (activeOrgId && !selectedOrgId) setSelectedOrgId(activeOrgId); }, [activeOrgId, selectedOrgId]);

  // A selection the user no longer belongs to falls back to the active one.
  const selected = selectedOrgId && orgs.some((o) => o.id === selectedOrgId) ? selectedOrgId : null;
  const orgId = selected || activeOrgId || null;
  const org = loading ? undefined : (orgs.find((o) => o.id === orgId) || null);

  const switchOrg = useCallback(async (id) => {
    if (!id || id === orgId) return;
    setSelectedOrgId(id);
    try { await setActiveOrg({ orgId: id }); } catch { /* selection still applies locally */ }
  }, [orgId]);

  const value = useMemo(() => ({ orgs, orgId, org, loading, switchOrg }), [orgs, orgId, org, loading, switchOrg]);
  return <ActiveOrgContext.Provider value={value}>{children}</ActiveOrgContext.Provider>;
}

export function useActiveOrg() {
  const ctx = useContext(ActiveOrgContext);
  if (!ctx) throw new Error('useActiveOrg must be used inside <ActiveOrgProvider>');
  return ctx;
}
