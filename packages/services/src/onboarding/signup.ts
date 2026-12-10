/**
 * Inscription en libre-service (ONB-01, ONB-02, ONB-06).
 *
 * 1. La personne donne son adresse, son nom, le nom de son organisation et son type
 *    (entreprise ou agence). Rien n'est créé : un lien de confirmation est envoyé.
 * 2. Le clic sur « Créer mon espace » (pas la simple ouverture du lien : les antivirus de
 *    messagerie ouvrent les liens) crée la personne, l'organisation, son premier espace et
 *    l'essai gratuit de 14 jours, puis ouvre la session.
 *
 * Une adresse qui a déjà un compte reçoit un lien de connexion : la réponse affichée est la
 * même, on ne peut pas savoir si une adresse est inscrite. Limites : 5 demandes par adresse
 * et par quart d'heure (avec les liens de connexion), 10 par adresse IP et par heure.
 */
import { addMinutes } from '@posts-auto/core';
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { LOGIN_LINKS_PER_WINDOW, LOGIN_RATE_WINDOW_MINUTES, type SessionGrant, hashToken, newToken, normalizeEmail, openSession, requestLoginLink } from '../auth/auth.ts';
import { audit, cleanText } from '../audit.ts';
import { workspaceDefaults } from '../admin/platform.ts';
import { attachReferral, cleanReferralCode } from '../billing/referral.ts';
import { once } from '../guards.ts';
import { SIGNUP_TERMS_VERSION, recordTermsAcceptance } from '../rgpd/terms.ts';
import { expressSample } from '../site/express-sample.ts';

export const SIGNUP_LINK_TTL_MINUTES = 60;
export const SIGNUPS_PER_IP_PER_HOUR = 10;
/** Un lien expiré permet de redemander un lien pendant 30 jours, sans ressaisie. */
export const SIGNUP_RENEWAL_DAYS = 30;
/** ONB-06 : essai gratuit de 14 jours, sans carte bancaire. */
export const TRIAL_DAYS = 14;

export type OrgKind = 'entreprise' | 'agence';

export interface SignupInput {
  readonly email: string;
  readonly fullName: string;
  readonly orgName: string;
  readonly orgKind: string;
  /** Jeton du formulaire : un double clic n'envoie qu'un seul e-mail. */
  readonly submission?: string | null;
  /** Case « J'accepte les CGU et les CGV », cochée par la personne. */
  readonly termsAccepted: boolean;
  /** M15 : code du lien de parrainage par lequel la personne est arrivée. */
  readonly referralCode?: string | null;
  /** M16 : outil gratuit du site d'où vient la personne (« testeur » ou « exemple »). */
  readonly source?: string | null;
  /** M16 : post d'exemple rédigé par l'outil ; son site devient celui du premier espace. */
  readonly expressSampleId?: string | null;
}

/** M16 : outils gratuits du site dont on mesure les inscriptions. */
export const SIGNUP_SOURCES = ['exemple', 'testeur'] as const;
export type SignupSource = (typeof SIGNUP_SOURCES)[number];

export function cleanSignupSource(value: string | null | undefined): SignupSource | null {
  return SIGNUP_SOURCES.find((source) => source === value) ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SignupRequest =
  /** Même formulaire déjà reçu : l'e-mail est parti, rien à refaire. */
  | { readonly kind: 'duplicate' }
  /** Nouvelle adresse : lien de confirmation à envoyer. */
  | { readonly kind: 'confirm'; readonly email: string; readonly fullName: string; readonly token: string; readonly expiresAt: Date }
  /** Adresse déjà inscrite : lien de connexion à envoyer (même message affiché). */
  | { readonly kind: 'login'; readonly email: string; readonly token: string }
  | { readonly kind: 'rate_limited' }
  /** Champ manquant ou invalide. */
  | { readonly kind: 'invalid'; readonly field: 'email' | 'nom' | 'organisation' | 'type' | 'conditions' };

export async function requestSignup(db: Database, input: SignupInput, now: Date, ip?: string): Promise<SignupRequest> {
  const email = normalizeEmail(input.email);
  if (email === null) return { kind: 'invalid', field: 'email' };
  const fullName = cleanText(input.fullName, 120);
  if (fullName === null) return { kind: 'invalid', field: 'nom' };
  const orgName = cleanText(input.orgName, 120);
  if (orgName === null) return { kind: 'invalid', field: 'organisation' };
  if (input.orgKind !== 'entreprise' && input.orgKind !== 'agence') return { kind: 'invalid', field: 'type' };
  if (input.termsAccepted !== true) return { kind: 'invalid', field: 'conditions' };

  if (input.submission !== undefined && input.submission !== null) {
    let first = false;
    await asSystem(db, (trx) =>
      once(trx, { id: null, owner: 'inscription' }, 'demande', input.submission, { email }, now, async () => {
        first = true;
        return 'envoye';
      }),
    );
    if (!first) return { kind: 'duplicate' };
  }

  const known = await asSystem(db, (trx) => trx.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst());
  if (known !== undefined) {
    const login = await requestLoginLink(db, email, now, ip);
    return login.kind === 'send' ? { kind: 'login', email, token: login.token } : { kind: 'rate_limited' };
  }

  // Le site vient de l'exemple enregistré par l'outil (déjà lu une fois), jamais de l'adresse de la page.
  const sample = typeof input.expressSampleId === 'string' && UUID.test(input.expressSampleId) ? await expressSample(db, input.expressSampleId, now) : null;
  const source = sample !== null ? 'exemple' : cleanSignupSource(input.source);

  return asSystem(db, async (trx) => {
    const since = addMinutes(now, -LOGIN_RATE_WINDOW_MINUTES);
    const byEmail = await trx.selectFrom('signup_requests').select((eb) => eb.fn.countAll<string>().as('n')).where('email', '=', email).where('created_at', '>', since).executeTakeFirstOrThrow();
    if (Number(byEmail.n) >= LOGIN_LINKS_PER_WINDOW) return { kind: 'rate_limited' };
    if (ip !== undefined) {
      const byIp = await trx
        .selectFrom('signup_requests')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('requested_ip', '=', ip)
        .where('created_at', '>', addMinutes(now, -60))
        .executeTakeFirstOrThrow();
      if (Number(byIp.n) >= SIGNUPS_PER_IP_PER_HOUR) return { kind: 'rate_limited' };
    }
    const token = newToken();
    const expiresAt = addMinutes(now, SIGNUP_LINK_TTL_MINUTES);
    await trx
      .insertInto('signup_requests')
      .values({ token_hash: hashToken(token), email, full_name: fullName, org_name: orgName, org_kind: input.orgKind as OrgKind, expires_at: expiresAt, requested_ip: ip ?? null, created_at: now, terms_version: SIGNUP_TERMS_VERSION, terms_accepted_at: now, referral_code: cleanReferralCode(input.referralCode), source, website: sample?.website ?? null })
      .execute();
    return { kind: 'confirm', email, fullName, token, expiresAt };
  });
}

/** Demande en attente, pour la page de confirmation (rien n'est consommé). */
export async function pendingSignup(db: Database, token: string, now: Date): Promise<{ email: string; orgName: string; orgKind: OrgKind } | null> {
  const row = await asSystem(db, (trx) =>
    trx
      .selectFrom('signup_requests')
      .select(['email', 'org_name', 'org_kind'])
      .where('token_hash', '=', hashToken(token))
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst(),
  );
  return row === undefined ? null : { email: row.email, orgName: row.org_name, orgKind: row.org_kind as OrgKind };
}

/** Lien expiré mais encore renouvelable : la page propose d'en recevoir un autre. */
export async function expiredSignup(db: Database, token: string, now: Date): Promise<boolean> {
  const row = await asSystem(db, (trx) =>
    trx
      .selectFrom('signup_requests')
      .select('email')
      .where('token_hash', '=', hashToken(token))
      .where('used_at', 'is', null)
      .where('expires_at', '<=', now)
      .where('expires_at', '>', addMinutes(now, -SIGNUP_RENEWAL_DAYS * 24 * 60))
      .executeTakeFirst(),
  );
  return row !== undefined;
}

/**
 * Envoie un nouveau lien à partir d'un lien expiré, sans rien ressaisir et sans afficher
 * l'adresse. Mêmes limites qu'une demande ; l'ancien lien ne peut plus resservir.
 */
export async function renewSignup(db: Database, token: string, now: Date, ip?: string): Promise<SignupRequest> {
  const request = await asSystem(db, (trx) =>
    trx
      .updateTable('signup_requests')
      .set({ used_at: now })
      .where('token_hash', '=', hashToken(token))
      .where('used_at', 'is', null)
      .where('expires_at', '<=', now)
      .where('expires_at', '>', addMinutes(now, -SIGNUP_RENEWAL_DAYS * 24 * 60))
      .returning(['email', 'full_name', 'org_name', 'org_kind', 'terms_version', 'terms_accepted_at', 'referral_code', 'source', 'website'])
      .executeTakeFirst(),
  );
  if (request === undefined) return { kind: 'invalid', field: 'email' };
  const renewed = await requestSignup(db, { email: request.email, fullName: request.full_name, orgName: request.org_name, orgKind: request.org_kind, termsAccepted: request.terms_accepted_at !== null, referralCode: request.referral_code }, now, ip);
  // L'acceptation reste celle donnée par la personne : même version, même date.
  if (renewed.kind === 'confirm') {
    await asSystem(db, (trx) =>
      trx
        .updateTable('signup_requests')
        .set({ terms_version: request.terms_version, terms_accepted_at: request.terms_accepted_at, source: request.source, website: request.website })
        .where('token_hash', '=', hashToken(renewed.token))
        .execute(),
    );
  }
  // Limite atteinte : aucun e-mail n'est parti, l'ancien lien reste utilisable pour réessayer.
  if (renewed.kind === 'rate_limited') {
    await asSystem(db, (trx) => trx.updateTable('signup_requests').set({ used_at: null }).where('token_hash', '=', hashToken(token)).execute());
  }
  return renewed;
}

async function firstWorkspaceOf(trx: Tx, userId: string): Promise<string | null> {
  const workspace = await trx
    .selectFrom('workspaces as w')
    .leftJoin('workspace_members as m', 'm.workspace_id', 'w.id')
    .leftJoin('org_members as o', 'o.org_id', 'w.org_id')
    .select('w.id')
    .where((eb) => eb.or([eb('m.user_id', '=', userId), eb.and([eb('o.user_id', '=', userId), eb('o.role', '=', 'owner')])]))
    .orderBy('w.created_at')
    .limit(1)
    .executeTakeFirst();
  return workspace?.id ?? null;
}

/**
 * Lien qui vient de servir à la personne déjà connectée (double clic sur « Créer mon espace ») :
 * l'espace où reprendre le démarrage. Null pour un lien inconnu ou celui d'une autre personne.
 */
export async function workspaceOfUsedSignup(db: Database, token: string, userId: string): Promise<string | null> {
  return asSystem(db, async (trx) => {
    const request = await trx.selectFrom('signup_requests').select('email').where('token_hash', '=', hashToken(token)).where('used_at', 'is not', null).executeTakeFirst();
    if (request === undefined) return null;
    const user = await trx.selectFrom('users').select('email').where('id', '=', userId).executeTakeFirst();
    if (user?.email !== request.email) return null;
    return firstWorkspaceOf(trx, userId);
  });
}

export type SignupOutcome = { readonly ok: true; readonly session: SessionGrant; readonly workspaceId: string; readonly created: boolean } | { readonly ok: false };

/**
 * Consomme le lien et crée l'organisation, son premier espace et l'essai. Si l'adresse a été
 * inscrite entre-temps (deuxième demande confirmée), la personne est simplement connectée.
 */
export async function confirmSignup(db: Database, token: string, now: Date, meta: { ip?: string; userAgent?: string } = {}): Promise<SignupOutcome> {
  return asSystem(db, async (trx) => {
    const request = await trx
      .updateTable('signup_requests')
      .set({ used_at: now })
      .where('token_hash', '=', hashToken(token))
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .returning(['email', 'full_name', 'org_name', 'org_kind', 'terms_accepted_at', 'requested_ip', 'referral_code', 'source', 'website'])
      .executeTakeFirst();
    if (request === undefined) return { ok: false };

    const existing = await trx.selectFrom('users').select('id').where('email', '=', request.email).executeTakeFirst();
    if (existing !== undefined) {
      const workspaceId = await firstWorkspaceOf(trx, existing.id);
      if (workspaceId === null) return { ok: false };
      return { ok: true, session: await openSession(trx, existing.id, now, meta), workspaceId, created: false };
    }

    const user = await trx.insertInto('users').values({ email: request.email, full_name: request.full_name, created_at: now }).returning('id').executeTakeFirstOrThrow();
    const org = await trx
      .insertInto('organizations')
      .values({ name: request.org_name, kind: request.org_kind, trial_ends_at: addMinutes(now, TRIAL_DAYS * 24 * 60), created_at: now, signup_source: request.source })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx.insertInto('org_members').values({ org_id: org.id, user_id: user.id, role: 'owner', created_at: now }).execute();
    // ONB-02 : le premier espace ; pour une agence, celui de son premier client, à renommer.
    const workspace = await trx
      .insertInto('workspaces')
      .values({
        org_id: org.id,
        name: request.org_kind === 'agence' ? 'Premier client' : request.org_name,
        // M16 : le site lu par l'outil « Exemple de post » ; pour une agence, ce n'est pas celui du client.
        website: request.org_kind === 'entreprise' ? request.website : null,
        created_at: now,
        ...(await workspaceDefaults(trx)),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx.insertInto('workspace_members').values({ workspace_id: workspace.id, user_id: user.id, role: 'admin', created_at: now }).execute();
    // Preuve d'acceptation : l'accord a été donné à la demande, avant la création du compte.
    if (request.terms_accepted_at !== null) {
      await recordTermsAcceptance(trx, { userId: user.id, orgId: org.id, documents: ['cgu', 'cgv'], context: 'inscription', acceptedAt: request.terms_accepted_at, ip: request.requested_ip });
    }
    // M15 : rattachement au parrain (sans effet pour un code inconnu ou un auto-parrainage).
    await attachReferral(trx, request.referral_code, org.id, request.email, now);
    const session = await openSession(trx, user.id, now, meta);
    await audit(trx, { workspaceId: workspace.id, actorUserId: user.id, action: 'inscription', entity: 'organization', entityId: org.id, details: { kind: request.org_kind }, at: now });
    return { ok: true, session, workspaceId: workspace.id, created: true };
  });
}
