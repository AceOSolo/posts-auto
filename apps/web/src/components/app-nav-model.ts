/**
 * Le menu de l'application : cinq rubriques, et tout le reste rangé dessous en onglets.
 * Aucune dépendance à React : la correspondance entre une adresse et sa rubrique se lit ici.
 */

export type SectionId = 'accueil' | 'creer' | 'equipe' | 'parametres' | 'compte';

export interface NavTab {
  readonly label: string;
  readonly href: string;
  /** Vrai si l'adresse (découpée en segments) appartient à cet onglet. */
  readonly matches: (segments: readonly string[]) => boolean;
  /** false : la page appartient à la rubrique sans avoir d'onglet (notifications, démarrage terminé). */
  readonly listed?: boolean;
  /** Pages de l'onglet, montrées dessous quand il est ouvert (le back-office). */
  readonly children?: readonly NavTab[];
}

export interface NavSection {
  readonly id: SectionId;
  readonly label: string;
  readonly href: string;
  readonly tabs: readonly NavTab[];
}

export type NavRole = 'owner' | 'admin' | 'editor' | 'contributor' | 'viewer';

export interface NavContext {
  /** Espace en cours ; null pour une personne qui n'en a aucun. */
  readonly workspaceId: string | null;
  /** Rôle dans l'espace en cours : on ne montre que ce que la personne peut utiliser. */
  readonly role: NavRole | null;
  /** Organisations dont la personne est propriétaire (page Clients ou Espaces). */
  readonly owned: readonly { readonly label: string; readonly workspaceId: string; readonly workspaceIds: readonly string[] }[];
  readonly platformAdmin: boolean;
  /** Contact d'un client d'agence : l'abonnement est celui de l'agence. */
  readonly billingHidden?: boolean;
  /** Démarrage pas encore fini dans l'espace en cours : son onglet reste affiché. */
  readonly setupPending?: boolean;
}

/** Un rappel non urgent, rangé dans « À faire » plutôt qu'en bandeau. */
export interface Reminder {
  readonly key: string;
  readonly title: string;
  readonly detail: string;
  readonly href: string | null;
  readonly cta: string | null;
}

export const segmentsOf = (pathname: string): string[] => pathname.split('/').filter((part) => part !== '');

const under =
  (...roots: string[]) =>
  (segments: readonly string[]) =>
    roots.includes(segments[0] ?? '');

/** Le back-office de l'éditeur : ses pages se rangent sous l'onglet du même nom, jamais en seconde rangée. */
const adminPage =
  (page: string | null) =>
  (segments: readonly string[]): boolean =>
    segments[0] === 'admin' && (page === null ? segments.length === 1 || segments[1] === 'organisations' : segments[1] === page);

const ADMIN_PAGES: readonly NavTab[] = [
  { label: 'Organisations', href: '/admin', matches: adminPage(null) },
  { label: 'Croissance', href: '/admin/croissance', matches: adminPage('croissance') },
  { label: 'Supervision', href: '/admin/supervision', matches: adminPage('supervision') },
  { label: 'Paramètres et IA', href: '/admin/parametres', matches: adminPage('parametres') },
  { label: 'Galerie de départ', href: '/admin/galerie', matches: adminPage('galerie') },
  { label: 'Annonces', href: '/admin/annonces', matches: adminPage('annonces') },
  { label: 'Site et démos', href: '/admin/site', matches: adminPage('site') },
  { label: 'Offre et éditeur', href: '/admin/offre', matches: adminPage('offre') },
];

const isIntegrations = (segments: readonly string[]) => segments[0] === 'espace' && segments[2] === 'integrations';

/** Événements et banque de sujets : des sources d'idées, même si leur adresse est sous le planning. */
const isIdeaSource = (segments: readonly string[]) => segments[0] === 'planning' && (segments[2] === 'banque' || segments[2] === 'evenements');

/** La rédaction, action centrale de Créer, a son onglet à côté du planning. */
const isDrafting = (segments: readonly string[]) => segments[0] === 'planning' && segments[2] === 'redactions';

/**
 * Les rubriques ; celles qui dépendent d'un espace disparaissent quand il n'y en a pas.
 * Paramètres : comment Rostra écrit pour l'espace. Mon compte : la personne et l'organisation qui paie.
 */
export function buildSections({ workspaceId, role, owned, platformAdmin, billingHidden = false, setupPending = false }: NavContext): NavSection[] {
  const accueil: NavSection = {
    id: 'accueil',
    label: 'Accueil',
    href: '/',
    tabs: [{ label: 'Accueil', href: '/', matches: (s) => s.length === 0 || s[0] === 'posts' }],
  };
  const id = workspaceId;
  const canManage = role === 'owner' || role === 'admin';
  const canEdit = canManage || role === 'editor';
  const compte: NavSection = {
    id: 'compte',
    label: 'Mon compte',
    href: '/moi',
    tabs: [
      { label: 'Données et sécurité', href: '/moi', matches: under('moi', 'securite') },
      ...(id !== null && canManage && !billingHidden ? [{ label: 'Abonnement', href: `/abonnement/${id}`, matches: under('abonnement') }] : []),
      // L'espace en cours reste le même : la page Clients s'ouvre sur lui, jamais sur le premier client.
      ...(id === null
        ? []
        : owned.map((org) => ({
            label: org.label,
            href: `/espaces/${org.workspaceIds.includes(id) ? id : org.workspaceId}`,
            matches: (s: readonly string[]) => s[0] === 'espaces' && org.workspaceIds.includes(s[1] ?? ''),
          }))),
      // M14 : tout membre peut écrire au support ; les réglages réservés restent dans la page.
      ...(id !== null ? [{ label: 'Support', href: `/espace/${id}/integrations`, matches: isIntegrations }] : []),
      { label: 'Notifications', href: '/notifications', matches: under('notifications'), listed: false },
      ...(platformAdmin ? [{ label: 'Back-office', href: '/admin', matches: under('admin'), children: ADMIN_PAGES }] : []),
    ],
  };
  if (id === null) return [accueil, compte];

  return [
    accueil,
    {
      id: 'creer',
      label: 'Créer',
      href: `/planning/${id}`,
      tabs: [
        // « Demander un post » est l'action principale du planning : sa page reste sous cet onglet.
        // Les posts de la semaine par compte s'ouvrent depuis la vue de la semaine : ils restent sous le planning.
        { label: 'Planning', href: `/planning/${id}`, matches: (s) => s[0] === 'demandes' || s[0] === 'equipe' || (s[0] === 'planning' && !isIdeaSource(s) && !isDrafting(s)) },
        { label: 'Rédaction', href: `/planning/${id}/redactions`, matches: isDrafting },
        { label: 'Idées', href: `/idees/${id}`, matches: (s) => s[0] === 'idees' || isIdeaSource(s) },
        { label: 'Visuels', href: `/visuels/${id}`, matches: under('visuels') },
      ],
    },
    {
      id: 'equipe',
      label: 'Équipe',
      href: `/comptes/${id}`,
      tabs: [
        { label: 'Comptes LinkedIn', href: `/comptes/${id}`, matches: under('comptes') },
        { label: 'Membres', href: `/espace/${id}`, matches: (s) => s[0] === 'espace' && !isIntegrations(s) },
      ],
    },
    {
      id: 'parametres',
      label: 'Paramètres',
      href: `/ligne/${id}`,
      tabs: [
        { label: 'Ligne éditoriale', href: `/ligne/${id}`, matches: under('ligne') },
        // Une fois le démarrage fini, l'Accueil n'y renvoie plus et l'onglet disparaît ; la page reste rangée ici.
        ...(canEdit ? [{ label: 'Démarrage', href: `/demarrage/${id}`, matches: under('demarrage'), ...(setupPending ? {} : { listed: false }) }] : []),
      ],
    },
    compte,
  ];
}

/** La rubrique, l'onglet et, s'il en a, la page de l'onglet pour l'adresse courante. */
export function locate(sections: readonly NavSection[], pathname: string): { section: NavSection | null; tab: NavTab | null; page: NavTab | null } {
  const segments = segmentsOf(pathname);
  for (const section of sections) {
    const tab = section.tabs.find((candidate) => candidate.matches(segments));
    if (tab !== undefined) return { section, tab, page: tab.children?.find((child) => child.matches(segments)) ?? null };
  }
  return { section: null, tab: null, page: null };
}

/** L'espace désigné par l'adresse, s'il fait partie de ceux de la personne. */
export function workspaceInPath(pathname: string, workspaceIds: readonly string[]): string | null {
  const candidate = segmentsOf(pathname)[1];
  return candidate !== undefined && workspaceIds.includes(candidate) ? candidate : null;
}
