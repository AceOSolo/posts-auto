/**
 * Rappels de validation (VAL-05, NOT « rappel avant créneau » et « posts de la semaine prêts »),
 * toutes les 15 minutes :
 * - 24 heures puis 3 heures avant le créneau d'un post non validé, au titulaire et à ses
 *   délégués. Chaque rappel est lié au créneau annoncé : un post replanifié en reçoit de
 *   nouveaux. Si les deux seuils sont franchis d'un coup (post déposé peu avant son
 *   créneau), seul le plus urgent part.
 * - Récapitulatif le lundi matin (à partir de 8 h, après la rédaction de 7 h 30, GEN-01) :
 *   une notification par personne et par semaine, avec le nombre de posts à valider.
 */
import { DEFAULT_WORKSPACE_CALENDAR, isoWeekBounds, localDate, toLocal } from '@posts-auto/core';
import { type Database, asSystem } from '@posts-auto/db';
import { questionFor, weekKey, weeklyQuestionsWanted, workspaceNotBlockedByPayment, workspaceNotSuspended, workspaceValue } from '@posts-auto/services';
import { sql } from 'kysely';
import { deciders, decidersOrManagers, notify } from './recipients.ts';

const HOUR = 3_600_000;
export const REMINDER_THRESHOLDS_HOURS = [24, 3] as const;
export const WEEKLY_RECAP_HOUR = 8;

export interface RemindersDeps {
  readonly db: Database;
  readonly clock?: () => Date;
}

export interface RemindersReport {
  readonly reminders: string[];
  readonly recaps: string[];
}

export async function runValidationReminders(deps: RemindersDeps): Promise<RemindersReport> {
  const now = (deps.clock ?? (() => new Date()))();
  const report: RemindersReport = { reminders: [], recaps: [] };

  await asSystem(deps.db, async (trx) => {
    const pending = await trx
      .selectFrom('posts as p')
      .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
      .innerJoin('workspaces as w', 'w.id', 'p.workspace_id')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .select(['p.id', 'p.workspace_id', 'p.account_id', 'p.scheduled_at', 'p.reminders_sent', 'a.display_name', 'w.timezone'])
      .where('p.status', '=', 'a_valider')
      .where('p.scheduled_at', '>', now)
      .where('p.scheduled_at', '<=', new Date(now.getTime() + 24 * HOUR))
      // Un compte en pause ou déconnecté ne publiera rien : pas de relance pour ce post.
      .where('a.status', 'not in', ['paused', 'revoked'])
      .where('w.status', '=', 'active')
      .where('o.status', 'in', ['active', 'past_due'])
      .where(workspaceNotSuspended('p.workspace_id'))
      .where(workspaceNotBlockedByPayment('p.workspace_id', now))
      .forUpdate('p')
      .skipLocked()
      .execute();

    for (const post of pending) {
      const slot = post.scheduled_at.toISOString();
      const hoursLeft = (post.scheduled_at.getTime() - now.getTime()) / HOUR;
      const crossed = REMINDER_THRESHOLDS_HOURS.filter((t) => hoursLeft <= t);
      const due = crossed.filter((t) => !post.reminders_sent.includes(`${t}h@${slot}`));
      if (due.length === 0) continue;
      const hours = Math.min(...due); // le plus urgent seulement
      const { userIds, extra } = await decidersOrManagers(trx, post.workspace_id, post.account_id);
      await notify(
        trx,
        userIds,
        post.workspace_id,
        'rappel_validation',
        { postId: post.id, accountName: post.display_name, scheduledAt: slot, hours, timeZone: post.timezone, ...extra },
        ['email', 'in_app'],
      );
      await trx
        .updateTable('posts')
        .set({ reminders_sent: [...post.reminders_sent, ...crossed.map((t) => `${t}h@${slot}`)] })
        .where('id', '=', post.id)
        .execute();
      report.reminders.push(`${post.id}:${hours}h`);
    }

    // Récapitulatif du lundi matin, dans le fuseau de chaque espace.
    const workspaces = await trx.selectFrom('workspaces').select(['id', 'timezone']).where('status', '=', 'active').where(workspaceNotSuspended('workspaces.id')).execute();
    for (const workspace of workspaces) {
      const calendar = { ...DEFAULT_WORKSPACE_CALENDAR, timeZone: workspace.timezone };
      const local = toLocal(now, calendar);
      if (local.weekday !== 1 || local.hour < WEEKLY_RECAP_HOUR) continue;
      const { start, end } = isoWeekBounds(now, calendar);
      const week = localDate(start, calendar);

      const posts = await trx
        .selectFrom('posts as p')
        .innerJoin('social_accounts as a', 'a.id', 'p.account_id')
        .select(['p.account_id'])
        .where('p.workspace_id', '=', workspace.id)
        .where('p.status', '=', 'a_valider')
        .where('p.scheduled_at', '>=', start)
        .where('p.scheduled_at', '<', end)
        .where('a.status', 'not in', ['paused', 'revoked'])
        .where(workspaceNotBlockedByPayment('p.workspace_id', now))
        .execute();
      const counts = new Map<string, number>();
      for (const post of posts) {
        for (const userId of await deciders(trx, post.account_id)) counts.set(userId, (counts.get(userId) ?? 0) + 1);
      }
      // M7 : la série de semaines publiées accompagne le récapitulatif.
      const value = counts.size > 0 ? await workspaceValue(trx, workspace.id, now) : null;
      for (const [userId, count] of counts) {
        // L'index unique garantit un seul récapitulatif, même avec deux workers en parallèle.
        // M3 : la question de la semaine du titulaire d'un profil, s'il y en a un.
        // Pas de question pour qui a demandé à ne plus en recevoir.
        const holder = (await weeklyQuestionsWanted(trx, userId))
          ? await trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', workspace.id).where('holder_user_id', '=', userId).where('kind', '=', 'profile').orderBy('created_at').executeTakeFirst()
          : undefined;
        const payload = JSON.stringify({ week, count, streak: value?.streakWeeks ?? 0, published30: value?.publishedLast30Days ?? 0, ...(holder !== undefined && { question: questionFor(holder.id, weekKey(now)), questionAccountId: holder.id, questionWeek: weekKey(now) }) });
        const inserted = await trx
          .insertInto('notifications')
          .values([
            { user_id: userId, workspace_id: workspace.id, kind: 'recap_hebdo', channel: 'email', payload },
            { user_id: userId, workspace_id: workspace.id, kind: 'recap_hebdo', channel: 'in_app', payload },
          ])
          .onConflict((oc) => oc.expression(sql`user_id, workspace_id, channel, (payload ->> 'week')`).where(sql<boolean>`kind = 'recap_hebdo'`).doNothing())
          .returning('id')
          .execute();
        if (inserted.length > 0) report.recaps.push(`${userId}:${week}`);
      }
    }
  });
  return report;
}
