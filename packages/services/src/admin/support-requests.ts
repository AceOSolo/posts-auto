/**
 * Formulaire de contact du support (chantier M14, décision D7 : un formulaire relié à l'adresse du
 * support tant qu'il y a moins de 30 clients, avant un outil de chat).
 *
 * Tout membre d'un espace peut écrire depuis Mon compte › Support. La demande est gardée, puis
 * envoyée par e-mail avec l'adresse de la personne en réponse :
 * - au support de Rostra (SUPPORT_EMAIL), qui la retrouve dans le back-office ;
 * - au propriétaire de l'agence quand la personne est le contact d'un client d'agence : en marque
 *   blanche (M12), c'est l'agence qui répond à ses clients.
 */
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { workspaceRole } from '../access.ts';
import { cleanText } from '../audit.ts';
import { NotFoundError, RefusedError } from '../errors.ts';
import { escapeHtml } from '../mail/templates.ts';
import { orgRecipients } from '../rgpd/closure.ts';
import { requirePlatformAdmin } from './platform.ts';

export const SUPPORT_TOPICS = {
  question: 'Une question',
  probleme: 'Quelque chose ne marche pas',
  facturation: 'Abonnement et facturation',
  idee: 'Une idée ou une demande',
} as const;
export type SupportTopic = keyof typeof SUPPORT_TOPICS;

export const SUPPORT_MESSAGE_MAX = 4000;
/** Au-delà, la personne attend une heure : le formulaire ne sert pas à inonder une boîte. */
export const SUPPORT_HOURLY_LIMIT = 5;

const isTopic = (value: string): value is SupportTopic => Object.hasOwn(SUPPORT_TOPICS, value);

export interface SupportRequestReceipt {
  readonly id: string;
  readonly routedTo: 'rostra' | 'agence';
  /** Adresses de l'agence ; vide quand la demande va au support de Rostra. */
  readonly agencyEmails: readonly string[];
  readonly topic: SupportTopic;
  readonly message: string;
  readonly fromEmail: string;
  readonly fromName: string | null;
  readonly role: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly orgId: string;
  readonly orgName: string;
  readonly createdAt: Date;
}

/** Enregistre la demande et dit à qui l'envoyer. Refusée si l'espace n'est pas celui de la personne. */
export async function sendSupportRequest(
  db: Database,
  userId: string,
  workspaceId: string,
  input: { readonly topic: string; readonly message: string },
  now: Date,
): Promise<SupportRequestReceipt> {
  const topic = input.topic;
  if (!isTopic(topic)) throw new RefusedError('sujet_support_invalide', 'Choisissez le sujet de votre message.');
  const message = cleanText(input.message, SUPPORT_MESSAGE_MAX);
  if (message === null) throw new RefusedError('message_support_requis', 'Écrivez votre message.');
  const role = await asUser(db, userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) throw new NotFoundError('Espace');

  return asSystem(db, async (trx) => {
    // Deux envois simultanés ne passent pas tous les deux sous la limite.
    await sql`select pg_advisory_xact_lock(hashtext(${`support:${userId}`}))`.execute(trx);
    const recent = await trx
      .selectFrom('support_requests')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('created_at', '>', new Date(now.getTime() - 3_600_000))
      .executeTakeFirstOrThrow();
    if (Number(recent.n) >= SUPPORT_HOURLY_LIMIT) throw new RefusedError('trop_de_demandes_support', 'Vous avez déjà écrit plusieurs fois cette heure-ci. Réessayez un peu plus tard.');

    const place = await trx
      .selectFrom('workspaces as w')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .select(['w.name as workspaceName', 'o.id as orgId', 'o.name as orgName', 'o.kind'])
      .where('w.id', '=', workspaceId)
      .executeTakeFirstOrThrow();
    const person = await trx.selectFrom('users').select(['email', 'full_name']).where('id', '=', userId).executeTakeFirstOrThrow();
    // Même règle que l'abonnement : le contact d'un client d'agence passe par son agence.
    const routedTo = place.kind === 'agence' && role !== 'owner' ? 'agence' : 'rostra';
    const agencyIds = routedTo === 'agence' ? await orgRecipients(trx, place.orgId) : [];
    const agencyEmails = agencyIds.length === 0 ? [] : (await trx.selectFrom('users').select('email').where('id', 'in', agencyIds).execute()).map((u) => u.email);
    const row = await trx
      .insertInto('support_requests')
      .values({ workspace_id: workspaceId, user_id: userId, topic, message, routed_to: routedTo, created_at: now })
      .returning('id')
      .executeTakeFirstOrThrow();
    return {
      id: row.id,
      routedTo,
      agencyEmails,
      topic,
      message,
      fromEmail: person.email,
      fromName: person.full_name,
      role,
      workspaceId,
      workspaceName: place.workspaceName,
      orgId: place.orgId,
      orgName: place.orgName,
      createdAt: now,
    };
  });
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: 'propriétaire',
  admin: 'administrateur',
  editor: 'éditeur',
  contributor: 'contributeur',
  viewer: 'lecteur',
};

/** L'e-mail envoyé au support (ou à l'agence) : le contexte d'abord, puis le message tel quel. */
export function supportRequestEmail(receipt: SupportRequestReceipt, appUrl: string): { subject: string; text: string; html: string } {
  const who = receipt.fromName ? `${receipt.fromName} <${receipt.fromEmail}>` : receipt.fromEmail;
  const context = [
    `De : ${who} (${ROLE_LABELS[receipt.role] ?? receipt.role})`,
    `Organisation : ${receipt.orgName} — espace : ${receipt.workspaceName}`,
    `Sujet : ${SUPPORT_TOPICS[receipt.topic]}`,
    ...(receipt.routedTo === 'rostra' ? [`Back-office : ${appUrl}/admin/organisations/${receipt.orgId}`] : []),
  ];
  const reply = 'Répondez à cet e-mail : la réponse partira à la personne qui a écrit.';
  const text = [...context, '', receipt.message, '', '—', reply].join('\n');
  const html = [
    `<p>${context.map(escapeHtml).join('<br>')}</p>`,
    `<blockquote style="white-space:pre-wrap;border-left:3px solid #ccc;margin:0;padding-left:12px">${escapeHtml(receipt.message)}</blockquote>`,
    `<p style="color:#666">${escapeHtml(reply)}</p>`,
  ].join('\n');
  const subject = `${SUPPORT_TOPICS[receipt.topic]} — ${receipt.routedTo === 'agence' ? receipt.workspaceName : receipt.orgName}`;
  return { subject, text, html };
}

export interface SupportRequestRow {
  readonly id: string;
  readonly topic: SupportTopic;
  readonly message: string;
  readonly fromEmail: string;
  readonly fromName: string | null;
  readonly orgId: string;
  readonly orgName: string;
  readonly workspaceName: string;
  readonly createdAt: Date;
}

/** Back-office : demandes adressées à Rostra et pas encore traitées, les plus anciennes d'abord. */
export async function listOpenSupportRequests(db: Database, adminId: string): Promise<SupportRequestRow[]> {
  await requirePlatformAdmin(db, adminId);
  const rows = await asSystem(db, (trx) =>
    trx
      .selectFrom('support_requests as r')
      .innerJoin('users as u', 'u.id', 'r.user_id')
      .innerJoin('workspaces as w', 'w.id', 'r.workspace_id')
      .innerJoin('organizations as o', 'o.id', 'w.org_id')
      .select(['r.id', 'r.topic', 'r.message', 'r.created_at', 'u.email', 'u.full_name', 'o.id as orgId', 'o.name as orgName', 'w.name as workspaceName'])
      .where('r.routed_to', '=', 'rostra')
      .where('r.handled_at', 'is', null)
      .orderBy('r.created_at')
      .limit(100)
      .execute(),
  );
  return rows.map((r) => ({
    id: r.id,
    topic: r.topic as SupportTopic,
    message: r.message,
    fromEmail: r.email,
    fromName: r.full_name,
    orgId: r.orgId,
    orgName: r.orgName,
    workspaceName: r.workspaceName,
    createdAt: r.created_at,
  }));
}

/** Back-office : la demande a reçu sa réponse (par e-mail) ; elle sort de la liste. */
export async function markSupportRequestHandled(db: Database, adminId: string, requestId: string, now: Date): Promise<void> {
  await requirePlatformAdmin(db, adminId);
  const done = await asSystem(db, (trx) =>
    trx
      .updateTable('support_requests')
      .set({ handled_at: now, handled_by: adminId })
      .where('id', '=', requestId)
      .where('routed_to', '=', 'rostra')
      .where('handled_at', 'is', null)
      .executeTakeFirst(),
  );
  if (Number(done.numUpdatedRows) === 0) throw new RefusedError('demande_support_traitee', 'Cette demande est déjà traitée.');
}
