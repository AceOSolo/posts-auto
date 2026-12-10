import { type Database, asSystem, asUser } from '@posts-auto/db';
import { closeTestDatabase, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consumeLoginLink, resolveSession } from '../auth/auth.ts';
import { SIGNUPS_PER_IP_PER_HOUR, TRIAL_DAYS, confirmSignup, expiredSignup, pendingSignup, renewSignup, requestSignup, workspaceOfUsedSignup } from './signup.ts';

let db: Database;
const NOW = new Date('2026-11-20T10:00:00Z');
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const input = (email: string, extra: Partial<{ fullName: string; orgName: string; orgKind: string }> = {}) => ({
  email,
  fullName: 'Camille Martin',
  orgName: 'Prévention Plus',
  orgKind: 'entreprise',
  termsAccepted: true,
  ...extra,
});
const userCount = (email: string) => asSystem(db, (trx) => trx.selectFrom('users').select('id').where('email', '=', email).execute());

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

describe('inscription en libre-service (ONB-01, ONB-02, ONB-06)', () => {
  it('refuse un champ manquant ou invalide', async () => {
    expect(await requestSignup(db, input('pas-une-adresse'), NOW)).toEqual({ kind: 'invalid', field: 'email' });
    expect(await requestSignup(db, input('a@b.fr', { fullName: '  ' }), NOW)).toEqual({ kind: 'invalid', field: 'nom' });
    expect(await requestSignup(db, input('a@b.fr', { orgName: '' }), NOW)).toEqual({ kind: 'invalid', field: 'organisation' });
    expect(await requestSignup(db, input('a@b.fr', { orgKind: 'association' }), NOW)).toEqual({ kind: 'invalid', field: 'type' });
  });

  it('ne crée rien avant la confirmation ; le clic crée la personne, l’organisation, l’espace et l’essai', async () => {
    const request = await requestSignup(db, input('  Camille@Exemple.FR '), NOW, '203.0.113.7');
    expect(request).toMatchObject({ kind: 'confirm', email: 'camille@exemple.fr', fullName: 'Camille Martin' });
    if (request.kind !== 'confirm') throw new Error(request.kind);
    expect(await userCount('camille@exemple.fr')).toEqual([]);
    // La page de confirmation lit la demande sans la consommer.
    expect(await pendingSignup(db, request.token, later(5))).toEqual({ email: 'camille@exemple.fr', orgName: 'Prévention Plus', orgKind: 'entreprise' });

    const outcome = await confirmSignup(db, request.token, later(5), { userAgent: 'test' });
    if (!outcome.ok) throw new Error('refusé');
    expect(outcome.created).toBe(true);
    const created = await asSystem(db, async (trx) => {
      const user = await trx.selectFrom('users').select(['id', 'full_name']).where('email', '=', 'camille@exemple.fr').executeTakeFirstOrThrow();
      const org = await trx
        .selectFrom('org_members as m')
        .innerJoin('organizations as o', 'o.id', 'm.org_id')
        .select(['o.id', 'o.name', 'o.kind', 'o.trial_ends_at', 'm.role'])
        .where('m.user_id', '=', user.id)
        .executeTakeFirstOrThrow();
      const workspace = await trx.selectFrom('workspaces').select(['id', 'name', 'org_id']).where('id', '=', outcome.workspaceId).executeTakeFirstOrThrow();
      const member = await trx.selectFrom('workspace_members').select('role').where('workspace_id', '=', workspace.id).where('user_id', '=', user.id).executeTakeFirst();
      return { user, org, workspace, member };
    });
    expect(created.user.full_name).toBe('Camille Martin');
    expect(created.org).toMatchObject({ name: 'Prévention Plus', kind: 'entreprise', role: 'owner' });
    expect(created.org.trial_ends_at?.getTime()).toBe(later(5).getTime() + TRIAL_DAYS * 86_400_000);
    expect(created.workspace).toMatchObject({ name: 'Prévention Plus', org_id: created.org.id });
    expect(created.member?.role).toBe('admin');
    expect(await resolveSession(db, outcome.session.sessionToken, later(6))).toMatchObject({ userId: created.user.id });
    // La personne voit son espace (RLS).
    const visible = await asUser(db, created.user.id, (trx) => trx.selectFrom('workspaces').select('id').execute());
    expect(visible.map((w) => w.id)).toEqual([outcome.workspaceId]);

    // Lien à usage unique.
    expect(await confirmSignup(db, request.token, later(7))).toEqual({ ok: false });
    expect(await pendingSignup(db, request.token, later(7))).toBeNull();
  });

  it('une agence reçoit un premier espace « Premier client » à renommer', async () => {
    const request = await requestSignup(db, input('agence@exemple.fr', { orgName: 'Agence Lumière', orgKind: 'agence' }), NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, NOW);
    if (!outcome.ok) throw new Error('refusé');
    const workspace = await asSystem(db, (trx) =>
      trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select(['w.name', 'o.kind']).where('w.id', '=', outcome.workspaceId).executeTakeFirstOrThrow(),
    );
    expect(workspace).toEqual({ name: 'Premier client', kind: 'agence' });
  });

  it('une adresse déjà inscrite reçoit un lien de connexion, pas une seconde organisation', async () => {
    await createUser(db, 'deja');
    const email = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('email', 'like', 'deja%').executeTakeFirstOrThrow())).email;
    const request = await requestSignup(db, input(email), NOW);
    expect(request.kind).toBe('login');
    if (request.kind !== 'login') throw new Error(request.kind);
    expect((await consumeLoginLink(db, request.token, NOW)).ok).toBe(true);
  });

  it('deux demandes confirmées : la seconde connecte simplement la personne', async () => {
    const first = await requestSignup(db, input('double@exemple.fr'), NOW);
    const second = await requestSignup(db, input('double@exemple.fr'), NOW);
    if (first.kind !== 'confirm' || second.kind !== 'confirm') throw new Error('demande');
    const a = await confirmSignup(db, first.token, NOW);
    const b = await confirmSignup(db, second.token, NOW);
    expect(a).toMatchObject({ ok: true, created: true });
    expect(b).toMatchObject({ ok: true, created: false });
    if (a.ok && b.ok) expect(b.workspaceId).toBe(a.workspaceId);
    expect(await userCount('double@exemple.fr')).toHaveLength(1);
  });

  it('un lien expiré ne crée rien', async () => {
    const request = await requestSignup(db, input('tard@exemple.fr'), NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    expect(await confirmSignup(db, request.token, later(61))).toEqual({ ok: false });
    expect(await userCount('tard@exemple.fr')).toEqual([]);
  });

  it('limite les demandes par adresse et par adresse IP', async () => {
    for (let i = 0; i < 5; i += 1) expect((await requestSignup(db, input('presse@exemple.fr'), NOW)).kind).toBe('confirm');
    expect(await requestSignup(db, input('presse@exemple.fr'), NOW)).toEqual({ kind: 'rate_limited' });
    for (let i = 0; i < SIGNUPS_PER_IP_PER_HOUR; i += 1) expect((await requestSignup(db, input(`robot${i}@exemple.fr`), NOW, '198.51.100.9')).kind).toBe('confirm');
    expect(await requestSignup(db, input('robot-suivant@exemple.fr'), NOW, '198.51.100.9')).toEqual({ kind: 'rate_limited' });
    expect((await requestSignup(db, input('robot-suivant@exemple.fr'), later(61), '198.51.100.9')).kind).toBe('confirm');
  });

  it('double clic sur l’envoi du formulaire : un seul lien, donc un seul e-mail (A1-14)', async () => {
    const submission = '22222222-2222-4222-8222-222222222222';
    const results = await Promise.all([requestSignup(db, { ...input('double-clic@exemple.fr'), submission }, NOW), requestSignup(db, { ...input('double-clic@exemple.fr'), submission }, NOW)]);
    expect(results.map((r) => r.kind).sort()).toEqual(['confirm', 'duplicate']);
    const rows = await asSystem(db, (trx) => trx.selectFrom('signup_requests').select('email').where('email', '=', 'double-clic@exemple.fr').execute());
    expect(rows).toHaveLength(1);
  });

  it('double clic sur « Créer mon espace » : retour au démarrage de cet espace (A1-14)', async () => {
    const request = await requestSignup(db, input('reprise-clic@exemple.fr'), NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, NOW);
    if (!outcome.ok) throw new Error('refusé');
    expect(await confirmSignup(db, request.token, NOW)).toEqual({ ok: false });
    expect(await workspaceOfUsedSignup(db, request.token, outcome.session.userId)).toBe(outcome.workspaceId);
    const other = await createUser(db, 'autre-session');
    expect(await workspaceOfUsedSignup(db, request.token, other)).toBeNull();
    expect(await workspaceOfUsedSignup(db, 'jeton-inconnu-de-la-base', outcome.session.userId)).toBeNull();
  });

  it('lien expiré : un nouveau lien sans rien ressaisir, une seule fois (A1-16)', async () => {
    const request = await requestSignup(db, input('expire@exemple.fr', { orgName: 'Atelier Expiré' }), NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    expect(await expiredSignup(db, request.token, later(30))).toBe(false);
    expect(await expiredSignup(db, request.token, later(61))).toBe(true);
    const renewed = await renewSignup(db, request.token, later(61));
    expect(renewed).toMatchObject({ kind: 'confirm', email: 'expire@exemple.fr' });
    if (renewed.kind !== 'confirm') throw new Error(renewed.kind);
    expect(await pendingSignup(db, renewed.token, later(62))).toEqual({ email: 'expire@exemple.fr', orgName: 'Atelier Expiré', orgKind: 'entreprise' });
    expect(await expiredSignup(db, request.token, later(61))).toBe(false);
    expect((await renewSignup(db, request.token, later(62))).kind).toBe('invalid');
  });

  it('lien expiré : un jeton inconnu, valide ou trop ancien ne déclenche aucun envoi', async () => {
    expect((await renewSignup(db, 'jeton-inconnu-de-la-base', NOW)).kind).toBe('invalid');
    const request = await requestSignup(db, input('encore-valable@exemple.fr'), NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    expect((await renewSignup(db, request.token, later(10))).kind).toBe('invalid');
    expect((await renewSignup(db, request.token, later(60 * 24 * 32))).kind).toBe('invalid');
  });

  it('lien expiré et limite atteinte : l’ancien lien reste utilisable', async () => {
    const request = await requestSignup(db, input('limite-expire@exemple.fr'), NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const retry = later(61);
    for (let i = 0; i < 5; i += 1) expect((await requestSignup(db, input('limite-expire@exemple.fr'), retry)).kind).toBe('confirm');
    expect((await renewSignup(db, request.token, retry)).kind).toBe('rate_limited');
    expect(await expiredSignup(db, request.token, retry)).toBe(true);
  });

  it('les demandes d’inscription sont fermées à l’application web', async () => {
    const someone = await createUser(db, 'curieux');
    await expect(asUser(db, someone, (trx) => trx.selectFrom('signup_requests').select('email').execute())).rejects.toThrow(/permission denied/);
  });
});

describe('origine de l’inscription (M16)', () => {
  const sampleRun = (website: string, company: string | null, createdAt = NOW) =>
    asSystem(db, async (trx) =>
      (await trx.insertInto('public_sample_runs').values({ ip_hash: 'h'.repeat(64), website, company, body: 'Un post d’exemple.', created_at: createdAt }).returning('id').executeTakeFirstOrThrow()).id,
    );
  const created = async (email: string, extra: Record<string, unknown>, kind = 'entreprise') => {
    const request = await requestSignup(db, { ...input(email, { orgKind: kind }), ...extra }, NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const outcome = await confirmSignup(db, request.token, later(1));
    if (!outcome.ok) throw new Error('confirmation');
    return asSystem(db, (trx) =>
      trx
        .selectFrom('workspaces as w')
        .innerJoin('organizations as o', 'o.id', 'w.org_id')
        .select(['o.signup_source', 'w.website'])
        .where('w.id', '=', outcome.workspaceId)
        .executeTakeFirstOrThrow(),
    );
  };

  it('depuis l’outil « Exemple de post » : l’origine et le site lu par l’outil suivent jusqu’à l’espace', async () => {
    const id = await sampleRun('https://atelier-sur.example/', 'Atelier Sûr');
    expect(await created('exemple@origine.fr', { source: 'testeur', expressSampleId: id })).toEqual({ signup_source: 'exemple', website: 'https://atelier-sur.example/' });
  });

  it('depuis le testeur : l’origine seule ; une origine inconnue ou un exemple périmé ne comptent pas', async () => {
    expect(await created('testeur@origine.fr', { source: 'testeur' })).toEqual({ signup_source: 'testeur', website: null });
    expect(await created('inconnue@origine.fr', { source: 'publicite', expressSampleId: 'pas-un-identifiant' })).toEqual({ signup_source: null, website: null });
    const old = await sampleRun('https://perime.example/', null, new Date(NOW.getTime() - 8 * 86_400_000));
    expect(await created('perime@origine.fr', { expressSampleId: old })).toEqual({ signup_source: null, website: null });
  });

  it('une agence garde l’origine, mais pas le site : son premier espace est celui d’un client', async () => {
    const id = await sampleRun('https://agence.example/', 'Agence');
    expect(await created('agence@origine.fr', { expressSampleId: id }, 'agence')).toEqual({ signup_source: 'exemple', website: null });
  });

  it('un lien renouvelé garde l’origine et le site', async () => {
    const id = await sampleRun('https://renouvele.example/', null);
    const request = await requestSignup(db, { ...input('renouvele@origine.fr'), expressSampleId: id }, NOW);
    if (request.kind !== 'confirm') throw new Error(request.kind);
    const renewed = await renewSignup(db, request.token, later(61));
    if (renewed.kind !== 'confirm') throw new Error(renewed.kind);
    const outcome = await confirmSignup(db, renewed.token, later(62));
    if (!outcome.ok) throw new Error('confirmation');
    const row = await asSystem(db, (trx) =>
      trx.selectFrom('workspaces as w').innerJoin('organizations as o', 'o.id', 'w.org_id').select(['o.signup_source', 'w.website']).where('w.id', '=', outcome.workspaceId).executeTakeFirstOrThrow(),
    );
    expect(row).toEqual({ signup_source: 'exemple', website: 'https://renouvele.example/' });
  });
});
