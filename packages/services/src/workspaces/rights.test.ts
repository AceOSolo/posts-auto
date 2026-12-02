import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import type { LinkedInOAuth, MemberProfile, TokenSet } from '@posts-auto/linkedin';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectProfile, requireCanConnectProfile } from '../accounts/accounts.ts';
import { confirmEmailChange, myIdentity, ownershipCandidates, pendingEmailChange, requestEmailChange, transferOwnership, updateMyName } from '../accounts/identity.ts';
import { requireCanConnectPages } from '../accounts/pages.ts';
import { INVITATION_LINK_DAYS, consumeLoginLink, issueInvitationLink } from '../auth/auth.ts';
import { confirmDeviceChange, confirmTotpSetup, pendingDeviceChange, regenerateRecoveryCodes, remainingRecoveryCodes, startDeviceChange, startTotpSetup, totpCode, verifySessionMfa } from '../auth/totp.ts';
import { openSession } from '../auth/auth.ts';
import { billingOverview } from '../billing/subscriptions.ts';
import { ForbiddenError } from '../errors.ts';
import { confirmSignup, requestSignup } from '../onboarding/signup.ts';
import { decidePost } from '../posts/post-actions.ts';
import { monthlyOverview, monthlyReportData, parisMonth } from '../reporting/monthly.ts';
import { statsVisibleAccounts, workspaceRole } from '../access.ts';
import { TERMS_VERSIONS, termsAcceptances } from '../rgpd/terms.ts';
import { askHolderToReconnect, changeMemberRole, invitationTarget, inviteMember, listMembers, memberRemovalImpact, removeMember, setDelegates } from './members.ts';

let db: Database;
const NOW = new Date('2026-11-23T10:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);
const cipher = {
  encrypt: (plaintext: string, boundTo: string) => Buffer.from(`${boundTo}|${plaintext}`),
  decrypt: (payload: Uint8Array, boundTo: string) => {
    const [bound, plaintext] = Buffer.from(payload).toString().split('|');
    if (bound !== boundTo) throw new Error('lié à une autre personne');
    return plaintext as string;
  },
};

class StubOAuth implements LinkedInOAuth {
  readonly clientId = 'app-a';
  calls = 0;
  authorizationUrl(): string {
    return 'https://linkedin.example/auth';
  }
  async exchangeCode(code: string, now: Date): Promise<TokenSet> {
    this.calls += 1;
    return { accessToken: `AT-${code}`, expiresAt: new Date(now.getTime() + 60 * 86_400_000), refreshToken: null, refreshExpiresAt: null, scopes: ['w_member_social'] };
  }
  async refresh(): Promise<TokenSet> {
    throw new Error('non utilisé');
  }
  async memberProfile(accessToken: string): Promise<MemberProfile> {
    const sub = accessToken.replace(/^AT-/, '');
    return { sub, urn: `urn:li:person:${sub}`, name: sub, pictureUrl: null };
  }
}

const emailOf = async (id: string) => (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', id).executeTakeFirstOrThrow())).email;

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

describe('cloisonnement des clients d’une agence (ROL-02)', () => {
  it('un membre d’un client ne voit ni le nom ni l’usage des autres clients', async () => {
    const org = await createOrganization(db, { kind: 'agence', workspaces: 2 });
    const [alpha, beta] = org.workspaceIds as [string, string];
    await asSystem(db, async (trx) => {
      await trx.updateTable('workspaces').set({ name: 'Client Alpha' }).where('id', '=', alpha).execute();
      await trx.updateTable('workspaces').set({ name: 'Client Bêta' }).where('id', '=', beta).execute();
    });
    await createAccount(db, alpha);
    await createAccount(db, alpha);
    await createAccount(db, beta);
    for (const role of ['viewer', 'admin'] as const) {
      const person = await createUser(db, `client-${role}`);
      await addMember(db, beta, person, role);
      const overview = await billingOverview(db, person, beta, NOW);
      expect(overview.usage.map((u) => u.workspaceName)).toEqual(['Client Bêta']);
      expect(JSON.stringify(overview)).not.toContain('Client Alpha');
      expect(overview.billableAccounts).toBe(1);
    }
    const owner = await billingOverview(db, org.ownerId, beta, NOW);
    expect(owner.usage.map((u) => u.workspaceName).sort()).toEqual(['Client Alpha', 'Client Bêta']);
    expect(owner.billableAccounts).toBe(3);
  });
});

describe('retrait d’une personne (A2-08)', () => {
  it('son profil est déconnecté, ses posts non partis sortent du circuit, les autres comptes ne bougent pas', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const leaving = await createUser(db, 'salariee');
    const staying = await createUser(db, 'collegue');
    await addMember(db, ws, leaving, 'contributor');
    await addMember(db, ws, staying, 'contributor');
    const profile = await createAccount(db, ws, { holder_user_id: leaving, status: 'connected' });
    const other = await createAccount(db, ws, { holder_user_id: staying, status: 'connected' });
    for (const account of [profile, other]) {
      await asSystem(db, (trx) => trx.insertInto('social_tokens').values({ account_id: account, workspace_id: ws, oauth_client_id: 'a', access_token_enc: Buffer.from('x'), scopes: [], expires_at: days(60), connected_by: leaving }).execute());
    }
    const validated = await createPost(db, ws, profile, { status: 'valide', scheduled_at: days(2) });
    const toValidate = await createPost(db, ws, profile, { status: 'a_valider', scheduled_at: days(3) });
    const published = await createPost(db, ws, profile, { status: 'publie', scheduled_at: days(-3), published_at: days(-3), external_post_urn: 'urn:li:share:retrait' });
    const untouched = await createPost(db, ws, other, { status: 'valide', scheduled_at: days(2) });

    expect(await memberRemovalImpact(db, org.ownerId, ws, leaving)).toEqual({ disconnected: 1, withdrawn: 2, withoutValidator: [] });
    expect(await removeMember(db, org.ownerId, ws, leaving, NOW)).toEqual({ disconnected: 1, withdrawn: 2, withoutValidator: [] });

    const statusOf = async (id: string) => (await asSystem(db, (trx) => trx.selectFrom('posts').select('status').where('id', '=', id).executeTakeFirstOrThrow())).status;
    expect(await statusOf(validated)).toBe('abandonne');
    expect(await statusOf(toValidate)).toBe('abandonne');
    expect(await statusOf(published)).toBe('publie');
    expect(await statusOf(untouched)).toBe('valide');
    const account = await asSystem(db, (trx) => trx.selectFrom('social_accounts').select(['status', 'holder_user_id']).where('id', '=', profile).executeTakeFirstOrThrow());
    expect(account).toEqual({ status: 'revoked', holder_user_id: null });
    const tokens = await asSystem(db, (trx) => trx.selectFrom('social_tokens').select('account_id').where('workspace_id', '=', ws).execute());
    expect(tokens.map((t) => t.account_id)).toEqual([other]);
  });

  it('le propriétaire retiré d’un espace garde ses droits, donc son profil', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const admin = await createUser(db, 'admin-retrait');
    await addMember(db, ws, admin, 'admin');
    const profile = await createAccount(db, ws, { holder_user_id: org.ownerId, status: 'connected' });
    await removeMember(db, admin, ws, org.ownerId, NOW).catch(() => undefined);
    expect((await asSystem(db, (trx) => trx.selectFrom('social_accounts').select('status').where('id', '=', profile).executeTakeFirstOrThrow())).status).toBe('connected');
  });
});

describe('matrice des droits : lecteur', () => {
  it('ne connecte pas de profil ; rien n’est demandé à LinkedIn', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const viewer = await createUser(db, 'lecteur');
    await addMember(db, ws, viewer, 'viewer');
    const oauth = new StubOAuth();
    await expect(requireCanConnectProfile(db, viewer, ws)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(connectProfile(db, { oauth, cipher }, { userId: viewer, workspaceId: ws, code: 'lecteur', aiLearning: false }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    expect(oauth.calls).toBe(0);
    expect(await asSystem(db, (trx) => trx.selectFrom('social_accounts').select('id').where('workspace_id', '=', ws).execute())).toEqual([]);
  });

  it('un contributeur connecte son profil ; un titulaire passé lecteur peut renouveler le sien', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const person = await createUser(db, 'contributrice');
    await addMember(db, ws, person, 'contributor');
    const oauth = new StubOAuth();
    await connectProfile(db, { oauth, cipher }, { userId: person, workspaceId: ws, code: `p-${person}`, aiLearning: false }, NOW);
    await changeMemberRole(db, org.ownerId, ws, person, 'viewer', NOW);
    await expect(connectProfile(db, { oauth, cipher }, { userId: person, workspaceId: ws, code: `p-${person}`, aiLearning: false }, NOW)).resolves.toMatchObject({ reconnected: true });
  });

  it('pages : réservées au propriétaire et aux administrateurs, vérifié avant LinkedIn', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    for (const role of ['viewer', 'contributor', 'editor'] as const) {
      const person = await createUser(db, `pages-${role}`);
      await addMember(db, ws, person, role);
      await expect(requireCanConnectPages(db, person, ws)).rejects.toBeInstanceOf(ForbiddenError);
    }
    const admin = await createUser(db, 'pages-admin');
    await addMember(db, ws, admin, 'admin');
    await expect(requireCanConnectPages(db, admin, ws)).resolves.toBeUndefined();
    await expect(requireCanConnectPages(db, org.ownerId, ws)).resolves.toBeUndefined();
  });

  it('ne peut pas être désigné validateur ; une délégation ancienne ne lui permet pas de valider', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const viewer = await createUser(db, 'direction');
    const editor = await createUser(db, 'com');
    await addMember(db, ws, viewer, 'viewer');
    await addMember(db, ws, editor, 'editor');
    const account = await createAccount(db, ws);
    await expect(setDelegates(db, org.ownerId, account, [viewer], NOW)).rejects.toMatchObject({ code: 'delegue_lecteur' });
    await asSystem(db, (trx) => trx.insertInto('account_delegates').values({ account_id: account, workspace_id: ws, user_id: viewer }).execute());
    const post = await createPost(db, ws, account, { status: 'a_valider' });
    await expect(decidePost(db, viewer, post, { type: 'validate' }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await asSystem(db, (trx) => trx.selectFrom('posts').select('status').where('id', '=', post).executeTakeFirstOrThrow())).status).toBe('a_valider');

    await setDelegates(db, org.ownerId, account, [editor], NOW);
    await changeMemberRole(db, org.ownerId, ws, editor, 'viewer', NOW);
    expect(await asSystem(db, (trx) => trx.selectFrom('account_delegates').select('user_id').where('account_id', '=', account).execute())).toEqual([]);
  });
});

describe('statistiques nominatives (matrice 3.3, A4-06, A5-17)', () => {
  let ws: string;
  let ownerId: string;
  const people = { holder: '', delegate: '', viewer: '', contributor: '', editor: '' };
  let profile: string;
  let page: string;
  const at = new Date('2026-11-10T10:00:00Z');

  beforeAll(async () => {
    const org = await createOrganization(db);
    ws = org.workspaceIds[0] as string;
    ownerId = org.ownerId;
    for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createUser(db, `stats-${name}`);
    await addMember(db, ws, people.holder, 'contributor');
    await addMember(db, ws, people.delegate, 'editor');
    await addMember(db, ws, people.viewer, 'viewer');
    await addMember(db, ws, people.contributor, 'contributor');
    await addMember(db, ws, people.editor, 'editor');
    profile = await createAccount(db, ws, { holder_user_id: people.holder, display_name: 'Jean-Pierre Martin' });
    page = await createAccount(db, ws, { kind: 'page', display_name: 'Page Société' });
    await setDelegates(db, ownerId, profile, [people.delegate], NOW);
    const stat = (postId: string, impressions: number) => asSystem(db, (trx) => trx.insertInto('post_stats').values({ post_id: postId, workspace_id: ws, day_offset: 7, impressions, reactions: 5, comments: 1, shares: 1 }).execute());
    await stat(await createPost(db, ws, profile, { status: 'publie', scheduled_at: at, published_at: at, external_post_urn: 'urn:li:share:stats-profil' }), 7777);
    await stat(await createPost(db, ws, page, { status: 'publie', scheduled_at: new Date(at.getTime() + 3_600_000), published_at: new Date(at.getTime() + 3_600_000), external_post_urn: 'urn:li:share:stats-page' }), 4760);
    await asSystem(db, (trx) =>
      trx
        .insertInto('account_followers')
        .values([
          { account_id: profile, workspace_id: ws, captured_on: '2026-11-05', followers: 1200 },
          { account_id: page, workspace_id: ws, captured_on: '2026-11-05', followers: 300 },
        ])
        .execute(),
    );
  });

  const impressions = async (userId: string) => (await monthlyOverview(db, userId, ws, new Date('2026-11-20T10:00:00Z'))).totals.impressions;

  it('lecteur : les pages, jamais les profils', async () => {
    expect(await impressions(people.viewer)).toBe(4760);
    const overview = await monthlyOverview(db, people.viewer, ws, new Date('2026-11-20T10:00:00Z'));
    expect(overview.followers.map((f) => f.name)).toEqual(['Page Société']);
  });

  it('contributeur sans lien : aucune statistique', async () => {
    expect(await impressions(people.contributor)).toBe(0);
    expect((await monthlyOverview(db, people.contributor, ws, new Date('2026-11-20T10:00:00Z'))).followers).toEqual([]);
  });

  it('éditeur non délégué : les pages seulement ; délégué et titulaire voient le profil', async () => {
    expect(await impressions(people.editor)).toBe(4760);
    expect(await impressions(people.delegate)).toBe(4760 + 7777);
    expect(await impressions(people.holder)).toBe(7777);
  });

  it('propriétaire non délégué : les pages seulement', async () => {
    expect(await impressions(ownerId)).toBe(4760);
  });

  it('le rapport ne contient aucun chiffre d’un profil non autorisé', async () => {
    const { start, end } = parisMonth(at);
    const data = await asSystem(db, async (trx) => monthlyReportData(trx, ws, start, end, await statsVisibleAccounts(trx, people.viewer, ws, await workspaceRole(trx, people.viewer, ws))));
    const row = data.posts.find((p) => p.accountName === 'Jean-Pierre Martin');
    expect(row).toMatchObject({ impressions: null, reactions: null, comments: null, shares: null });
    expect(data.totals.impressions).toBe(4760);
    expect(data.followers.map((f) => f.name)).toEqual(['Page Société']);
  });
});

describe('invitations (A4-15)', () => {
  it('lien valable 7 jours pour une personne jamais connectée, à usage unique', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const invited = await inviteMember(db, org.ownerId, ws, { email: 'invitee@exemple.test', role: 'contributor' }, NOW);
    const link = await issueInvitationLink(db, invited.email, NOW);
    if (link.kind !== 'send') throw new Error(link.kind);
    expect(link.validDays).toBe(INVITATION_LINK_DAYS);
    expect((await listMembers(db, org.ownerId, ws)).members.find((m) => m.userId === invited.userId)?.invitationPending).toBe(true);
    await expect(invitationTarget(db, org.ownerId, ws, invited.userId)).resolves.toMatchObject({ email: 'invitee@exemple.test' });

    expect((await consumeLoginLink(db, link.token, days(6))).ok).toBe(true);
    expect((await consumeLoginLink(db, link.token, days(6))).ok).toBe(false);
    expect((await listMembers(db, org.ownerId, ws)).members.find((m) => m.userId === invited.userId)?.invitationPending).toBe(false);
    await expect(invitationTarget(db, org.ownerId, ws, invited.userId)).rejects.toMatchObject({ code: 'invitation_inutile' });
  });

  it('expire au-delà de 7 jours ; une personne déjà active reçoit un lien court', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const invited = await inviteMember(db, org.ownerId, ws, { email: 'tardive@exemple.test', role: 'viewer' }, NOW);
    const link = await issueInvitationLink(db, invited.email, NOW);
    if (link.kind !== 'send') throw new Error(link.kind);
    expect((await consumeLoginLink(db, link.token, days(8))).ok).toBe(false);

    const active = await createUser(db, 'active');
    await asSystem(db, (trx) => trx.updateTable('users').set({ last_login_at: days(-1) }).where('id', '=', active).execute());
    const short = await issueInvitationLink(db, await emailOf(active), NOW);
    if (short.kind !== 'send') throw new Error(short.kind);
    expect(short.validDays).toBeNull();
    expect(short.expiresAt.getTime() - NOW.getTime()).toBe(15 * 60_000);
  });

  it('seul un gestionnaire peut demander à un collègue de se reconnecter, une fois par jour', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const holder = await createUser(db, 'titulaire');
    const viewer = await createUser(db, 'obs');
    await addMember(db, ws, holder, 'contributor');
    await addMember(db, ws, viewer, 'viewer');
    const account = await createAccount(db, ws, { holder_user_id: holder, status: 'expired' });
    await expect(askHolderToReconnect(db, viewer, account, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await askHolderToReconnect(db, org.ownerId, account, NOW);
    const sent = await asSystem(db, (trx) => trx.selectFrom('notifications').select('channel').where('user_id', '=', holder).where('kind', '=', 'connexion_expiree').execute());
    expect(sent.map((n) => n.channel).sort()).toEqual(['email', 'in_app']);
    await expect(askHolderToReconnect(db, org.ownerId, account, days(0.5))).rejects.toMatchObject({ code: 'reconnexion_deja_demandee' });
  });
});

describe('identité et propriété (A4-16)', () => {
  it('le nom se corrige ; il ne peut pas être vide', async () => {
    const person = await createUser(db, 'nom');
    await updateMyName(db, person, '  Claire Durand ');
    expect((await myIdentity(db, person, NOW)).fullName).toBe('Claire Durand');
    await expect(updateMyName(db, person, '   ')).rejects.toMatchObject({ code: 'nom_requis_compte' });
  });

  it('nouvelle adresse prise en compte après confirmation seulement ; sessions fermées', async () => {
    const person = await createUser(db, 'mail');
    const old = await emailOf(person);
    await asSystem(db, (trx) => openSession(trx, person, NOW));
    const request = await requestEmailChange(db, person, 'Nouvelle.Adresse@Exemple.TEST', NOW);
    if (request.kind !== 'send') throw new Error(request.kind);
    expect(await emailOf(person)).toBe(old);
    expect((await myIdentity(db, person, NOW)).pendingEmail).toBe('nouvelle.adresse@exemple.test');
    expect(await pendingEmailChange(db, request.token, NOW)).toBe('nouvelle.adresse@exemple.test');
    expect(await confirmEmailChange(db, request.token, new Date(NOW.getTime() + 61 * 60_000))).toBeNull();

    const fresh = await requestEmailChange(db, person, 'nouvelle.adresse@exemple.test', NOW);
    if (fresh.kind !== 'send') throw new Error(fresh.kind);
    await expect(confirmEmailChange(db, fresh.token, NOW)).resolves.toMatchObject({ oldEmail: old, newEmail: 'nouvelle.adresse@exemple.test' });
    expect(await emailOf(person)).toBe('nouvelle.adresse@exemple.test');
    expect(await confirmEmailChange(db, fresh.token, NOW)).toBeNull();
    const open = await asSystem(db, (trx) => trx.selectFrom('sessions').select('id').where('user_id', '=', person).where('revoked_at', 'is', null).execute());
    expect(open).toEqual([]);
  });

  it('une adresse déjà utilisée n’est ni révélée ni attribuée', async () => {
    const first = await createUser(db, 'mail-a');
    const second = await createUser(db, 'mail-b');
    expect(await requestEmailChange(db, first, await emailOf(second), NOW)).toEqual({ kind: 'silent' });
    await expect(requestEmailChange(db, first, await emailOf(first), NOW)).rejects.toMatchObject({ code: 'email_identique' });
  });

  it('transfert de propriété à un administrateur ; l’ancien propriétaire garde l’accès', async () => {
    const org = await createOrganization(db, { workspaces: 2 });
    const [a, b] = org.workspaceIds as [string, string];
    const admin = await createUser(db, 'successeur');
    const viewer = await createUser(db, 'non-eligible');
    await addMember(db, a, admin, 'admin');
    await addMember(db, a, viewer, 'viewer');
    expect((await ownershipCandidates(db, org.ownerId, a)).map((c) => c.userId)).toEqual([admin]);
    await expect(transferOwnership(db, admin, a, admin, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(transferOwnership(db, org.ownerId, a, viewer, NOW)).rejects.toMatchObject({ code: 'proprietaire_invalide' });

    await transferOwnership(db, org.ownerId, a, admin, NOW);
    const roles = await asSystem(db, (trx) => trx.selectFrom('org_members').select(['user_id', 'role']).where('org_id', '=', org.orgId).execute());
    expect(roles.find((r) => r.user_id === admin)?.role).toBe('owner');
    expect(roles.find((r) => r.user_id === org.ownerId)?.role).toBe('member');
    for (const ws of [a, b]) expect(await asSystem(db, (trx) => workspaceRole(trx, org.ownerId, ws))).toBe('admin');
    await expect(transferOwnership(db, org.ownerId, a, admin, NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('double authentification : changer d’appareil, renouveler ses codes (A4-05)', () => {
  async function enrolled() {
    const owner = await createOrganization(db);
    const session = await asSystem(db, (trx) => openSession(trx, owner.ownerId, NOW));
    const row = await asSystem(db, (trx) => trx.selectFrom('sessions').select('id').where('user_id', '=', owner.ownerId).executeTakeFirstOrThrow());
    const { secret } = await startTotpSetup(db, cipher, owner.ownerId, NOW);
    const codes = await confirmTotpSetup(db, cipher, owner.ownerId, row.id, totpCode(secret, NOW), NOW);
    return { userId: owner.ownerId, sessionId: row.id, sessionToken: session.sessionToken, secret, codes };
  }

  it('renouvelle les codes avec un code valable ; les anciens ne marchent plus', async () => {
    const me = await enrolled();
    const at = new Date(NOW.getTime() + 60_000);
    await expect(regenerateRecoveryCodes(db, cipher, me.userId, me.sessionId, '000000', at)).rejects.toMatchObject({ code: 'code_faux' });
    const fresh = await regenerateRecoveryCodes(db, cipher, me.userId, me.sessionId, totpCode(me.secret, at), at);
    expect(fresh).toHaveLength(10);
    expect(await remainingRecoveryCodes(db, me.userId)).toBe(10);
    expect(await verifySessionMfa(db, cipher, me.sessionToken, me.codes[0] as string, new Date(at.getTime() + 60_000))).toBe('wrong');
    expect(await verifySessionMfa(db, cipher, me.sessionToken, fresh[0] as string, new Date(at.getTime() + 60_000))).toBe('ok');
  });

  it('5 codes faux sur une action sensible ferment la session', async () => {
    const me = await enrolled();
    for (let i = 0; i < 4; i += 1) await expect(regenerateRecoveryCodes(db, cipher, me.userId, me.sessionId, '000000', NOW)).rejects.toMatchObject({ code: 'code_faux' });
    await expect(regenerateRecoveryCodes(db, cipher, me.userId, me.sessionId, '000000', NOW)).rejects.toMatchObject({ code: 'code-trop-essais' });
    const row = await asSystem(db, (trx) => trx.selectFrom('sessions').select('revoked_at').where('id', '=', me.sessionId).executeTakeFirstOrThrow());
    expect(row.revoked_at).not.toBeNull();
  });

  it('change d’appareil : l’ancien marche jusqu’à la confirmation, puis seul le nouveau', async () => {
    const me = await enrolled();
    const t1 = new Date(NOW.getTime() + 90_000);
    const next = await startDeviceChange(db, cipher, me.userId, me.sessionId, totpCode(me.secret, t1), t1);
    expect(await pendingDeviceChange(db, cipher, me.userId)).toMatchObject({ secret: next.secret });

    const t2 = new Date(t1.getTime() + 90_000);
    expect(await verifySessionMfa(db, cipher, me.sessionToken, totpCode(me.secret, t2), t2)).toBe('ok');
    await expect(confirmDeviceChange(db, cipher, me.userId, '000000', t2)).rejects.toMatchObject({ code: 'code_faux' });

    const t3 = new Date(t2.getTime() + 90_000);
    const codes = await confirmDeviceChange(db, cipher, me.userId, totpCode(next.secret, t3), t3);
    expect(codes).toHaveLength(10);
    expect(await pendingDeviceChange(db, cipher, me.userId)).toBeNull();
    const t4 = new Date(t3.getTime() + 90_000);
    expect(await verifySessionMfa(db, cipher, me.sessionToken, totpCode(me.secret, t4), t4)).toBe('wrong');
    expect(await verifySessionMfa(db, cipher, me.sessionToken, totpCode(next.secret, t4), t4)).toBe('ok');
  });
});

describe('acceptation des conditions (A5-21)', () => {
  it('sans la case cochée, aucune inscription', async () => {
    expect(await requestSignup(db, { email: 'sans-case@exemple.fr', fullName: 'A', orgName: 'B', orgKind: 'entreprise', termsAccepted: false }, NOW)).toEqual({ kind: 'invalid', field: 'conditions' });
  });

  it('CGU et CGV : version, date d’acceptation et occasion conservées', async () => {
    const request = await requestSignup(db, { email: 'avec-case@exemple.fr', fullName: 'A', orgName: 'B', orgKind: 'entreprise', termsAccepted: true }, NOW, '203.0.113.7');
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const later = new Date(NOW.getTime() + 600_000);
    const outcome = await confirmSignup(db, request.token, later);
    if (!outcome.ok) throw new Error('inscription');
    const accepted = await termsAcceptances(db, outcome.session.userId);
    expect(accepted.map((a) => a.document).sort()).toEqual(['cgu', 'cgv']);
    for (const a of accepted) expect(a).toMatchObject({ version: TERMS_VERSIONS[a.document], context: 'inscription', acceptedAt: NOW });
  });
});
