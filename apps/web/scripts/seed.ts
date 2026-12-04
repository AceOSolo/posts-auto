/**
 * Données de démonstration pour le développement local : npm run seed -w @posts-auto/web
 *
 * Recrée à chaque exécution l'organisation « Démo Secutop » : un espace, trois comptes
 * LinkedIn, quatre personnes et des posts dans tous les états. Les adresses e-mail sont
 * fictives (domaine réservé example.test) : le lien de connexion s'affiche dans la
 * console du serveur de développement.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { DEFAULT_WORKSPACE_CALENDAR, atLocal, isoWeekBounds, localDate } from '@posts-auto/core';
import { DEFAULT_DATABASE_URL, asSystem, createDatabase } from '@posts-auto/db';
import { FileMediaStore, TokenCipher } from '@posts-auto/worker';

// Mêmes clés de chiffrement que le serveur de développement, qui lit .env.local.
const localEnv = path.resolve(import.meta.dirname, '../.env.local');
if (existsSync(localEnv)) process.loadEnvFile(localEnv);

const ORG_NAME = 'Démo Secutop';
const db = createDatabase(process.env['DATABASE_URL'] ?? DEFAULT_DATABASE_URL, { maxConnections: 2 });
const media = new FileMediaStore(process.env['MEDIA_ROOT'] ?? path.resolve(import.meta.dirname, '../../../.media'));

/** Image PNG unie (couleur RVB), sans dépendance. */
function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RVB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3).fill(Buffer.from([r, g, b]))]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const calendar = DEFAULT_WORKSPACE_CALENDAR;
const now = new Date();
const monday = localDate(isoWeekBounds(now, calendar).start, calendar);
/** Créneau « jour J de la semaine courante + décalage, à HH:mm », heure de Paris. */
function slot(daysFromToday: number, time: string): Date {
  const day = new Date(now.getTime() + daysFromToday * 86_400_000);
  const at = atLocal(localDate(day, calendar), time, calendar);
  if (at === null) throw new Error('créneau inexistant');
  return at;
}
const weekStartOf = (at: Date) => localDate(isoWeekBounds(at, calendar).start, calendar);
/** Sujet de la banque placé dans le planning de la page (PLA-03). */
const bankSubjectTitle = () => 'Les 5 erreurs les plus fréquentes dans un document unique';

await asSystem(db, async (trx) => {
  await trx.deleteFrom('organizations').where('name', '=', ORG_NAME).execute();
  // Personnes ajoutées par les tests de fumée lors d'un passage précédent.
  await trx.deleteFrom('users').where('email', '=', 'nouvelle.recrue@demo.example.test').execute();
  // Remet à zéro la limite de 5 liens de connexion par quart d'heure (SEC-06) des comptes de démonstration.
  await trx.deleteFrom('login_tokens').where('email', 'like', '%@demo.example.test').execute();
  // Limite de 10 inscriptions par heure et par adresse IP : remise à zéro pour les adresses de démonstration.
  await trx.deleteFrom('signup_requests').where('email', 'like', '%@demo.example.test').execute();
  // Même chose pour les demandes de démonstration (5 par heure et par adresse IP).
  await trx.deleteFrom('demo_requests').where('email', 'like', '%@demo.example.test').execute();
  // Double authentification activée par le test de fumée (SEC-04) : retirée.
  await trx.deleteFrom('user_totp').where('user_id', 'in', (eb) => eb.selectFrom('users').select('id').where('email', 'like', '%@demo.example.test')).execute();
  // Mots de passe choisis pendant une recette, et essais manqués : la démo repart par le lien.
  await trx.deleteFrom('user_passwords').where('user_id', 'in', (eb) => eb.selectFrom('users').select('id').where('email', 'like', '%@demo.example.test')).execute();
  await trx.deleteFrom('password_login_failures').where('email', 'like', '%@demo.example.test').execute();

  const users: Record<string, string> = {};
  for (const [key, fullName] of [
    ['jp', 'Jean-Pierre (dirigeant)'],
    ['alexis', 'Alexis (communication)'],
    ['claire', 'Claire (formatrice)'],
    ['direction', 'Direction (lecture)'],
  ] as const) {
    const row = await trx
      .insertInto('users')
      .values({ email: `${key}@demo.example.test`, full_name: fullName })
      // Démonstration : comptes « récents », donc dans le délai de mise en place de la double
      // authentification (SEC-04) ; elle reste à essayer depuis « Mon compte ».
      .onConflict((oc) => oc.column('email').doUpdateSet({ full_name: fullName, created_at: new Date() }))
      .returning('id')
      .executeTakeFirstOrThrow();
    users[key] = row.id;
  }

  const org = await trx.insertInto('organizations').values({ name: ORG_NAME, kind: 'entreprise' }).returning('id').executeTakeFirstOrThrow();
  await trx.insertInto('org_members').values({ org_id: org.id, user_id: users['jp'] as string, role: 'owner' }).execute();
  // Espace déjà mis en place : l'assistant de démarrage (ONB-03) ne s'y affiche pas.
  const ws = await trx
    .insertInto('workspaces')
    .values({ org_id: org.id, name: 'Secutop', website: 'https://www.secutop.fr', sector: 'Prévention des risques professionnels', company_size: '10-49', onboarding_done_at: new Date() })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('workspace_members')
    .values([
      // Comme à l'inscription : le propriétaire est administrateur de son premier espace. Sans
      // cela, les autres membres ne voient pas son nom et ses comptes passent pour « sans titulaire ».
      { workspace_id: ws.id, user_id: users['jp'] as string, role: 'admin' },
      { workspace_id: ws.id, user_id: users['alexis'] as string, role: 'admin' },
      { workspace_id: ws.id, user_id: users['claire'] as string, role: 'contributor' },
      { workspace_id: ws.id, user_id: users['direction'] as string, role: 'viewer' },
    ])
    .execute();

  const account = async (name: string, kind: 'profile' | 'page', holder: string) =>
    (
      await trx
        .insertInto('social_accounts')
        .values({ workspace_id: ws.id, kind, display_name: name, holder_user_id: holder, external_urn: `urn:li:${kind === 'page' ? 'organization' : 'person'}:demo-${name.replace(/\W/g, '')}` })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  const jpProfile = await account('Jean-Pierre Martin', 'profile', users['jp'] as string);
  const pageSecutop = await account('Secutop', 'page', users['jp'] as string);
  const claireProfile = await account('Claire Durand', 'profile', users['claire'] as string);
  // ROL-01 : la com' valide la page à la place du dirigeant.
  await trx.insertInto('account_delegates').values({ account_id: pageSecutop, workspace_id: ws.id, user_id: users['alexis'] as string }).execute();

  // Comptes connectés en simulation (LINKEDIN_MODE=fake) : sans jeton, ils s'afficheraient « À reconnecter »
  // et leurs posts ne partiraient pas. Avec la vraie application LinkedIn, ils restent à reconnecter.
  if (process.env['LINKEDIN_MODE'] === 'fake') {
    const cipher = TokenCipher.fromEnv(process.env);
    const connectedAt = new Date();
    const inDays = (days: number) => new Date(connectedAt.getTime() + days * 86_400_000);
    for (const [accountId, holder] of [
      [jpProfile, users['jp']],
      [pageSecutop, users['jp']],
      [claireProfile, users['claire']],
    ] as [string, string][]) {
      await trx
        .insertInto('social_tokens')
        .values({
          account_id: accountId,
          workspace_id: ws.id,
          oauth_client_id: 'fake-client',
          access_token_enc: Buffer.from(cipher.encrypt(`fake-access-${accountId}`, accountId)),
          refresh_token_enc: Buffer.from(cipher.encrypt(`fake-refresh-${accountId}`, accountId)),
          scopes: ['openid', 'profile', 'w_member_social'],
          expires_at: inDays(60),
          refresh_expires_at: inDays(365),
          last_checked_at: connectedAt,
          connected_by: holder,
          expiry_alerts_sent: [],
          revoked_at: null,
        })
        .execute();
      // Même version de texte que le parcours de connexion (CONSENT_TEXT_VERSION).
      await trx
        .insertInto('account_consents')
        .values((['publish', 'store_profile'] as const).map((kind) => ({ workspace_id: ws.id, account_id: accountId, user_id: holder, kind, text_version: 'consentement-v1-2026-11', granted_at: connectedAt, ip: null })))
        .execute();
    }
  }

  // Incrément 1b : fiches des comptes (EDI-04), ligne éditoriale (EDI-01), état de l'offre (EDI-03),
  // exemples (EDI-05), banque de sujets (PLA-03), planning (PLA-01), événement (PLA-04), idée (IDE-01).
  const slots = (...list: [number, string][]) => JSON.stringify(list.map(([weekday, time]) => ({ weekday, time })));
  await trx
    .insertInto('account_profiles')
    .values([
      { account_id: jpProfile, workspace_id: ws.id, voice: 'je', tenor: 'Dirigeant de terrain, direct, sans jargon', posts_per_week: 1, usual_slots: slots([2, '12:00']) },
      { account_id: pageSecutop, workspace_id: ws.id, voice: 'nous', tenor: 'Pédagogique et rassurant', posts_per_week: 2, optional_per_week: 1, usual_slots: slots([3, '09:30'], [4, '12:00']) },
      { account_id: claireProfile, workspace_id: ws.id, voice: 'je', tenor: 'Formatrice, concrète, proche des stagiaires', posts_per_week: 1, usual_slots: slots([4, '17:30']) },
    ])
    .execute();
  await trx
    .insertInto('editorial_lines')
    .values({
      workspace_id: ws.id,
      version: 1,
      positioning: 'Organisme de formation et de conseil en santé et sécurité au travail pour les PME et ETI.',
      offers: 'Formations SST, incendie, gestes et postures ; accompagnement au document unique ; webinaires de prévention.',
      audiences: 'Dirigeants de PME, responsables RH et QHSE, salariés désignés compétents en prévention.',
      allowed_proofs: 'Plus de 20 ans d’expérience ; organisme certifié Qualiopi.',
      tone: 'Concret, bienveillant, jamais alarmiste.',
      banned_phrases: ['leader du marché', 'n°1'],
      rules: JSON.stringify({}),
      created_by: users['alexis'] as string,
    })
    .execute();
  await trx
    .insertInto('offer_items')
    .values([
      { workspace_id: ws.id, position: 1, name: 'Formation SST (sauveteur secouriste du travail)', status: 'available', pricing: 'paid' },
      { workspace_id: ws.id, position: 2, name: 'Accompagnement au document unique', status: 'available', pricing: 'paid' },
      { workspace_id: ws.id, position: 3, name: 'Webinaires de prévention', status: 'available', pricing: 'free' },
      { workspace_id: ws.id, position: 4, name: 'Application mobile d’auto-diagnostic', description: 'En cours de développement', status: 'planned' },
    ])
    .execute();
  await trx
    .insertInto('reference_posts')
    .values({
      workspace_id: ws.id,
      account_id: jpProfile,
      label: 'imiter',
      body: 'Hier, un client m’a dit : « la sécurité, c’est de la paperasse ». Je lui ai montré son propre registre d’accidents.\n\nDeux ans, zéro arrêt depuis qu’ils ont revu leurs postes de travail.\n\nLa prévention, ce n’est pas un classeur. C’est une habitude.',
      note: 'Bon ton : une anecdote, un chiffre du client, une phrase qui reste',
      created_by: users['jp'] as string,
    })
    .execute();
  await trx.insertInto('learned_preferences').values({ account_id: jpProfile, workspace_id: ws.id, summary: 'Phrases courtes. Pas de jargon juridique. Toujours un exemple concret de terrain.' }).execute();
  const bankSubject = await trx
    .insertInto('subject_bank')
    .values([
      { workspace_id: ws.id, account_id: pageSecutop, position: 1, subject: 'Les 5 erreurs les plus fréquentes dans un document unique', theme: 'DUERP', angle: 'Liste pratique' },
      { workspace_id: ws.id, account_id: pageSecutop, position: 2, subject: 'Pourquoi recycler sa formation SST tous les deux ans', theme: 'SST' },
      { workspace_id: ws.id, account_id: jpProfile, position: 3, subject: 'Ce que vingt ans de prévention m’ont appris sur les PME', theme: 'Témoignage' },
      { workspace_id: ws.id, account_id: null, position: 4, subject: 'Le rôle du salarié désigné compétent en prévention', theme: 'Réglementation' },
    ])
    .returning('id')
    .execute();
  const nextMonday = localDate(new Date(isoWeekBounds(now, calendar).start.getTime() + 7 * 86_400_000), calendar);
  await trx
    .insertInto('planning_cells')
    .values([
      { workspace_id: ws.id, row_kind: 'account', account_id: jpProfile, week_start: nextMonday, position: 1, content: 'Retour d’expérience : un audit du document unique chez un client industriel', created_by: users['alexis'] as string },
      { workspace_id: ws.id, row_kind: 'account', account_id: pageSecutop, week_start: nextMonday, position: 1, content: bankSubjectTitle(), subject_id: bankSubject[0]?.id ?? null, created_by: users['alexis'] as string },
      { workspace_id: ws.id, row_kind: 'event', row_label: 'Salons', week_start: nextMonday, position: 1, content: 'Préparation du salon Preventica', created_by: users['alexis'] as string },
    ])
    .execute();
  const salon = await trx
    .insertInto('events')
    .values({ workspace_id: ws.id, title: 'Salon Preventica', starts_on: localDate(slot(16, '09:00'), calendar), link: 'https://www.preventica.com', details: 'Stand Secutop, démonstrations de premiers secours.', created_by: users['alexis'] as string })
    .returning('id')
    .executeTakeFirstOrThrow();
  await trx
    .insertInto('event_accounts')
    .values([
      { event_id: salon.id, account_id: pageSecutop, workspace_id: ws.id },
      { event_id: salon.id, account_id: jpProfile, workspace_id: ws.id },
    ])
    .execute();
  await trx
    .insertInto('ideas')
    .values({ workspace_id: ws.id, title: 'Notre nouvelle salle de formation à Lyon', details: 'Ouverte en novembre, 40 m², mannequins de secourisme neufs.', origin: 'team', all_accounts: true, created_by: users['claire'] as string })
    .execute();

  const post = async (
    accountId: string,
    at: Date,
    body: string,
    extra: { status?: 'a_valider' | 'valide' | 'publie' | 'erreur'; photos?: [number, number, number][]; reschedule?: Date; error?: string } = {},
  ) => {
    const status = extra.status ?? 'a_valider';
    const row = await trx
      .insertInto('posts')
      .values({
        workspace_id: ws.id,
        account_id: accountId,
        scheduled_at: at,
        week_start: weekStartOf(at),
        status,
        origin: 'planning',
        ...(extra.reschedule ? { original_scheduled_at: extra.reschedule, reschedule_count: 1 } : {}),
        ...(status === 'publie' ? { published_at: at, external_post_urn: 'urn:li:share:demo', external_post_url: 'https://www.linkedin.com/feed/' } : {}),
        ...(extra.error ? { last_error: extra.error } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const version = await trx
      .insertInto('post_versions')
      .values({ workspace_id: ws.id, post_id: row.id, revision: 1, body, author_kind: 'ai' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx.updateTable('posts').set({ current_version_id: version.id }).where('id', '=', row.id).execute();
    for (const [index, color] of (extra.photos ?? []).entries()) {
      const key = `${ws.id}/${row.id}/photo-${index + 1}.png`;
      await media.write(key, solidPng(600, 600, color));
      const asset = await trx
        .insertInto('media_assets')
        .values({ workspace_id: ws.id, kind: 'upload', storage_key: key, mime: 'image/png', width: 600, height: 600 })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('post_media')
        .values({ workspace_id: ws.id, post_id: row.id, asset_id: asset.id, position: index + 1, alt_text: `Photo ${index + 1} de la formation` })
        .execute();
    }
    return row.id;
  };

  const jpPost = await post(
    jpProfile,
    slot(1, '12:00'),
    'Le document unique, ce n’est pas un classeur qui dort dans un tiroir.\n\nCette semaine, trois clients m’ont posé la même question : « à quelle fréquence faut-il le mettre à jour ? » La réponse courte : au moins une fois par an, et à chaque changement important (nouvel équipement, nouveau poste, accident).\n\nEt vous, quand avez-vous relu le vôtre pour la dernière fois ?',
  );
  await post(
    pageSecutop,
    slot(2, '09:30'),
    'Webinaire gratuit le [À COMPLÉTER : date] : « Prévenir les TMS dans les métiers de service ».\n\nAu programme : les gestes à risque, les aménagements simples, et les aides financières disponibles.\n\nInscription en commentaire.',
  );
  await post(claireProfile, slot(3, '17:30'), 'Retour sur la formation SST de la semaine dernière à Lyon : 12 stagiaires, deux jours intenses et beaucoup de mises en situation.\n\nMerci à toute l’équipe pour l’accueil !', {
    photos: [
      [15, 91, 140],
      [240, 165, 0],
      [30, 120, 80],
    ],
  });
  await post(jpProfile, slot(4, '12:00'), 'Prévention : ce que la nouvelle réglementation change pour les PME (version validée).', { status: 'valide' });
  const publishedPost = await post(pageSecutop, slot(-1, '12:00'), 'Bienvenue à nos deux nouveaux formateurs ! (post déjà publié)', { status: 'publie' });
  // Meilleurs moments pour publier : posts publiés des semaines passées, avec leurs statistiques
  // à J+7. Ceux du mardi midi marchent nettement mieux que ceux du mercredi matin.
  // Jour de la semaine à Paris, comme `slot` : en UTC, il serait faux juste après minuit.
  const isoToday = ((new Date(`${localDate(now, calendar)}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const pastDay = (weeksAgo: number, weekday: number) => -7 * weeksAgo + (weekday - isoToday);
  const pastPosts: [number, number, string, string, { impressions: number; reactions: number; comments: number; shares: number }][] = [
    [2, 2, '12:00', 'Trois idées reçues sur le défibrillateur, et ce qu’il faut vraiment savoir.', { impressions: 1450, reactions: 52, comments: 9, shares: 4 }],
    [3, 2, '12:00', 'Formation SST : pourquoi le recyclage tous les deux ans compte vraiment.', { impressions: 1320, reactions: 47, comments: 7, shares: 3 }],
    [4, 2, '12:00', 'Le registre de sécurité, mode d’emploi en cinq points.', { impressions: 1210, reactions: 41, comments: 6, shares: 2 }],
    [2, 3, '09:30', 'Nos sessions incendie du mois prochain sont ouvertes.', { impressions: 980, reactions: 11, comments: 1, shares: 0 }],
    [3, 3, '09:30', 'Rappel : la vérification annuelle des extincteurs approche.', { impressions: 1010, reactions: 13, comments: 0, shares: 1 }],
    [4, 3, '09:30', 'Bienvenue à notre nouvelle cliente, une crèche lyonnaise.', { impressions: 920, reactions: 9, comments: 1, shares: 0 }],
  ];
  for (const [weeksAgo, weekday, time, body, stats] of pastPosts) {
    const id = await post(pageSecutop, slot(pastDay(weeksAgo, weekday), time), body, { status: 'publie' });
    await trx.insertInto('post_stats').values({ post_id: id, workspace_id: ws.id, day_offset: 7, ...stats }).execute();
  }
  const failedPost = await post(claireProfile, slot(0, '08:30'), 'Trois réflexes pour bien démarrer la semaine en sécurité.', {
    status: 'erreur',
    error: 'LinkedIn est momentanément indisponible : nouvel essai plus tard.',
  });
  const movedPost = await post(pageSecutop, slot(1, '15:00'), 'Nos prochaines sessions de formation incendie sont ouvertes. (post replanifié faute de validation)', {
    reschedule: slot(-1, '15:00'),
  });

  // Centre de notifications (NOT-01) : quelques nouvelles et quelques déjà lues.
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3_600_000);
  const inApp = (user: string, kind: string, payload: Record<string, unknown>, at: Date, read: boolean) => ({
    user_id: users[user] as string,
    workspace_id: ws.id,
    kind,
    payload,
    channel: 'in_app',
    created_at: at,
    read_at: read ? at : null,
  });
  await trx
    .insertInto('notifications')
    .values([
      inApp('alexis', 'publication_erreur', { postId: failedPost, accountName: 'Claire Durand' }, hoursAgo(1), false),
      inApp('alexis', 'post_replanifie', { postId: movedPost, accountName: 'Secutop' }, hoursAgo(20), false),
      inApp('alexis', 'posts_prets', { count: 3 }, hoursAgo(50), true),
      inApp('alexis', 'post_publie', { postId: publishedPost }, hoursAgo(26), true),
      inApp('jp', 'rappel_validation', { postId: jpPost, accountName: 'Jean-Pierre Martin', scheduledAt: slot(1, '12:00').toISOString(), timeZone: 'Europe/Paris' }, hoursAgo(2), false),
      inApp('jp', 'recap_hebdo', { count: 1, week: monday }, hoursAgo(72), true),
    ])
    .execute();

  // Incrément 1c : médiathèque (VIS-08). L'IA y choisit une vraie photo quand son nom, son
  // dossier ou ses mots-clés reprennent le sujet du post ; les modèles de départ sont copiés
  // à la première rédaction ou à la première visite de la page « Visuels ».
  const libraryPhotos: { label: string; folder: string; tags: string[]; color: [number, number, number] }[] = [
    { label: 'Salle de formation de Lyon', folder: 'Locaux', tags: ['formation', 'lyon', 'salle'], color: [70, 110, 150] },
    { label: 'Chantier de gros œuvre', folder: 'Chantiers', tags: ['chantier', 'sécurité', 'échafaudage'], color: [150, 120, 80] },
    { label: 'Exercice d’évacuation incendie', folder: 'Formations', tags: ['incendie', 'évacuation', 'formation'], color: [180, 60, 40] },
  ];
  for (const [index, photo] of libraryPhotos.entries()) {
    const key = `${ws.id}/mediatheque/demo-${index + 1}.png`;
    await media.write(key, solidPng(1200, 900, photo.color));
    await trx
      .insertInto('media_assets')
      .values({ workspace_id: ws.id, kind: 'upload', storage_key: key, mime: 'image/png', width: 1200, height: 900, in_library: true, label: photo.label, folder: photo.folder, tags: photo.tags })
      .execute();
  }
});

await db.destroy();
console.log(`Démo prête (semaine du ${monday}). Comptes : jp@, alexis@, claire@, direction@demo.example.test`);
console.log('Connexion : http://localhost:3000/connexion — le lien s’affiche dans la console du serveur.');
