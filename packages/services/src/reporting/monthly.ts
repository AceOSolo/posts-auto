/**
 * Bilan mensuel d'un espace : statistiques LinkedIn (SUI-03), enseignements du mois (SUI-04)
 * et rapport PDF (SUI-05). Le bilan trimestriel (M7), à montrer à la direction, reprend le même
 * contenu sur trois mois, avec ce que la régularité a apporté.
 *
 * Les enseignements sont calculés, pas rédigés par l'IA : ils comparent des groupes de posts
 * réels (avec ou sans visuel, courts ou longs, selon l'origine) et comptent les motifs de
 * refus. Un constat n'est fait qu'avec assez de posts de part et d'autre ; il n'invente donc
 * rien. Les trois premiers sont réinjectés dans la rédaction du mois suivant.
 */
import { REFUSAL_REASONS } from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { PDFDocument, type PDFFont, type PDFPage, StandardFonts, rgb } from 'pdf-lib';
import { canManageContent, statsVisibleAccounts, workspaceRole } from '../access.ts';
import { learningConsented } from '../accounts/learning-consent.ts';
import { loadPlatformSettings } from '../admin/platform.ts';
import { hasPlanFeature, requirePlanFeature, workspaceFeatures } from '../billing/entitlements.ts';
import { agencyBrandFor } from '../billing/white-label.ts';
import { ForbiddenError, NotFoundError } from '../errors.ts';
import { publishingStreak } from './value.ts';

export interface Insight {
  readonly title: string;
  readonly detail: string;
  /** Consigne donnée à la rédaction. */
  readonly guidance: string;
}

export interface MonthlyPostRow {
  readonly accountName: string;
  readonly publishedAt: Date;
  readonly excerpt: string;
  readonly length: number;
  readonly withImage: boolean;
  readonly origin: string;
  readonly impressions: number | null;
  readonly reactions: number | null;
  readonly comments: number | null;
  readonly shares: number | null;
  /** LNK-09 : false si le titulaire du profil n'a pas accepté que ses statistiques servent à la rédaction. */
  readonly learningAllowed?: boolean;
  /** Post d'une page d'entreprise (les seules dont les chiffres entrent dans la valeur médiatique). */
  readonly fromPage?: boolean;
}

export interface MonthlyReportData {
  readonly workspaceName: string;
  readonly orgName: string;
  readonly monthStart: Date;
  readonly monthEnd: Date;
  readonly published: number;
  readonly byAccount: readonly { readonly name: string; readonly published: number }[];
  readonly posts: readonly MonthlyPostRow[];
  readonly totals: {
    readonly impressions: number;
    readonly reactions: number;
    readonly comments: number;
    readonly shares: number;
    readonly withStats: number;
    /** Posts de profils dont LinkedIn ne fournit pas les statistiques (permission non demandée). */
    readonly profilesUnavailable?: number;
  };
  readonly followers: readonly { readonly name: string; readonly start: number; readonly end: number }[];
  readonly refusals: readonly { readonly reason: string; readonly count: number }[];
  readonly validated: number;
  readonly refused: number;
  readonly insights: readonly Insight[];
  /** M12 / ROL-03 : le rapport d'un client d'agence porte le nom, la couleur et le logo de l'agence. */
  readonly brand?: ReportBrand | null;
  /** M7 : bilan trimestriel, avec ce que la régularité a apporté. Absent : rapport du mois. */
  readonly quarter?: QuarterValue;
}

export interface QuarterValue {
  /** Semaines d'affilée avec un post publié, à la fin du trimestre (ou aujourd'hui s'il est en cours). */
  readonly streakWeeks: number;
  /** Estimation : posts publiés du trimestre × minutes par post (back-office). */
  readonly hoursSaved: number;
  readonly minutesPerPost: number;
  /**
   * Valeur médiatique des pages, si le client la demande : impressions des pages ÷ 1 000 × coût
   * publicitaire de référence. Un coût évité, jamais un revenu ; les profils n'y entrent pas (D1).
   */
  readonly mediaValue: { readonly pageImpressions: number; readonly cpmEuros: number; readonly euros: number } | null;
}

export interface ReportBrand {
  readonly name: string;
  readonly color: string | null;
  readonly logo: { readonly bytes: Uint8Array; readonly type: string } | null;
}

/** Origine des sujets, avec sa préposition (« tirés du planning », « des événements »…). */
const ORIGINS: Record<string, string> = {
  planning: 'du planning',
  event: 'des événements',
  team_idea: 'des idées de l’équipe',
  ai_idea: 'des idées de l’IA',
  ai_reserve: 'de la réserve de sujets',
  request: 'des demandes de post',
  external_source: 'de la veille',
};

/** Premier jour du mois (heure de Paris) contenant `at`, et premier jour du mois suivant. */
export function parisMonth(at: Date): { start: Date; end: Date } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).formatToParts(at);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const month = Number(parts.find((p) => p.type === 'month')?.value);
  const startOf = (y: number, m: number) => {
    // Minuit à Paris : UTC+1 ou UTC+2 selon la saison.
    const guess = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
    const offset = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', timeZoneName: 'shortOffset' }).formatToParts(guess).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+1';
    const hours = Number(offset.replace('GMT', '') || '0');
    return new Date(guess.getTime() - hours * 3_600_000);
  };
  return { start: startOf(year, month), end: month === 12 ? startOf(year + 1, 1) : startOf(year, month + 1) };
}

/** Premier jour du trimestre (heure de Paris) contenant `at`, et premier jour du suivant. */
export function parisQuarter(at: Date): { start: Date; end: Date } {
  const { start } = parisMonth(at);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).formatToParts(start);
  const year = Number(parts.find((p) => p.type === 'year')?.value);
  const first = Number(parts.find((p) => p.type === 'month')?.value) - ((Number(parts.find((p) => p.type === 'month')?.value) - 1) % 3);
  return { start: parisMonth(new Date(Date.UTC(year, first - 1, 15))).start, end: parisMonth(new Date(Date.UTC(year, first + 2, 15))).start };
}

const engagement = (p: MonthlyPostRow) => (p.reactions ?? 0) + 2 * (p.comments ?? 0) + 3 * (p.shares ?? 0);
const average = (rows: readonly MonthlyPostRow[]) => rows.reduce((sum, r) => sum + engagement(r), 0) / Math.max(1, rows.length);
const MIN_GROUP = 2;

/** SUI-04 : au plus 3 constats, chacun fondé sur des posts réels. */
export function computeInsights(data: Pick<MonthlyReportData, 'posts' | 'refusals'>): Insight[] {
  const insights: (Insight & { weight: number })[] = [];
  const measured = data.posts.filter((p) => p.reactions !== null || p.comments !== null);

  const compare = (label: string, a: MonthlyPostRow[], b: MonthlyPostRow[], aLabel: string, bLabel: string, guidanceA: string, guidanceB: string) => {
    if (a.length < MIN_GROUP || b.length < MIN_GROUP) return;
    const [ea, eb] = [average(a), average(b)];
    if (Math.max(ea, eb) === 0) return;
    const ratio = Math.max(ea, eb) / Math.max(0.5, Math.min(ea, eb));
    if (ratio < 1.3) return;
    const aWins = ea > eb;
    insights.push({
      title: `${label} : ${aWins ? aLabel : bLabel} marchent mieux`,
      detail: `Engagement moyen ${Math.round(aWins ? ea : eb)} contre ${Math.round(aWins ? eb : ea)} (${a.length} et ${b.length} posts mesurés).`,
      guidance: aWins ? guidanceA : guidanceB,
      weight: ratio,
    });
  };

  compare(
    'Visuels',
    measured.filter((p) => p.withImage),
    measured.filter((p) => !p.withImage),
    'les posts avec visuel',
    'les posts sans visuel',
    'Les posts avec un visuel ont mieux marché le mois dernier : proposer des sujets qui s’illustrent bien.',
    'Les posts sans visuel ont mieux marché le mois dernier : soigner l’accroche et le texte avant tout.',
  );
  const median = [...measured].map((p) => p.length).sort((x, y) => x - y)[Math.floor(measured.length / 2)] ?? 0;
  compare(
    'Longueur',
    measured.filter((p) => p.length <= Math.min(median, 900)),
    measured.filter((p) => p.length > Math.min(median, 900)),
    'les posts courts',
    'les posts plus longs',
    'Les posts courts ont mieux marché le mois dernier : aller à l’essentiel.',
    'Les posts plus développés ont mieux marché le mois dernier : ne pas hésiter à détailler un exemple concret.',
  );
  const byOrigin = new Map<string, MonthlyPostRow[]>();
  for (const p of measured) byOrigin.set(p.origin, [...(byOrigin.get(p.origin) ?? []), p]);
  const origins = [...byOrigin.entries()].filter(([, rows]) => rows.length >= MIN_GROUP).sort((x, y) => average(y[1]) - average(x[1]));
  if (origins.length >= 2) {
    const [best, worst] = [origins[0], origins[origins.length - 1]] as [[string, MonthlyPostRow[]], [string, MonthlyPostRow[]]];
    if (average(best[1]) >= 1.3 * Math.max(0.5, average(worst[1]))) {
      insights.push({
        title: `Sujets : ceux tirés ${ORIGINS[best[0]] ?? best[0]} marchent le mieux`,
        detail: `Engagement moyen ${Math.round(average(best[1]))} contre ${Math.round(average(worst[1]))} pour ceux tirés ${ORIGINS[worst[0]] ?? worst[0]}.`,
        guidance: `Les sujets tirés ${ORIGINS[best[0]] ?? best[0]} ont le mieux marché le mois dernier : leur donner la priorité quand le choix est possible.`,
        weight: average(best[1]) / Math.max(0.5, average(worst[1])),
      });
    }
  }
  const topRefusal = data.refusals[0];
  if (topRefusal !== undefined && topRefusal.count >= 2) {
    insights.push({
      title: `Refus : « ${topRefusal.reason} » revient ${topRefusal.count} fois`,
      detail: 'C’est le motif de refus le plus fréquent du mois.',
      guidance: `Motif de refus le plus fréquent le mois dernier : « ${topRefusal.reason} ». En tenir compte dans le choix des sujets et le ton.`,
      weight: 10 + topRefusal.count,
    });
  }
  return insights
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map(({ weight: _weight, ...rest }) => rest);
}

/**
 * Données du bilan, lues sous l'identité système (l'appelant a vérifié les droits).
 *
 * `visibleAccounts` : comptes dont le lecteur du bilan peut voir les statistiques (matrice 3.3).
 * Les posts des autres comptes restent comptés, sans leurs chiffres ni leurs abonnés. Sans ce
 * paramètre (enseignements calculés pour la rédaction), tous les comptes sont pris en compte.
 */
export async function monthlyReportData(trx: Tx, workspaceId: string, monthStart: Date, monthEnd: Date, visibleAccounts?: ReadonlySet<string>): Promise<MonthlyReportData> {
  const statsVisible = (accountId: string) => visibleAccounts === undefined || visibleAccounts.has(accountId);
  const ws = await trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select(['w.name', 'o.name as org']).where('w.id', '=', workspaceId).executeTakeFirst();
  if (ws === undefined) throw new NotFoundError('Espace');
  const rows = await trx
    .selectFrom('posts as p')
    .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
    .leftJoin('post_versions as v', 'v.id', 'p.current_version_id')
    .select([
      'p.id',
      'p.published_at',
      'p.origin',
      'p.account_id',
      'a.display_name',
      'a.kind as account_kind',
      'v.body',
      sql<boolean>`exists (select 1 from post_media m where m.post_id = p.id)`.as('with_image'),
      sql<Record<string, number | null> | null>`(select to_jsonb(s) from post_stats s where s.post_id = p.id and s.available order by s.day_offset desc limit 1)`.as('stats'),
      sql<boolean>`a.kind = 'profile' and exists (select 1 from post_stats s where s.post_id = p.id and not s.available) and not exists (select 1 from post_stats s where s.post_id = p.id and s.available)`.as('profile_stats_unavailable'),
      learningConsented('a').as('learning_allowed'),
    ])
    .where('p.workspace_id', '=', workspaceId)
    .where('p.status', '=', 'publie')
    .where('p.published_at', '>=', monthStart)
    .where('p.published_at', '<', monthEnd)
    .orderBy('p.published_at')
    .execute();
  const posts: MonthlyPostRow[] = rows.map((r) => {
    const stats = statsVisible(r.account_id) ? r.stats : null;
    return {
      accountName: r.display_name ?? 'Compte',
      publishedAt: r.published_at as Date,
      excerpt: (r.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
      length: (r.body ?? '').length,
      withImage: r.with_image,
      origin: r.origin,
      impressions: stats?.['impressions'] ?? null,
      reactions: stats?.['reactions'] ?? null,
      comments: stats?.['comments'] ?? null,
      shares: stats?.['shares'] ?? null,
      learningAllowed: r.learning_allowed,
      fromPage: r.account_kind === 'page',
    };
  });
  const byAccount = new Map<string, number>();
  for (const p of posts) byAccount.set(p.accountName, (byAccount.get(p.accountName) ?? 0) + 1);
  const withStats = posts.filter((p) => p.reactions !== null || p.impressions !== null);
  const sum = (key: 'impressions' | 'reactions' | 'comments' | 'shares') => withStats.reduce((total, p) => total + (p[key] ?? 0), 0);

  const followers = await trx
    .selectFrom('account_followers as f')
    .innerJoin('social_accounts as a', 'a.id', 'f.account_id')
    .select([
      'a.id',
      'a.display_name',
      sql<number>`(array_agg(f.followers order by f.captured_on asc))[1]`.as('start'),
      sql<number>`(array_agg(f.followers order by f.captured_on desc))[1]`.as('end'),
    ])
    .where('f.workspace_id', '=', workspaceId)
    .where('f.captured_on', '>=', sql<string>`(${monthStart}::timestamptz at time zone 'Europe/Paris')::date`)
    .where('f.captured_on', '<', sql<string>`(${monthEnd}::timestamptz at time zone 'Europe/Paris')::date`)
    .groupBy(['a.id', 'a.display_name'])
    .execute();

  const decisions = await trx
    .selectFrom('post_status_history as h')
    .innerJoin('posts as dp', 'dp.id', 'h.post_id')
    .innerJoin('social_accounts as da', 'da.id', 'dp.account_id')
    .select(['h.to_status', 'h.reason', learningConsented('da').as('learning_allowed')])
    .where('h.workspace_id', '=', workspaceId)
    .where('h.to_status', 'in', ['valide', 'refuse'])
    .where('h.actor_kind', '=', 'user')
    .where('h.at', '>=', monthStart)
    .where('h.at', '<', monthEnd)
    .execute();
  const countRefusals = (rows: typeof decisions) => {
    const counts = new Map<string, number>();
    for (const d of rows.filter((x) => x.to_status === 'refuse')) {
      const key = (d.reason ?? 'autre').split(' : ')[0] as keyof typeof REFUSAL_REASONS;
      const label = REFUSAL_REASONS[key] ?? 'Autre';
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
  };
  const refusals = countRefusals(decisions);
  // LNK-09 : les enseignements sont réinjectés dans la rédaction, ils n'utilisent que les comptes qui l'acceptent.
  const base = { posts: posts.filter((p) => p.learningAllowed !== false), refusals: countRefusals(decisions.filter((d) => d.learning_allowed)) };
  const agency = await agencyBrandFor(trx, workspaceId, null);
  const logo =
    agency?.logoVersion != null
      ? await trx.selectFrom('organizations').select(['white_label_logo', 'white_label_logo_type']).where('id', '=', agency.orgId).executeTakeFirst()
      : undefined;
  const brand: ReportBrand | null =
    agency === null
      ? null
      : { name: agency.name, color: agency.color, logo: logo?.white_label_logo != null && logo.white_label_logo_type != null ? { bytes: new Uint8Array(logo.white_label_logo), type: logo.white_label_logo_type } : null };
  return {
    brand,
    workspaceName: ws.name,
    orgName: ws.org,
    monthStart,
    monthEnd,
    published: posts.length,
    byAccount: [...byAccount.entries()].map(([name, published]) => ({ name, published })).sort((a, b) => b.published - a.published),
    posts,
    totals: {
      impressions: sum('impressions'),
      reactions: sum('reactions'),
      comments: sum('comments'),
      shares: sum('shares'),
      withStats: withStats.length,
      profilesUnavailable: rows.filter((r) => r.profile_stats_unavailable).length,
    },
    followers: followers.filter((f) => statsVisible(f.id)).map((f) => ({ name: f.display_name ?? 'Page', start: f.start, end: f.end })),
    refusals,
    validated: decisions.filter((d) => d.to_status === 'valide').length,
    refused: decisions.filter((d) => d.to_status === 'refuse').length,
    insights: computeInsights(base),
  };
}

// ---------------------------------------------------------------------------
// Rapport PDF (SUI-05)
// ---------------------------------------------------------------------------

/** Les polices standard du PDF couvrent le jeu WinAnsi : le reste est remplacé. */
function winAnsi(text: string): string {
  const extra = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
  return text
    .replace(/[   ]/g, ' ')
    .replace(/[‘’]/g, '’')
    .split('')
    .map((c) => {
      const code = c.charCodeAt(0);
      return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || extra.includes(c) ? c : code === 10 ? c : '';
    })
    .join('');
}

class Writer {
  page: PDFPage;
  y: number;
  constructor(
    readonly doc: PDFDocument,
    readonly regular: PDFFont,
    readonly bold: PDFFont,
  ) {
    this.page = doc.addPage([595.28, 841.89]);
    this.y = 790;
  }
  ensure(height: number) {
    if (this.y - height < 50) {
      this.page = this.doc.addPage([595.28, 841.89]);
      this.y = 790;
    }
  }
  text(value: string, options: { size?: number; bold?: boolean; color?: [number, number, number]; indent?: number } = {}) {
    const size = options.size ?? 10.5;
    const font = options.bold ? this.bold : this.regular;
    const width = 495 - (options.indent ?? 0);
    const words = winAnsi(value).split(/\s+/);
    let line = '';
    const lines: string[] = [];
    for (const word of words) {
      const candidate = line === '' ? word : `${line} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) > width && line !== '') {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    if (line !== '') lines.push(line);
    for (const l of lines) {
      this.ensure(size * 1.45);
      this.page.drawText(l, { x: 50 + (options.indent ?? 0), y: this.y, size, font, color: rgb(...(options.color ?? [0.09, 0.13, 0.17])) });
      this.y -= size * 1.45;
    }
  }
  gap(h = 8) {
    this.y -= h;
  }
}

const nf = (n: number) => new Intl.NumberFormat('fr-FR').format(n).replace(/ /g, ' ');

/** « 4e trimestre 2026 ». */
export function quarterLabel(start: Date): string {
  const [year, month] = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).format(start).split('-').map(Number) as [number, number];
  const quarter = Math.floor((month - 1) / 3) + 1;
  return `${quarter === 1 ? '1er' : `${quarter}e`} trimestre ${year}`;
}

export async function renderMonthlyReportPdf(data: MonthlyReportData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const quarter = data.quarter ?? null;
  const month = quarter === null ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', month: 'long', year: 'numeric' }).format(data.monthStart) : quarterLabel(data.monthStart);
  const period = quarter === null ? 'du mois' : 'du trimestre';
  doc.setTitle(`${quarter === null ? 'Rapport' : 'Bilan'} LinkedIn ${month} - ${data.workspaceName}`);
  const brand = data.brand ?? null;
  // Le nom du produit s'efface derrière celui de l'agence pour ses clients.
  const product = brand === null ? 'Rostra' : 'l’application';
  doc.setProducer(brand?.name ?? 'Rostra');
  doc.setCreationDate(new Date(data.monthEnd.getTime() - 1));
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold));
  const primary: [number, number, number] = brand?.color ? [1, 3, 5].map((i) => Number.parseInt((brand.color as string).slice(i, i + 2), 16) / 255) as [number, number, number] : [0.06, 0.24, 0.37];
  if (brand?.logo) {
    const image = brand.logo.type === 'image/png' ? await doc.embedPng(brand.logo.bytes) : await doc.embedJpg(brand.logo.bytes);
    const scale = Math.min(140 / image.width, 44 / image.height, 1);
    w.page.drawImage(image, { x: 545 - image.width * scale, y: 800 - image.height * scale, width: image.width * scale, height: image.height * scale });
    // Le titre commence sous le logo : un nom d'espace long ne passe jamais dessous.
    w.y = 800 - image.height * scale - 26;
  }

  w.text(`${quarter === null ? 'Rapport' : 'Bilan'} LinkedIn · ${month}`, { size: 20, bold: true, color: primary });
  w.text(`${data.workspaceName} (${data.orgName})`, { size: 12 });
  w.gap(14);

  w.text('En bref', { size: 14, bold: true, color: primary });
  w.text(`${data.published} post${data.published > 1 ? 's' : ''} publié${data.published > 1 ? 's' : ''} · ${data.validated} validé${data.validated > 1 ? 's' : ''} · ${data.refused} refusé${data.refused > 1 ? 's' : ''}`);
  if (data.totals.withStats > 0) {
    w.text(
      `Sur ${data.totals.withStats} post${data.totals.withStats > 1 ? 's' : ''} mesuré${data.totals.withStats > 1 ? 's' : ''} : ${nf(data.totals.impressions)} impressions, ${nf(data.totals.reactions)} réactions, ${nf(data.totals.comments)} commentaire${data.totals.comments > 1 ? 's' : ''}, ${nf(data.totals.shares)} partage${data.totals.shares > 1 ? 's' : ''}.`,
    );
    if ((data.totals.profilesUnavailable ?? 0) > 0) w.text(`Ces chiffres portent sur les pages. LinkedIn n’autorise pas à conserver ceux des profils : ils se consultent en direct dans ${product}.`);
  } else if ((data.totals.profilesUnavailable ?? 0) > 0) {
    w.text(`LinkedIn n’autorise pas à conserver les statistiques des profils : elles se consultent en direct dans ${product}.`);
  } else {
    w.text(`Statistiques LinkedIn non disponibles pour ce ${quarter === null ? 'mois' : 'trimestre'} (permission de lecture des statistiques non accordée, ou posts trop récents).`);
  }
  // La flèche n'existe pas dans les polices standard du PDF : « de … à … ».
  for (const f of data.followers) w.text(`Abonnés de ${f.name} : de ${nf(f.start)} à ${nf(f.end)} (${f.end - f.start >= 0 ? '+' : ''}${nf(f.end - f.start)})`);
  w.gap(10);

  // M7 : ce que la régularité a apporté, en données produites par le service.
  if (quarter !== null) {
    w.text('Ce que la régularité vous a apporté', { size: 14, bold: true, color: primary });
    if (quarter.streakWeeks >= 2) w.text(`${quarter.streakWeeks} semaines d’affilée avec au moins un post publié.`, { indent: 10 });
    if (data.published === 0) w.text('Aucun post publié ce trimestre.', { indent: 10 });
    else
      w.text(
        `${data.published} post${data.published > 1 ? 's' : ''} publié${data.published > 1 ? 's' : ''} sans les rédiger : environ ${nf(quarter.hoursSaved)} heure${quarter.hoursSaved > 1 ? 's' : ''} de rédaction évitée${quarter.hoursSaved > 1 ? 's' : ''} (estimation : ${quarter.minutesPerPost} minutes par post).`,
        { indent: 10 },
      );
    if (quarter.mediaValue !== null) {
      w.text(
        quarter.mediaValue.pageImpressions > 0
          ? `Valeur médiatique des pages : ${nf(quarter.mediaValue.euros)} € de publicité évitée, pour ${nf(quarter.mediaValue.pageImpressions)} impressions (${nf(quarter.mediaValue.cpmEuros)} € les 1 000 impressions, coût publicitaire de référence). C’est une estimation d’un coût évité, pas un revenu.`
          : 'Valeur médiatique des pages : pas encore d’impressions de pages mesurées ce trimestre.',
        { indent: 10 },
      );
    }
    w.gap(10);
  }

  if (data.byAccount.length > 0) {
    w.text('Par compte', { size: 14, bold: true, color: primary });
    for (const a of data.byAccount) w.text(`${a.name} : ${a.published} post${a.published > 1 ? 's' : ''}`, { indent: 10 });
    w.gap(10);
  }

  const top = [...data.posts].filter((p) => p.reactions !== null).sort((a, b) => engagement(b) - engagement(a)).slice(0, 3);
  if (top.length > 0) {
    w.text('Posts les plus engageants', { size: 14, bold: true, color: primary });
    for (const p of top) {
      w.text(`${p.accountName} · ${new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long' }).format(p.publishedAt)}`, { bold: true, indent: 10 });
      w.text(`« ${p.excerpt}${p.length > 140 ? '…' : ''} »`, { indent: 10 });
      w.text(`${p.impressions === null ? '' : `${nf(p.impressions)} impressions · `}${p.reactions ?? 0} réaction${(p.reactions ?? 0) > 1 ? 's' : ''} · ${p.comments ?? 0} commentaire${(p.comments ?? 0) > 1 ? 's' : ''} · ${p.shares ?? 0} partage${(p.shares ?? 0) > 1 ? 's' : ''}`, { indent: 10, size: 9.5 });
      w.gap(4);
    }
    w.gap(6);
  }

  w.text(`Enseignements ${period}`, { size: 14, bold: true, color: primary });
  if (data.insights.length === 0) w.text('Pas encore assez de posts mesurés ou de décisions pour tirer un enseignement fiable.');
  for (const i of data.insights) {
    w.text(i.title, { bold: true, indent: 10 });
    w.text(i.detail.replace('du mois', period), { indent: 10 });
    w.gap(4);
  }
  if (data.refusals.length > 0) {
    w.gap(6);
    w.text('Motifs de refus', { size: 14, bold: true, color: primary });
    for (const r of data.refusals) w.text(`${r.reason} : ${r.count}`, { indent: 10 });
  }
  w.gap(16);
  w.text('Statistiques fournies par LinkedIn quand elles sont disponibles (relevées à J+1, J+7 et J+30). Rapport produit automatiquement.', { size: 8.5, color: [0.35, 0.4, 0.45] });
  return doc.save();
}

// ---------------------------------------------------------------------------
// Accès depuis l'application
// ---------------------------------------------------------------------------

async function memberRole(db: Database, userId: string, workspaceId: string) {
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');
  return role;
}

/** SUI-05 : rapport PDF d'un mois (`month` : un instant du mois voulu), pour les membres de l'espace. */
export async function monthlyReportPdf(db: Database, userId: string, workspaceId: string, month: Date, now: Date = new Date()): Promise<{ pdf: Uint8Array; fileName: string }> {
  const role = await memberRole(db, userId, workspaceId);
  await asSystem(db, (trx) => requirePlanFeature(trx, userId, workspaceId, 'rapports', now));
  const { start, end } = parisMonth(month);
  const data = await asSystem(db, async (trx) => monthlyReportData(trx, workspaceId, start, end, await statsVisibleAccounts(trx, userId, workspaceId, role)));
  const label = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).format(start);
  return { pdf: await renderMonthlyReportPdf(data), fileName: `rapport-${data.workspaceName}-${label}.pdf` };
}

/**
 * M7 : bilan trimestriel PDF, à montrer à la direction (`at` : un instant du trimestre voulu).
 * `mediaValue` : le client demande la valeur médiatique de ses pages.
 */
export async function quarterlyReportPdf(db: Database, userId: string, workspaceId: string, at: Date, options: { mediaValue: boolean }, now: Date = new Date()): Promise<{ pdf: Uint8Array; fileName: string }> {
  const data = await quarterlyReportData(db, userId, workspaceId, at, options, now);
  const label = quarterLabel(data.monthStart).replace(/^(\d)\D+ trimestre (\d{4})$/, '$2-T$1');
  return { pdf: await renderMonthlyReportPdf(data), fileName: `bilan-${data.workspaceName}-${label}.pdf` };
}

/** Données du bilan trimestriel, avec les droits du lecteur. */
export async function quarterlyReportData(db: Database, userId: string, workspaceId: string, at: Date, options: { mediaValue: boolean }, now: Date = new Date()): Promise<MonthlyReportData> {
  const role = await memberRole(db, userId, workspaceId);
  await asSystem(db, (trx) => requirePlanFeature(trx, userId, workspaceId, 'rapports', now));
  const { start, end } = parisQuarter(at);
  return asSystem(db, async (trx): Promise<MonthlyReportData> => {
    const base = await monthlyReportData(trx, workspaceId, start, end, await statsVisibleAccounts(trx, userId, workspaceId, role));
    const settings = await loadPlatformSettings(trx);
    const published = await trx.selectFrom('posts').select('published_at').where('workspace_id', '=', workspaceId).where('status', '=', 'publie').where('published_at', '<', end).execute();
    // Les chiffres d'un compte que le lecteur ne peut pas voir sont déjà absents (matrice 3.3).
    const pageImpressions = base.posts.filter((p) => p.fromPage === true).reduce((total, p) => total + (p.impressions ?? 0), 0);
    return {
      ...base,
      quarter: {
        streakWeeks: publishingStreak(
          published.map((p) => p.published_at as Date),
          new Date(Math.min(now.getTime(), end.getTime() - 1)),
        ),
        hoursSaved: Math.round((base.published * settings.minutes_per_post) / 60),
        minutesPerPost: settings.minutes_per_post,
        mediaValue: options.mediaValue ? { pageImpressions, cpmEuros: settings.media_cpm_euros, euros: Math.round((pageImpressions / 1000) * settings.media_cpm_euros) } : null,
      },
    };
  });
}

/** SUI-03, SUI-04 : statistiques et enseignements pour le tableau de bord. */
export async function monthlyOverview(db: Database, userId: string, workspaceId: string, now: Date) {
  const role = await memberRole(db, userId, workspaceId);
  const { start, end } = parisMonth(now);
  return asSystem(db, async (trx) => {
    const visible = await statsVisibleAccounts(trx, userId, workspaceId, role);
    const data = await monthlyReportData(trx, workspaceId, start, end, visible);
    const stored = await trx.selectFrom('monthly_insights').select(['month', 'insights']).where('workspace_id', '=', workspaceId).orderBy('month', 'desc').limit(1).executeTakeFirst();
    const ws = await trx.selectFrom('workspaces').select('monthly_report_email').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    const features = await workspaceFeatures(trx, workspaceId, now);
    const statsIncluded = features.has('statistiques');
    return {
      // Sans la fonction dans la formule, aucun chiffre ne sort du service.
      totals: statsIncluded ? data.totals : (Object.fromEntries(Object.keys(data.totals).map((key) => [key, 0])) as typeof data.totals),
      published: statsIncluded ? data.published : [],
      followers: statsIncluded ? data.followers : [],
      lastInsights: !statsIncluded || stored === undefined || visible.size === 0 ? null : { month: new Date(stored.month), insights: stored.insights as unknown as Insight[] },
      reportByEmail: ws.monthly_report_email && features.has('rapports'),
      canManage: canManageContent(role),
      statsIncluded,
      reportsIncluded: features.has('rapports'),
    };
  });
}

/** SUI-05 : envoi automatique du rapport, chaque mois, aux administrateurs (facultatif). */
export async function setMonthlyReportEmail(db: Database, userId: string, workspaceId: string, enabled: boolean, now: Date = new Date()): Promise<void> {
  const role = await memberRole(db, userId, workspaceId);
  if (!canManageContent(role)) throw new ForbiddenError('monthlyReport');
  await asSystem(db, async (trx) => {
    if (enabled) await requirePlanFeature(trx, userId, workspaceId, 'rapports', now);
    await trx.updateTable('workspaces').set({ monthly_report_email: enabled }).where('id', '=', workspaceId).execute();
  });
}

/**
 * Tâche du début de mois : enregistre les enseignements du mois écoulé de chaque espace
 * (SUI-04) et renvoie les rapports à envoyer (SUI-05). Une seule fois par espace et par mois.
 */
export async function closeMonth(db: Database, now: Date): Promise<{ readonly insights: number; readonly reports: readonly { readonly workspaceId: string; readonly month: Date; readonly recipientIds: readonly string[] }[] }> {
  const current = parisMonth(now);
  const previous = parisMonth(new Date(current.start.getTime() - 86_400_000));
  const monthKey = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(previous.start);
  return asSystem(db, async (trx) => {
    const workspaces = await trx.selectFrom('workspaces').select(['id', 'org_id', 'monthly_report_email']).where('status', '=', 'active').where('created_at', '<', previous.end).execute();
    let insights = 0;
    const reports: { workspaceId: string; month: Date; recipientIds: string[] }[] = [];
    for (const w of workspaces) {
      const exists = await trx.selectFrom('monthly_insights').select('month').where('workspace_id', '=', w.id).where('month', '=', monthKey).executeTakeFirst();
      if (exists === undefined) {
        const data = await monthlyReportData(trx, w.id, previous.start, previous.end);
        await trx.insertInto('monthly_insights').values({ workspace_id: w.id, month: monthKey, insights: JSON.stringify(data.insights), created_at: now }).onConflict((oc) => oc.columns(['workspace_id', 'month']).doNothing()).execute();
        insights += 1;
      }
      if (w.monthly_report_email && (await hasPlanFeature(trx, w.id, 'rapports', now))) {
        const sent = await trx
          .insertInto('monthly_reports_sent')
          .values({ workspace_id: w.id, month: monthKey, sent_at: now })
          .onConflict((oc) => oc.columns(['workspace_id', 'month']).doNothing())
          .returning('workspace_id')
          .executeTakeFirst();
        if (sent !== undefined) {
          const admins = await trx.selectFrom('workspace_members').select('user_id').where('workspace_id', '=', w.id).where('role', 'in', ['admin', 'editor']).execute();
          const owners = await trx.selectFrom('org_members').select('user_id').where('org_id', '=', w.org_id).where('role', '=', 'owner').execute();
          reports.push({ workspaceId: w.id, month: previous.start, recipientIds: [...new Set([...admins, ...owners].map((r) => r.user_id))] });
        }
      }
    }
    return { insights, reports };
  });
}

/** SUI-04 : consignes tirées des derniers enseignements, ajoutées au contexte de la rédaction. */
export async function latestInsightsGuidance(trx: Tx, workspaceId: string): Promise<string> {
  const row = await trx.selectFrom('monthly_insights').select('insights').where('workspace_id', '=', workspaceId).orderBy('month', 'desc').limit(1).executeTakeFirst();
  const list = (row?.insights ?? []) as unknown as Insight[];
  return list.map((i) => i.guidance).join(' ');
}
