import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError } from '../errors.ts';
import { notificationMail } from '../mail/templates.ts';
import { getNotificationPreferences, setEmailPreferences } from '../notifications/notification-center.ts';
import { WEEKLY_QUESTIONS, answerWeeklyQuestion, dismissWeeklyQuestion, openWeeklyQuestions, questionFor, stopWeeklyQuestions, weeklyQuestionsWanted } from './weekly-question.ts';

let db: Database;
let holder: string;
let other: string;
let workspaceId: string;
let accountId: string;
let secondId: string;
const NOW = new Date('2026-12-04T09:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  holder = await createUser(db, 'titulaire');
  other = await createUser(db, 'autre');
  await addMember(db, workspaceId, holder, 'contributor');
  await addMember(db, workspaceId, other, 'contributor');
  accountId = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'Jean' });
  secondId = await createAccount(db, workspaceId, { holder_user_id: holder, display_name: 'Jean bis' });
  await createAccount(db, workspaceId, { kind: 'page', holder_user_id: holder, display_name: 'Page' });
});
afterAll(() => closeTestDatabase(db));

describe('question de la semaine (M3)', () => {
  it('une question stable dans la semaine, différente la semaine suivante', () => {
    expect(questionFor(accountId, '2026-11-30')).toBe(questionFor(accountId, '2026-11-30'));
    expect(questionFor(accountId, '2026-12-07')).not.toBe(questionFor(accountId, '2026-11-30'));
    expect(WEEKLY_QUESTIONS).toContain(questionFor(accountId, '2026-11-30'));
  });

  it('une question par profil du titulaire, pas pour une page ni pour les autres', async () => {
    const open = await openWeeklyQuestions(db, holder, NOW);
    expect(open.map((q) => q.accountName)).toEqual(['Jean', 'Jean bis']);
    expect(open[0]).toMatchObject({ week: '2026-11-30', question: questionFor(accountId, '2026-11-30') });
    expect(await openWeeklyQuestions(db, other, NOW)).toEqual([]);
  });

  it('la réponse devient une idée retenue pour le compte ; la question est traitée', async () => {
    await expect(answerWeeklyQuestion(db, holder, accountId, 'Trop court', NOW)).rejects.toMatchObject({ code: 'reponse_trop_courte' });
    await expect(answerWeeklyQuestion(db, other, accountId, 'Une réponse assez longue pour compter.', NOW)).rejects.toBeInstanceOf(ForbiddenError);
    const ideaId = await answerWeeklyQuestion(db, holder, accountId, 'Mardi, un client m’a demandé si le recyclage SST était obligatoire tous les deux ans.', NOW);
    const idea = await asSystem(db, (trx) => trx.selectFrom('ideas').select(['status', 'title', 'details', 'all_accounts']).where('id', '=', ideaId).executeTakeFirstOrThrow());
    expect(idea).toMatchObject({ status: 'kept', title: questionFor(accountId, '2026-11-30'), all_accounts: false });
    expect(idea.details).toContain('recyclage SST');
    const targets = await asSystem(db, (trx) => trx.selectFrom('idea_accounts').select('account_id').where('idea_id', '=', ideaId).execute());
    expect(targets).toEqual([{ account_id: accountId }]);
    expect((await openWeeklyQuestions(db, holder, NOW)).map((q) => q.accountName)).toEqual(['Jean bis']);

    // Une deuxième réponse (par e-mail, par exemple) complète la même idée.
    expect(await answerWeeklyQuestion(db, holder, accountId, 'Et un autre client voulait savoir qui paie la formation.', NOW)).toBe(ideaId);
    const again = await asSystem(db, (trx) => trx.selectFrom('ideas').select('details').where('id', '=', ideaId).executeTakeFirstOrThrow());
    expect(again.details).toContain('recyclage SST');
    expect(again.details).toContain('Complément : Et un autre client');
  });

  it('« pas cette semaine » écarte la question jusqu’au lundi suivant', async () => {
    await dismissWeeklyQuestion(db, holder, secondId, NOW);
    expect(await openWeeklyQuestions(db, holder, NOW)).toEqual([]);
    expect(await openWeeklyQuestions(db, holder, new Date('2026-12-07T09:00:00Z'))).toHaveLength(2);
  });

  it('le récapitulatif du lundi cite la question', () => {
    const mail = notificationMail('recap_hebdo', { week: '2026-11-30', count: 1, question: 'Quelle petite victoire de votre équipe mérite d’être racontée ?' }, { appUrl: 'https://app.exemple.fr', recipientName: 'Jean' });
    expect(mail?.text).toContain('Votre question de la semaine : « Quelle petite victoire');
  });

  it('« ne plus me poser de question » la coupe partout ; le réglage des notifications la rétablit', async () => {
    const later = new Date('2026-12-14T09:00:00Z');
    expect(await openWeeklyQuestions(db, other, later)).toEqual([]);
    expect((await openWeeklyQuestions(db, holder, later)).length).toBe(2);
    await stopWeeklyQuestions(db, holder);
    expect(await openWeeklyQuestions(db, holder, later)).toEqual([]);
    expect(await asSystem(db, (trx) => weeklyQuestionsWanted(trx, holder))).toBe(false);
    const prefs = await getNotificationPreferences(db, holder);
    expect(prefs.find((p) => p.kind === 'question_semaine')?.email).toBe(false);
    await setEmailPreferences(db, holder, prefs.filter((p) => p.email || p.kind === 'question_semaine').map((p) => p.kind));
    expect((await openWeeklyQuestions(db, holder, later)).length).toBe(2);
  });
});
