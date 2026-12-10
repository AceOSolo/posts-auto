/**
 * Assistant de démarrage (ONB-03) et indicateur « prêt à publier » (ONB-08).
 *
 * Cinq étapes, dans l'ordre : 1) l'entreprise (nom, site, secteur, taille) ; 2) les comptes
 * LinkedIn ; 3) la ligne éditoriale ; 4) les créneaux et les validateurs ; 5) la première
 * rédaction. La charte visuelle est facultative : elle ne compte pas dans l'avancement.
 * L'avancement est calculé à partir des données de l'espace, pas enregistré : l'assistant se
 * reprend à tout moment, et une étape faite ailleurs dans l'application compte aussi. Seule
 * la fermeture de l'assistant est enregistrée.
 */
import { type IsoWeekday, type UsualSlot, type WorkspaceCalendar, minutesOfDay } from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser, calendarOf } from '@posts-auto/db';
import { sql } from 'kysely';
import { canManageContent, workspaceRole } from '../access.ts';
import { audit, cleanText } from '../audit.ts';
import { allowanceForWorkspace, canUseAi } from '../billing/allowance.ts';
import { parseUsualSlots, saveAccountProfile } from '../editorial/account-profiles.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { type Invited, inviteMember } from '../workspaces/members.ts';
import { configureGeneration, generationProgress, requestGeneration } from '../planning/generation.ts';
import { accountDeciderNames } from '../posts/post-queries.ts';
import { type SamplePost, parseSamplePost } from './sample-post.ts';
import { type StarterSample, parseStarterSamples } from './starter-sample-data.ts';

export const COMPANY_SIZES = ['1-9', '10-49', '50-249', '250+'] as const;
export type CompanySize = (typeof COMPANY_SIZES)[number];

export type OnboardingStepKey = 'entreprise' | 'comptes' | 'ligne' | 'creneaux' | 'redaction';
export const ONBOARDING_STEP_KEYS: readonly OnboardingStepKey[] = ['entreprise', 'comptes', 'ligne', 'creneaux', 'redaction'];

/**
 * Où en est la première rédaction : elle prend plusieurs minutes et peut échouer.
 * - `relance` : un essai a échoué, le suivant est programmé ;
 * - `en_pause` : service d'IA suspendu, la demande repartira seule ;
 * - `sans_post` : terminée sans aucun post à valider. « Faite » exige au moins un post.
 */
export type GenerationProgress = 'aucune' | 'demandee' | 'en_cours' | 'relance' | 'en_pause' | 'echec' | 'sans_post' | 'faite';

export interface OnboardingStep {
  readonly key: OnboardingStepKey;
  readonly title: string;
  readonly done: boolean;
  /** Ce qui reste à faire, ou ce qui est fait. */
  readonly detail: string;
  /** Page de l'application où se fait l'étape (null : dans l'assistant). */
  readonly href: string | null;
}

/** Compte à qui il manque un créneau habituel ou une personne pour valider. */
export interface AccountToFinish {
  readonly id: string;
  readonly name: string;
  readonly needsSlots: boolean;
  readonly needsValidator: boolean;
  /** Créneaux conseillés, selon le rythme du compte. */
  readonly suggestedSlots: readonly UsualSlot[];
}

export interface Onboarding {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly company: { readonly name: string; readonly website: string | null; readonly sector: string | null; readonly size: CompanySize | null };
  readonly steps: readonly OnboardingStep[];
  readonly doneCount: number;
  /** Première étape qui reste à faire (null : tout est fait). */
  readonly current: OnboardingStepKey | null;
  /** Charte visuelle enregistrée (facultative). */
  readonly brandDone: boolean;
  readonly generation: GenerationProgress;
  /** Prochain essai automatique, ou fin prévue de la suspension. */
  readonly generationRetryAt: Date | null;
  /** Posts rédigés : déjà déposés pendant la rédaction, à valider ensuite. */
  readonly generationPosts: number;
  /** La rédaction de chaque semaine est activée. */
  readonly autoGeneration: boolean;
  /** Lancer la première rédaction activera aussi celle de chaque semaine. */
  readonly weeklyOnLaunch: boolean;
  readonly accountsToFinish: readonly AccountToFinish[];
  /** L'assistant a été terminé ou fermé. */
  readonly closed: boolean;
  readonly canManage: boolean;
  /** Dernier post d'exemple rédigé à partir du site (jamais publié). */
  readonly samplePost: SamplePost | null;
  /**
   * Trois posts d'exemple rédigés par le worker dès que le site est connu ; « writing » tant
   * qu'ils sont attendus, « adopted » une fois devenus des demandes à la connexion d'un compte.
   */
  readonly starterSamples: { readonly posts: readonly StarterSample[]; readonly writing: boolean; readonly adopted: boolean };
  /** Une ligne éditoriale attend sa relecture : on la rouvre sans rappeler l'IA. */
  readonly hasEditorialDraft: boolean;
  /** Peut désigner les personnes qui valident (propriétaire et administrateurs). */
  readonly canAssignValidators: boolean;
  /** Membres qui peuvent valider, proposés à l'étape 4. */
  readonly validatorCandidates: readonly { readonly id: string; readonly name: string }[];
  /** Espace d'un client d'agence : le profil connecté doit être celui du client (X2-05). */
  readonly agencyClient: boolean;
  /** Personnes invitées à connecter leur profil, qui ne l'ont pas encore fait. */
  readonly invitedHolders: readonly { readonly id: string; readonly name: string }[];
  /** M1 : profils dont la personne est titulaire, dont la voix peut s'apprendre de ses anciens posts. */
  readonly ownProfiles: readonly { readonly id: string; readonly name: string }[];
}

/** Jours conseillés, du meilleur au moins bon, à 9 h (dans les heures autorisées par défaut). */
const SUGGESTED_DAYS: readonly IsoWeekday[] = [2, 4, 3, 1, 5];

/** Créneaux conseillés pour un rythme donné : un par post de la semaine, cinq au plus. */
export function suggestedSlots(postsPerWeek: number): UsualSlot[] {
  const count = Math.min(Math.max(postsPerWeek, 1), SUGGESTED_DAYS.length);
  return SUGGESTED_DAYS.slice(0, count)
    .map((weekday) => ({ weekday, time: '09:00' }))
    .sort((a, b) => a.weekday - b.weekday);
}

const NINE_AM = 9 * 60;
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** Heures essayées un jour donné, à partir de 9 h quand la plage le permet. */
function candidateMinutes(weekday: IsoWeekday, calendar: WorkspaceCalendar, step: number): number[] {
  const minutes: number[] = [];
  for (const range of calendar.allowedHours[weekday] ?? []) {
    const start = minutesOfDay(range.start);
    const end = minutesOfDay(range.end);
    for (let at = start <= NINE_AM && NINE_AM <= end ? NINE_AM : start; at <= end; at += step) minutes.push(at);
  }
  return minutes.sort((a, b) => a - b);
}

/**
 * Créneaux proposés à chaque compte, tous tenables ensemble : deux comptes de l'espace ne partent
 * pas au même moment et respectent l'écart minimal (PUB-06). Ce qui est annoncé est ce qui sera
 * appliqué. Un compte garde la même heure sur ses jours quand c'est possible.
 */
export function suggestedSlotsForAccounts<T extends { readonly id: string; readonly postsPerWeek: number; readonly usualSlots: readonly UsualSlot[] }>(
  accounts: readonly T[],
  calendar: WorkspaceCalendar,
  gapMinutes: number,
): Map<string, UsualSlot[]> {
  const gap = Math.max(gapMinutes, 1);
  const step = Math.max(gapMinutes, calendar.slotStepMinutes);
  const used = new Map<IsoWeekday, number[]>();
  const take = (weekday: IsoWeekday, minutes: number) => used.set(weekday, [...(used.get(weekday) ?? []), minutes]);
  const isFree = (weekday: IsoWeekday, minutes: number) => (used.get(weekday) ?? []).every((other) => Math.abs(other - minutes) >= gap);
  for (const account of accounts) for (const slot of account.usualSlots) take(slot.weekday, minutesOfDay(slot.time));

  const result = new Map<string, UsualSlot[]>();
  for (const account of accounts) {
    if (account.usualSlots.length > 0) continue;
    const days = suggestedSlots(account.postsPerWeek).map((slot) => slot.weekday);
    const shared = candidateMinutes(days[0] as IsoWeekday, calendar, step).find((minutes) => days.every((day) => candidateMinutes(day, calendar, step).includes(minutes) && isFree(day, minutes)));
    const slots = days.map((weekday) => {
      const minutes = shared ?? candidateMinutes(weekday, calendar, step).find((candidate) => isFree(weekday, candidate)) ?? NINE_AM;
      take(weekday, minutes);
      return { weekday, time: clock(minutes) };
    });
    result.set(account.id, slots);
  }
  return result;
}

async function requireRole(trx: Tx, userId: string, workspaceId: string) {
  const role = await workspaceRole(trx, userId, workspaceId);
  if (role === null) throw new NotFoundError('Espace');
  return role;
}

async function computeSteps(trx: Tx, workspaceId: string, now: Date) {
  const ws = encodeURIComponent(workspaceId);
  const workspace = await trx
    .selectFrom('workspaces')
    .select(['name', 'website', 'sector', 'company_size', 'branding', 'onboarding_done_at', 'sample_post', 'sample_posts', 'sample_posts_tried_at', 'sample_posts_adopted_at', 'generation_requested_at', 'auto_generation', 'editorial_draft', 'timezone', 'allowed_hours', 'holidays_calendar', 'slot_step_minutes', 'min_gap_minutes', 'max_posts_per_account_per_day', 'max_posts_per_slot'])
    .where('id', '=', workspaceId)
    .executeTakeFirstOrThrow();
  const accounts = await trx
    .selectFrom('social_accounts as a')
    .leftJoin('account_profiles as p', 'p.account_id', 'a.id')
    .select([
      'a.id',
      'a.display_name',
      'a.holder_user_id',
      'p.posts_per_week',
      'p.usual_slots',
      sql<number>`coalesce(jsonb_array_length(p.usual_slots), 0)`.as('slots'),
      (eb) => eb.exists(eb.selectFrom('account_delegates as d').select('d.user_id').whereRef('d.account_id', '=', 'a.id')).as('has_delegate'),
    ])
    .where('a.workspace_id', '=', workspaceId)
    .where('a.status', '<>', 'revoked')
    .execute();
  const editorial = await trx.selectFrom('editorial_lines').select(['positioning', 'offers', 'audiences']).where('workspace_id', '=', workspaceId).where('is_current', '=', true).executeTakeFirst();
  // Sans ces trois éléments, l'IA n'a pas de quoi écrire sur l'entreprise : l'étape reste à finir.
  const lineReady = editorial !== undefined && [editorial.positioning, editorial.offers, editorial.audiences].every((value) => value !== null && value.trim() !== '');
  const finishedRun = await trx.selectFrom('generation_runs').select('id').where('workspace_id', '=', workspaceId).where('status', '=', 'done').limit(1).executeTakeFirst();
  const posts = await trx
    .selectFrom('posts')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('workspace_id', '=', workspaceId)
    .where('status', '<>', 'remplace')
    .executeTakeFirstOrThrow();
  const postCount = Number(posts.n);
  const progress = await generationProgress(trx, workspaceId, now);

  // « Faite » : une rédaction a abouti et il y a au moins un post. Jamais « Tout est prêt » à vide.
  const generation: GenerationProgress =
    finishedRun !== undefined && postCount > 0
      ? 'faite'
      : progress.phase === 'running'
        ? 'en_cours'
        : progress.phase === 'requested'
          ? 'demandee'
          : progress.phase === 'retrying'
            ? 'relance'
            : progress.phase === 'held'
              ? 'en_pause'
              : progress.phase === 'failed'
                ? 'echec'
                : finishedRun !== undefined
                  ? 'sans_post'
                  : 'aucune';

  const proposals = suggestedSlotsForAccounts(
    accounts.map((a) => ({ id: a.id, postsPerWeek: a.posts_per_week ?? 1, usualSlots: a.slots > 0 ? parseUsualSlots(a.usual_slots) : [] })),
    calendarOf(workspace),
    workspace.min_gap_minutes,
  );
  const accountsToFinish: AccountToFinish[] = accounts
    .map((a) => ({
      id: a.id,
      name: a.display_name ?? 'Compte LinkedIn',
      needsSlots: a.slots === 0,
      needsValidator: a.holder_user_id === null && !a.has_delegate,
      suggestedSlots: proposals.get(a.id) ?? suggestedSlots(a.posts_per_week ?? 1),
    }))
    .filter((a) => a.needsSlots || a.needsValidator);
  const unready = accountsToFinish.length;
  const companyDone = workspace.company_size !== null && workspace.sector !== null;

  const steps: OnboardingStep[] = [
    {
      key: 'entreprise',
      title: 'Votre entreprise',
      done: companyDone,
      detail: companyDone ? `${workspace.name} · ${workspace.sector} · ${workspace.company_size} personnes` : 'Nom, site, secteur et taille.',
      href: null,
    },
    {
      key: 'comptes',
      title: 'Comptes LinkedIn',
      done: accounts.length > 0,
      detail: accounts.length > 0 ? `${accounts.length} compte${accounts.length > 1 ? 's' : ''} connecté${accounts.length > 1 ? 's' : ''}.` : 'Connectez au moins un profil ou une page.',
      href: `/comptes/${ws}`,
    },
    {
      key: 'ligne',
      title: 'Ligne éditoriale',
      done: lineReady,
      detail: lineReady
        ? 'Enregistrée.'
        : editorial !== undefined
          ? 'À compléter : qui vous êtes, ce que vous proposez et à qui vous parlez.'
          : 'Positionnement, offres, cibles, ton. L’IA la propose à partir de votre site, de vos posts ou de vos réponses ; vous corrigez puis validez.',
      href: lineReady ? `/ligne/${ws}` : `/ligne/${ws}#proposer`,
    },
    {
      key: 'creneaux',
      title: 'Créneaux et validateurs',
      done: accounts.length > 0 && unready === 0,
      detail:
        accounts.length === 0
          ? 'Après la connexion des comptes.'
          : unready === 0
            ? 'Chaque compte a ses créneaux et quelqu’un pour valider.'
            : `${unready} compte${unready > 1 ? 's' : ''} sans créneau habituel ou sans personne pour valider.`,
      href: `/comptes/${ws}`,
    },
    {
      key: 'redaction',
      title: 'Première rédaction',
      done: generation === 'faite',
      detail:
        generation === 'faite'
          ? 'Faite : les posts attendent leur validation.'
          : generation === 'echec'
            ? 'La dernière rédaction n’a pas abouti.'
            : generation === 'relance'
              ? 'Un nouvel essai est programmé.'
              : generation === 'en_pause'
                ? 'Rédaction retardée : elle repartira seule.'
                : generation === 'sans_post'
                  ? 'Terminée sans aucun post à valider.'
                  : generation === 'aucune'
                    ? 'L’IA rédige les posts des deux prochaines semaines.'
                    : 'L’IA rédige vos posts.',
      href: `/planning/${ws}/redactions`,
    },
  ];
  return { steps, workspace, generation, generationRetryAt: progress.retryAt, generationPosts: generation === 'en_cours' ? progress.postsInRun : postCount, accountsToFinish };
}

export async function getOnboarding(db: Database, userId: string, workspaceId: string, now: Date = new Date()): Promise<Onboarding> {
  // Les exemples ne s'écrivent qu'avec l'IA disponible : sinon, rien n'est annoncé.
  const aiAvailable = await asSystem(db, async (trx) => canUseAi(await allowanceForWorkspace(trx, workspaceId, now))).catch(() => false);
  return asUser(db, userId, async (trx) => {
    const role = await requireRole(trx, userId, workspaceId);
    const { steps, workspace, generation, generationRetryAt, generationPosts, accountsToFinish } = await computeSteps(trx, workspaceId, now);
    const post = await trx.selectFrom('posts').select('id').where('workspace_id', '=', workspaceId).limit(1).executeTakeFirst();
    const members = await trx
      .selectFrom('workspace_members as m')
      .innerJoin('users as u', 'u.id', 'm.user_id')
      .select(['m.user_id', 'm.role', 'u.full_name', 'u.email', 'm.connection_requested_at', 'm.connection_approved_at'])
      .where('m.workspace_id', '=', workspaceId)
      .orderBy('u.full_name')
      .execute();
    const nameOf = (member: (typeof members)[number]) => member.full_name ?? member.email;
    const org = await trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select('o.kind').where('w.id', '=', workspaceId).executeTakeFirstOrThrow();
    const accountsDone = steps.find((step) => step.key === 'comptes')?.done === true;
    const invitedHolders = accountsDone ? [] : members.filter((m) => m.connection_requested_at !== null || m.connection_approved_at !== null).map((m) => ({ id: m.user_id, name: nameOf(m) }));
    const ownProfiles = await trx
      .selectFrom('social_accounts')
      .select(['id', 'display_name'])
      .where('workspace_id', '=', workspaceId)
      .where('holder_user_id', '=', userId)
      .where('kind', '=', 'profile')
      .where('status', '<>', 'revoked')
      .orderBy('display_name')
      .execute();
    const firstOpen = steps.find((s) => !s.done)?.key ?? null;
    // Le client connectera son profil de son côté : l'agence prépare la ligne sans l'attendre.
    const lineOpen = steps.find((s) => s.key === 'ligne')?.done === false;
    return {
      workspaceId,
      workspaceName: workspace.name,
      company: { name: workspace.name, website: workspace.website, sector: workspace.sector, size: workspace.company_size as CompanySize | null },
      steps,
      doneCount: steps.filter((s) => s.done).length,
      current: firstOpen === 'comptes' && invitedHolders.length > 0 && lineOpen ? 'ligne' : firstOpen,
      brandDone: workspace.branding !== null,
      generation,
      generationRetryAt,
      generationPosts,
      autoGeneration: workspace.auto_generation,
      weeklyOnLaunch: !workspace.auto_generation && (role === 'owner' || role === 'admin') && post === undefined,
      accountsToFinish,
      closed: workspace.onboarding_done_at !== null,
      canManage: canManageContent(role),
      samplePost: parseSamplePost(workspace.sample_post),
      starterSamples: {
        posts: parseStarterSamples(workspace.sample_posts) ?? [],
        writing: aiAvailable && workspace.sample_posts === null && workspace.sample_posts_tried_at === null && workspace.website !== null && workspace.onboarding_done_at === null && !steps.some((step) => step.key === 'comptes' && step.done),
        adopted: workspace.sample_posts_adopted_at !== null,
      },
      hasEditorialDraft: workspace.editorial_draft !== null,
      canAssignValidators: role === 'owner' || role === 'admin',
      validatorCandidates: role === 'owner' || role === 'admin' ? members.filter((m) => m.role !== 'viewer').map((m) => ({ id: m.user_id, name: nameOf(m) })) : [],
      agencyClient: org.kind === 'agence',
      invitedHolders,
      ownProfiles: ownProfiles.map((a) => ({ id: a.id, name: a.display_name ?? 'Mon profil' })),
    };
  });
}

export interface CompanyInput {
  readonly name: string;
  readonly website: string;
  readonly sector: string;
  readonly size: string;
}

/** ONB-03, étape 1 : nom (de l'espace), site, secteur, taille. */
export async function saveCompanyInfo(db: Database, userId: string, workspaceId: string, input: CompanyInput, now: Date): Promise<void> {
  const name = cleanText(input.name, 120);
  if (name === null) throw new RefusedError('entreprise_nom', 'Indiquez le nom.');
  const sector = cleanText(input.sector, 120);
  if (sector === null) throw new RefusedError('entreprise_secteur', 'Indiquez le secteur.');
  if (!COMPANY_SIZES.includes(input.size as CompanySize)) throw new RefusedError('entreprise_taille', 'Choisissez une taille.');
  let website = cleanText(input.website, 300);
  if (website !== null) {
    if (!/^https?:\/\//i.test(website)) website = `https://${website}`;
    try {
      const url = new URL(website);
      if (url.username || url.password || !url.hostname.includes('.')) throw new Error('adresse');
      website = url.toString();
    } catch {
      throw new RefusedError('entreprise_site', 'Adresse du site invalide.');
    }
  }
  await asUser(db, userId, async (trx) => {
    if (!canManageContent(await requireRole(trx, userId, workspaceId))) throw new ForbiddenError('editCompany');
    await trx.updateTable('workspaces').set({ name, website, sector, company_size: input.size }).where('id', '=', workspaceId).execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'espace.entreprise', entity: 'workspace', entityId: workspaceId, details: { size: input.size }, at: now });
  });
}

/** ONB-03, étape 4 : donne les créneaux conseillés aux comptes qui n'en ont aucun. */
export async function applySuggestedSlots(db: Database, userId: string, workspaceId: string, now: Date): Promise<number> {
  const { accountsToFinish } = await getOnboarding(db, userId, workspaceId);
  const missing = accountsToFinish.filter((account) => account.needsSlots);
  for (const account of missing) await saveAccountProfile(db, userId, account.id, { usualSlots: account.suggestedSlots }, now);
  return missing.length;
}

/**
 * ONB-03, étape 4 : la personne devient validatrice des comptes qui n'en ont aucun, typiquement
 * une page d'entreprise qu'elle vient de connecter. Les comptes qui ont déjà quelqu'un ne
 * changent pas. Rend le nombre de comptes concernés.
 */
export async function validateAccountsMyself(db: Database, userId: string, workspaceId: string, now: Date): Promise<number> {
  return asUser(db, userId, async (trx) => {
    const role = await requireRole(trx, userId, workspaceId);
    if (role !== 'owner' && role !== 'admin') throw new ForbiddenError('setDelegates');
    // Un propriétaire d'organisation n'est pas forcément membre de cet espace : un validateur doit l'être.
    if ((await accountsWithoutValidator(trx, workspaceId, now)).length > 0) {
      await trx.insertInto('workspace_members').values({ workspace_id: workspaceId, user_id: userId, role: 'admin', created_at: now }).onConflict((oc) => oc.columns(['workspace_id', 'user_id']).doNothing()).execute();
    }
    return designateValidator(trx, userId, workspaceId, userId, now);
  });
}

async function accountsWithoutValidator(trx: Tx, workspaceId: string, now: Date): Promise<AccountToFinish[]> {
  const { accountsToFinish } = await computeSteps(trx, workspaceId, now);
  return accountsToFinish.filter((account) => account.needsValidator);
}

/** La personne devient validatrice des comptes qui n'ont encore personne ; les autres ne changent pas. */
async function designateValidator(trx: Tx, actorId: string, workspaceId: string, memberId: string, now: Date): Promise<number> {
  const missing = await accountsWithoutValidator(trx, workspaceId, now);
  if (missing.length === 0) return 0;
  await trx
    .insertInto('account_delegates')
    .values(missing.map((account) => ({ account_id: account.id, workspace_id: workspaceId, user_id: memberId })))
    .onConflict((oc) => oc.columns(['account_id', 'user_id']).doNothing())
    .execute();
  await audit(trx, { workspaceId, actorUserId: actorId, action: 'compte.delegues', entity: 'workspace', entityId: workspaceId, details: { accounts: missing.map((account) => account.id), delegate: memberId }, at: now });
  return missing.length;
}

/** X2-04, étape 4 : un membre de l'espace, hors lecteurs, valide les comptes qui n'ont personne. */
export async function assignValidator(db: Database, userId: string, workspaceId: string, memberId: string, now: Date): Promise<number> {
  return asUser(db, userId, async (trx) => {
    const role = await requireRole(trx, userId, workspaceId);
    if (role !== 'owner' && role !== 'admin') throw new ForbiddenError('setDelegates');
    const member = await trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', workspaceId).where('user_id', '=', memberId).executeTakeFirst();
    if (member === undefined) throw new RefusedError('delegue_hors_espace', 'Un délégué doit être membre de l’espace.');
    if (member.role === 'viewer') throw new RefusedError('delegue_lecteur', 'Un lecteur ne peut pas valider de posts.');
    return designateValidator(trx, userId, workspaceId, memberId, now);
  });
}

/**
 * X2-04, étape 4 : invite la personne qui décide et la nomme validatrice, en une action. Son rôle
 * reste contributeur : valider ne lui donne pas la main sur le reste de l'espace.
 */
export async function inviteValidator(
  db: Database,
  userId: string,
  workspaceId: string,
  input: { readonly email: string; readonly fullName?: string; readonly submission?: string | null },
  now: Date,
): Promise<Invited> {
  await asUser(db, userId, async (trx) => {
    const role = await requireRole(trx, userId, workspaceId);
    if (role !== 'owner' && role !== 'admin') throw new ForbiddenError('setDelegates');
  });
  const invited = await inviteMember(db, userId, workspaceId, { email: input.email, ...(input.fullName !== undefined && { fullName: input.fullName }), role: 'contributor', submission: input.submission ?? null }, now);
  if (!invited.repeated) await assignValidator(db, userId, workspaceId, invited.userId, now);
  return invited;
}

/**
 * ONB-03, étape 5 : demande la première rédaction et active celle de chaque semaine.
 * L'activation est réservée aux espaces sans aucun post : pendant une bascule (RÈG-21),
 * l'outil précédent rédige encore et deux rédactions produiraient des doublons.
 */
export async function launchFirstGeneration(db: Database, userId: string, workspaceId: string, now: Date): Promise<{ readonly weekly: boolean }> {
  await requestGeneration(db, userId, workspaceId, now);
  const state = await asUser(db, userId, async (trx) => {
    const role = await requireRole(trx, userId, workspaceId);
    const workspace = await trx.selectFrom('workspaces').select(['auto_generation', 'generation_cron']).where('id', '=', workspaceId).executeTakeFirstOrThrow();
    const post = await trx.selectFrom('posts').select('id').where('workspace_id', '=', workspaceId).limit(1).executeTakeFirst();
    return { role, auto: workspace.auto_generation, cron: workspace.generation_cron, hasPosts: post !== undefined };
  });
  if (state.auto) return { weekly: true };
  if ((state.role !== 'owner' && state.role !== 'admin') || state.hasPosts) return { weekly: false };
  await configureGeneration(db, userId, workspaceId, { auto: true, cron: state.cron }, now);
  return { weekly: true };
}

/** Posts à valider de l'espace que cette personne ne peut pas décider, et qui en décide. */
export async function postsAwaitingOthers(db: Database, userId: string, workspaceId: string): Promise<{ readonly count: number; readonly deciders: readonly string[] }> {
  const rows = await asUser(db, userId, async (trx) => {
    if ((await workspaceRole(trx, userId, workspaceId)) === null) throw new NotFoundError('Espace');
    return trx.selectFrom('posts').select('account_id').where('workspace_id', '=', workspaceId).where('status', '=', 'a_valider').execute();
  });
  const decidersByAccount = await accountDeciderNames(db, [...new Set(rows.map((row) => row.account_id))]);
  const others = rows.filter((row) => !(decidersByAccount.get(row.account_id) ?? []).some((person) => person.id === userId));
  const names = [...new Set(others.flatMap((row) => (decidersByAccount.get(row.account_id) ?? []).map((person) => person.name)))].sort((a, b) => a.localeCompare(b, 'fr'));
  return { count: others.length, deciders: names };
}

/** Termine ou ferme l'assistant (il peut être rouvert depuis l'indicateur). */
export async function setOnboardingClosed(db: Database, userId: string, workspaceId: string, closed: boolean, now: Date): Promise<void> {
  await asUser(db, userId, async (trx) => {
    if (!canManageContent(await requireRole(trx, userId, workspaceId))) throw new ForbiddenError('editOnboarding');
    await trx.updateTable('workspaces').set({ onboarding_done_at: closed ? now : null }).where('id', '=', workspaceId).execute();
  });
}

/** Les cinq étapes sont faites, que l'assistant ait été fermé ou non. */
export async function onboardingStepsDone(trx: Tx, workspaceId: string, now: Date): Promise<boolean> {
  const { steps } = await computeSteps(trx, workspaceId, now);
  return steps.every((step) => step.done);
}

/** ONB-08 : espaces dont l'assistant est en cours, pour l'indicateur « prêt à publier ». */
export async function pendingOnboardings(db: Database, userId: string): Promise<{ workspaceId: string; workspaceName: string; doneCount: number; total: number }[]> {
  return asUser(db, userId, async (trx) => {
    const workspaces = await trx.selectFrom('workspaces').select('id').where('onboarding_done_at', 'is', null).orderBy('created_at').execute();
    const result: { workspaceId: string; workspaceName: string; doneCount: number; total: number }[] = [];
    for (const w of workspaces) {
      if (!canManageContent(await workspaceRole(trx, userId, w.id))) continue;
      const { steps, workspace } = await computeSteps(trx, w.id, new Date());
      const doneCount = steps.filter((s) => s.done).length;
      // Toutes les étapes faites : plus besoin de l'indicateur, même si l'assistant n'a pas été fermé.
      if (doneCount < steps.length) result.push({ workspaceId: w.id, workspaceName: workspace.name, doneCount, total: steps.length });
    }
    return result;
  });
}
