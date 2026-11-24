import { type Database, asSystem } from '@posts-auto/db';
import {
  addMember,
  closeTestDatabase,
  createAccount,
  createOrganization,
  createPost,
  createUser,
  openTestDatabase,
} from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { sql } from 'kysely';
import { contentStamp } from './content-stamp.ts';
import { declarePublished, decidePost, editPostText, reschedulePost, retryPublication, retryPublicationOutcome, withdrawPost } from './post-actions.ts';
import { MAX_PHOTOS_PER_POST, addPostPhotos } from './post-media.ts';
import { getPostDetail, listMyPosts, publicationSuspensions } from './post-queries.ts';

let db: Database;
let workspaceId: string;
let accountId: string;
const people = { holder: '', delegate: '', editor: '', admin: '', viewer: '', contributor: '', outsider: '' };

// Lundi 16 novembre 2026, 10h00 à Paris = 09:00 UTC. Créneau du post : mardi 12h00.
const NOW = new Date('2026-11-16T09:00:00Z');
const TUESDAY_NOON = new Date('2026-11-17T11:00:00Z');

beforeAll(async () => {
  db = await openTestDatabase();
  const org = await createOrganization(db);
  workspaceId = org.workspaceIds[0] as string;
  for (const name of Object.keys(people) as (keyof typeof people)[]) people[name] = await createUser(db, name);
  await addMember(db, workspaceId, people.holder, 'contributor');
  await addMember(db, workspaceId, people.delegate, 'editor');
  await addMember(db, workspaceId, people.editor, 'editor');
  await addMember(db, workspaceId, people.admin, 'admin');
  await addMember(db, workspaceId, people.viewer, 'viewer');
  await addMember(db, workspaceId, people.contributor, 'contributor');
  const other = await createOrganization(db);
  await addMember(db, other.workspaceIds[0] as string, people.outsider, 'admin');

  accountId = await createAccount(db, workspaceId, { holder_user_id: people.holder });
  await asSystem(db, (trx) =>
    trx.insertInto('account_delegates').values({ account_id: accountId, workspace_id: workspaceId, user_id: people.delegate }).execute(),
  );
});
afterAll(() => closeTestDatabase(db));

let slotOffset = 0;
/** Un post à valider, sur un créneau unique (les posts du même compte ne partagent pas un créneau). */
async function newPost(values: Parameters<typeof createPost>[3] = {}) {
  slotOffset += 1;
  return createPost(db, workspaceId, accountId, {
    scheduled_at: new Date(TUESDAY_NOON.getTime() + slotOffset * 7 * 24 * 3_600_000),
    week_start: '2026-11-16',
    ...values,
  });
}

let passedSlots = 0;
/** Un créneau qui vient de passer, unique : une relance ne part jamais avant son créneau (W1-01). */
function justPassed(): Date {
  passedSlots += 1;
  return new Date(NOW.getTime() - passedSlots * 7_000);
}

const row = (id: string) => asSystem(db, (trx) => trx.selectFrom('posts').selectAll().where('id', '=', id).executeTakeFirstOrThrow());

const PNG = new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
const noMedia = { write: async () => {} };
const reviewAlerts = (postId: string) =>
  asSystem(db, (trx) =>
    trx.selectFrom('notifications').select(['user_id', 'channel']).where('kind', '=', 'post_a_revalider').where(sql<string>`payload ->> 'postId'`, '=', postId).execute(),
  );

describe('on ne valide que la version affichée (A2-03, A2-20)', () => {
  it('le texte a changé depuis l’affichage : validation refusée, rien ne part', async () => {
    const postId = await newPost({ body: 'Texte A' });
    const shown = await getPostDetail(db, people.holder, postId, NOW);
    await editPostText(db, people.editor, postId, 'Texte B', NOW);
    await expect(decidePost(db, people.holder, postId, { type: 'validate', contentStamp: shown.contentStamp }, NOW)).rejects.toMatchObject({ code: 'contenu_change' });
    expect((await row(postId)).status).toBe('a_valider');

    const reread = await getPostDetail(db, people.holder, postId, NOW);
    await decidePost(db, people.holder, postId, { type: 'validate', contentStamp: reread.contentStamp }, NOW);
    expect((await row(postId)).status).toBe('valide');
  });

  it('une photo ou un commentaire changés après l’affichage bloquent aussi la validation', async () => {
    const postId = await newPost();
    const shown = await getPostDetail(db, people.holder, postId, NOW);
    await addPostPhotos(db, noMedia, people.editor, postId, [{ bytes: PNG, mime: 'image/png' }], NOW);
    await expect(decidePost(db, people.holder, postId, { type: 'validate', contentStamp: shown.contentStamp }, NOW)).rejects.toMatchObject({ code: 'contenu_change' });
  });

  it('la liste et le détail donnent la même empreinte, stable tant que rien ne change', async () => {
    const postId = await newPost({ first_comment: 'Lien' });
    const detail = await getPostDetail(db, people.holder, postId, NOW);
    const card = (await listMyPosts(db, people.holder, NOW)).find((post) => post.id === postId);
    expect(card?.contentStamp).toBe(detail.contentStamp);
    expect(card?.firstComment).toBe('Lien');
    expect(contentStamp({ versionId: 'v', firstComment: null, media: [] })).not.toBe(contentStamp({ versionId: 'v', firstComment: 'x', media: [] }));
  });

  it('double clic : le second réussit sans seconde transition', async () => {
    const postId = await newPost();
    const { contentStamp: stamp } = await getPostDetail(db, people.holder, postId, NOW);
    await decidePost(db, people.holder, postId, { type: 'validate', contentStamp: stamp }, NOW);
    expect(await decidePost(db, people.holder, postId, { type: 'validate', contentStamp: stamp }, new Date(NOW.getTime() + 1500))).toMatchObject({ status: 'valide' });
    const history = await asSystem(db, (trx) => trx.selectFrom('post_status_history').select('id').where('post_id', '=', postId).where('to_status', '=', 'valide').execute());
    expect(history).toHaveLength(1);
  });

  it('une validation plus ancienne ou d’une autre personne n’est pas un double clic', async () => {
    const postId = await newPost();
    await decidePost(db, people.holder, postId, { type: 'validate' }, NOW);
    await expect(decidePost(db, people.delegate, postId, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'transition_not_allowed' });
    await expect(decidePost(db, people.holder, postId, { type: 'validate' }, new Date(NOW.getTime() + 120_000))).rejects.toMatchObject({ code: 'transition_not_allowed' });
  });
});

describe('retour en validation annoncé (A2-12, A2-13)', () => {
  it('un post validé corrigé par la communication : titulaire et déléguée prévenus, rappels réarmés', async () => {
    const postId = await newPost({ status: 'valide', reminders_sent: ['3h@x'] });
    await editPostText(db, people.editor, postId, 'Nouveau texte', NOW);
    expect(await row(postId)).toMatchObject({ status: 'a_valider', reminders_sent: [] });
    const alerts = await reviewAlerts(postId);
    expect(new Set(alerts.map((a) => a.user_id))).toEqual(new Set([people.holder, people.delegate]));
    expect(new Set(alerts.map((a) => a.channel))).toEqual(new Set(['email', 'in_app']));
  });

  it('une photo modifiée par la communication : même alerte', async () => {
    const postId = await newPost({ status: 'valide' });
    await addPostPhotos(db, noMedia, people.editor, postId, [{ bytes: PNG, mime: 'image/png' }], NOW);
    expect((await row(postId)).status).toBe('a_valider');
    expect((await reviewAlerts(postId)).length).toBe(4);
  });

  it('le titulaire laisse un marqueur dans un post validé : retour en validation dès l’enregistrement', async () => {
    const postId = await newPost({ status: 'valide' });
    const outcome = await editPostText(db, people.holder, postId, 'Le [À VÉRIFIER : chiffre]', NOW);
    expect(outcome).toMatchObject({ status: 'a_valider', hasBlockingMarkers: true });
    // L'auteur de la correction n'est pas alerté de son propre geste.
    expect(new Set((await reviewAlerts(postId)).map((a) => a.user_id))).toEqual(new Set([people.delegate]));
  });

  it('le titulaire corrige sans marqueur : le post reste validé, personne n’est dérangé', async () => {
    const postId = await newPost({ status: 'valide' });
    await editPostText(db, people.holder, postId, 'Une correction', NOW);
    expect((await row(postId)).status).toBe('valide');
    expect(await reviewAlerts(postId)).toEqual([]);
  });
});

describe('créneau repris pendant qu’un post était en erreur', () => {
  /** Un post en erreur et un autre post du même compte sur exactement le même créneau. */
  async function takenSlot(at: Date, values: Parameters<typeof createPost>[3] = {}) {
    const failed = await createPost(db, workspaceId, accountId, { status: 'erreur', scheduled_at: at, week_start: '2026-11-09', last_error: 'LinkedIn indisponible', ...values });
    const other = await createPost(db, workspaceId, accountId, { status: 'a_valider', scheduled_at: at, week_start: '2026-11-09' });
    return { failed, other };
  }

  it('dans la semaine et aux heures permises : il part tout de suite, sans erreur serveur', async () => {
    const { failed, other } = await takenSlot(new Date('2026-11-16T08:03:00Z'));
    expect(await retryPublicationOutcome(db, people.holder, failed, NOW)).toEqual({ status: 'en_publication', postponedTo: null });
    expect(await row(failed)).toMatchObject({ status: 'en_publication', scheduled_at: NOW, next_publish_attempt_at: NOW });
    expect((await row(other)).scheduled_at).toEqual(new Date('2026-11-16T08:03:00Z'));
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'abandonne' }).where('id', 'in', [failed, other]).execute());
  });

  it('créneau d’une semaine passée : il prend le prochain créneau libre et le dit', async () => {
    const { failed } = await takenSlot(new Date('2026-11-10T11:07:00Z'));
    const outcome = await retryPublicationOutcome(db, people.holder, failed, NOW);
    expect(outcome.status).toBe('erreur');
    expect(outcome.postponedTo?.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
    expect(await row(failed)).toMatchObject({ status: 'erreur', scheduled_at: outcome.postponedTo, next_publish_attempt_at: outcome.postponedTo, last_error: expect.stringContaining('prochain créneau libre') });
  });

  it('un lecteur ne peut pas reporter la relance', async () => {
    const { failed } = await takenSlot(new Date('2026-11-10T11:14:00Z'));
    await expect(retryPublicationOutcome(db, people.viewer, failed, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await row(failed)).scheduled_at).toEqual(new Date('2026-11-10T11:14:00Z'));
  });

  it('un post en reprise corrigé à la main change de créneau au lieu de provoquer une erreur', async () => {
    const at = new Date('2026-11-10T11:21:00Z');
    const { failed: reworked } = await takenSlot(at, { status: 'modif', last_error: null });
    expect((await editPostText(db, people.holder, reworked, 'Texte corrigé', NOW)).status).toBe('a_valider');
    const after = await row(reworked);
    expect(after.status).toBe('a_valider');
    expect(after.scheduled_at.getTime()).toBeGreaterThan(NOW.getTime());
  });
});

describe('issue incertaine : aucun doublon en un clic (A2-05)', () => {
  async function uncertainPost(values: Parameters<typeof createPost>[3] = {}) {
    const postId = await newPost({ status: 'erreur', scheduled_at: justPassed(), last_error: 'Publication incertaine', ...values });
    await asSystem(db, (trx) =>
      trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: NOW, finished_at: NOW, outcome: 'unknown' }).execute(),
    );
    return postId;
  }

  it('republier exige de confirmer que le post n’est pas en ligne', async () => {
    const postId = await uncertainPost();
    expect((await getPostDetail(db, people.holder, postId, NOW)).uncertain).toBe(true);
    await expect(retryPublication(db, people.holder, postId, NOW)).rejects.toMatchObject({ code: 'confirmation_republication' });
    expect((await row(postId)).status).toBe('erreur');
    expect(await retryPublication(db, people.holder, postId, NOW, { confirmedAbsent: true })).toBe('en_publication');
  });

  it('« Il est bien en ligne » : publié avec le lien, sans nouvel envoi', async () => {
    const postId = await uncertainPost({ first_comment: 'Le lien du guide' });
    const url = 'https://www.linkedin.com/feed/update/urn:li:share:123';
    expect(await declarePublished(db, people.holder, postId, `${url}?utm=1`, NOW)).toBe('publie');
    expect(await row(postId)).toMatchObject({
      status: 'publie',
      published_declared: true,
      published_manually: true,
      external_post_url: url,
      next_publish_attempt_at: null,
      last_error: null,
      first_comment_status: 'skipped',
    });
    const detail = await getPostDetail(db, people.holder, postId, NOW);
    expect(detail).toMatchObject({ publishedDeclared: true, uncertain: false, url });
  });

  it('le lien est facultatif et peut être refusé s’il n’est pas un lien LinkedIn', async () => {
    const postId = await uncertainPost();
    await expect(declarePublished(db, people.holder, postId, 'https://exemple.fr/x', NOW)).rejects.toMatchObject({ code: 'lien_linkedin_invalide' });
    await declarePublished(db, people.holder, postId, '', NOW);
    expect(await row(postId)).toMatchObject({ status: 'publie', external_post_url: null });
  });

  it('un échec certain ne peut pas être déclaré en ligne, et se relance sans confirmation', async () => {
    const postId = await newPost({ status: 'erreur', scheduled_at: justPassed() });
    await asSystem(db, (trx) =>
      trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: NOW, finished_at: NOW, outcome: 'not_created' }).execute(),
    );
    await expect(declarePublished(db, people.holder, postId, '', NOW)).rejects.toMatchObject({ code: 'pas_incertain' });
    expect(await retryPublication(db, people.holder, postId, NOW)).toBe('en_publication');
  });

  it('une correction ne peut pas le renvoyer en validation avant la vérification sur LinkedIn', async () => {
    const postId = await uncertainPost();
    await expect(editPostText(db, people.editor, postId, 'Autre texte', NOW)).rejects.toMatchObject({ code: 'publication_a_verifier' });
    await expect(addPostPhotos(db, noMedia, people.editor, postId, [{ bytes: PNG, mime: 'image/png' }], NOW)).rejects.toMatchObject({ code: 'publication_a_verifier' });
    expect((await row(postId)).status).toBe('erreur');
  });

  it('un lecteur ne peut pas déclarer un post en ligne', async () => {
    const postId = await uncertainPost();
    await expect(declarePublished(db, people.viewer, postId, '', NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('ce qui retient un post se dit à l’écran (A2-11, A5-11)', () => {
  it('compte en pause : aucune heure de départ annoncée', async () => {
    const paused = await createAccount(db, workspaceId, { holder_user_id: people.holder, display_name: 'Pause', status: 'paused' });
    const postId = await createPost(db, workspaceId, paused, { status: 'valide', scheduled_at: new Date('2027-03-02T11:00:00Z') });
    const detail = await getPostDetail(db, people.holder, postId, NOW);
    expect(detail.departure).toBe('En attente : compte en pause');
    expect(detail.publicationBlock).toBe('compte_en_pause');
  });

  it('impayé à J+14 : phrase de départ remplacée et bandeau pour tous, lien de règlement pour le propriétaire', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const member = await createUser(db, 'salarie');
    await addMember(db, ws, member, 'contributor');
    const account = await createAccount(db, ws, { holder_user_id: member });
    const postId = await createPost(db, ws, account, { status: 'valide', scheduled_at: TUESDAY_NOON });
    await asSystem(db, (trx) => trx.updateTable('organizations').set({ status: 'suspended' }).where('id', '=', org.orgId).execute());

    expect((await getPostDetail(db, member, postId, NOW)).departure).toBe('En attente : publication suspendue jusqu’au règlement');
    expect(await publicationSuspensions(db, member, NOW)).toEqual([expect.objectContaining({ orgId: org.orgId, cause: 'paiement', canPay: false })]);
    const owner = await asSystem(db, (trx) => trx.selectFrom('org_members').select('user_id').where('org_id', '=', org.orgId).where('role', '=', 'owner').executeTakeFirstOrThrow());
    expect(await publicationSuspensions(db, owner.user_id, NOW)).toEqual([expect.objectContaining({ cause: 'paiement', canPay: true })]);
    expect(await publicationSuspensions(db, people.holder, NOW)).toEqual([]);
  });
});

describe('photo sur un carrousel (A2-19)', () => {
  it('refuse l’ajout : la photo ne partirait pas', async () => {
    const postId = await newPost();
    await asSystem(db, async (trx) => {
      const asset = await trx.insertInto('media_assets').values({ workspace_id: workspaceId, kind: 'rendered', storage_key: `${workspaceId}/c-${postId}.pdf`, mime: 'application/pdf' }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('post_media').values({ workspace_id: workspaceId, post_id: postId, asset_id: asset.id, position: 1 }).execute();
    });
    await expect(addPostPhotos(db, noMedia, people.holder, postId, [{ bytes: PNG, mime: 'image/png' }], NOW)).rejects.toMatchObject({ code: 'photo_sur_carrousel' });
    expect(MAX_PHOTOS_PER_POST).toBe(9);
  });
});

describe('décision du titulaire ou de son délégué (VAL-02, ROL-01)', () => {
  it('le titulaire valide : décision enregistrée, historique et journal d’audit', async () => {
    const postId = await newPost();
    const outcome = await decidePost(db, people.holder, postId, { type: 'validate' }, NOW);
    expect(outcome).toMatchObject({ status: 'valide', departsNow: false });
    expect(await row(postId)).toMatchObject({ status: 'valide', decided_by: people.holder, decided_as_delegate: false });
    const audit = await asSystem(db, (trx) =>
      trx.selectFrom('audit_log').select(['action', 'actor_user_id']).where('entity_id', '=', postId).executeTakeFirstOrThrow(),
    );
    expect(audit).toEqual({ action: 'post.validate', actor_user_id: people.holder });
  });

  it('un délégué valide : la décision est marquée comme délégation', async () => {
    const postId = await newPost();
    await decidePost(db, people.delegate, postId, { type: 'validate' }, NOW);
    expect(await row(postId)).toMatchObject({ decided_by: people.delegate, decided_as_delegate: true });
  });

  it('un éditeur ou un admin non délégué ne peut pas valider', async () => {
    const postId = await newPost();
    for (const who of [people.editor, people.admin]) {
      await expect(decidePost(db, who, postId, { type: 'validate' }, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it('une personne d’un autre client ne trouve pas le post (REC-01)', async () => {
    const postId = await newPost();
    await expect(decidePost(db, people.outsider, postId, { type: 'validate' }, NOW)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuse la validation tant qu’un marqueur bloquant reste dans le texte (VAL-03)', async () => {
    const postId = await newPost({ body: 'Rendez-vous le [À COMPLÉTER : date].' });
    await expect(decidePost(db, people.holder, postId, { type: 'validate' }, NOW)).rejects.toMatchObject({
      code: 'blocking_markers',
    });
  });

  it('exige une note pour demander une modification, et l’enregistre', async () => {
    const postId = await newPost();
    await expect(decidePost(db, people.holder, postId, { type: 'requestChanges', note: ' ' }, NOW)).rejects.toBeInstanceOf(RefusedError);
    await decidePost(db, people.holder, postId, { type: 'requestChanges', note: 'Raccourcir' }, NOW);
    expect(await row(postId)).toMatchObject({ status: 'modif', decision_note: 'Raccourcir' });
  });

  it('validé 10 minutes après son créneau : départ immédiat (RÈG-06, REC-06)', async () => {
    const postId = await createPost(db, workspaceId, accountId, { scheduled_at: TUESDAY_NOON, week_start: '2026-11-16' });
    const late = new Date(TUESDAY_NOON.getTime() + 10 * 60_000);
    const outcome = await decidePost(db, people.holder, postId, { type: 'validate' }, late);
    expect(outcome).toEqual({ status: 'valide', scheduledAt: late, departsNow: true });
    expect((await row(postId)).scheduled_at.toISOString()).toBe(late.toISOString());
  });
});

describe('correction du texte (révisions, RÈG-07)', () => {
  it('le titulaire corrige un post validé : nouvelle révision, le post reste validé', async () => {
    const postId = await newPost({ status: 'valide' });
    const outcome = await editPostText(db, people.holder, postId, 'Texte corrigé.', NOW);
    expect(outcome).toEqual({ revision: 2, status: 'valide', hasBlockingMarkers: false, visualNeedsReview: false });
    const current = await asSystem(db, (trx) =>
      trx
        .selectFrom('posts as p')
        .innerJoin('post_versions as v', 'v.id', 'p.current_version_id')
        .select(['v.body', 'v.author_user_id'])
        .where('p.id', '=', postId)
        .executeTakeFirstOrThrow(),
    );
    expect(current).toEqual({ body: 'Texte corrigé.', author_user_id: people.holder });
  });

  it('un éditeur non délégué corrige un post validé : il repasse « à valider »', async () => {
    const postId = await newPost({ status: 'valide' });
    expect((await editPostText(db, people.editor, postId, 'Retouche.', NOW)).status).toBe('a_valider');
  });

  it('la limite de 3 000 caractères se compte comme à l’écran, émojis compris', async () => {
    const postId = await newPost();
    await expect(editPostText(db, people.editor, postId, '🔥'.repeat(1600), NOW)).resolves.toMatchObject({ status: 'a_valider' });
    await expect(editPostText(db, people.editor, postId, '🔥'.repeat(3001), NOW)).rejects.toMatchObject({ code: 'body_too_long' });
  });

  it('un post « à modifier » corrigé à la main repasse à valider, et une demande suivante repart avec tous ses essais', async () => {
    const postId = await newPost();
    await asSystem(db, (trx) => trx.updateTable('posts').set({ status: 'modif', decision_note: 'Plus court', rework_attempts: 5, rework_retry_at: NOW }).where('id', '=', postId).execute());
    expect((await editPostText(db, people.holder, postId, 'Texte corrigé à la main.', NOW)).status).toBe('a_valider');
    expect(await row(postId)).toMatchObject({ status: 'a_valider', rework_attempts: 0, rework_retry_at: null });
    await asSystem(db, (trx) => trx.updateTable('posts').set({ rework_attempts: 2 }).where('id', '=', postId).execute());
    await decidePost(db, people.holder, postId, { type: 'requestChanges', note: 'Encore plus court' }, NOW);
    expect(await row(postId)).toMatchObject({ status: 'modif', rework_attempts: 0 });
  });

  it('signale un marqueur bloquant ajouté par la correction', async () => {
    const postId = await newPost();
    expect((await editPostText(db, people.editor, postId, 'Le [À VÉRIFIER] chiffre.', NOW)).hasBlockingMarkers).toBe(true);
  });

  it('un lecteur ou un contributeur qui n’est pas titulaire ne peut pas corriger', async () => {
    const postId = await newPost();
    for (const who of [people.viewer, people.contributor]) {
      await expect(editPostText(db, who, postId, 'x', NOW)).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it('refuse un texte vide ou trop long, et la correction d’un post déjà publié', async () => {
    const postId = await newPost();
    await expect(editPostText(db, people.holder, postId, '  ', NOW)).rejects.toMatchObject({ code: 'empty_body' });
    await expect(editPostText(db, people.holder, postId, 'x'.repeat(3001), NOW)).rejects.toMatchObject({ code: 'body_too_long' });
    const published = await newPost({ status: 'publie', published_at: NOW, external_post_urn: 'urn:li:share:1' });
    await expect(editPostText(db, people.holder, published, 'x', NOW)).rejects.toMatchObject({ code: 'not_editable' });
  });
});

describe('changer le créneau à la main (RÈG-04)', () => {
  it('accepte un créneau libre et l’inscrit dans l’historique', async () => {
    const postId = await newPost();
    const at = new Date('2026-12-01T13:00:00Z'); // mardi 1er décembre, 14h00
    expect(await reschedulePost(db, people.holder, postId, at, NOW)).toEqual({ scheduledAt: at, outsideAllowedHours: false });
    expect(await row(postId)).toMatchObject({ week_start: '2026-11-30', reschedule_count: 0 });
  });

  it('accepte un créneau en soirée mais le signale', async () => {
    const postId = await newPost();
    const evening = new Date('2026-12-02T19:00:00Z'); // 20h00
    expect((await reschedulePost(db, people.editor, postId, evening, NOW)).outsideAllowedHours).toBe(true);
  });

  it('refuse un créneau dans moins de 15 minutes', async () => {
    const postId = await newPost();
    await expect(reschedulePost(db, people.holder, postId, new Date(NOW.getTime() + 5 * 60_000), NOW)).rejects.toMatchObject({
      code: 'too_soon',
    });
  });

  it('refuse un lecteur', async () => {
    const postId = await newPost();
    await expect(reschedulePost(db, people.viewer, postId, new Date('2026-12-03T13:00:00Z'), NOW)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe('retrait et nouvel essai', () => {
  it('le titulaire retire un post validé (VAL-08)', async () => {
    const postId = await newPost({ status: 'valide' });
    expect(await withdrawPost(db, people.holder, postId, NOW)).toBe('a_valider');
  });

  it('« réessayer » après une erreur remet le post en file avec 3 tentatives (PUB-04)', async () => {
    const postId = await newPost({ status: 'erreur', scheduled_at: justPassed() });
    expect(await retryPublication(db, people.holder, postId, NOW)).toBe('en_publication');
    expect(await row(postId)).toMatchObject({ publish_retries_left: 3, publish_lease_until: null });
    await expect(retryPublication(db, people.viewer, postId, NOW)).rejects.toBeInstanceOf(RefusedError); // plus en erreur
  });

  it('un clic répété avant le créneau annoncé ne change rien (W1-01)', async () => {
    const slot = new Date(TUESDAY_NOON.getTime() + 40 * 7 * 24 * 3_600_000);
    const postId = await newPost({ status: 'erreur', scheduled_at: slot });
    for (const at of [NOW, new Date(NOW.getTime() + 2000)]) {
      expect(await retryPublicationOutcome(db, people.holder, postId, at)).toEqual({ status: 'erreur', postponedTo: slot, cause: 'creneau_a_venir' });
      expect(await row(postId)).toMatchObject({ status: 'erreur', scheduled_at: slot, next_publish_attempt_at: slot, last_error: 'Ce post partira à son créneau.' });
    }
  });

  it('la nuit, juste après son créneau : la relance attend le matin (W1-01)', async () => {
    const evening = new Date('2026-11-16T17:00:00Z'); // lundi 18 h à Paris
    const postId = await newPost({ status: 'erreur', scheduled_at: evening, week_start: '2026-11-16' });
    const outcome = await retryPublicationOutcome(db, people.holder, postId, new Date(evening.getTime() + 5 * 60_000));
    expect(outcome).toMatchObject({ status: 'erreur', cause: 'hors_plage' });
    expect(outcome.postponedTo?.getTime()).toBeGreaterThan(evening.getTime());
  });

  it('compte déconnecté depuis la validation : « republier » renvoie en validation (W1-02)', async () => {
    const other = await createAccount(db, workspaceId, { holder_user_id: people.holder, status: 'connected' });
    const postId = await createPost(db, workspaceId, other, { status: 'erreur', scheduled_at: justPassed(), week_start: '2026-11-16' });
    await asSystem(db, async (trx) => {
      await trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: NOW, finished_at: NOW, outcome: 'unknown' }).execute();
      await trx.updateTable('social_accounts').set({ disconnected_at: new Date(NOW.getTime() + 1000) }).where('id', '=', other).execute();
    });
    const later = new Date(NOW.getTime() + 60_000);
    expect(await retryPublicationOutcome(db, people.holder, postId, later, { confirmedAbsent: true })).toEqual({ status: 'a_valider', postponedTo: null });
    expect(await row(postId)).toMatchObject({ status: 'a_valider', next_publish_attempt_at: null });
  });
});

describe('la décision du titulaire l’emporte tant que le post n’est pas parti (W2-01)', () => {
  const overridden = (postId: string) =>
    asSystem(db, (trx) => trx.selectFrom('notifications').select(['user_id', 'channel', 'payload']).where('kind', '=', 'post_a_revalider').where(sql<string>`payload ->> 'postId'`, '=', postId).execute());
  const refusal = { type: 'refuse', reason: 'sujet_sensible' } as const;

  /** La déléguée valide le post que le titulaire a encore ouvert sur son téléphone. */
  async function validatedByDelegate() {
    const postId = await newPost();
    await decidePost(db, people.delegate, postId, { type: 'validate' }, NOW);
    return postId;
  }

  it('reproduction : refus du titulaire après la validation de la déléguée, prévenue', async () => {
    const postId = await validatedByDelegate();
    const shown = (await getPostDetail(db, people.holder, postId, NOW)).contentStamp;
    expect(await decidePost(db, people.holder, postId, { ...refusal, contentStamp: shown }, NOW)).toMatchObject({ status: 'refuse', overrodeValidation: true });
    expect(await row(postId)).toMatchObject({ status: 'refuse', decided_by: people.holder, decided_as_delegate: false, decision_note: 'sujet_sensible' });
    const alerts = await overridden(postId);
    expect(new Set(alerts.map((a) => a.user_id))).toEqual(new Set([people.delegate]));
    expect(new Set(alerts.map((a) => a.channel))).toEqual(new Set(['email', 'in_app']));
    expect(alerts[0]?.payload).toMatchObject({ cause: 'titulaire', decision: 'refuse' });
  });

  it('variante : demande de modification, la reprise repart de zéro', async () => {
    const postId = await validatedByDelegate();
    await asSystem(db, (trx) => trx.updateTable('posts').set({ rework_attempts: 2 }).where('id', '=', postId).execute());
    await decidePost(db, people.holder, postId, { type: 'requestChanges', note: 'Retirer le chiffre' }, NOW);
    expect(await row(postId)).toMatchObject({ status: 'modif', decision_note: 'Retirer le chiffre', rework_attempts: 0 });
  });

  it('variante : deux onglets d’une même personne, sans notification à soi-même', async () => {
    const postId = await newPost();
    await decidePost(db, people.holder, postId, { type: 'validate' }, NOW);
    await decidePost(db, people.holder, postId, refusal, new Date(NOW.getTime() + 2000));
    expect((await row(postId)).status).toBe('refuse');
    expect(await overridden(postId)).toEqual([]);
  });

  it('la déléguée peut revenir sur sa propre validation, pas sur celle du titulaire', async () => {
    const own = await validatedByDelegate();
    expect((await decidePost(db, people.delegate, own, refusal, NOW)).status).toBe('refuse');
    const holders = await newPost();
    await decidePost(db, people.holder, holders, { type: 'validate' }, NOW);
    await expect(decidePost(db, people.delegate, holders, refusal, NOW)).rejects.toMatchObject({ code: 'deja_valide' });
    expect((await row(holders)).status).toBe('valide');
  });

  it('une personne sans lien avec le compte n’annule rien', async () => {
    const postId = await validatedByDelegate();
    await expect(decidePost(db, people.editor, postId, refusal, NOW)).rejects.toMatchObject({ code: 'transition_not_allowed' });
    expect((await row(postId)).status).toBe('valide');
  });

  it('relance en attente, rien en cours d’envoi : le refus l’arrête', async () => {
    const postId = await newPost({ status: 'en_publication', scheduled_at: justPassed(), next_publish_attempt_at: new Date(NOW.getTime() + 60_000), publish_retries_left: 2 });
    expect((await decidePost(db, people.holder, postId, refusal, NOW)).status).toBe('refuse');
    expect(await row(postId)).toMatchObject({ status: 'refuse', next_publish_attempt_at: null, publish_lease_until: null, publish_resume_until: null });
  });

  it('en erreur certaine : le refus l’emporte ; en issue incertaine, il faut d’abord vérifier', async () => {
    const certain = await newPost({ status: 'erreur', scheduled_at: justPassed(), publish_resume_until: new Date(NOW.getTime() + 3_600_000), next_publish_attempt_at: new Date(NOW.getTime() + 60_000) });
    await asSystem(db, (trx) => trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: certain, attempt: 1, idempotency_key: `${certain}:1`, started_at: NOW, finished_at: NOW, outcome: 'not_created' }).execute());
    expect((await decidePost(db, people.holder, certain, refusal, NOW)).status).toBe('refuse');
    expect(await row(certain)).toMatchObject({ next_publish_attempt_at: null, publish_resume_until: null });

    const unsure = await newPost({ status: 'erreur', scheduled_at: justPassed() });
    await asSystem(db, (trx) => trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: unsure, attempt: 1, idempotency_key: `${unsure}:1`, started_at: NOW, finished_at: NOW, outcome: 'unknown' }).execute());
    await expect(decidePost(db, people.holder, unsure, refusal, NOW)).rejects.toMatchObject({ code: 'publication_a_verifier' });
    expect((await row(unsure)).status).toBe('erreur');
  });

  it('remis en file après une vérification : une ancienne issue incertaine ne bloque plus le refus', async () => {
    const postId = await newPost({ status: 'valide', scheduled_at: justPassed() });
    await asSystem(db, (trx) => trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: NOW, finished_at: NOW, outcome: 'unknown' }).execute());
    expect((await decidePost(db, people.holder, postId, refusal, NOW)).status).toBe('refuse');
  });

  it('envoi déjà commencé : message exact, rien n’est changé', async () => {
    const postId = await newPost({ status: 'en_publication', scheduled_at: justPassed(), publish_lease_until: new Date(NOW.getTime() + 600_000) });
    await asSystem(db, (trx) => trx.insertInto('publish_attempts').values({ workspace_id: workspaceId, post_id: postId, attempt: 1, idempotency_key: `${postId}:1`, started_at: NOW }).execute());
    await expect(decidePost(db, people.holder, postId, refusal, NOW)).rejects.toMatchObject({ code: 'envoi_en_cours' });
    await expect(decidePost(db, people.holder, postId, { type: 'requestChanges', note: 'Stop' }, NOW)).rejects.toMatchObject({ code: 'envoi_en_cours' });
    expect((await row(postId)).status).toBe('en_publication');
  });

  it('e-mail de publication manuelle encore en file : rien n’est parti, le refus l’emporte (X1-01)', async () => {
    const postId = await newPost({ status: 'en_publication', scheduled_at: justPassed(), published_manually: true, next_publish_attempt_at: null });
    expect(await decidePost(db, people.holder, postId, refusal, NOW)).toMatchObject({ status: 'refuse', overrodeValidation: true });
    expect(await row(postId)).toMatchObject({ status: 'refuse', published_manually: false });
  });

  it('post publié : plus aucune décision possible', async () => {
    const postId = await newPost({ status: 'publie', scheduled_at: justPassed(), published_at: NOW, published_manually: true });
    await expect(decidePost(db, people.holder, postId, refusal, NOW)).rejects.toMatchObject({ code: 'transition_not_allowed' });
  });

  it('matrice 3.3 : un titulaire passé Lecteur garde la décision sur son propre compte', async () => {
    const reader = await createUser(db, 'titulaire-lecteur');
    await addMember(db, workspaceId, reader, 'viewer');
    const account = await createAccount(db, workspaceId, { holder_user_id: reader, status: 'connected' });
    const postId = await createPost(db, workspaceId, account, { scheduled_at: new Date(TUESDAY_NOON.getTime() + 60_000), week_start: '2026-11-16' });
    expect((await decidePost(db, reader, postId, { type: 'validate' }, NOW)).status).toBe('valide');
    expect((await decidePost(db, reader, postId, refusal, NOW)).status).toBe('refuse');
  });
});

describe('premier commentaire et marqueurs (W1-03)', () => {
  it('un marqueur invisible dans le commentaire bloque la validation et se signale', async () => {
    const postId = await newPost({ first_comment: 'Le lien [À​ COMPLÉTER : adresse]' });
    const detail = await getPostDetail(db, people.holder, postId, NOW);
    expect(detail).toMatchObject({ hasBlockingMarkers: true, firstCommentHasMarkers: true, markers: [] });
    await expect(decidePost(db, people.holder, postId, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'blocking_markers' });
  });

  it('un marqueur invisible dans le texte est refusé à la validation', async () => {
    const postId = await newPost({ body: 'Le [À⁠ VÉRIFIER] chiffre.' });
    const detail = await getPostDetail(db, people.holder, postId, NOW);
    expect(detail.markers).toHaveLength(1);
    await expect(decidePost(db, people.holder, postId, { type: 'validate' }, NOW)).rejects.toMatchObject({ code: 'blocking_markers' });
  });
});
