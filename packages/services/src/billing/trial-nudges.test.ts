import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { notificationMail } from '../mail/templates.ts';
import { confirmSignup, requestSignup } from '../onboarding/signup.ts';
import { dueTrialNudges, sampleExcerpt } from './trial.ts';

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

describe('relances avec les posts d’exemple du démarrage', () => {
  const LONG = `Travailler en hauteur sans risque, ça s’apprend. ${'Nos formations préparent vos équipes au terrain. '.repeat(10)}Et chez vous ?`;

  it('« démarrage » montre le début des exemples déjà rédigés à partir du site', async () => {
    const request = await requestSignup(db, { termsAccepted: true, email: 'relance-exemples@exemple.fr', fullName: 'Exemples', orgName: 'Exemples SARL', orgKind: 'entreprise' }, START);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, START);
    if (!outcome.ok) throw new Error('inscription');
    const ws = outcome.workspaceId;
    const org = (await asSystem(db, (trx) => trx.selectFrom('workspaces').select('org_id').where('id', '=', ws).executeTakeFirstOrThrow())).org_id;
    await asSystem(db, async (trx) => {
      await trx.updateTable('organizations').set({ created_at: START, trial_ends_at: at(14 * 24) }).where('id', '=', org).execute();
      await trx
        .updateTable('workspaces')
        .set({ website: 'atelier-sur.example', sample_posts: JSON.stringify([{ body: LONG, summary: 'Travail en hauteur' }, { body: 'Court et net.', summary: 'Conseil' }]) })
        .where('id', '=', ws)
        .execute();
    });
    const [nudge] = (await dueTrialNudges(db, at(25))).filter((n) => n.orgId === org);
    expect(nudge).toMatchObject({ step: 'demarrage', hasWebsite: true });
    expect(nudge?.samples).toEqual([
      { summary: 'Travail en hauteur', excerpt: sampleExcerpt(LONG) },
      { summary: 'Conseil', excerpt: 'Court et net.' },
    ]);
    const [later] = (await dueTrialNudges(db, at(50))).filter((n) => n.orgId === org);
    expect(later).toMatchObject({ step: 'connexion' });
    expect(later?.samples).toHaveLength(2);
  });

  it('l’extrait s’arrête sur un mot, avec des points de suspension', () => {
    const excerpt = sampleExcerpt(LONG);
    expect(excerpt.length).toBeLessThanOrEqual(281);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(LONG.startsWith(excerpt.slice(0, -1))).toBe(true);
    expect(LONG.charAt(excerpt.length - 1)).toMatch(/\s/);
    expect(sampleExcerpt('  Court.  ')).toBe('Court.');
  });

  it('les e-mails citent les exemples ; sans exemples, le texte suit l’état du démarrage', () => {
    const ctx = { appUrl: 'https://app.exemple.fr', recipientName: 'Relance' };
    const samples = [{ summary: 'Travail <en> hauteur', excerpt: 'Première ligne\nDeuxième ligne…' }];
    const start = notificationMail('essai_relance', { step: 'demarrage', workspaceId: 'ws-1', hasWebsite: true, samples }, ctx);
    expect(start?.subject).toBe('Vos trois premiers posts sont prêts');
    expect(start?.text).toContain('Travail <en> hauteur\n  Première ligne\n  Deuxième ligne…');
    expect(start?.text).toContain('https://app.exemple.fr/demarrage/ws-1?etape=comptes');
    expect(start?.html).toContain('Travail &lt;en&gt; hauteur');
    expect(start?.html).not.toContain('<en>');

    const connect = notificationMail('essai_relance', { step: 'connexion', workspaceId: 'ws-1', samples }, ctx);
    expect(connect?.text).toContain('Vos posts d’exemple sont prêts');
    expect(connect?.text).toContain('Première ligne');

    const withSite = notificationMail('essai_relance', { step: 'demarrage', workspaceId: 'ws-1', hasWebsite: true, samples: [] }, ctx);
    expect(withSite?.text).not.toContain('Indiquez l’adresse de votre site');
    expect(withSite?.text).toContain('connecter votre compte LinkedIn');
    // Une charge abîmée n'est pas citée.
    const broken = notificationMail('essai_relance', { step: 'connexion', workspaceId: 'ws-1', samples: [{ summary: 3 }, 'texte'] }, ctx);
    expect(broken?.text).toContain('Rostra ne peut rien publier tant qu’aucun compte LinkedIn n’est connecté.');
  });
});
