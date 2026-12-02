import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createPost, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeBilling } from '../billing/stripe.ts';
import { ForbiddenError } from '../errors.ts';
import { notificationMail } from '../mail/templates.ts';
import { describeNotification } from '../notifications/notification-center.ts';
import {
  ACCOUNT_DELETION_GRACE_DAYS,
  ORG_CLOSURE_GRACE_DAYS,
  RETENTION_DAYS,
  accountDeletionStatus,
  cancelAccountDeletion,
  cancelOrgClosure,
  cancelWorkspaceDeletion,
  dueNotice,
  requestAccountDeletion,
  requestOrgClosure,
  requestWorkspaceDeletion,
  retentionRule,
  runErasureTick,
} from './erasure.ts';

// Ces scénarios font passer la tâche jour après jour sur plusieurs semaines.
vi.setConfig({ testTimeout: 60_000 });

let db: Database;
const NOW = new Date('2026-11-23T10:00:00Z');
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

const orgRow = (id: string) => asSystem(db, (trx) => trx.selectFrom('organizations').select(['id', 'status', 'erasure_due_at', 'erasure_reason', 'erasure_notices']).where('id', '=', id).executeTakeFirst());
const userRow = (id: string) => asSystem(db, (trx) => trx.selectFrom('users').select(['id', 'deletion_due_at']).where('id', '=', id).executeTakeFirst());
const workspaceRow = (id: string) => asSystem(db, (trx) => trx.selectFrom('workspaces').select(['id', 'status', 'deletion_due_at']).where('id', '=', id).executeTakeFirst());
const noticesOf = (userId: string) =>
  asSystem(db, (trx) => trx.selectFrom('notifications').select(['channel', 'payload']).where('user_id', '=', userId).where('kind', '=', 'suppression_programmee').where('channel', '=', 'email').execute());

async function subscribe(orgId: string, status: string, periodEnd: Date, pastDueSince: Date | null = null, cancelAtPeriodEnd = false) {
  await asSystem(db, (trx) =>
    trx
      .insertInto('subscriptions')
      .values({
        org_id: orgId,
        plan_key: 'essentiel',
        stripe_subscription_id: `sub_${orgId}`,
        status,
        billing_interval: 'month',
        quantity: 1,
        current_period_start: new Date(periodEnd.getTime() - 30 * 86_400_000),
        current_period_end: periodEnd,
        cancel_at_period_end: cancelAtPeriodEnd,
        past_due_since: pastDueSince,
      })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ status, current_period_end: periodEnd, past_due_since: pastDueSince, cancel_at_period_end: cancelAtPeriodEnd }))
      .execute(),
  );
}

/** Déroule les passages quotidiens de la tâche, de `from` à `to` (en jours). */
async function tickDaily(from: number, to: number) {
  const purged: string[] = [];
  for (let day = from; day <= to; day += 1) purged.push(...(await runErasureTick(db, days(day))).purgedOrganizations);
  return purged;
}

/** Une autre organisation, avec des données, qui doit rester intacte quoi qu'il arrive. */
async function bystander() {
  const org = await createOrganization(db, { name: `Témoin ${Math.random()}` });
  const ws = org.workspaceIds[0] as string;
  const member = await createUser(db, 'temoin');
  await addMember(db, ws, member, 'editor');
  const account = await createAccount(db, ws, { holder_user_id: member });
  const post = await createPost(db, ws, account, { status: 'valide' });
  await subscribe(org.orgId, 'active', days(400));
  return { ...org, ws, member, account, post };
}

async function expectIntact(b: Awaited<ReturnType<typeof bystander>>) {
  expect(await orgRow(b.orgId)).toMatchObject({ status: 'active', erasure_due_at: null });
  expect(await userRow(b.member)).toBeDefined();
  const post = await asSystem(db, (trx) => trx.selectFrom('posts').select('status').where('id', '=', b.post).executeTakeFirst());
  expect(post).toEqual({ status: 'valide' });
  const account = await asSystem(db, (trx) => trx.selectFrom('social_accounts').select(['status', 'holder_user_id']).where('id', '=', b.account).executeTakeFirst());
  expect(account?.holder_user_id).toBe(b.member);
}

beforeAll(async () => {
  db = await openTestDatabase();
});
afterAll(() => closeTestDatabase(db));

describe('durée de conservation publiée', () => {
  const base = { orgStatus: 'active', trialEndsAt: null, editorSuspended: false, subscription: null } as const;

  it('90 jours après une résiliation, un essai terminé ou une suspension pour impayé', () => {
    const end = days(-10);
    expect(retentionRule({ ...base, subscription: { status: 'canceled', currentPeriodEnd: end, pastDueSince: null } }, NOW)).toEqual({ dueAt: new Date(end.getTime() + RETENTION_DAYS * 86_400_000), reason: 'resiliation' });
    expect(retentionRule({ ...base, trialEndsAt: end }, NOW)).toEqual({ dueAt: new Date(end.getTime() + RETENTION_DAYS * 86_400_000), reason: 'essai' });
    expect(retentionRule({ ...base, orgStatus: 'suspended', subscription: { status: 'past_due', currentPeriodEnd: days(5), pastDueSince: end } }, NOW)).toEqual({
      dueAt: new Date(end.getTime() + 104 * 86_400_000),
      reason: 'impaye',
    });
  });

  it('ne concerne ni un abonné, ni un essai en cours, ni un client pilote, ni une suspension de l’éditeur', () => {
    expect(retentionRule({ ...base, subscription: { status: 'active', currentPeriodEnd: days(20), pastDueSince: null } }, NOW)).toBeNull();
    expect(retentionRule({ ...base, subscription: { status: 'past_due', currentPeriodEnd: days(20), pastDueSince: days(-3) } }, NOW)).toBeNull();
    expect(retentionRule({ ...base, trialEndsAt: days(5) }, NOW)).toBeNull();
    expect(retentionRule(base, NOW)).toBeNull();
    expect(retentionRule({ ...base, editorSuspended: true, trialEndsAt: days(-200) }, NOW)).toBeNull();
  });

  it('préavis à 30 jours, 7 jours et la veille, un seul à la fois', () => {
    const due = days(40);
    expect(dueNotice(due, [], days(5))).toBeNull();
    expect(dueNotice(due, [], days(11))?.key).toBe('j30');
    expect(dueNotice(due, ['j30'], days(20))).toBeNull();
    expect(dueNotice(due, ['j30'], days(34))?.key).toBe('j7');
    expect(dueNotice(due, ['j30', 'j7'], days(39.5))?.key).toBe('j1');
    // Tâche arrêtée longtemps : seul le plus urgent part.
    expect(dueNotice(due, [], days(39.5))?.key).toBe('j1');
  });
});

describe('préavis envoyé au client', () => {
  const ctx = { appUrl: 'https://rostra.test', recipientName: 'Claire' };
  const payload = { scope: 'organisation', name: 'Durand <SAS>', reason: 'resiliation', dueAt: '2027-02-21T10:00:00.000Z', step: 'j7', workspaceId: 'ws-1' };

  it('donne la date, la raison et le moyen de conserver ses données ; le nom est échappé', () => {
    const mail = notificationMail('suppression_programmee', payload, ctx);
    expect(mail?.subject).toBe('Suppression définitive prévue le 21 février 2027');
    expect(mail?.text).toContain('90 jours après la fin de l’abonnement');
    expect(mail?.text).toContain('https://rostra.test/abonnement/ws-1');
    expect(mail?.html).toContain('Durand &lt;SAS&gt;');
    expect(mail?.html).not.toContain('<SAS>');
  });

  it('une suppression demandée renvoie vers la page où l’annuler', () => {
    const mail = notificationMail('suppression_programmee', { ...payload, reason: 'demande' }, ctx);
    expect(mail?.text).toContain('Vous pouvez l’annuler');
    expect(mail?.text).toContain('https://rostra.test/espaces/ws-1');
    expect(notificationMail('suppression_programmee', { ...payload, scope: 'compte', reason: 'demande' }, ctx)?.text).toContain('https://rostra.test/moi');
    expect(describeNotification('suppression_programmee', { ...payload, scope: 'compte' })).toEqual({ title: 'Suppression définitive prévue le 21 février 2027', href: '/moi' });
  });
});

describe('purge après résiliation ou essai abandonné', () => {
  it('résilié : préavis datés, suppression à J+90, autre client intact', async () => {
    const witness = await bystander();
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    await subscribe(org.orgId, 'canceled', NOW);
    await asSystem(db, (trx) => trx.insertInto('media_assets').values({ workspace_id: ws, kind: 'upload', storage_key: `ws/${ws}/retention.png`, mime: 'image/png' }).execute());

    expect((await runErasureTick(db, NOW)).purgedOrganizations).toEqual([]);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_reason: 'resiliation', erasure_due_at: days(RETENTION_DAYS) });
    expect(await tickDaily(1, 89)).toEqual([]);
    const notices = (await noticesOf(org.ownerId)).map((n) => (n.payload as { step: string }).step);
    expect(notices).toEqual(['j30', 'j7', 'j1']);
    expect((await noticesOf(org.ownerId)).every((n) => (n.payload as { dueAt: string }).dueAt.length > 0)).toBe(true);

    const final = await runErasureTick(db, days(RETENTION_DAYS + 1));
    expect(final.purgedOrganizations).toEqual([org.orgId]);
    expect(final.storageKeys).toContain(`ws/${ws}/retention.png`);
    expect(await orgRow(org.orgId)).toBeUndefined();
    expect(await userRow(org.ownerId)).toBeUndefined();
    await expectIntact(witness);
  });

  it('essai terminé sans abonnement : supprimé 90 jours après la fin, jamais avant', async () => {
    const org = await createOrganization(db);
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ trial_ends_at: days(-1) }).where('id', '=', org.orgId).execute());
    await runErasureTick(db, NOW);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_reason: 'essai', erasure_due_at: days(RETENTION_DAYS - 1) });
    expect(await tickDaily(1, RETENTION_DAYS - 3)).toEqual([]);
    expect(await orgRow(org.orgId)).toBeDefined();
    expect(await tickDaily(RETENTION_DAYS - 2, RETENTION_DAYS + 1)).toContain(org.orgId);
  });

  it('un client qui se réabonne n’est plus concerné, même la veille', async () => {
    const org = await createOrganization(db);
    await subscribe(org.orgId, 'canceled', days(-60));
    await runErasureTick(db, NOW);
    await tickDaily(25, 29);
    expect((await orgRow(org.orgId))?.erasure_reason).toBe('resiliation');
    await subscribe(org.orgId, 'active', days(90));
    expect((await runErasureTick(db, days(31))).purgedOrganizations).not.toContain(org.orgId);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_due_at: null, erasure_reason: null, erasure_notices: [] });
  });

  it('cas ancien découvert à la mise en service : 30 jours de préavis, jamais de suppression immédiate', async () => {
    const org = await createOrganization(db);
    await subscribe(org.orgId, 'canceled', days(-300));
    expect((await runErasureTick(db, NOW)).purgedOrganizations).toEqual([]);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_due_at: days(30) });
  });

  it('dernier avertissement manqué (tâche arrêtée) : la date recule de 24 h', async () => {
    const org = await createOrganization(db);
    await subscribe(org.orgId, 'canceled', days(-80));
    await runErasureTick(db, NOW);
    // La tâche ne repasse qu'après la date prévue.
    const late = days(45);
    expect((await runErasureTick(db, late)).purgedOrganizations).toEqual([]);
    const row = await orgRow(org.orgId);
    expect(row?.erasure_notices).toContain('j1');
    expect(row?.erasure_due_at?.getTime()).toBeGreaterThanOrEqual(late.getTime() + 86_400_000);
    expect((await runErasureTick(db, new Date(late.getTime() + 3_600_000))).purgedOrganizations).toEqual([]);
    expect((await runErasureTick(db, new Date(late.getTime() + 2 * 86_400_000))).purgedOrganizations).toContain(org.orgId);
  });

  it('une organisation suspendue par l’éditeur n’est jamais purgée', async () => {
    const org = await createOrganization(db);
    const admin = await createUser(db, 'editeur');
    await subscribe(org.orgId, 'canceled', days(-300));
    await asSystem(db, (trx) => trx.insertInto('org_suspensions').values({ org_id: org.orgId, reason: 'Contrôle', suspended_by: admin, suspended_at: NOW }).execute());
    await tickDaily(0, 3);
    expect((await runErasureTick(db, days(400))).purgedOrganizations).not.toContain(org.orgId);
    expect(await orgRow(org.orgId)).toMatchObject({ erasure_due_at: null });
  });
});

describe('fermeture d’une organisation à la demande', () => {
  it('réservée au propriétaire, avec le nom exact', async () => {
    const org = await createOrganization(db, { name: 'Durand Conseil' });
    const ws = org.workspaceIds[0] as string;
    const admin = await createUser(db, 'admin-org');
    await addMember(db, ws, admin, 'admin');
    await expect(requestOrgClosure(db, admin, ws, 'Durand Conseil', NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(requestOrgClosure(db, org.ownerId, ws, 'Durand', NOW)).rejects.toMatchObject({ code: 'confirmation_incorrecte' });
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_due_at: null });
  });

  it('refusée tant que l’abonnement court ; possible s’il est résilié à l’échéance', async () => {
    const org = await createOrganization(db, { name: 'Abonnée' });
    const ws = org.workspaceIds[0] as string;
    await subscribe(org.orgId, 'active', days(20));
    await expect(requestOrgClosure(db, org.ownerId, ws, 'Abonnée', NOW)).rejects.toMatchObject({ code: 'abonnement_actif' });
    await subscribe(org.orgId, 'active', days(20), null, true);
    await expect(requestOrgClosure(db, org.ownerId, ws, 'abonnée ', NOW)).resolves.toEqual(days(ORG_CLOSURE_GRACE_DAYS));
  });

  it('service arrêté pendant le délai ; un paiement tardif ne le relance pas ; l’annulation rétablit tout', async () => {
    const org = await createOrganization(db, { name: 'Réversible' });
    const ws = org.workspaceIds[0] as string;
    await requestOrgClosure(db, org.ownerId, ws, 'Réversible', NOW);
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'closed', erasure_reason: 'demande' });
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ status: 'active' }).where('id', '=', org.orgId).execute());
    expect((await orgRow(org.orgId))?.status).toBe('closed');
    expect(await noticesOf(org.ownerId)).toHaveLength(1);

    await cancelOrgClosure(db, org.ownerId, ws, days(3));
    expect(await orgRow(org.orgId)).toMatchObject({ status: 'active', erasure_due_at: null, erasure_reason: null, erasure_notices: [] });
    expect(await tickDaily(30, 33)).not.toContain(org.orgId);
    expect(await orgRow(org.orgId)).toBeDefined();
  });

  it('supprimée à la date, avec préavis ; un membre d’un autre client reste', async () => {
    const witness = await bystander();
    const org = await createOrganization(db, { name: 'Partante' });
    const ws = org.workspaceIds[0] as string;
    const shared = await createUser(db, 'consultante');
    await addMember(db, ws, shared, 'editor');
    await addMember(db, witness.ws, shared, 'viewer');
    const solo = await createUser(db, 'salarie');
    await addMember(db, ws, solo, 'contributor');
    await requestOrgClosure(db, org.ownerId, ws, 'Partante', NOW);

    expect(await tickDaily(1, ORG_CLOSURE_GRACE_DAYS - 2)).not.toContain(org.orgId);
    const steps = (await noticesOf(org.ownerId)).map((n) => (n.payload as { step: string }).step);
    expect(steps).toEqual(['j30', 'j7']);
    expect(await tickDaily(ORG_CLOSURE_GRACE_DAYS - 1, ORG_CLOSURE_GRACE_DAYS + 2)).toContain(org.orgId);
    expect(await orgRow(org.orgId)).toBeUndefined();
    expect(await userRow(solo)).toBeUndefined();
    expect(await userRow(shared)).toBeDefined();
    await expectIntact(witness);
  });
});

describe('suppression d’un espace', () => {
  it('propriétaire seulement, jamais le dernier espace, annulable', async () => {
    const org = await createOrganization(db, { kind: 'agence', workspaces: 2, name: 'Agence Test' });
    const [a, b] = org.workspaceIds as [string, string];
    const names = await asSystem(db, (trx) => trx.selectFrom('workspaces').select(['id', 'name']).where('org_id', '=', org.orgId).execute());
    const nameOf = (id: string) => names.find((n) => n.id === id)?.name as string;
    const admin = await createUser(db, 'admin-espace');
    await addMember(db, a, admin, 'admin');
    await expect(requestWorkspaceDeletion(db, admin, a, nameOf(a), NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(requestWorkspaceDeletion(db, org.ownerId, a, 'autre nom', NOW)).rejects.toMatchObject({ code: 'confirmation_incorrecte' });

    await requestWorkspaceDeletion(db, org.ownerId, a, nameOf(a), NOW);
    expect(await workspaceRow(a)).toMatchObject({ status: 'closed' });
    await expect(requestWorkspaceDeletion(db, org.ownerId, b, nameOf(b), NOW)).rejects.toMatchObject({ code: 'dernier_espace' });
    await cancelWorkspaceDeletion(db, org.ownerId, a, days(1));
    expect(await workspaceRow(a)).toMatchObject({ status: 'active', deletion_due_at: null });
  });

  it('un client de l’agence disparaît à la date ; l’autre client reste entier', async () => {
    const org = await createOrganization(db, { kind: 'agence', workspaces: 2, name: 'Agence Purge' });
    const [gone, kept] = org.workspaceIds as [string, string];
    const names = await asSystem(db, (trx) => trx.selectFrom('workspaces').select(['id', 'name']).where('id', '=', gone).executeTakeFirstOrThrow());
    const clientUser = await createUser(db, 'client-parti');
    await addMember(db, gone, clientUser, 'viewer');
    const keptUser = await createUser(db, 'client-reste');
    await addMember(db, kept, keptUser, 'viewer');
    const keptAccount = await createAccount(db, kept, { holder_user_id: keptUser });
    const keptPost = await createPost(db, kept, keptAccount, { status: 'valide' });
    await asSystem(db, (trx) => trx.insertInto('media_assets').values({ workspace_id: gone, kind: 'upload', storage_key: `ws/${gone}/client.png`, mime: 'image/png' }).execute());

    await requestWorkspaceDeletion(db, org.ownerId, gone, names.name, NOW);
    let keys: readonly string[] = [];
    let purged: readonly string[] = [];
    for (let day = 1; day <= 33; day += 1) {
      const report = await runErasureTick(db, days(day));
      keys = [...keys, ...report.storageKeys];
      purged = [...purged, ...report.purgedWorkspaces];
    }
    expect(purged).toEqual([gone]);
    expect(keys).toContain(`ws/${gone}/client.png`);
    expect(await workspaceRow(gone)).toBeUndefined();
    expect(await userRow(clientUser)).toBeUndefined();
    expect(await workspaceRow(kept)).toMatchObject({ status: 'active' });
    expect(await userRow(keptUser)).toBeDefined();
    expect(await asSystem(db, (trx) => trx.selectFrom('posts').select('status').where('id', '=', keptPost).executeTakeFirst())).toEqual({ status: 'valide' });
    expect(await orgRow(org.orgId)).toBeDefined();
  });
});

describe('garde-fous de la suppression', () => {
  it('une personne encore titulaire d’un profil ailleurs n’est pas effacée avec une organisation', async () => {
    const other = await createOrganization(db);
    const closing = await createOrganization(db, { name: 'Fermeture Témoin' });
    const ws = closing.workspaceIds[0] as string;
    const person = await createUser(db, 'titulaire-ailleurs');
    await addMember(db, ws, person, 'contributor');
    const elsewhere = await createAccount(db, other.workspaceIds[0] as string, { holder_user_id: person, status: 'connected' });
    await requestOrgClosure(db, closing.ownerId, ws, 'Fermeture Témoin', NOW);
    expect(await tickDaily(1, ORG_CLOSURE_GRACE_DAYS + 2)).toContain(closing.orgId);
    expect(await userRow(person)).toBeDefined();
    const account = await asSystem(db, (trx) => trx.selectFrom('social_accounts').select(['status', 'holder_user_id']).where('id', '=', elsewhere).executeTakeFirstOrThrow());
    expect(account).toEqual({ status: 'connected', holder_user_id: person });
  });

  it('les demandes de post d’une personne effacée restent à l’espace, sans son nom', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const member = await createUser(db, 'demandeuse');
    await addMember(db, ws, member, 'contributor');
    const request = await asSystem(db, (trx) => trx.insertInto('post_requests').values({ workspace_id: ws, raw_text: 'Un post sur le salon', created_by: member }).returning('id').executeTakeFirstOrThrow());
    const email = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', member).executeTakeFirstOrThrow())).email;
    await requestAccountDeletion(db, member, email, NOW);
    for (let day = 1; day <= ACCOUNT_DELETION_GRACE_DAYS + 2; day += 1) await runErasureTick(db, days(day));
    expect(await userRow(member)).toBeUndefined();
    expect(await asSystem(db, (trx) => trx.selectFrom('post_requests').select(['created_by', 'requester_label']).where('id', '=', request.id).executeTakeFirst())).toEqual({ created_by: null, requester_label: 'Personne supprimée' });
  });

  it('un échec sur une cible n’empêche pas de traiter les suivantes et ne compte rien comme supprimé', async () => {
    const stuck = await createOrganization(db, { name: 'Bloquée' });
    const next = await createOrganization(db, { name: 'Suivante' });
    await requestOrgClosure(db, stuck.ownerId, stuck.workspaceIds[0] as string, 'Bloquée', NOW);
    await requestOrgClosure(db, next.ownerId, next.workspaceIds[0] as string, 'Suivante', NOW);
    await tickDaily(1, ORG_CLOSURE_GRACE_DAYS - 1);
    // Une suppression qui échoue en base, pour cette seule organisation.
    await db.schema.createTable('blocage_test').addColumn('org_id', 'uuid', (c) => c.references('organizations.id')).execute();
    await db.insertInto('blocage_test' as never).values({ org_id: stuck.orgId } as never).execute();
    await sql`grant all on blocage_test to app_worker`.execute(db);
    const report = await runErasureTick(db, days(ORG_CLOSURE_GRACE_DAYS + 2), new FakeBilling('http://localhost'));
    await db.schema.dropTable('blocage_test').execute();
    expect(report.failed).toEqual([stuck.orgId]);
    expect(report.purgedOrganizations).toContain(next.orgId);
    expect(report.purgedOrganizations).not.toContain(stuck.orgId);
    expect(await orgRow(stuck.orgId)).toBeDefined();
    expect(await orgRow(next.orgId)).toBeUndefined();
  });
});

describe('suppression d’un compte personnel', () => {
  it('confirmation par l’adresse ; un propriétaire seul doit d’abord transmettre ou fermer', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const owner = await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', org.ownerId).executeTakeFirstOrThrow());
    await expect(requestAccountDeletion(db, org.ownerId, owner.email, NOW)).rejects.toMatchObject({ code: 'proprietaire_a_remplacer' });
    expect((await accountDeletionStatus(db, org.ownerId)).ownedOrganizations).toHaveLength(1);
    const member = await createUser(db, 'membre-suppr');
    await addMember(db, ws, member, 'contributor');
    await expect(requestAccountDeletion(db, member, 'mauvaise@exemple.test', NOW)).rejects.toMatchObject({ code: 'confirmation_incorrecte' });
    expect(await userRow(member)).toMatchObject({ deletion_due_at: null });
  });

  it('profil en pause pendant le délai, repris à l’annulation', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const member = await createUser(db, 'membre-annule');
    await addMember(db, ws, member, 'contributor');
    const account = await createAccount(db, ws, { holder_user_id: member, status: 'connected' });
    await asSystem(db, (trx) =>
      trx.insertInto('social_tokens').values({ account_id: account, workspace_id: ws, oauth_client_id: 'a', access_token_enc: Buffer.from('x'), scopes: [], expires_at: days(60), connected_by: member }).execute(),
    );
    const email = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', member).executeTakeFirstOrThrow())).email;
    await expect(requestAccountDeletion(db, member, email.toUpperCase(), NOW)).resolves.toEqual(days(ACCOUNT_DELETION_GRACE_DAYS));
    const status = () => asSystem(db, (trx) => trx.selectFrom('social_accounts').select('status').where('id', '=', account).executeTakeFirstOrThrow());
    expect(await status()).toEqual({ status: 'paused' });
    await cancelAccountDeletion(db, member, days(2));
    expect(await status()).toEqual({ status: 'connected' });
    expect(await userRow(member)).toMatchObject({ deletion_due_at: null });
    expect((await runErasureTick(db, days(ACCOUNT_DELETION_GRACE_DAYS + 1))).purgedUsers).not.toContain(member);
  });

  it('à la date : la personne et son profil sont effacés, l’organisation et les collègues restent', async () => {
    const witness = await bystander();
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const member = await createUser(db, 'membre-efface');
    const colleague = await createUser(db, 'collegue');
    await addMember(db, ws, member, 'contributor');
    await addMember(db, ws, colleague, 'editor');
    const account = await createAccount(db, ws, { holder_user_id: member, status: 'connected', display_name: 'Marie Dupont', avatar_url: 'https://media.exemple/marie.jpg' });
    await asSystem(db, (trx) =>
      trx.insertInto('social_tokens').values({ account_id: account, workspace_id: ws, oauth_client_id: 'a', access_token_enc: Buffer.from('x'), scopes: [], expires_at: days(60), connected_by: member }).execute(),
    );
    const published = await createPost(db, ws, account, { status: 'publie', published_at: days(-5), scheduled_at: days(-5), external_post_urn: 'urn:li:share:efface' });
    const pending = await createPost(db, ws, account, { status: 'valide', scheduled_at: days(5) });
    const colleagueAccount = await createAccount(db, ws, { holder_user_id: colleague });
    const email = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', member).executeTakeFirstOrThrow())).email;
    await asSystem(db, (trx) => trx.insertInto('login_tokens').values({ token_hash: `hash-${member}`, email, expires_at: days(1) }).execute());

    await requestAccountDeletion(db, member, email, NOW);
    const erased: string[] = [];
    for (let day = 1; day <= ACCOUNT_DELETION_GRACE_DAYS + 2; day += 1) erased.push(...(await runErasureTick(db, days(day))).purgedUsers);
    expect(erased).toEqual([member]);

    expect(await userRow(member)).toBeUndefined();
    const row = await asSystem(db, (trx) => trx.selectFrom('social_accounts').select(['status', 'holder_user_id', 'display_name', 'avatar_url', 'external_urn']).where('id', '=', account).executeTakeFirstOrThrow());
    expect(row).toMatchObject({ status: 'revoked', holder_user_id: null, display_name: 'Profil supprimé', avatar_url: null, external_urn: `urn:supprime:${account}` });
    expect(await asSystem(db, (trx) => trx.selectFrom('social_tokens').select('account_id').where('account_id', '=', account).executeTakeFirst())).toBeUndefined();
    expect(await asSystem(db, (trx) => trx.selectFrom('login_tokens').select('email').where('email', '=', email).executeTakeFirst())).toBeUndefined();
    const statuses = await asSystem(db, (trx) => trx.selectFrom('posts').select(['id', 'status']).where('id', 'in', [published, pending]).execute());
    expect(statuses.find((p) => p.id === published)?.status).toBe('publie');
    expect(statuses.find((p) => p.id === pending)?.status).toBe('abandonne');

    expect(await orgRow(org.orgId)).toBeDefined();
    expect(await userRow(colleague)).toBeDefined();
    expect((await asSystem(db, (trx) => trx.selectFrom('social_accounts').select('holder_user_id').where('id', '=', colleagueAccount).executeTakeFirstOrThrow())).holder_user_id).toBe(colleague);
    await expectIntact(witness);
  });
});
