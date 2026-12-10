/**
 * Envoi des notifications par e-mail (section 5.12), toutes les minutes.
 *
 * - Préférences de chacun respectées (NOT-01) : une notification refusée est « écartée ».
 * - Échec passager (Brevo injoignable, limite) : nouvel essai au passage suivant, 5 essais
 *   au plus ; échec définitif (adresse refusée) : « en échec ».
 * - Une notification de plus de 3 jours n'est plus envoyée (un rappel périmé égare plus
 *   qu'il n'aide) : elle est écartée.
 * - Une ligne n'est traitée que par un processus à la fois (verrou de ligne).
 * - Un ordre de publication manuelle (PUB-09) a sa propre garantie : son intention d'envoi est
 *   validée avant l'appel au fournisseur, et une issue inconnue n'est jamais renvoyée (Z1-04).
 */
import { type Database, asSystem } from '@posts-auto/db';
import { type InboundEmailConfig, MailError, type MailMessage, type Mailer, createApprovalLink, monthlyReportData, notificationMail, parisMonth, renderMonthlyReportPdf, senderNameFor, statsVisibleAccounts, weeklyReplyAddress, workspaceRole } from '@posts-auto/services';
import type { MediaStore } from '../media/media-store.ts';
import { type ManualSendOutcome, beginManualSend, finishManualSend, holdManualEmail, settleManualPublication, withdrawManualNotice } from '../publication/publication.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_DELIVERY_ATTEMPTS = 5;
export const STALE_AFTER_DAYS = 3;
const BATCH = 100;

export interface EmailDispatchDeps {
  readonly db: Database;
  readonly mailer: Mailer;
  readonly appUrl: string;
  /** PUB-09 : images jointes aux posts à publier à la main. */
  readonly media?: MediaStore;
  /** M3 : réception d'e-mails ; sans elle, on répond à la question depuis l'Accueil seulement. */
  readonly inbound?: InboundEmailConfig | null;
  readonly clock?: () => Date;
}

export interface EmailDispatchReport {
  readonly sent: string[];
  readonly skipped: string[];
  readonly retrying: string[];
  readonly failed: string[];
  readonly stale: number;
}

export async function runEmailDispatch(deps: EmailDispatchDeps): Promise<EmailDispatchReport> {
  const clock = deps.clock ?? (() => new Date());
  const now = clock();
  const staleBefore = new Date(now.getTime() - STALE_AFTER_DAYS * 86_400_000);

  const stale = await asSystem(deps.db, async (trx) => {
    const rows = await trx
      .updateTable('notifications')
      .set({ delivery_status: 'skipped', last_error: 'Périmée : non envoyée' })
      .where('channel', '=', 'email')
      .where('delivery_status', 'is', null)
      .where('created_at', '<', staleBefore)
      .returning(['kind', 'payload'])
      .execute();
    // PUB-09 : un e-mail de publication jamais parti ne laisse pas le post « en cours d'envoi ».
    for (const row of rows) {
      const postId = (row.payload as Record<string, unknown> | null)?.['postId'];
      if (row.kind === 'publication_manuelle' && typeof postId === 'string' && UUID.test(postId)) await settleManualPublication(trx, postId, now);
    }
    return rows.length;
  });
  const report: EmailDispatchReport = { sent: [], skipped: [], retrying: [], failed: [], stale };

  const done: string[] = [];
  for (let i = 0; i < BATCH; i += 1) {
    const processed = await asSystem(deps.db, async (trx): Promise<boolean | ManualOrder> => {
      let query = trx
        .selectFrom('notifications as n')
        .innerJoin('users as u', 'u.id', 'n.user_id')
        .leftJoin('workspaces as w', 'w.id', 'n.workspace_id')
        .select(['n.id', 'n.user_id', 'n.kind', 'n.payload', 'n.delivery_attempts', 'n.workspace_id', 'u.email', 'u.full_name', 'w.timezone'])
        .where('n.channel', '=', 'email')
        .where('n.delivery_status', 'is', null)
        .orderBy('n.created_at')
        .limit(1)
        .forUpdate('n')
        .skipLocked();
      // Chaque ligne n'est essayée qu'une fois par passage : les nouveaux essais attendent le suivant.
      if (done.length > 0) query = query.where('n.id', 'not in', done);
      const row = await query.executeTakeFirst();
      if (row === undefined) return false;
      done.push(row.id);

      const pref = await trx
        .selectFrom('notification_prefs')
        .select('email')
        .where('user_id', '=', row.user_id)
        .where('kind', '=', row.kind)
        .executeTakeFirst();
      // L'espace de la notification sert aux liens (ex. page des comptes pour reconnecter, REC-09).
      const payload: Record<string, unknown> = { ...((row.payload ?? {}) as Record<string, unknown>), ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}) };
      const manualPostId = row.kind === 'publication_manuelle' && typeof payload['postId'] === 'string' && UUID.test(payload['postId']) ? payload['postId'] : null;
      // PUB-09 : dernier contrôle avant l'envoi, sous le verrou du post. L'intention d'envoi est
      // inscrite dans cette transaction : un refus l'emporte s'il arrive avant, et trouve un envoi
      // en cours s'il arrive après. L'e-mail porte le contenu relu ici, jamais une copie plus ancienne.
      const sendId = typeof payload['sendId'] === 'string' ? payload['sendId'] : null;
      // Q1-03 : un ordre est jugé et inscrit à l'heure où il part, pas à celle du début du passage.
      const orderAt = manualPostId === null ? now : clock();
      if (manualPostId !== null) {
        const gate = await holdManualEmail(trx, manualPostId, sendId, row.delivery_attempts > 0, orderAt);
        if (gate.kind === 'cancelled') {
          await trx.updateTable('notifications').set({ delivery_status: 'skipped', last_error: gate.reason }).where('id', '=', row.id).execute();
          if (gate.keepNotice !== true) await withdrawManualNotice(trx, manualPostId, sendId);
          report.skipped.push(row.id);
          return true;
        }
        payload['body'] = gate.body;
        payload['firstComment'] = gate.firstComment;
        payload['images'] = gate.images;
      }
      // VAL-06 : lien « Valider maintenant » créé à l'envoi (le jeton n'existe en clair que dans l'e-mail).
      // Un rappel n'a plus d'objet si le post a été décidé ou déplacé depuis : il est écarté.
      let outdated = false;
      if (row.kind === 'rappel_validation' && pref?.email !== false && typeof payload['postId'] === 'string' && UUID.test(payload['postId'])) {
        const post = await trx.selectFrom('posts').select(['status', 'scheduled_at']).where('id', '=', payload['postId']).executeTakeFirst();
        const slot = payload['scheduledAt'];
        outdated = post?.status !== 'a_valider' || (typeof slot === 'string' && post.scheduled_at.getTime() !== new Date(slot).getTime());
        // Un administrateur alerté faute de validateur ne valide pas : pas de lien de validation.
        if (!outdated && payload['noDecider'] !== true) {
          const token = await createApprovalLink(deps.db, payload['postId'], row.user_id, now);
          payload['approvalUrl'] = `${deps.appUrl}/valider/${token}`;
        }
      }
      // M3 : répondre au récapitulatif du lundi répond à la question de la semaine.
      let replyTo: MailMessage['replyTo'];
      const questionAccountId = payload['questionAccountId'];
      const questionWeek = payload['questionWeek'];
      if (row.kind === 'recap_hebdo' && deps.inbound && typeof questionAccountId === 'string' && UUID.test(questionAccountId) && typeof questionWeek === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(questionWeek)) {
        replyTo = { email: weeklyReplyAddress(deps.inbound, questionAccountId, questionWeek) };
        payload['replyByEmail'] = true;
      }
      const mail =
        pref?.email === false || outdated ? null : notificationMail(row.kind, payload, { appUrl: deps.appUrl, recipientName: row.full_name, timeZone: row.timezone ?? 'Europe/Paris', now });
      if (mail === null) {
        await trx.updateTable('notifications').set({ delivery_status: 'skipped' }).where('id', '=', row.id).execute();
        if (manualPostId !== null) await settleManualPublication(trx, manualPostId, orderAt);
        report.skipped.push(row.id);
        return true;
      }

      let attachments: MailMessage['attachments'] = [];
      if (row.kind === 'publication_manuelle' && deps.media !== undefined && typeof payload['postId'] === 'string' && UUID.test(payload['postId'])) {
        const files = await trx
          .selectFrom('post_media as pm')
          .innerJoin('media_assets as m', 'm.id', 'pm.asset_id')
          .select(['m.storage_key', 'm.mime'])
          .where('pm.post_id', '=', payload['postId'])
          // M4 : une vidéo ne part pas en pièce jointe ; l'e-mail renvoie vers la page du post.
          .where('m.mime', '<>', 'video/mp4')
          .orderBy('pm.position')
          .execute();
        const media = deps.media;
        const read = await Promise.all(
          files.map(async (f, i) => {
            const content = await media.read(f.storage_key).catch(() => null);
            const ext = f.mime === 'image/png' ? 'png' : f.mime === 'image/webp' ? 'webp' : f.mime === 'image/gif' ? 'gif' : 'jpg';
            return content === null ? null : { name: `image-${i + 1}.${ext}`, content };
          }),
        );
        // Une image illisible n'empêche pas l'envoi du texte ; le lien du post permet de la récupérer.
        attachments = read.filter((a) => a !== null);
      }

      // SUI-05 : rapport mensuel produit au moment de l'envoi.
      if (row.kind === 'rapport_mensuel' && row.workspace_id !== null && typeof payload['month'] === 'string') {
        const { start, end } = parisMonth(new Date(payload['month']));
        // Matrice 3.3 : chaque destinataire ne reçoit que les statistiques qu'il a le droit de voir.
        const role = await workspaceRole(trx, row.user_id, row.workspace_id);
        const data = await monthlyReportData(trx, row.workspace_id, start, end, await statsVisibleAccounts(trx, row.user_id, row.workspace_id, role));
        const label = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit' }).format(start);
        attachments = [{ name: `rapport-${label}.pdf`, content: await renderMonthlyReportPdf(data) }];
      }

      // M12 : un contact du client d'une agence reçoit l'e-mail sous le nom de l'agence.
      const senderName = row.workspace_id === null ? null : await senderNameFor(trx, row.workspace_id, row.user_id);
      const message: MailMessage = { to: { email: row.email, name: row.full_name }, ...mail, tag: row.kind, ...(attachments.length > 0 && { attachments }), ...(senderName !== null && { senderName }), ...(replyTo !== undefined && { replyTo }) };
      if (manualPostId !== null && row.workspace_id !== null) {
        const attemptId = await beginManualSend(trx, manualPostId, row.workspace_id, sendId, row.user_id, orderAt);
        // Un envoi est déjà en cours pour ce post : son issue sera réglée par la reprise.
        if (attemptId === null) return true;
        await trx.updateTable('notifications').set({ delivery_status: 'sending', delivery_attempts: row.delivery_attempts + 1 }).where('id', '=', row.id).execute();
        return { notificationId: row.id, postId: manualPostId, attemptId, attempts: row.delivery_attempts + 1, message };
      }

      try {
        await deps.mailer.send(message);
        await trx.updateTable('notifications').set({ delivery_status: 'sent', sent_at: now, delivery_attempts: row.delivery_attempts + 1 }).where('id', '=', row.id).execute();
        report.sent.push(row.id);
      } catch (error) {
        const attempts = row.delivery_attempts + 1;
        const retry = error instanceof MailError && error.retryable && attempts < MAX_DELIVERY_ATTEMPTS;
        await trx
          .updateTable('notifications')
          .set({ delivery_attempts: attempts, last_error: error instanceof Error ? error.message : String(error), delivery_status: retry ? null : 'failed' })
          .where('id', '=', row.id)
          .execute();
        (retry ? report.retrying : report.failed).push(row.id);
      }
      return true;
    });
    if (processed === false) break;
    if (processed !== true) await deliverManualOrder(deps, processed, clock, report);
  }
  return report;
}

/** Un ordre de publication dont l'intention d'envoi est déjà validée en base. */
interface ManualOrder {
  readonly notificationId: string;
  readonly postId: string;
  readonly attemptId: string;
  readonly attempts: number;
  readonly message: MailMessage;
}

/**
 * Z1-04 : l'appel au fournisseur, hors de toute transaction. Seul un refus explicite prouve que
 * l'ordre n'est pas parti ; toute autre erreur laisse l'issue inconnue et il n'est pas renvoyé.
 * Si le processus s'arrête ici, la file de publication classe l'envoi comme incertain.
 */
async function deliverManualOrder(deps: EmailDispatchDeps, order: ManualOrder, clock: () => Date, report: EmailDispatchReport): Promise<void> {
  let outcome: ManualSendOutcome;
  try {
    await deps.mailer.send(order.message);
    outcome = { kind: 'sent' };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    outcome =
      error instanceof MailError && error.provedNotSent
        ? { kind: 'not_sent', retry: error.retryable && order.attempts < MAX_DELIVERY_ATTEMPTS, error: text }
        : { kind: 'unknown', error: text };
  }
  const now = clock();
  await asSystem(deps.db, (trx) => finishManualSend(trx, order, outcome, now));
  if (outcome.kind === 'sent') report.sent.push(order.notificationId);
  else if (outcome.kind === 'not_sent' && outcome.retry) report.retrying.push(order.notificationId);
  else report.failed.push(order.notificationId);
}
