/**
 * Chacun comprend son rôle, et personne ne déclenche un coût ou une connexion par mégarde
 * (X1-02, X2-03 à X2-06, X2-08).
 */
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { FakeLinkedInOAuth, FakeLinkedInPages, type LinkedInOAuth, type MemberProfile, PAGE_SCOPES, type TokenSet } from '@posts-auto/linkedin';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FEATURE_BY_AGENCY, PAUSED_BY_AGENCY, assertAiAllowed } from '../billing/allowance.ts';
import { requirePlanFeature } from '../billing/entitlements.ts';
import { hidesAgencyBilling } from '../billing/subscriptions.ts';
import { ForbiddenError, RefusedError } from '../errors.ts';
import { notificationMail } from '../mail/templates.ts';
import { describeNotification } from '../notifications/notification-center.ts';
import { assignValidator, getOnboarding, inviteValidator, postsAwaitingOthers, validateAccountsMyself } from '../onboarding/onboarding.ts';
import { requestGeneration } from '../planning/generation.ts';
import { getPostDetail } from '../posts/post-queries.ts';
import { firstSubmission, inviteMember, inviteToConnect, setAccountPaused, setDelegates } from '../workspaces/members.ts';
import { type TokenEncryptor, connectProfile, disconnectAccount } from './accounts.ts';
import { connectionApproval, connectionHolder, decideConnectionRequest, listConnectionRequests, requestConnectionApproval, shouldOfferProfile } from './connection-approval.ts';
import { type TokenCrypto, confirmPageConnection, pendingPageConnection, startPageConnection } from './pages.ts';

let db: Database;
const NOW = new Date('2026-11-20T10:00:00Z');
const later = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);
let sequence = 0;

class StubOAuth implements LinkedInOAuth {
  readonly clientId = 'app-a';
  authorizationUrl(): string {
    return 'https://linkedin.example/auth';
  }
  async exchangeCode(code: string, now: Date): Promise<TokenSet> {
    return { accessToken: `AT-${code}`, expiresAt: new Date(now.getTime() + 60 * 86_400_000), refreshToken: null, refreshExpiresAt: null, scopes: ['openid', 'profile', 'w_member_social'] };
  }
  async refresh(): Promise<TokenSet> {
    throw new Error('non utilisé');
  }
  async memberProfile(accessToken: string): Promise<MemberProfile> {
    const sub = accessToken.replace(/^AT-/, '');
    return { sub, urn: `urn:li:person:${sub}`, name: `Profil ${sub}`, pictureUrl: null };
  }
}
const oauth = new StubOAuth();
const cipher: TokenEncryptor & TokenCrypto = {
  encrypt: (plaintext, boundTo) => Buffer.from(`${boundTo}|${plaintext}`),
  decrypt: (payload, boundTo) => {
    const [bound, ...rest] = Buffer.from(payload).toString().split('|');
    if (bound !== boundTo) throw new Error('lié à un autre destinataire');
    return rest.join('|');
  },
};
const connect = (userId: string, workspaceId: string, code = `c${(sequence += 1)}x${Date.now()}`) => connectProfile(db, { oauth, cipher }, { userId, workspaceId, code, aiLearning: false }, NOW);

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

async function subscribe(orgId: string, plan = 'agence') {
  await asSystem(db, (trx) =>
    trx
      .insertInto('subscriptions')
      .values({ org_id: orgId, plan_key: plan, stripe_subscription_id: `sub_${orgId}`, status: 'active', billing_interval: 'month', quantity: 2, current_period_start: new Date('2026-11-01T00:00:00Z'), current_period_end: new Date('2026-12-01T00:00:00Z') })
      .execute(),
  );
}

/** Une agence abonnée, un client, un contact contributeur. */
async function paidAgency() {
  const org = await createOrganization(db, { kind: 'agence', name: 'Agence Lumen' });
  const ws = org.workspaceIds[0] as string;
  await subscribe(org.orgId);
  const contact = await createUser(db, 'contact');
  await addMember(db, ws, contact, 'contributor');
  return { ...org, ws, contact };
}

const accountCount = (ws: string) =>
  asSystem(db, async (trx) => (await trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', ws).where('status', '<>', 'revoked').execute()).length);
const notes = (userId: string, kind: string) => asSystem(db, (trx) => trx.selectFrom('notifications').select(['channel', 'payload']).where('user_id', '=', userId).where('kind', '=', kind).execute());
const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error instanceof RefusedError ? error.code : error));

describe('X2-03 : un contact ne fait pas monter la facture de l’agence', () => {
  it('sans accord, la connexion est refusée et aucun compte n’est ajouté', async () => {
    const { ws, contact } = await paidAgency();
    expect(await connectionApproval(db, contact, ws)).toEqual({ required: true, requested: false });
    expect(await refusal(connect(contact, ws))).toBe('accord_agence_requis');
    expect(await accountCount(ws)).toBe(0);
  });

  it('demander prévient le propriétaire une fois par jour ; il décide, le contact connecte une seule fois', async () => {
    const { ws, contact, ownerId } = await paidAgency();
    expect(await requestConnectionApproval(db, contact, ws, NOW)).toBe(true);
    expect(await requestConnectionApproval(db, contact, ws, later(1))).toBe(true);
    const sent = await notes(ownerId, 'limite_comptes');
    expect(sent.map((n) => n.channel).sort()).toEqual(['email', 'in_app']);
    expect(sent[0]?.payload).toMatchObject({ reason: 'accord', memberId: contact });
    expect(await connectionApproval(db, contact, ws)).toEqual({ required: true, requested: true });
    expect((await listConnectionRequests(db, ownerId, ws)).map((r) => r.userId)).toEqual([contact]);

    await decideConnectionRequest(db, ownerId, ws, contact, true, later(2));
    expect(await listConnectionRequests(db, ownerId, ws)).toEqual([]);
    expect((await notes(contact, 'connexion_autorisee')).map((n) => n.payload)).toContainEqual(expect.objectContaining({ approved: true }));
    await connect(contact, ws, `accord${ws}`);
    expect(await accountCount(ws)).toBe(1);
    // L'accord est consommé : un autre profil LinkedIn redemande.
    expect(await refusal(connect(contact, ws, `autre${ws}`))).toBe('accord_agence_requis');
    expect(await accountCount(ws)).toBe(1);
  });

  it('renouveler sa connexion reste possible ; revenir après une déconnexion redemande l’accord', async () => {
    const { ws, contact, ownerId } = await paidAgency();
    await requestConnectionApproval(db, contact, ws, NOW);
    await decideConnectionRequest(db, ownerId, ws, contact, true, NOW);
    const code = `renouvelle${ws}`;
    const { accountId } = await connect(contact, ws, code);
    await asSystem(db, (trx) => trx.updateTable('social_accounts').set({ status: 'expired' }).where('id', '=', accountId).execute());
    expect((await connect(contact, ws, code)).reconnected).toBe(true);
    await disconnectAccount(db, contact, accountId, NOW);
    expect(await refusal(connect(contact, ws, code))).toBe('accord_agence_requis');
  });

  it('seul le propriétaire décide, et un refus est dit au contact', async () => {
    const { ws, contact, ownerId } = await paidAgency();
    const admin = await createUser(db, 'chargee');
    await addMember(db, ws, admin, 'admin');
    await requestConnectionApproval(db, contact, ws, NOW);
    await expect(decideConnectionRequest(db, admin, ws, contact, true, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await listConnectionRequests(db, admin, ws)).toEqual([]);
    await decideConnectionRequest(db, ownerId, ws, contact, false, NOW);
    expect(await connectionApproval(db, contact, ws)).toEqual({ required: true, requested: false });
    expect((await notes(contact, 'connexion_autorisee')).map((n) => n.payload)).toContainEqual(expect.objectContaining({ approved: false }));
  });

  it('un administrateur de l’espace ne peut pas ajouter de page sans accord, et un accord vaut pour une page', async () => {
    const { ws, ownerId } = await paidAgency();
    const admin = await createUser(db, 'chargee');
    await addMember(db, ws, admin, 'admin');
    const linkedin = new FakeLinkedInOAuth('http://localhost/retour');
    const pages = new FakeLinkedInPages();
    const start = async (state: string) => {
      const code = new URL(linkedin.authorizationUrl(state, PAGE_SCOPES)).searchParams.get('code') as string;
      return startPageConnection(db, { oauth: linkedin, pages, cipher }, { userId: admin, workspaceId: ws, code }, NOW);
    };
    const pendingId = await start(`etat-${ws}`);
    const urns = ((await pendingPageConnection(db, admin, ws, pendingId, NOW)) ?? []).map((page) => page.urn);
    expect(urns.length).toBeGreaterThan(1);
    expect(await refusal(confirmPageConnection(db, cipher, { userId: admin, workspaceId: ws, pendingId, urns: urns.slice(0, 1) }, NOW))).toBe('accord_agence_requis');
    await requestConnectionApproval(db, admin, ws, NOW);
    await decideConnectionRequest(db, ownerId, ws, admin, true, NOW);
    expect(await refusal(confirmPageConnection(db, cipher, { userId: admin, workspaceId: ws, pendingId, urns }, NOW))).toBe('accord_agence_requis');
    expect(await accountCount(ws)).toBe(0);
    expect(await confirmPageConnection(db, cipher, { userId: admin, workspaceId: ws, pendingId, urns: urns.slice(0, 1) }, NOW)).toBe(1);
    expect(await accountCount(ws)).toBe(1);
  });

  it('un administrateur qui a déjà son profil peut demander une page, et renouveler une page existante sans accord', async () => {
    const { ws, ownerId } = await paidAgency();
    const admin = await createUser(db, 'chargee');
    await addMember(db, ws, admin, 'admin');
    await createAccount(db, ws, { holder_user_id: admin });
    expect(await connectionApproval(db, admin, ws)).toEqual({ required: false, requested: false });
    expect(await connectionApproval(db, admin, ws, 'page')).toEqual({ required: true, requested: false });
    expect(await requestConnectionApproval(db, admin, ws, NOW, 'page')).toBe(true);
    expect(await connectionApproval(db, admin, ws, 'page')).toEqual({ required: true, requested: true });
    expect((await listConnectionRequests(db, ownerId, ws)).map((r) => r.userId)).toEqual([admin]);

    const linkedin = new FakeLinkedInOAuth('http://localhost/retour');
    const pages = new FakeLinkedInPages();
    const code = new URL(linkedin.authorizationUrl(`renouvelle-${ws}`, PAGE_SCOPES)).searchParams.get('code') as string;
    const pendingId = await startPageConnection(db, { oauth: linkedin, pages, cipher }, { userId: admin, workspaceId: ws, code }, NOW);
    const urn = ((await pendingPageConnection(db, admin, ws, pendingId, NOW)) ?? [])[0]?.urn as string;
    await createAccount(db, ws, { kind: 'page', holder_user_id: null, external_urn: urn, status: 'expired' });
    expect(await confirmPageConnection(db, cipher, { userId: admin, workspaceId: ws, pendingId, urns: [urn] }, NOW)).toBe(1);
    expect(await connectionApproval(db, admin, ws, 'page')).toEqual({ required: true, requested: true });
  });

  it('reprendre un compte arrêté le remet sur la facture : le propriétaire le décide', async () => {
    const { ws, ownerId } = await paidAgency();
    const admin = await createUser(db, 'chargee');
    await addMember(db, ws, admin, 'admin');
    const account = await createAccount(db, ws, { kind: 'page', holder_user_id: null, status: 'connected' });
    await asSystem(db, (trx) => trx.insertInto('social_tokens').values({ account_id: account, workspace_id: ws, oauth_client_id: 'app-a', access_token_enc: Buffer.from('x'), scopes: [], expires_at: later(24 * 30) }).execute());
    expect(await setAccountPaused(db, admin, account, true, NOW)).toBe('paused');
    expect(await refusal(setAccountPaused(db, admin, account, false, NOW))).toBe('accord_agence_requis');
    const status = await asSystem(db, async (trx) => (await trx.selectFrom('social_accounts').select('status').where('id', '=', account).executeTakeFirstOrThrow()).status);
    expect(status).toBe('paused');
    expect(await setAccountPaused(db, ownerId, account, false, NOW)).toBe('connected');
  });

  it('rien ne change pour le propriétaire, pendant l’essai, ni dans une entreprise', async () => {
    const paid = await paidAgency();
    await connect(paid.ownerId, paid.ws);
    const trial = await createOrganization(db, { kind: 'agence' });
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: later(240) }).where('id', '=', trial.orgId).execute());
    const trialContact = await createUser(db, 'contact-essai');
    await addMember(db, trial.workspaceIds[0] as string, trialContact, 'contributor');
    await connect(trialContact, trial.workspaceIds[0] as string);
    const company = await createOrganization(db);
    await subscribe(company.orgId, 'essentiel');
    const member = await createUser(db, 'salarie');
    await addMember(db, company.workspaceIds[0] as string, member, 'contributor');
    await connect(member, company.workspaceIds[0] as string);
    expect(await accountCount(company.workspaceIds[0] as string)).toBe(1);
  });

  it('le bandeau n’est pas proposé à qui valide déjà une page, ni à un contact sans accord', async () => {
    const { ws, contact, ownerId } = await paidAgency();
    expect(await shouldOfferProfile(db, contact, ws)).toBe(false);
    await requestConnectionApproval(db, contact, ws, NOW);
    await decideConnectionRequest(db, ownerId, ws, contact, true, NOW);
    expect(await shouldOfferProfile(db, contact, ws)).toBe(true);
    const page = await createAccount(db, ws, { kind: 'page', holder_user_id: null });
    await setDelegates(db, ownerId, page, [contact], NOW);
    expect(await shouldOfferProfile(db, contact, ws)).toBe(false);
  });
});

describe('X2-05 : sur l’espace d’un client, le profil connecté est celui du client', () => {
  it('l’agence n’est pas invitée à rattacher son propre profil, et on lui dit à qui il appartient', async () => {
    const { ws, ownerId, contact } = await paidAgency();
    expect(await shouldOfferProfile(db, ownerId, ws)).toBe(false);
    expect(await connectionHolder(db, ownerId, ws)).toMatchObject({ agencyClient: true, confirmHolder: true });
    expect(await connectionHolder(db, contact, ws)).toMatchObject({ agencyClient: true, confirmHolder: false });
    await createAccount(db, ws, { holder_user_id: ownerId, status: 'expired' });
    expect(await connectionHolder(db, ownerId, ws)).toMatchObject({ confirmHolder: false });
    const company = await createOrganization(db);
    expect(await connectionHolder(db, company.ownerId, company.workspaceIds[0] as string)).toMatchObject({ agencyClient: false, confirmHolder: false });
  });

  it('invité par le propriétaire, le client connecte son profil sans autre accord', async () => {
    const { ws, ownerId } = await paidAgency();
    const invited = await inviteToConnect(db, ownerId, ws, { email: `client-${ws}@exemple.test`, fullName: 'Marie Client' }, NOW);
    expect(await connectionApproval(db, invited.userId, ws)).toEqual({ required: false, requested: false });
    const onboarding = await getOnboarding(db, ownerId, ws, NOW);
    expect(onboarding.agencyClient).toBe(true);
    expect(onboarding.invitedHolders.map((person) => person.name)).toEqual(['Marie Client']);
    // L'agence prépare la ligne éditoriale sans attendre le client.
    expect(onboarding.current).toBe('entreprise');
    await asSystem(db, (trx) => trx.updateTable('workspaces').set({ sector: 'Conseil', company_size: '1-9' }).where('id', '=', ws).execute());
    expect((await getOnboarding(db, ownerId, ws, NOW)).current).toBe('ligne');
    await connect(invited.userId, ws);
    expect((await getOnboarding(db, ownerId, ws, NOW)).invitedHolders).toEqual([]);
    expect(await connectionApproval(db, invited.userId, ws)).toEqual({ required: false, requested: false });
  });

  it('invité par une collaboratrice, le client attend la décision du propriétaire', async () => {
    const { ws, ownerId } = await paidAgency();
    const admin = await createUser(db, 'chargee');
    await addMember(db, ws, admin, 'admin');
    const invited = await inviteToConnect(db, admin, ws, { email: `attend-${ws}@exemple.test` }, NOW);
    expect(await connectionApproval(db, invited.userId, ws)).toEqual({ required: true, requested: true });
    expect((await listConnectionRequests(db, ownerId, ws)).map((r) => r.userId)).toEqual([invited.userId]);
  });

  it('on ne s’invite pas soi-même à la place du client', async () => {
    const { ws, ownerId } = await paidAgency();
    const email = await asSystem(db, async (trx) => (await trx.selectFrom('users').select('email').where('id', '=', ownerId).executeTakeFirstOrThrow()).email);
    expect(await refusal(inviteToConnect(db, ownerId, ws, { email: email.toUpperCase() }, NOW))).toBe('invitation_soi_meme');
  });
});

describe('X2-04 : à l’étape 4, on invite directement la personne qui valide', () => {
  async function pageWithoutValidator() {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const assistant = await createUser(db, 'assistante');
    await addMember(db, ws, assistant, 'admin');
    const account = await createAccount(db, ws, { kind: 'page', holder_user_id: null, display_name: 'Page PME' });
    await asSystem(db, (trx) => trx.insertInto('account_profiles').values({ account_id: account, workspace_id: ws, usual_slots: JSON.stringify([{ weekday: 2, time: '09:00' }]) }).execute());
    return { ...org, ws, assistant, account };
  }
  const needsValidator = async (userId: string, ws: string) => (await getOnboarding(db, userId, ws, NOW)).accountsToFinish.some((account) => account.needsValidator);

  it('une invitation par e-mail crée la personne et la nomme validatrice en une action', async () => {
    const { ws, assistant, account } = await pageWithoutValidator();
    expect(await needsValidator(assistant, ws)).toBe(true);
    const invited = await inviteValidator(db, assistant, ws, { email: `sophie-${ws}@exemple.test`, fullName: 'Sophie Dirigeante' }, NOW);
    expect(await needsValidator(assistant, ws)).toBe(false);
    const row = await asSystem(db, async (trx) => ({
      delegate: await trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', account).execute(),
      member: await trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', ws).where('user_id', '=', invited.userId).executeTakeFirstOrThrow(),
    }));
    expect(row.delegate.map((d) => d.user_id)).toEqual([invited.userId]);
    expect(row.member.role).toBe('contributor');
  });

  it('un membre existant se choisit ; un lecteur ne peut pas valider', async () => {
    const { ws, assistant } = await pageWithoutValidator();
    const reader = await createUser(db, 'lecteur');
    await addMember(db, ws, reader, 'viewer');
    const colleague = await createUser(db, 'collegue');
    await addMember(db, ws, colleague, 'contributor');
    const candidates = (await getOnboarding(db, assistant, ws, NOW)).validatorCandidates.map((person) => person.id);
    expect(candidates).toContain(colleague);
    expect(candidates).not.toContain(reader);
    expect(await refusal(assignValidator(db, assistant, ws, reader, NOW))).toBe('delegue_lecteur');
    expect(await assignValidator(db, assistant, ws, colleague, NOW)).toBe(1);
    expect(await needsValidator(assistant, ws)).toBe(false);
  });

  it('un contributeur ne peut pas désigner de validateur', async () => {
    const { ws } = await pageWithoutValidator();
    const contributor = await createUser(db, 'contributeur');
    await addMember(db, ws, contributor, 'contributor');
    await expect(inviteValidator(db, contributor, ws, { email: `x-${ws}@exemple.test` }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(assignValidator(db, contributor, ws, contributor, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('« Je valide moi-même » fonctionne toujours, y compris pour un propriétaire hors de l’espace', async () => {
    const { ws, ownerId } = await pageWithoutValidator();
    expect(await validateAccountsMyself(db, ownerId, ws, NOW)).toBe(1);
    expect(await needsValidator(ownerId, ws)).toBe(false);
  });
});

describe('X2-06 : qui prépare sait qui décide', () => {
  async function team() {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const assistant = await createUser(db, 'assistante');
    await addMember(db, ws, assistant, 'admin');
    const sophie = await createUser(db, 'sophie');
    await addMember(db, ws, sophie, 'contributor');
    await asSystem(db, (trx) => trx.updateTable('users').set({ full_name: 'Sophie Dirigeante' }).where('id', '=', sophie).execute());
    const account = await createAccount(db, ws, { kind: 'page', holder_user_id: null });
    await setDelegates(db, org.ownerId, account, [sophie], NOW);
    const post = await createPost(db, ws, account);
    return { ...org, ws, assistant, sophie, account, post };
  }

  it('la fiche du post nomme la personne qui décide, à celle qui ne décide pas', async () => {
    const { assistant, sophie, post } = await team();
    expect((await getPostDetail(db, assistant, post, NOW)).waitingFor).toEqual(['Sophie Dirigeante']);
    expect((await getPostDetail(db, sophie, post, NOW)).waitingFor).toBeNull();
  });

  it('un propriétaire titulaire est nommé, même s’il n’est pas membre de l’espace', async () => {
    const { ws, ownerId, assistant } = await team();
    await asSystem(db, (trx) => trx.updateTable('users').set({ full_name: 'Paul Gérant' }).where('id', '=', ownerId).execute());
    const own = await createAccount(db, ws, { holder_user_id: ownerId });
    const post = await createPost(db, ws, own);
    expect((await getPostDetail(db, assistant, post, NOW)).waitingFor).toEqual(['Paul Gérant']);
  });

  it('le démarrage compte les posts qui attendent quelqu’un d’autre', async () => {
    const { ws, assistant, sophie } = await team();
    expect(await postsAwaitingOthers(db, assistant, ws)).toEqual({ count: 1, deciders: ['Sophie Dirigeante'] });
    expect(await postsAwaitingOthers(db, sophie, ws)).toEqual({ count: 0, deciders: [] });
  });

  it('l’e-mail et la notification ne demandent pas de valider à qui ne le peut pas', () => {
    const payload = { workspaceId: 'w1', runId: 'r1', created: 4, first: true, firstPostId: 'p1', preparer: true, waitingFor: ['Sophie Dirigeante'] };
    const mail = notificationMail('generation_terminee', payload, { appUrl: 'https://app.test', recipientName: 'Nadia', timeZone: 'Europe/Paris', now: NOW });
    expect(mail?.text).toContain('4 posts attendent la validation de Sophie Dirigeante');
    expect(mail?.text).not.toMatch(/Valider mon premier post/);
    expect(describeNotification('generation_terminee', payload)).toEqual({ title: '4 posts attendent la validation de Sophie Dirigeante', href: '/planning/w1' });
  });
});

describe('X2-08 : un double clic n’invite qu’une fois', () => {
  it('le même jeton ne refait rien et rend la même réponse', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const input = { email: `double-${ws}@exemple.test`, role: 'contributor' as const, submission: '11111111-1111-4111-8111-111111111111' };
    const first = await inviteMember(db, org.ownerId, ws, input, NOW);
    const second = await inviteMember(db, org.ownerId, ws, input, NOW);
    expect(first).toMatchObject({ alreadyMember: false, repeated: false });
    expect(second).toEqual({ ...first, repeated: true });
    const third = await inviteMember(db, org.ownerId, ws, { ...input, submission: '22222222-2222-4222-8222-222222222222' }, NOW);
    expect(third).toMatchObject({ alreadyMember: true, repeated: false });
  });

  it('deux envois simultanés : une seule personne, un seul premier envoi', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const input = { email: `simultane-${ws}@exemple.test`, role: 'contributor' as const, submission: '33333333-3333-4333-8333-333333333333' };
    const results = await Promise.all([inviteMember(db, org.ownerId, ws, input, NOW), inviteMember(db, org.ownerId, ws, input, NOW)]);
    expect(results.filter((result) => !result.repeated)).toHaveLength(1);
  });

  it('renvoyer une invitation : un seul envoi par formulaire', async () => {
    const org = await createOrganization(db);
    const token = '44444444-4444-4444-8444-444444444444';
    expect(await firstSubmission(db, org.ownerId, 'invitation-renvoi', token, { m: 1 }, NOW)).toBe(true);
    expect(await firstSubmission(db, org.ownerId, 'invitation-renvoi', token, { m: 1 }, NOW)).toBe(false);
  });
});

describe('X1-02 : rien sur la formule de l’agence pour son client', () => {
  async function endedTrial() {
    const org = await createOrganization(db, { kind: 'agence' });
    const ws = org.workspaceIds[0] as string;
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: later(-24) }).where('id', '=', org.orgId).execute());
    const contact = await createUser(db, 'contact');
    await addMember(db, ws, contact, 'admin');
    return { ...org, ws, contact };
  }

  it('IA en pause : le contact lit le motif neutre, le propriétaire le vrai motif', async () => {
    const { ws, contact, ownerId } = await endedTrial();
    const toContact = await assertAiAllowed(db, contact, ws, NOW).catch((error: RefusedError) => error);
    expect(toContact).toMatchObject({ code: 'redaction_en_pause', message: PAUSED_BY_AGENCY });
    expect(await refusal(assertAiAllowed(db, ownerId, ws, NOW))).toBe('ia_non_incluse');
  });

  it('limite atteinte depuis un onglet ouvert : le contact lit le motif neutre', async () => {
    const { ws, contact, ownerId } = await endedTrial();
    await createAccount(db, ws);
    await asSystem(db, (trx) => trx.insertInto('editorial_lines').values({ workspace_id: ws, version: 1, is_current: true, positioning: 'p', offers: 'o', audiences: 'a', rules: '{}' }).execute());
    expect(await refusal(requestGeneration(db, contact, ws, NOW))).toBe('redaction_en_pause');
    expect(await refusal(requestGeneration(db, ownerId, ws, NOW))).toBe('redaction_quota');
  });

  it('fonction hors formule : le contact ne lit pas qu’il faut en changer', async () => {
    const { ws, contact, ownerId } = await endedTrial();
    const toContact = await asSystem(db, (trx) => requirePlanFeature(trx, contact, ws, 'canva', NOW)).catch((error: RefusedError) => error);
    expect(toContact).toMatchObject({ code: 'fonction_par_agence', message: FEATURE_BY_AGENCY });
    expect(await refusal(asSystem(db, (trx) => requirePlanFeature(trx, ownerId, ws, 'canva', NOW)))).toBe('formule_insuffisante');
  });

  it('une adresse saisie est jugée selon l’espace ou le post qu’elle désigne', async () => {
    const { ws, contact, ownerId } = await endedTrial();
    const account = await createAccount(db, ws);
    const post = await createPost(db, ws, account);
    expect(await hidesAgencyBilling(db, contact, ws)).toBe(true);
    expect(await hidesAgencyBilling(db, contact, post)).toBe(true);
    expect(await hidesAgencyBilling(db, contact, null)).toBe(true);
    expect(await hidesAgencyBilling(db, ownerId, ws)).toBe(false);
    const company = await createOrganization(db);
    const employee = await createUser(db, 'salarie');
    await addMember(db, company.workspaceIds[0] as string, employee, 'editor');
    expect(await hidesAgencyBilling(db, employee, company.workspaceIds[0] as string)).toBe(false);
    expect(await hidesAgencyBilling(db, employee, null)).toBe(false);
  });
});
