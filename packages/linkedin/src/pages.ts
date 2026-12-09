/**
 * Pages d'entreprise administrées par la personne connectée (LNK-02), par la Community
 * Management API :
 * - GET /rest/organizationAcls?q=roleAssignee&state=APPROVED : rôles de la personne sur ses
 *   pages ; on garde ceux qui autorisent la publication ;
 * - GET /rest/organizations/{id} : nom de chaque page.
 * Permissions de la Community Management API : w_organization_social (publier),
 * r_organization_social (lire les posts de la page), rw_organization_admin (rôles et
 * statistiques), et r_member_postAnalytics (statistiques des posts d'un profil, M5). Elles ne
 * sont accordées qu'après validation de l'accès par LinkedIn (8.2).
 */
import { LinkedInError } from './errors.ts';
import { PROFILE_SCOPES } from './oauth.ts';

/**
 * r_member_postAnalytics (M5, décision D1) : statistiques des posts du profil, lues en direct,
 * jamais conservées. Elle relève aussi de la Community Management API et se demande avec elle.
 */
export const MEMBER_ANALYTICS_SCOPE = 'r_member_postAnalytics';
export const PAGE_SCOPES = [...PROFILE_SCOPES, 'w_organization_social', 'r_organization_social', 'rw_organization_admin', MEMBER_ANALYTICS_SCOPE] as const;
export const PAGE_PUBLISH_SCOPE = 'w_organization_social';
/** Rôles LinkedIn autorisés à publier au nom d'une page. */
const PUBLISHING_ROLES = new Set(['ADMINISTRATOR', 'CONTENT_ADMIN', 'DIRECT_SPONSORED_CONTENT_POSTER']);

/**
 * Permissions demandées à chaque connexion, profil comme page. La liste est unique car
 * LinkedIn invalide tous les jetons précédents d'une personne quand les permissions changent.
 */
export function connectionScopes(communityApi: boolean): readonly string[] {
  return communityApi ? PAGE_SCOPES : PROFILE_SCOPES;
}
/** Au plus 50 pages lues par connexion. */
const MAX_PAGES = 50;

export interface AdministeredPage {
  readonly urn: string;
  readonly name: string;
  readonly vanityName: string | null;
}

export interface LinkedInPages {
  administeredPages(accessToken: string): Promise<AdministeredPage[]>;
  /** PUB-08 : page d'entreprise d'après son adresse (linkedin.com/company/<nom>), pour la mentionner. */
  lookupOrganization?(accessToken: string, vanityName: string): Promise<{ readonly urn: string; readonly name: string } | null>;
}

const pagesError = (message: string, status: number | null = null) => new LinkedInError({ kind: 'auth', phase: 'image_upload', outcome: 'not_created', status, message });

export class LinkedInPagesClient implements LinkedInPages {
  readonly #apiVersion: string;
  readonly #fetch: typeof fetch;

  constructor(options: { readonly apiVersion: string; readonly fetch?: typeof fetch }) {
    this.#apiVersion = options.apiVersion;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async #get(url: string, accessToken: string): Promise<Record<string, unknown>> {
    const response = await this.#fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}`, 'LinkedIn-Version': this.#apiVersion, 'X-Restli-Protocol-Version': '2.0.0' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) throw pagesError('LinkedIn refuse la lecture des pages : accès à la Community Management API requis.', response.status);
    if (!response.ok) throw pagesError(`Pages LinkedIn illisibles (HTTP ${response.status})`, response.status);
    return (await response.json()) as Record<string, unknown>;
  }

  async lookupOrganization(accessToken: string, vanityName: string): Promise<{ urn: string; name: string } | null> {
    try {
      const body = await this.#get(`https://api.linkedin.com/rest/organizations?q=vanityName&vanityName=${encodeURIComponent(vanityName)}`, accessToken);
      const org = (Array.isArray(body['elements']) ? (body['elements'] as Record<string, unknown>[]) : [])[0];
      if (org === undefined || typeof org['id'] !== 'number') return null;
      return { urn: `urn:li:organization:${org['id']}`, name: typeof org['localizedName'] === 'string' ? org['localizedName'] : vanityName };
    } catch {
      return null;
    }
  }

  async administeredPages(accessToken: string): Promise<AdministeredPage[]> {
    const acls = await this.#get('https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100', accessToken);
    const urns = [
      ...new Set(
        (Array.isArray(acls['elements']) ? (acls['elements'] as Record<string, unknown>[]) : [])
          .filter((e) => typeof e['role'] === 'string' && PUBLISHING_ROLES.has(e['role']))
          // La documentation montre les deux noms de champ pour cette même requête.
          .map((e) => e['organization'] ?? e['organizationTarget'])
          .filter((u): u is string => typeof u === 'string' && /^urn:li:organization:\d+$/.test(u)),
      ),
    ].slice(0, MAX_PAGES);
    const pages: AdministeredPage[] = [];
    for (const urn of urns) {
      const id = urn.slice('urn:li:organization:'.length);
      // Un rôle de contenu peut publier sans avoir le droit de lire la fiche de la page.
      const org = await this.#get(`https://api.linkedin.com/rest/organizations/${id}`, accessToken).catch((error: unknown) => {
        if (error instanceof LinkedInError && error.status === 403) return {} as Record<string, unknown>;
        throw error;
      });
      pages.push({
        urn,
        name: typeof org['localizedName'] === 'string' ? org['localizedName'] : `Page ${id}`,
        vanityName: typeof org['vanityName'] === 'string' ? org['vanityName'] : null,
      });
    }
    return pages;
  }
}

/** Pages simulées (développement, tests) : deux pages, propres au jeton. */
export class FakeLinkedInPages implements LinkedInPages {
  async lookupOrganization(_accessToken: string, vanityName: string): Promise<{ urn: string; name: string } | null> {
    if (vanityName === 'inconnue') return null;
    const id = [...vanityName].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 1_000_000, 7) + 1000;
    return { urn: `urn:li:organization:${id}`, name: vanityName.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()) };
  }

  async administeredPages(accessToken: string): Promise<AdministeredPage[]> {
    const seed = accessToken.replace(/\W/g, '').slice(-6);
    return [
      { urn: `urn:li:organization:9${seed.length}${seed.charCodeAt(0) % 100}1`, name: 'Page de démonstration', vanityName: 'page-demo' },
      { urn: `urn:li:organization:9${seed.length}${seed.charCodeAt(0) % 100}2`, name: 'Filiale de démonstration', vanityName: null },
    ];
  }
}
