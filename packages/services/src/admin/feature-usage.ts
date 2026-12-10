/**
 * Usage des fonctions (back-office › Croissance), pour les « Reste : mesurer » des chantiers :
 * question de la semaine (M3), posts validés tels quels (M2, M3), relais des collègues (M10),
 * assistant IA connecté (M17), posts d'exemple du démarrage (recette du 04/12, étape 2).
 *
 * Comme pour l'entonnoir (M8), rien de nouveau n'est collecté : tout se lit dans ce que le
 * service garde pour fonctionner. Toutes les organisations comptent, pilotes compris.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { sql } from 'kysely';
import { median } from './growth.ts';
import { requirePlatformAdmin } from './platform.ts';

/** Fenêtre de mesure de la question de la semaine : 4 semaines pleines. */
export const QUESTION_WINDOW_WEEKS = 4;
/** Fenêtre des autres mesures. */
export const USAGE_WINDOW_WEEKS = 12;
/** Un assistant connecté est « utilisé » s'il a servi dans ces jours-là. */
export const ASSISTANT_ACTIVE_DAYS = 30;

export interface StarterSamplesGroup {
  readonly orgs: number;
  readonly connected: number;
  /** Heures médianes entre l'inscription et le premier compte LinkedIn connecté. */
  readonly medianHoursToConnect: number | null;
}

export interface FeatureUsage {
  readonly weeklyQuestion: {
    /** Profils qui reçoivent la question (titulaire, connectés, sans « Ne plus me poser de questions »). */
    readonly profiles: number;
    readonly answered: number;
    readonly dismissed: number;
    /** Réponses ÷ (profils × semaines) ; null sans profil. */
    readonly answerRate: number | null;
    /** Sur 12 semaines : réponses, et celles devenues un post. */
    readonly answers12Weeks: number;
    readonly answersPosted: number;
  };
  readonly validation: {
    /** Posts rédigés par l'IA et validés par une personne sur 12 semaines. */
    readonly validated: number;
    /** Validés tels que livrés : aucune correction, retouche ni reprise. */
    readonly asDelivered: number;
  };
  readonly relays: { readonly proposed: number; readonly validated: number; readonly refused: number; readonly pending: number };
  readonly assistant: { readonly connected: number; readonly used: number; readonly people: number };
  readonly starterSamples: { readonly withSamples: StarterSamplesGroup; readonly without: StarterSamplesGroup };
}

const VALIDATED_STATUSES = ['valide', 'en_publication', 'publie'] as const;
const PENDING_STATUSES = ['brouillon', 'a_valider', 'modif'] as const;

export async function featureUsage(db: Database, adminId: string, now: Date): Promise<FeatureUsage> {
  await requirePlatformAdmin(db, adminId);
  const since = new Date(now.getTime() - USAGE_WINDOW_WEEKS * 7 * 86_400_000);
  const questionSince = new Date(now.getTime() - QUESTION_WINDOW_WEEKS * 7 * 86_400_000);
  const activeSince = new Date(now.getTime() - ASSISTANT_ACTIVE_DAYS * 86_400_000);
  return asSystem(db, async (trx) => {
    const profiles = Number(
      (
        await trx
          .selectFrom('social_accounts as a')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('a.kind', '=', 'profile')
          .where('a.holder_user_id', 'is not', null)
          .where('a.status', 'in', ['connected', 'expiring'])
          .where((eb) =>
            eb.not(
              eb.exists(
                eb.selectFrom('notification_prefs as n').select('n.user_id').whereRef('n.user_id', '=', 'a.holder_user_id').where('n.kind', '=', 'question_semaine').where('n.email', '=', false),
              ),
            ),
          )
          .executeTakeFirstOrThrow()
      ).n,
    );
    const prompts = await trx
      .selectFrom('weekly_prompts as w')
      .leftJoin('ideas as i', 'i.id', 'w.idea_id')
      .select([
        sql<number>`count(*) filter (where w.answered_at >= ${questionSince})::int`.as('answered'),
        sql<number>`count(*) filter (where w.answered_at is null and w.dismissed_at >= ${questionSince})::int`.as('dismissed'),
        sql<number>`count(*) filter (where w.answered_at >= ${since})::int`.as('answers'),
        sql<number>`count(*) filter (where w.answered_at >= ${since} and exists (select 1 from posts p where p.idea_id = w.idea_id))::int`.as('posted'),
      ])
      .executeTakeFirstOrThrow();

    const validation = await trx
      .selectFrom('posts as p')
      .select([
        sql<number>`count(*)::int`.as('validated'),
        sql<number>`count(*) filter (where (select count(*) from post_versions v where v.post_id = p.id) = 1)::int`.as('as_delivered'),
      ])
      .where('p.reshare_of_post_id', 'is', null)
      .where('p.status', 'in', [...VALIDATED_STATUSES])
      .where('p.decided_at', '>=', since)
      .where((eb) => eb.exists(eb.selectFrom('post_versions as first').select('first.id').whereRef('first.post_id', '=', 'p.id').where('first.revision', '=', 1).where('first.author_kind', '=', 'ai')))
      .where((eb) => eb.exists(eb.selectFrom('post_status_history as h').select('h.id').whereRef('h.post_id', '=', 'p.id').where('h.to_status', '=', 'valide').where('h.actor_kind', '=', 'user')))
      .executeTakeFirstOrThrow();

    const relays = await trx
      .selectFrom('posts as p')
      .select([
        sql<number>`count(*)::int`.as('proposed'),
        sql<number>`count(*) filter (where p.status in (${sql.join([...VALIDATED_STATUSES])}))::int`.as('validated'),
        sql<number>`count(*) filter (where p.status = 'refuse')::int`.as('refused'),
        sql<number>`count(*) filter (where p.status in (${sql.join([...PENDING_STATUSES])}))::int`.as('pending'),
      ])
      .where('p.reshare_of_post_id', 'is not', null)
      .where('p.created_at', '>=', since)
      .executeTakeFirstOrThrow();

    const assistant = await trx
      .selectFrom('mcp_grants as g')
      .select([
        sql<number>`count(*)::int`.as('connected'),
        sql<number>`count(*) filter (where g.last_used_at >= ${activeSince})::int`.as('used'),
        sql<number>`count(distinct g.user_id)::int`.as('people'),
      ])
      .where('g.revoked_at', 'is', null)
      .where('g.refresh_expires_at', '>', now)
      .executeTakeFirstOrThrow();

    // Organisations inscrites sur la période : avec ou sans posts d'exemple rédigés au démarrage.
    const orgs = await trx
      .selectFrom('organizations as o')
      .select([
        'o.created_at',
        sql<boolean>`exists (select 1 from workspaces w where w.org_id = o.id and (w.sample_posts is not null or w.sample_posts_adopted_at is not null))`.as('had_samples'),
        sql<Date | null>`(select min(a.created_at) from social_accounts a join workspaces w on w.id = a.workspace_id where w.org_id = o.id)`.as('connected_at'),
      ])
      .where('o.trial_ends_at', 'is not', null)
      .where('o.created_at', '>=', since)
      .execute();
    const group = (rows: typeof orgs): StarterSamplesGroup => {
      const hours = rows.flatMap((r) => (r.connected_at === null ? [] : [(r.connected_at.getTime() - r.created_at.getTime()) / 3_600_000]));
      return { orgs: rows.length, connected: hours.length, medianHoursToConnect: median(hours) };
    };

    return {
      weeklyQuestion: {
        profiles,
        answered: prompts.answered,
        dismissed: prompts.dismissed,
        answerRate: profiles === 0 ? null : Math.min(1, prompts.answered / (profiles * QUESTION_WINDOW_WEEKS)),
        answers12Weeks: prompts.answers,
        answersPosted: prompts.posted,
      },
      validation: { validated: validation.validated, asDelivered: validation.as_delivered },
      relays: { proposed: relays.proposed, validated: relays.validated, refused: relays.refused, pending: relays.pending },
      assistant: { connected: assistant.connected, used: assistant.used, people: assistant.people },
      starterSamples: { withSamples: group(orgs.filter((o) => o.had_samples)), without: group(orgs.filter((o) => !o.had_samples)) },
    };
  });
}
