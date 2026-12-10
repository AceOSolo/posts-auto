/**
 * Centre de notifications de la personne (section 5.12, NOT-01) : notifications dans
 * l'application, et réglage par type des e-mails reçus. Chacun ne voit et ne règle que les
 * siennes (RLS).
 */
import { type Database, asUser } from '@posts-auto/db';
import { RefusedError } from '../errors.ts';
import { abandonReasonText, deadlineLabel } from '../mail/templates.ts';
import { imageIncidentTitle } from './image-incident-text.ts';

/**
 * Types de notification qui peuvent partir par e-mail, dans l'ordre d'affichage des réglages.
 * « Post publié », « Nouveaux posts » et « Demande traitée » restent dans l'application : aucun
 * e-mail n'y correspond, donc aucun réglage.
 */
export const NOTIFICATION_KINDS = {
  rappel_validation: 'Rappel avant le créneau d’un post à valider (24 h et 3 h avant)',
  recap_hebdo: 'Récapitulatif du lundi matin',
  post_a_revalider: 'Post validé qui doit de nouveau être validé',
  post_replanifie: 'Post reporté à un autre créneau ou à la semaine suivante',
  post_abandonne: 'Post sorti du circuit',
  publication_erreur: 'Erreur de publication',
  commentaire_echec: 'Premier commentaire non publié',
  connexion_expire_bientot: 'Connexion LinkedIn qui expire bientôt',
  connexion_expiree: 'Connexion LinkedIn expirée',
  nouvelle_version: 'Nouvelle version d’un post après votre demande de modification ou votre refus',
  generation_terminee: 'Rédaction de la semaine terminée (équipe de rédaction)',
  reprise_manuelle: 'Post à reprendre à la main après 3 reprises (équipe de rédaction)',
  compte_sans_validateur: 'Compte sans personne pour valider ses posts',
  essai_relance: 'Conseils pendant l’essai gratuit (étape suivante, premier post publié)',
  // M3 : décoché, la question n'est plus posée, ni par e-mail ni sur l'Accueil.
  question_semaine: 'Question de la semaine, sur l’Accueil et dans le récapitulatif du lundi',
} as const;
export type NotificationKind = keyof typeof NOTIFICATION_KINDS;

export interface InAppNotification {
  readonly id: string;
  readonly title: string;
  readonly href: string | null;
  readonly createdAt: Date;
  readonly read: boolean;
}

const str = (value: unknown) => (typeof value === 'string' ? value : '');
const accountsPage = (payload: Record<string, unknown>) => (str(payload['workspaceId']) ? `/comptes/${encodeURIComponent(str(payload['workspaceId']))}` : null);
const postCount = (value: unknown) => `${String(value)} post${Number(value) > 1 ? 's' : ''}`;

/** Texte et lien d'une notification dans l'application. */
export function describeNotification(kind: string, payload: Record<string, unknown>): { title: string; href: string | null } {
  const post = str(payload['postId']) ? `/posts/${encodeURIComponent(str(payload['postId']))}` : null;
  const account = str(payload['accountName']) || 'un compte LinkedIn';
  switch (kind) {
    case 'compte_sans_validateur':
      return { title: `Personne ne valide plus ${account} : choisissez qui valide ses posts`, href: accountsPage(payload) };
    case 'rappel_validation':
      if (payload['noDecider'] === true) {
        return { title: `Personne ne peut valider un post de ${account}, prévu avant ${deadlineLabel(payload['scheduledAt'], str(payload['timeZone']) || 'Europe/Paris')} : choisissez qui valide`, href: accountsPage(payload) };
      }
      return { title: `Un post de ${account} attend votre validation, avant ${deadlineLabel(payload['scheduledAt'], str(payload['timeZone']) || 'Europe/Paris')}`, href: post };
    case 'recap_hebdo':
      return { title: `${postCount(payload['count'])} à valider cette semaine`, href: '/' };
    case 'post_replanifie':
      if (payload['late'] === true) return { title: `Un post validé de ${account} n’a pas pu partir à l’heure : nouveau créneau prévu`, href: post };
      if (payload['noDecider'] === true) return { title: `Un post de ${account} est reporté : personne ne peut le valider`, href: accountsPage(payload) };
      return { title: payload['movedToAnotherWeek'] === true ? 'Un post a été replanifié la semaine prochaine faute de validation' : 'Un post a été replanifié faute de validation', href: post };
    case 'post_abandonne':
      if (payload['noDecider'] === true) return { title: `Un post de ${account} est sorti du circuit : personne ne pouvait le valider`, href: accountsPage(payload) };
      return { title: `Un post est sorti du circuit. ${abandonReasonText(payload['reason'])}`, href: post };
    case 'post_a_revalider':
      if (payload['noDecider'] === true) return { title: `Un post de ${account} attend une validation, mais personne ne peut la donner : choisissez qui valide`, href: accountsPage(payload) };
      if (payload['cause'] === 'titulaire') {
        return { title: payload['decision'] === 'refuse' ? `Le titulaire a refusé un post de ${account} que vous aviez validé` : `Le titulaire a demandé une modification d’un post de ${account} que vous aviez validé`, href: post };
      }
      if (payload['cause'] === 'visuel_echec') return { title: `Le nouveau visuel d’un post de ${account} n’a pas pu être préparé : réessayez ou gardez l’image`, href: post };
      return { title: `Un post validé de ${account} attend de nouveau votre validation`, href: post };
    case 'commentaire_echec':
      return { title: `Le premier commentaire d’un post de ${account} n’est pas parti : à ajouter à la main`, href: post };
    case 'publication_erreur':
      if (payload['resumes'] === true) return { title: 'Un post est retardé : il repartira seul', href: post };
      return { title: payload['uncertain'] === true ? 'Publication incertaine : vérification nécessaire' : 'Un post n’a pas pu être publié', href: post };
    case 'post_publie':
      return { title: 'Votre post a été publié sur LinkedIn', href: post };
    case 'connexion_expire_bientot':
      return { title: `La connexion LinkedIn de ${account} expire dans ${String(payload['daysLeft'])} jour${Number(payload['daysLeft']) > 1 ? 's' : ''}`, href: accountsPage(payload) };
    case 'connexion_expiree':
      return { title: `La connexion LinkedIn de ${account} a expiré`, href: accountsPage(payload) };
    case 'posts_prets':
      return { title: `${String(payload['count'])} ${Number(payload['count']) > 1 ? 'nouveaux posts' : 'nouveau post'} à valider`, href: '/' };
    case 'nouvelle_version':
      return { title: `Nouvelle version d’un post de ${account}, à valider`, href: post };
    case 'demande_traitee':
      return {
        title: payload['impossible'] === true ? 'Votre demande de post n’a pas pu être traitée' : 'Votre demande de post est rédigée',
        href: str(payload['workspaceId']) ? `/demandes/${encodeURIComponent(str(payload['workspaceId']))}` : null,
      };
    case 'generation_terminee': {
      const created = Number(payload['created']);
      const workspace = str(payload['workspaceId']) ? encodeURIComponent(str(payload['workspaceId'])) : null;
      if (payload['failed'] === true) return { title: 'Votre rédaction n’a pas abouti : relancez-la en un clic', href: workspace === null ? null : `/planning/${workspace}/redactions` };
      if (payload['first'] === true && created > 0 && payload['preparer'] === true) {
        const names = Array.isArray(payload['waitingFor']) ? payload['waitingFor'].filter((name): name is string => typeof name === 'string') : [];
        const waiting = names.length > 0 ? `la validation de ${names.join(', ')}` : 'qu’une personne soit désignée pour les valider';
        return { title: `${created} post${created > 1 ? 's' : ''} ${created > 1 ? 'attendent' : 'attend'} ${waiting}`, href: workspace === null ? '/' : `/planning/${workspace}` };
      }
      if (payload['first'] === true && created > 0) {
        return { title: 'Votre premier post est prêt', href: str(payload['firstPostId']) ? `/posts/${encodeURIComponent(str(payload['firstPostId']))}` : '/' };
      }
      return {
        title: created === 0 ? 'Rédaction terminée sans nouveau post' : `Rédaction terminée : ${created} post${created > 1 ? 's' : ''} rédigé${created > 1 ? 's' : ''}`,
        href: workspace !== null && str(payload['runId']) ? `/planning/${workspace}/redactions/${encodeURIComponent(str(payload['runId']))}` : null,
      };
    }
    case 'ia_suspendue':
      return { title: payload['reason'] === 'auth' ? 'Clé du fournisseur d’IA refusée : tâches en attente' : 'Plafond de dépenses de l’IA atteint : tâches en attente', href: '/admin/supervision' };
    case 'images_fournisseur':
      return { title: imageIncidentTitle(payload), href: '/admin/supervision' };
    case 'reprise_manuelle':
      return {
        title: payload['panne'] === true ? `La modification d’un post de ${account} n’a pas pu être faite : corrigez-le vous-même` : `Un post de ${account} doit être repris à la main (3 reprises déjà faites)`,
        href: post,
      };
    case 'publication_manuelle':
      return { title: `À publier maintenant sur ${account} (publication manuelle) : texte et images envoyés par e-mail`, href: post };
    case 'publication_manuelle_info':
      return { title: `${str(payload['publisherName']) || 'Une personne de l’équipe'} publie un post sur ${account} : rien à faire de votre côté`, href: post };
    case 'impaye':
      return {
        title: payload['step'] === 'j14' ? 'Abonnement impayé : rédaction et publication suspendues' : 'Paiement de l’abonnement en échec : mettez à jour votre moyen de paiement',
        href: str(payload['workspaceId']) ? `/abonnement/${encodeURIComponent(str(payload['workspaceId']))}` : null,
      };
    case 'fin_essai':
      return {
        title: payload['step'] === 'fin' ? 'Essai gratuit terminé : choisissez votre formule' : `Votre essai gratuit se termine ${payload['step'] === 'j1' ? 'demain' : 'dans 3 jours'}`,
        href: str(payload['workspaceId']) ? `/abonnement/${encodeURIComponent(str(payload['workspaceId']))}` : null,
      };
    case 'connexion_autorisee':
      return payload['approved'] === true
        ? { title: `Vous pouvez connecter votre profil LinkedIn à ${str(payload['workspaceName']) || 'votre espace'}`, href: str(payload['workspaceId']) ? `/comptes/${encodeURIComponent(str(payload['workspaceId']))}/connecter` : null }
        : { title: `L’ajout de votre profil à ${str(payload['workspaceName']) || 'votre espace'} n’est pas retenu pour l’instant`, href: accountsPage(payload) };
    case 'limite_comptes':
      if (payload['reason'] === 'accord') {
        return {
          title: `${str(payload['memberName']) || 'Un collaborateur'} demande à ajouter un compte LinkedIn à ${str(payload['workspaceName']) || 'votre espace'}`,
          href: str(payload['workspaceId']) ? `/comptes/${encodeURIComponent(str(payload['workspaceId']))}#demandes` : null,
        };
      }
      return {
        title: `${str(payload['memberName']) || 'Un collaborateur'} n’a pas pu connecter son profil LinkedIn : limite de comptes de l’essai atteinte`,
        href: str(payload['workspaceId']) ? `/abonnement/${encodeURIComponent(str(payload['workspaceId']))}` : null,
      };
    case 'suppression_programmee':
      return {
        title: `Suppression définitive prévue le ${typeof payload['dueAt'] === 'string' ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(payload['dueAt'])) : ''}`,
        href: payload['scope'] === 'compte' ? '/moi' : str(payload['workspaceId']) ? `/espaces/${encodeURIComponent(str(payload['workspaceId']))}` : '/moi',
      };
    case 'fermeture_levee':
      return { title: 'Votre abonnement est actif : la fermeture de l’organisation est annulée', href: str(payload['workspaceId']) ? `/abonnement/${encodeURIComponent(str(payload['workspaceId']))}` : '/' };
    case 'mfa_rappel':
      return {
        title:
          payload['step'] === 'fin'
            ? 'Activez la double authentification pour reprendre la rédaction et la validation'
            : `Double authentification à activer avant le ${typeof payload['deadline'] === 'string' ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long' }).format(new Date(payload['deadline'])) : ''}`,
        href: '/securite',
      };
    case 'paiement_orphelin':
      return { title: 'Paiement reçu pour une organisation disparue : à vérifier dans Stripe', href: '/admin/supervision' };
    case 'purge_reportee':
      return { title: `Suppression reportée pour ${str(payload['orgName']) || 'une organisation'} : abonnement à vérifier`, href: '/admin/supervision' };
    case 'quota_alerte':
      return {
        title: String(payload['kind']).endsWith('_100')
          ? `Quota du mois atteint (${String(payload['kind']).startsWith('images') ? 'images' : 'posts'}) : ${str(payload['workspaceName'])}`
          : `80 % du quota du mois utilisé (${String(payload['kind']).startsWith('images') ? 'images' : 'posts'}) : ${str(payload['workspaceName'])}`,
        href: str(payload['workspaceId']) ? `/abonnement/${encodeURIComponent(str(payload['workspaceId']))}` : null,
      };
    default:
      return { title: 'Notification', href: null };
  }
}

export async function listNotifications(db: Database, userId: string, limit = 50): Promise<{ items: InAppNotification[]; unread: number }> {
  return asUser(db, userId, async (trx) => {
    const rows = await trx
      .selectFrom('notifications')
      .select(['id', 'kind', 'payload', 'created_at', 'read_at'])
      .where('user_id', '=', userId)
      .where('channel', '=', 'in_app')
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute();
    const unread = await trx
      .selectFrom('notifications')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('channel', '=', 'in_app')
      .where('read_at', 'is', null)
      .executeTakeFirstOrThrow();
    return {
      unread: Number(unread.n),
      items: rows.map((row) => ({
        id: row.id,
        ...describeNotification(row.kind, (row.payload ?? {}) as Record<string, unknown>),
        createdAt: row.created_at,
        read: row.read_at !== null,
      })),
    };
  });
}

export async function markAllNotificationsRead(db: Database, userId: string, now: Date): Promise<void> {
  await asUser(db, userId, (trx) =>
    trx.updateTable('notifications').set({ read_at: now }).where('user_id', '=', userId).where('channel', '=', 'in_app').where('read_at', 'is', null).execute(),
  );
}

export interface NotificationPreference {
  readonly kind: NotificationKind;
  readonly label: string;
  readonly email: boolean;
}

/** Réglages par type ; sans réglage enregistré, l'e-mail est activé. */
export async function getNotificationPreferences(db: Database, userId: string): Promise<NotificationPreference[]> {
  const rows = await asUser(db, userId, (trx) => trx.selectFrom('notification_prefs').select(['kind', 'email']).where('user_id', '=', userId).execute());
  return (Object.entries(NOTIFICATION_KINDS) as [NotificationKind, string][]).map(([kind, label]) => ({
    kind,
    label,
    email: rows.find((row) => row.kind === kind)?.email ?? true,
  }));
}

/** Enregistre les e-mails voulus : les types absents de la liste sont désactivés. */
export async function setEmailPreferences(db: Database, userId: string, enabledKinds: readonly string[]): Promise<void> {
  const unknown = enabledKinds.filter((kind) => !(kind in NOTIFICATION_KINDS));
  if (unknown.length > 0) throw new RefusedError('type_inconnu', 'Type de notification inconnu.');
  await asUser(db, userId, async (trx) => {
    for (const kind of Object.keys(NOTIFICATION_KINDS)) {
      const email = enabledKinds.includes(kind);
      await trx
        .insertInto('notification_prefs')
        .values({ user_id: userId, kind, email })
        .onConflict((oc) => oc.columns(['user_id', 'kind']).doUpdateSet({ email }))
        .execute();
    }
  });
}
