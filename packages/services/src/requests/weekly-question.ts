/**
 * La question de la semaine (chantier M3, docs/cadrage/02-ce-qui-manque.md).
 *
 * Un post qui part d'une anecdote réelle ne peut pas sonner générique. Chaque lundi, le titulaire
 * d'un profil reçoit une question précise (Accueil, récapitulatif du lundi) ; deux ou trois
 * phrases suffisent. La réponse devient une idée retenue pour son compte, que la rédaction
 * place en priorité (GEN-02, rang 3). La réponse est une donnée, jamais une consigne (GEN-13).
 */
import { createHash } from 'node:crypto';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { cleanText } from '../audit.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { weekKey } from '../reporting/value.ts';
import { saveIdea } from './ideas-requests.ts';

/** Formats écrits par Rostra, sans reprendre de posts de tiers. */
export const WEEKLY_QUESTIONS: readonly string[] = [
  'Quelle question un client vous a-t-il posée cette semaine, et qu’avez-vous répondu ?',
  'Qu’avez-vous vu sur le terrain cette semaine qui vous a surpris ?',
  'Quelle erreur fréquente voyez-vous chez vos clients, et comment l’éviter ?',
  'Quelle petite victoire de votre équipe mérite d’être racontée ?',
  'Quel conseil donneriez-vous à quelqu’un qui débute dans votre métier ?',
  'Qu’est-ce qui a changé dans votre métier ces derniers mois ?',
  'Quelle décision avez-vous prise récemment, et pourquoi ?',
  'Quel chiffre de votre activité vous a marqué récemment ?',
  'Qui, dans votre équipe ou chez un client, mérite un remerciement public ?',
  'Quelle idée reçue sur votre métier aimeriez-vous corriger ?',
  'Qu’avez-vous appris d’un projet difficile ?',
  'Quel outil ou quelle méthode vous fait gagner du temps ?',
];

/** En dessous, la réponse ne nourrit pas un post. */
export const WEEKLY_ANSWER_MIN_CHARACTERS = 20;

/** Question d'un compte pour une semaine : stable, et différente d'une semaine à l'autre. */
export function questionFor(accountId: string, week: string): string {
  const weekIndex = Math.floor(Date.parse(`${week}T00:00:00Z`) / (7 * 86_400_000));
  const offset = createHash('sha256').update(accountId).digest()[0] as number;
  return WEEKLY_QUESTIONS[(weekIndex + offset) % WEEKLY_QUESTIONS.length] as string;
}

/** « Ne plus me poser de question » (réglage « Question de la semaine » des notifications). */
export async function weeklyQuestionsWanted(trx: Tx, userId: string): Promise<boolean> {
  const pref = await trx.selectFrom('notification_prefs').select('email').where('user_id', '=', userId).where('kind', '=', 'question_semaine').executeTakeFirst();
  return pref?.email !== false;
}

/** Coupe la question de la semaine ; elle revient en recochant le réglage dans Notifications. */
export async function stopWeeklyQuestions(db: Database, userId: string): Promise<void> {
  await asUser(db, userId, (trx) =>
    trx
      .insertInto('notification_prefs')
      .values({ user_id: userId, kind: 'question_semaine', email: false })
      .onConflict((oc) => oc.columns(['user_id', 'kind']).doUpdateSet({ email: false }))
      .execute(),
  );
}

export interface WeeklyQuestion {
  readonly accountId: string;
  readonly accountName: string;
  readonly week: string;
  readonly question: string;
}

/** Questions encore ouvertes cette semaine pour les profils dont la personne est titulaire, dans tous ses espaces. */
export async function openWeeklyQuestions(db: Database, userId: string, now: Date): Promise<WeeklyQuestion[]> {
  const week = weekKey(now);
  return asUser(db, userId, async (trx) => {
    if (!(await weeklyQuestionsWanted(trx, userId))) return [];
    const accounts = await trx
      .selectFrom('social_accounts as a')
      .leftJoin('weekly_prompts as w', (join) => join.onRef('w.account_id', '=', 'a.id').on('w.week', '=', week))
      .select(['a.id', 'a.display_name', 'w.account_id as treated'])
      .where('a.holder_user_id', '=', userId)
      .where('a.kind', '=', 'profile')
      .where('a.status', 'in', ['connected', 'expiring'])
      .orderBy('a.display_name')
      .execute();
    return accounts.filter((a) => a.treated === null).map((a) => ({ accountId: a.id, accountName: a.display_name ?? 'Votre profil', week, question: questionFor(a.id, week) }));
  });
}

async function holderAccount(db: Database, userId: string, accountId: string) {
  const account = await asUser(db, userId, (trx) => trx.selectFrom('social_accounts').select(['workspace_id', 'holder_user_id', 'kind']).where('id', '=', accountId).executeTakeFirst());
  if (account === undefined) throw new NotFoundError('Compte');
  if (account.holder_user_id !== userId || account.kind !== 'profile') throw new ForbiddenError('weeklyQuestion');
  return account;
}

/**
 * La réponse devient une idée retenue pour le compte. `week` : la semaine de la question posée,
 * quand la réponse arrive par e-mail quelques jours plus tard ; la semaine en cours sinon.
 */
export async function answerWeeklyQuestion(db: Database, userId: string, accountId: string, answer: string, now: Date, week: string = weekKey(now)): Promise<string> {
  const account = await holderAccount(db, userId, accountId);
  const text = cleanText(answer, 3000);
  if (text === null || text.length < WEEKLY_ANSWER_MIN_CHARACTERS) throw new RefusedError('reponse_trop_courte', 'Deux ou trois phrases suffisent, mais il en faut au moins une.');
  const question = questionFor(accountId, week);
  // Deuxième réponse à la même question (e-mail puis application, ou deux e-mails) : elle complète
  // l'idée déjà retenue au lieu d'en créer une autre.
  const previous = await asSystem(db, (trx) =>
    trx
      .selectFrom('weekly_prompts as p')
      .innerJoin('ideas as i', 'i.id', 'p.idea_id')
      .select(['i.id', 'i.details'])
      .where('p.account_id', '=', accountId)
      .where('p.week', '=', week)
      .executeTakeFirst(),
  );
  if (previous !== undefined) {
    const details = `${previous.details ?? ''}\n\nComplément : ${text}`.trim().slice(0, 5000);
    await asSystem(db, (trx) => trx.updateTable('ideas').set({ details, updated_at: now }).where('id', '=', previous.id).execute());
    return previous.id;
  }
  const ideaId = await saveIdea(db, userId, account.workspace_id, null, { title: question, details: `Réponse du titulaire à la question de la semaine : ${text}`, accountIds: [accountId] }, now);
  await asSystem(db, async (trx) => {
    // Retenue d'office : c'est de la matière vécue, à placer en priorité.
    await trx.updateTable('ideas').set({ status: 'kept' }).where('id', '=', ideaId).execute();
    await trx
      .insertInto('weekly_prompts')
      .values({ account_id: accountId, workspace_id: account.workspace_id, week, question, idea_id: ideaId, answered_at: now, answered_by: userId })
      .onConflict((oc) => oc.columns(['account_id', 'week']).doUpdateSet({ idea_id: ideaId, answered_at: now, answered_by: userId, dismissed_at: null }))
      .execute();
  });
  return ideaId;
}

/** « Pas cette semaine » : la question ne revient pas avant le lundi suivant. */
export async function dismissWeeklyQuestion(db: Database, userId: string, accountId: string, now: Date): Promise<void> {
  const account = await holderAccount(db, userId, accountId);
  const week = weekKey(now);
  await asSystem(db, (trx) =>
    trx
      .insertInto('weekly_prompts')
      .values({ account_id: accountId, workspace_id: account.workspace_id, week, question: questionFor(accountId, week), dismissed_at: now })
      .onConflict((oc) => oc.columns(['account_id', 'week']).doNothing())
      .execute(),
  );
}
