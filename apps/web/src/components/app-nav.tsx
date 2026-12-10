'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type NavContext, type NavRole, type NavSection, type NavTab, type Reminder, type SectionId, buildSections, locate, workspaceInPath } from './app-nav-model.ts';

/** Dernier espace ouvert, relu par le layout pour le retrouver au prochain chargement. */
const WORKSPACE_COOKIE = 'rostra_espace';

const ICONS: Record<SectionId, ReactNode> = {
  accueil: <path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1Z" />,
  creer: <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />,
  equipe: <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8" />,
  parametres: <path d="M4 7h10M18 7h2M4 17h2M10 17h10M16 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM8 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z" />,
  compte: <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z" />,
};

interface AppNavProps {
  readonly brand: ReactNode;
  /** M12 : nom du lien de marque quand c'est celle d'une agence. */
  readonly brandLabel?: string;
  readonly workspaces: readonly { readonly id: string; readonly name: string; readonly role: string | null; readonly agency: boolean; readonly setupPending: boolean }[];
  readonly initialWorkspaceId: string | null;
  readonly owned: NavContext['owned'];
  readonly platformAdmin: boolean;
  readonly unread: number;
  /** Posts qui attendent la décision de la personne. */
  readonly toValidate: number;
  readonly reminders: readonly Reminder[];
  readonly logoutAction: () => Promise<void>;
}

/**
 * Le seul menu de l'application : cinq rubriques, les pages de la rubrique ouverte juste dessous.
 * Sur téléphone, les rubriques passent en barre fixe et leurs pages en onglets sous le logo.
 */
export function AppNav({ brand, brandLabel = 'Rostra, accueil', workspaces, initialWorkspaceId, owned, platformAdmin, unread, toValidate, reminders, logoutAction }: AppNavProps) {
  const pathname = usePathname();
  const router = useRouter();
  const workspaceIds = useMemo(() => workspaces.map((w) => w.id), [workspaces]);
  const tabsRef = useRef<HTMLElement>(null);
  const [remembered, setRemembered] = useState(initialWorkspaceId);
  const inPath = workspaceInPath(pathname, workspaceIds);
  if (inPath !== null && inPath !== remembered) setRemembered(inPath);
  const workspaceId = inPath ?? remembered;

  useEffect(() => {
    if (workspaceId === null) return;
    const secure = window.location.protocol === 'https:' ? '; secure' : '';
    document.cookie = `${WORKSPACE_COOKIE}=${workspaceId}; path=/; max-age=31536000; samesite=lax${secure}`;
  }, [workspaceId]);

  // Sur téléphone, les onglets défilent : l'onglet ouvert doit rester visible.
  useEffect(() => {
    tabsRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [pathname]);

  const roleIn = (id: string | null): NavRole | null => {
    if (id === null) return null;
    if (owned.some((org) => org.workspaceIds.includes(id))) return 'owner';
    return (workspaces.find((w) => w.id === id)?.role ?? null) as NavRole | null;
  };
  // L'abonnement d'une agence n'est pas celui de ses clients : l'onglet reste au propriétaire.
  const billingHidden = (id: string | null) => roleIn(id) !== 'owner' && workspaces.find((w) => w.id === id)?.agency === true;
  const contextFor = (id: string | null): NavContext => ({
    workspaceId: id,
    role: roleIn(id),
    owned,
    platformAdmin,
    billingHidden: billingHidden(id),
    setupPending: workspaces.find((w) => w.id === id)?.setupPending === true,
  });
  const sections = buildSections(contextFor(workspaceId));
  const { section: current, tab: currentTab, page: currentPage } = locate(sections, pathname);
  const badges: Partial<Record<SectionId, { readonly count: number; readonly label: string }>> = {
    accueil: { count: toValidate, label: `${toValidate} post${toValidate > 1 ? 's' : ''} à valider` },
  };
  /** Les onglets montrés dans le menu ; les notifications ont leur carré en bas. */
  const listed = (section: NavSection) => section.tabs.filter((tab) => tab.listed !== false);
  const onUnlistedPage = currentTab?.listed === false;

  function switchWorkspace(nextId: string) {
    setRemembered(nextId);
    if (inPath === null || current === null || currentTab === null) return;
    const nextSections = buildSections(contextFor(nextId));
    const nextSection = nextSections.find((s) => s.id === current.id);
    const nextTab = nextSection?.tabs.find((t) => t.label === currentTab.label);
    router.push(nextTab?.href ?? nextSection?.href ?? '/');
  }

  /** Un lien de page : « page » s'il est ouvert, « true » si c'est une de ses pages qui l'est. */
  const tabLink = (tab: NavTab, isPage = false) => {
    const current = isPage ? (currentPage === tab ? 'page' : undefined) : currentTab === tab ? (currentPage !== null ? 'true' : 'page') : undefined;
    return (
      <Link key={tab.href} href={tab.href} aria-current={current}>
        {tab.label}
      </Link>
    );
  };
  // Sur téléphone, un onglet qui a ses pages (le back-office) les montre à la place des onglets voisins.
  const mobileTabs = currentTab?.children !== undefined && currentPage !== null ? currentTab.children : current !== null && !onUnlistedPage && listed(current).length > 1 ? listed(current) : null;
  const unreadLabel = unread > 0 ? `Notifications : ${unread} non lue${unread > 1 ? 's' : ''}` : 'Notifications';

  return (
    <header className="app-side">
      <Link href="/" className="brand" aria-label={brandLabel}>
        {brand}
      </Link>

      {/* Accueil et Mon compte ne dépendent pas d'un espace : le sélecteur n'y changerait rien. */}
      {workspaces.length > 1 && workspaceId !== null && inPath !== null && (
        <div className="workspace-switch">
          <label htmlFor="espace-courant" className="visually-hidden">
            Espace de travail
          </label>
          <select id="espace-courant" value={workspaceId} onChange={(event) => switchWorkspace(event.target.value)}>
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        </div>
      )}

      <nav aria-label="Navigation principale" className="side-nav">
        <ul>
          {sections.map((section) => {
            // Sur la page des notifications, c'est leur carré qui est marqué, pas la rubrique.
            const active = current?.id === section.id && !onUnlistedPage;
            const hasPages = listed(section).length > 1;
            const badge = badges[section.id];
            const showBadge = badge !== undefined && badge.count > 0;
            return (
              <li key={section.id}>
                <Link
                  href={section.href}
                  className="side-link"
                  aria-current={active ? (hasPages ? 'true' : 'page') : undefined}
                  aria-label={showBadge ? `${section.label} : ${badge.label}` : undefined}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    {ICONS[section.id]}
                  </svg>
                  <span>{section.label}</span>
                  {showBadge && <span className="nav-dot">{badge.count}</span>}
                </Link>
                {active && hasPages && (
                  <ul className="side-sub">
                    {listed(section).map((tab) => (
                      <li key={tab.href}>
                        {tabLink(tab)}
                        {tab.children !== undefined && currentTab?.href === tab.href && (
                          <ul className="side-sub side-sub-pages">
                            {tab.children.map((child) => (
                              <li key={child.href}>{tabLink(child, true)}</li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </nav>

      {current !== null && mobileTabs !== null && (
        <nav ref={tabsRef} aria-label={currentPage !== null && currentTab !== null ? currentTab.label : current.label} className="mobile-tabs">
          {mobileTabs.map((tab) => tabLink(tab, currentPage !== null))}
        </nav>
      )}

      {reminders.length > 0 && (
        <details key={pathname} className="reminders">
          <summary>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20ZM12 8v4M12 16h.01" />
            </svg>
            <span>À faire</span>
            <span className="nav-dot">{reminders.length}</span>
          </summary>
          <ul>
            {reminders.map((reminder) => (
              <li key={reminder.key}>
                <strong>{reminder.title}</strong>
                <span>{reminder.detail}</span>
                {reminder.href !== null && <Link href={reminder.href}>{reminder.cta}</Link>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {/* En bas à gauche : deux carrés, les notifications et la déconnexion. */}
      <div className="side-tools">
        <Link href="/notifications" className="side-tool" aria-current={onUnlistedPage ? 'page' : undefined} aria-label={unreadLabel} title={unreadLabel}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
          {unread > 0 && <span className="nav-dot">{unread}</span>}
        </Link>
        <form action={logoutAction}>
          <button type="submit" className="side-tool" aria-label="Déconnexion" title="Déconnexion">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
            </svg>
          </button>
        </form>
      </div>
    </header>
  );
}
