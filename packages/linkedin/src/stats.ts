/**
 * Statistiques LinkedIn (SUI-03), quand l'API les donne :
 * - post d'une page : GET /rest/organizationalEntityShareStatistics?q=organizationalEntity
 *   (impressions, réactions, commentaires, partages) ; permission r_organization_social ;
 * - post d'un profil : GET /rest/memberCreatorPostAnalytics?q=entity (un appel par mesure) ;
 *   permission r_member_postAnalytics. LinkedIn limite à 48 h la conservation de ces données :
 *   décision D1 (docs/passage-en-reel.md), les chiffres d'un profil sont lus à l'ouverture de
 *   l'écran et jamais enregistrés (M5, memberPostFigures et memberTotals). Le worker n'appelle
 *   donc pas ce point d'accès en production ;
 * - abonnés d'une page : GET /rest/networkSizes/{urn}?edgeType=COMPANY_FOLLOWED_BY_MEMBER.
 * Ces permissions relèvent de la Community Management API (section 8.2). Sans elles, ou si
 * LinkedIn ne répond pas, la statistique est « indisponible » : rien n'est inventé.
 */
import { LinkedInError } from './errors.ts';

export interface PostStats {
  readonly impressions: number | null;
  readonly reactions: number | null;
  readonly comments: number | null;
  readonly shares: number | null;
}

/** M5 : chiffres d'un post de profil, lus en direct. */
export interface MemberPostFigures {
  readonly impressions: number | null;
  readonly reactions: number | null;
}

/** M5 : total des posts d'un profil sur une période (finder q=me). */
export interface MemberTotals {
  readonly impressions: number | null;
  readonly membersReached: number | null;
}

export interface LinkedInStats {
  postStats(input: { readonly accessToken: string; readonly postUrn: string; readonly authorUrn: string }): Promise<PostStats | null>;
  followers(input: { readonly accessToken: string; readonly organizationUrn: string }): Promise<number | null>;
  /** M5 : impressions et réactions d'un post de profil ; null si LinkedIn ne les donne pas. */
  memberPostFigures?(input: { readonly accessToken: string; readonly postUrn: string }): Promise<MemberPostFigures | null>;
  /** M5 : impressions et personnes atteintes de tous les posts du profil, sur [from, to[. */
  memberTotals?(input: { readonly accessToken: string; readonly from: Date; readonly to: Date }): Promise<MemberTotals | null>;
}

/** Jour au format Rest.li de LinkedIn : (day:4,month:5,year:2024), en UTC. */
const restliDay = (date: Date) => `(day:${date.getUTCDate()},month:${date.getUTCMonth() + 1},year:${date.getUTCFullYear()})`;

/** Entité d'un post pour memberCreatorPostAnalytics : (share:…) ou (ugc:…). */
const memberEntity = (postUrn: string) => `(${postUrn.startsWith('urn:li:ugcPost:') ? 'ugc' : 'share'}:${encodeURIComponent(postUrn)})`;

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null);

export class LinkedInStatsClient implements LinkedInStats {
  readonly #apiVersion: string;
  readonly #fetch: typeof fetch;
  readonly #onDenied: ((status: number, resource: string) => void) | undefined;

  constructor(options: { readonly apiVersion: string; readonly fetch?: typeof fetch; readonly onDenied?: (status: number, resource: string) => void }) {
    this.#apiVersion = options.apiVersion;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#onDenied = options.onDenied;
  }

  /** Corps JSON, ou null si la statistique n'est pas accessible (permission, ressource). */
  async #get(url: string, accessToken: string): Promise<Record<string, unknown> | null> {
    let response: Response;
    try {
      response = await this.#fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}`, 'LinkedIn-Version': this.#apiVersion, 'X-Restli-Protocol-Version': '2.0.0' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new LinkedInError({ kind: 'network', phase: 'image_upload', outcome: 'not_created', status: null, message: `LinkedIn injoignable : ${error instanceof Error ? error.message : String(error)}` });
    }
    // Un refus d'accès se voit dans les journaux : sinon, un accès manquant ressemble à une absence de données.
    if (response.status === 401 || response.status === 403) this.#onDenied?.(response.status, new URL(url).pathname.split('/')[2] ?? '');
    if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 400) return null;
    if (!response.ok) throw new LinkedInError({ kind: 'server', phase: 'image_upload', outcome: 'not_created', status: response.status, message: `Statistiques illisibles (HTTP ${response.status})` });
    return (await response.json()) as Record<string, unknown>;
  }

  async postStats(input: { accessToken: string; postUrn: string; authorUrn: string }): Promise<PostStats | null> {
    const post = encodeURIComponent(input.postUrn);
    if (input.authorUrn.startsWith('urn:li:organization:')) {
      const key = input.postUrn.startsWith('urn:li:ugcPost:') ? 'ugcPosts' : 'shares';
      const body = await this.#get(
        `https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(input.authorUrn)}&${key}=List(${post})`,
        input.accessToken,
      );
      const total = ((body?.['elements'] as Record<string, unknown>[] | undefined)?.[0]?.['totalShareStatistics'] ?? null) as Record<string, unknown> | null;
      if (total === null) return null;
      return { impressions: num(total['impressionCount']), reactions: num(total['likeCount']), comments: num(total['commentCount']), shares: num(total['shareCount']) };
    }
    const metric = (queryType: string) => this.#memberMetric(input.accessToken, `q=entity&entity=${memberEntity(input.postUrn)}&queryType=${queryType}&aggregation=TOTAL`);
    const [impressions, reactions, comments, shares] = [await metric('IMPRESSION'), await metric('REACTION'), await metric('COMMENT'), await metric('RESHARE')];
    if (impressions === null && reactions === null && comments === null && shares === null) return null;
    return { impressions, reactions, comments, shares };
  }

  /** Une mesure de memberCreatorPostAnalytics, en total : somme des éléments renvoyés. */
  async #memberMetric(accessToken: string, query: string): Promise<number | null> {
    const body = await this.#get(`https://api.linkedin.com/rest/memberCreatorPostAnalytics?${query}`, accessToken);
    const elements = body?.['elements'] as Record<string, unknown>[] | undefined;
    if (elements === undefined) return null;
    const counts = elements.map((element) => num(element['count'])).filter((count): count is number => count !== null);
    return counts.length === 0 ? (elements.length === 0 ? 0 : null) : counts.reduce((sum, count) => sum + count, 0);
  }

  async memberPostFigures(input: { accessToken: string; postUrn: string }): Promise<MemberPostFigures | null> {
    const metric = (queryType: string) => this.#memberMetric(input.accessToken, `q=entity&entity=${memberEntity(input.postUrn)}&queryType=${queryType}&aggregation=TOTAL`);
    const [impressions, reactions] = await Promise.all([metric('IMPRESSION'), metric('REACTION')]);
    return impressions === null && reactions === null ? null : { impressions, reactions };
  }

  async memberTotals(input: { accessToken: string; from: Date; to: Date }): Promise<MemberTotals | null> {
    const range = `dateRange=(start:${restliDay(input.from)},end:${restliDay(input.to)})`;
    const metric = (queryType: string) => this.#memberMetric(input.accessToken, `q=me&queryType=${queryType}&aggregation=TOTAL&${range}`);
    const [impressions, membersReached] = await Promise.all([metric('IMPRESSION'), metric('MEMBERS_REACHED')]);
    return impressions === null && membersReached === null ? null : { impressions, membersReached };
  }

  async followers(input: { accessToken: string; organizationUrn: string }): Promise<number | null> {
    const body = await this.#get(`https://api.linkedin.com/rest/networkSizes/${encodeURIComponent(input.organizationUrn)}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`, input.accessToken);
    return body === null ? null : num(body['firstDegreeSize']);
  }
}

/** Statistiques simulées (développement, démonstration) : stables pour un même post. */
export class FakeLinkedInStats implements LinkedInStats {
  async postStats(input: { postUrn: string }): Promise<PostStats> {
    const seed = [...input.postUrn].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 100_000, 7);
    return { impressions: 300 + (seed % 2700), reactions: 5 + (seed % 60), comments: seed % 12, shares: seed % 5 };
  }

  async followers(input: { organizationUrn: string }): Promise<number> {
    return 500 + ([...input.organizationUrn].reduce((s, c) => s + c.charCodeAt(0), 0) % 1500);
  }

  async memberPostFigures(input: { postUrn: string }): Promise<MemberPostFigures> {
    const stats = await this.postStats(input);
    return { impressions: stats.impressions, reactions: stats.reactions };
  }

  async memberTotals(input: { accessToken: string; from: Date; to: Date }): Promise<MemberTotals> {
    const days = Math.max(1, Math.round((input.to.getTime() - input.from.getTime()) / 86_400_000));
    const seed = [...input.accessToken].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 10_000, 3);
    const impressions = days * (120 + (seed % 180));
    return { impressions, membersReached: Math.round(impressions * 0.62) };
  }
}
