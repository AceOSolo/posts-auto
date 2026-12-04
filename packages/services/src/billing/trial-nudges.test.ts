import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { notificationMail } from '../mail/templates.ts';
import { confirmSignup, requestSignup } from '../onboarding/signup.ts';
import { dueTrialNudges } from './trial.ts';

let db: Database;
let owner: string;
let workspaceId: string;
let orgId: string;
const START = new Date('2026-11-20T10:00:00Z');
const at = (hours: number) => new Date(START.getTime() + hours * 3_600_000);

beforeAll(async () => {
  db = await openTestDatabase();
  const request = await requestSignup(db, { termsAccepted: true, email: 'relance@exemple.fr', fullName: 'Relance', orgName: 'Relance SARL', orgKind: 'entreprise' }, START);
  if (request.kind !== 'confirm') throw new Error(request.kind);
  const outcome = await confirmSignup(db, request.token, START);
  if (!outcome.ok) throw new Error('inscription');
  owner = outcome.session.userId;
  workspaceId = outcome.workspaceId;
  orgId = (await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow())).org_id;
  await asSystem(db, (trx) => trx.updateTable('organizations').set({ created_at: START, trial_ends_at: at(14 * 24) }).where('id', '=', orgId).execute());
});
afterAll(() => closeTestDatabase(db));

const steps = async (hours: number) => (await dueTrialNudges(db, at(hours))).filter((n) => n.orgId === orgId).map((n) => n.step);

describe('relances pendant l’essai (M9)', () => {
  it('rien avant 24 h ; puis « démarrage », une seule fois', async () => {
    expect(await steps(23)).toEqual([]);
    expect(await steps(25)).toEqual(['demarrage']);
    expect(await steps(26)).toEqual([]);
  });

  it('« connexion » à 48 h si aucun compte, mais jamais deux relances en moins de 20 h', async () => {
    expect(await steps(44)).toEqual([]);
    expect(await steps(50)).toEqual(['connexion']);
    expect(await steps(80)).toEqual([]);
  });

  it('le premier post publié est salué aussitôt, puis l’équipe est relancée à 7 jours', async () => {
    const accountId = await createAccount(db, workspaceId, { holder_user_id: owner });
    await createPost(db, workspaceId, accountId, { status: 'publie', published_at: at(90), scheduled_at: at(90), external_post_urn: 'urn:li:share:1', external_post_url: 'https://www.linkedin.com/feed/update/urn:li:share:1' });
    const [nudge] = (await dueTrialNudges(db, at(100))).filter((n) => n.orgId === orgId);
    expect(nudge).toMatchObject({ step: 'premier_post', ownerIds: [owner], postUrl: 'https://www.linkedin.com/feed/update/urn:li:share:1' });
    expect(await steps(7 * 24 + 1)).toEqual(['equipe']);
    expect(await steps(9 * 24)).toEqual([]);
  });

  it('une action faite annule la relance : un collègue ajouté, plus de relance « équipe »', async () => {
    const other = await createUser(db, 'collegue');
    await addMember(db, workspaceId, other, 'editor');
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_reminders_sent: [] }).where('id', '=', orgId).execute());
    expect(await steps(8 * 24)).toEqual(['premier_post']);
    expect(await steps(9 * 24)).toEqual([]);
  });

  it('les trois derniers jours et les abonnés ne reçoivent rien', async () => {
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_reminders_sent: [] }).where('id', '=', orgId).execute());
    await asSystem(db, (trx) => trx.deleteFrom('posts').where('workspace_id', '=', workspaceId).execute());
    await asSystem(db, (trx) => trx.deleteFrom('workspace_members').where('workspace_id', '=', workspaceId).where('user_id', '<>', owner).execute());
    expect(await steps(12 * 24)).toEqual([]);
  });

  it('chaque relance a son e-mail, avec le bon lien', () => {
    const ctx = { appUrl: 'https://app.exemple.fr', recipientName: 'Relance' };
    const mail = (step: string, extra: Record<string, unknown> = {}) => notificationMail('essai_relance', { step, workspaceId: 'ws-1', ...extra }, ctx);
    expect(mail('demarrage')?.text).toContain('https://app.exemple.fr/demarrage/ws-1');
    expect(mail('connexion')?.text).toContain('https://app.exemple.fr/comptes/ws-1/connecter');
    expect(mail('premier_post', { postUrl: 'https://www.linkedin.com/feed/update/x' })?.text).toContain('Voir le post : https://www.linkedin.com/feed/update/x');
    expect(mail('equipe')?.subject).toBe('Et si vos collègues publiaient aussi ?');
    expect(mail('equipe')?.text).toContain('https://app.exemple.fr/espace/ws-1');
    expect(mail('inconnu')).toBeNull();
  });
});
