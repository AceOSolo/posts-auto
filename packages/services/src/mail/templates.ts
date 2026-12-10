/**
 * Contenu des e-mails, en français. Tout contenu variable (nom de compte, motif…) est
 * échappé dans la version HTML : rien de ce qui vient des données ne peut injecter du code.
 * Chaque e-mail de notification dit comment régler ses notifications (VAL-05 : désinscription).
 */
import { frenchDateTime } from '@posts-auto/core';
import { imageIncidentLines, imageIncidentTitle } from '../notifications/image-incident-text.ts';

export interface RenderedMail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

export interface TemplateContext {
  readonly appUrl: string;
  readonly recipientName: string | null;
  readonly timeZone?: string;
  /** Moment de l'envoi : les échéances se disent par rapport à lui. */
  readonly now?: Date;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

function when(iso: unknown, timeZone = 'Europe/Paris'): string {
  if (typeof iso !== 'string') return '';
  return frenchDateTime({ timeZone, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
}

/** « 12 h 30 », ou « mardi à 12 h 30 » si ce n'est pas le jour de l'envoi : l'échéance, pas un délai figé. */
export function deadlineLabel(iso: unknown, timeZone = 'Europe/Paris', now: Date = new Date()): string {
  if (typeof iso !== 'string') return 'son créneau';
  const at = new Date(iso);
  const parts = new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  const time = minute === '00' ? `${hour} h` : `${hour} h ${minute}`;
  const dayOf = (d: Date) => new Intl.DateTimeFormat('fr-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  if (dayOf(at) === dayOf(now)) return time;
  return `${new Intl.DateTimeFormat('fr-FR', { timeZone, weekday: 'long' }).format(at)} à ${time}`;
}

/** Le motif d'une sortie du circuit, dit simplement. */
export function abandonReasonText(reason: unknown): string {
  switch (reason) {
    case 'evenement_passe':
      return 'L’événement annoncé par ce post est passé : il ne sera pas publié.';
    case 'trop_de_replanifications':
      return 'Il a été reporté plusieurs fois sans être validé : il ne sera pas publié.';
    case 'plus_de_creneau':
      return 'Aucun créneau libre n’a été trouvé pour lui : il ne sera pas publié.';
    case 'compte_deconnecte':
      return 'Le compte LinkedIn a été déconnecté : il ne sera pas publié.';
    default:
      return 'Il ne sera pas publié.';
  }
}

const str = (value: unknown, fallback = ''): string => (typeof value === 'string' && value !== '' ? value : fallback);
const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? 's' : ''}`;

interface MailAction {
  readonly label: string;
  readonly url: string;
}

/** Assemble un e-mail : mêmes paragraphes en texte brut et en HTML échappé, des boutons facultatifs. */
/** Un extrait cité dans l'e-mail (début d'un post d'exemple), avec son titre. */
interface MailQuote {
  readonly title: string;
  readonly body: string;
}

function compose(
  ctx: TemplateContext,
  subject: string,
  paragraphs: readonly (string | MailQuote)[],
  action: MailAction | readonly MailAction[] | null,
  footer: string | null,
): RenderedMail {
  const actions: readonly MailAction[] = action === null ? [] : Array.isArray(action) ? action : [action as MailAction];
  const greeting = ctx.recipientName ? `Bonjour ${ctx.recipientName},` : 'Bonjour,';
  const text = [greeting, '', ...paragraphs.flatMap((p) => (typeof p === 'string' ? [p, ''] : [p.title, ...p.body.split('\n').map((line) => `  ${line}`), ''])), ...actions.flatMap((a) => [`${a.label} : ${a.url}`, '']), ...(footer ? ['—', footer] : [])].join('\n');
  const button = (a: MailAction, primary: boolean) =>
    `<a href="${escapeHtml(a.url)}" style="display:inline-block;margin:0 8px 8px 0;background:${primary ? '#df1c60' : '#ffffff'};color:${primary ? '#ffffff' : '#df1c60'};border:2px solid #df1c60;padding:10px 18px;border-radius:999px;text-decoration:none;font-weight:600">${escapeHtml(a.label)}</a>`;
  const html = [
    '<!doctype html><html lang="fr"><body style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1e1a45;line-height:1.5;max-width:560px;margin:0 auto;padding:16px">',
    `<p>${escapeHtml(greeting)}</p>`,
    ...paragraphs.map((p) =>
      typeof p === 'string'
        ? `<p>${escapeHtml(p)}</p>`
        : `<div style="margin:0 0 14px;padding:10px 14px;border-left:3px solid #df1c60;background:#faf6ef"><p style="margin:0 0 6px;font-weight:600">${escapeHtml(p.title)}</p><p style="margin:0">${escapeHtml(p.body).replace(/\n/g, '<br>')}</p></div>`,
    ),
    actions.length > 0 ? `<p>${actions.map((a, index) => button(a, index === 0)).join('')}</p>` : '',
    footer ? `<hr style="border:none;border-top:1px solid #eadcc3"><p style="font-size:13px;color:#4d4870">${escapeHtml(footer)}</p>` : '',
    '</body></html>',
  ].join('');
  return { subject, text, html };
}

function notificationFooter(ctx: TemplateContext): string {
  return `Vous recevez cet e-mail parce que vous participez à la publication des posts LinkedIn de votre entreprise. Pour régler vos notifications : ${ctx.appUrl}/notifications`;
}

export function loginLinkMail(ctx: TemplateContext, url: string): RenderedMail {
  return compose(
    ctx,
    'Votre lien de connexion',
    ['Voici votre lien de connexion. Il est valable 15 minutes et ne sert qu’une fois.', 'Si vous n’avez rien demandé, ignorez cet e-mail.'],
    { label: 'Se connecter', url },
    null,
  );
}

/** ONB-01 : confirmation d'une inscription (lien valable 1 heure). */
export function signupMail(ctx: TemplateContext, url: string): RenderedMail {
  return compose(
    ctx,
    'Confirmez la création de votre espace',
    [
      'Pour créer votre espace et démarrer votre essai gratuit de 14 jours, confirmez votre adresse avec le bouton ci-dessous. Le lien est valable une heure et ne sert qu’une fois.',
      'Si vous n’avez rien demandé, ignorez cet e-mail : rien ne sera créé.',
    ],
    { label: 'Créer mon espace', url },
    null,
  );
}

/** ONB-07 : invitation dans un espace ; `validDays` : durée du lien, null pour un lien de 15 minutes. */
export function invitationMail(ctx: TemplateContext, url: string, workspaceName: string, inviterName: string | null, validDays: number | null = null, role: string | null = null, purpose: 'connecter' | 'valider' | null = null): RenderedMail {
  // Chacun lit ce qu'il fera vraiment : la com' pilote, le lecteur suit, le titulaire valide.
  const mission =
    purpose === 'connecter'
      ? 'Connectez votre profil LinkedIn : une minute, une seule fois. Vos posts vous seront ensuite proposés, à valider, corriger ou refuser. Rien ne part sans votre accord.'
      : purpose === 'valider'
        ? 'Vous y validez les posts de cet espace, à relire, corriger ou refuser en quelques secondes depuis votre téléphone. Rien ne part sans votre accord.'
        : role === 'admin' || role === 'editor'
          ? 'Vous y pilotez la communication : planning, rédaction et suivi des validations de chaque compte.'
          : role === 'viewer'
            ? 'Vous y suivez le planning et les posts de l’équipe.'
            : 'Vous y recevrez les posts proposés pour votre profil, à valider, corriger ou refuser en quelques secondes depuis votre téléphone. Rien ne part sans votre accord.';
  return compose(
    ctx,
    `Invitation : posts LinkedIn de ${workspaceName}`,
    [
      `${inviterName ?? 'Un administrateur'} vous invite à rejoindre l’espace « ${workspaceName} », où sont préparés les posts LinkedIn de votre entreprise.`,
      mission,
      validDays === null
        ? 'Ce lien de connexion est valable 15 minutes. Passé ce délai, demandez-en un nouveau sur la page de connexion, avec cette adresse e-mail.'
        : `Ce lien est valable ${validDays} jours et ne sert qu’une fois. Passé ce délai, demandez-en un nouveau sur la page de connexion, avec cette adresse e-mail.`,
    ],
    { label: 'Rejoindre l’espace', url },
    null,
  );
}

/** Confirmation d'une nouvelle adresse e-mail (lien valable 1 heure), envoyée à cette adresse. */
export function emailChangeMail(ctx: TemplateContext, url: string): RenderedMail {
  return compose(
    ctx,
    'Confirmez votre nouvelle adresse e-mail',
    ['Pour utiliser cette adresse sur votre compte Rostra, confirmez-la avec le bouton ci-dessous. Le lien est valable une heure et ne sert qu’une fois.', 'Si vous n’avez rien demandé, ignorez cet e-mail : rien ne changera.'],
    { label: 'Confirmer cette adresse', url },
    null,
  );
}

/** Prévient l'ancienne adresse qu'elle n'est plus celle du compte. */
export function emailChangedMail(ctx: TemplateContext, newEmail: string): RenderedMail {
  return compose(
    ctx,
    'L’adresse e-mail de votre compte a changé',
    [`Votre compte Rostra utilise désormais l’adresse ${newEmail}. Vos sessions ont été fermées.`, 'Si vous n’êtes pas à l’origine de ce changement, contactez le support sans attendre.'],
    null,
    null,
  );
}

/** Prévient la personne de tout changement de son mot de passe. */
export function passwordChangedMail(ctx: TemplateContext, change: 'defini' | 'modifie' | 'retire'): RenderedMail {
  const fact =
    change === 'retire'
      ? 'Le mot de passe de votre compte Rostra a été retiré : vous vous connecterez désormais avec le lien reçu par e-mail.'
      : change === 'modifie'
        ? 'Le mot de passe de votre compte Rostra vient d’être modifié.'
        : 'Un mot de passe vient d’être choisi pour votre compte Rostra : vous pouvez désormais vous connecter avec lui.';
  return compose(
    ctx,
    change === 'retire' ? 'Mot de passe retiré' : 'Mot de passe de votre compte',
    [fact, `Si vous n’êtes pas à l’origine de ce changement, connectez-vous avec un lien reçu par e-mail, retirez le mot de passe dans Mon compte et fermez toutes vos sessions : ${ctx.appUrl}/moi`],
    null,
    null,
  );
}

const longDate = (iso: unknown): string => (typeof iso === 'string' ? new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(iso)) : '');

/** E-mail d'une notification enregistrée par les tâches de fond, ou null si ce type ne s'envoie pas par e-mail. */
export function notificationMail(kind: string, payload: Record<string, unknown>, ctx: TemplateContext): RenderedMail | null {
  const account = str(payload['accountName'], 'votre compte LinkedIn');
  const footer = notificationFooter(ctx);
  const postAction = { label: 'Voir le post', url: `${ctx.appUrl}/posts/${encodeURIComponent(str(payload['postId']))}` };
  // REC-09 : lien direct vers la page des comptes de l'espace, où se trouve « Reconnecter ».
  const workspaceId = str(payload['workspaceId']);
  const accountsAction = { label: 'Reconnecter le compte', url: workspaceId ? `${ctx.appUrl}/comptes/${encodeURIComponent(workspaceId)}` : `${ctx.appUrl}/` };
  // Personne ne décide de ce compte : l'administrateur reçoit l'alerte et l'endroit où agir.
  const validatorAction = { label: 'Choisir qui valide', url: accountsAction.url };

  switch (kind) {
    case 'compte_sans_validateur':
      return compose(
        ctx,
        `Personne ne valide plus ${account}`,
        ['Les posts de ce compte ne peuvent plus être validés : sans validation, ils seront décalés, puis sortiront du circuit.', 'Choisissez la personne qui valide ses posts.'],
        validatorAction,
        footer,
      );
    case 'rappel_validation': {
      if (payload['noDecider'] === true) {
        return compose(
          ctx,
          `Personne ne peut valider un post de ${account}`,
          [`Le post prévu sur ${account} le ${when(payload['scheduledAt'], ctx.timeZone)} n’a personne pour le valider.`, 'Choisissez un validateur : sans validation, ce post sera décalé, puis sortira du circuit.'],
          validatorAction,
          footer,
        );
      }
      const hours = Number(payload['hours']);
      // VAL-06 : « Valider maintenant » sans connexion, si un lien a été préparé à l'envoi.
      const approvalUrl = str(payload['approvalUrl']);
      return compose(
        ctx,
        hours <= 3 ? `Dernier rappel : post à valider avant ${deadlineLabel(payload['scheduledAt'], ctx.timeZone, ctx.now)}` : 'Un post attend votre validation',
        [`Le post prévu sur ${account} le ${when(payload['scheduledAt'], ctx.timeZone)} n’est pas encore validé.`, 'Sans validation, il sera décalé au jour suivant, à la même heure.'],
        approvalUrl ? [{ label: 'Valider maintenant', url: approvalUrl }, { label: 'Voir et corriger', url: postAction.url }] : postAction,
        footer,
      );
    }
    case 'recap_hebdo': {
      const count = Number(payload['count']);
      return compose(
        ctx,
        `${plural(count, 'post')} à valider cette semaine`,
        [
          `${plural(count, 'post')} préparé${count > 1 ? 's' : ''} pour vos comptes attend${count > 1 ? 'ent' : ''} votre validation cette semaine.`,
          'Quelques secondes suffisent depuis votre téléphone.',
          // M7 : la régularité, quand elle s'installe.
          ...(Number(payload['streak']) >= 2 ? [`Votre espace publie depuis ${Number(payload['streak'])} semaines d’affilée : validez cette semaine pour continuer la série.`] : []),
          // M3 : la question de la semaine, à laquelle on répond depuis l'Accueil, ou en répondant à l'e-mail.
          ...(str(payload['question'])
            ? [
                payload['replyByEmail'] === true
                  ? `Votre question de la semaine : « ${str(payload['question'])} » Répondez simplement à cet e-mail, en deux ou trois phrases, ou depuis l’Accueil : votre réponse nourrira un de vos prochains posts.`
                  : `Votre question de la semaine : « ${str(payload['question'])} » Deux ou trois phrases suffisent, depuis l’Accueil : elles nourriront un de vos prochains posts.`,
              ]
            : []),
        ],
        { label: 'Voir mes posts', url: `${ctx.appUrl}/` },
        footer,
      );
    }
    case 'publication_erreur':
      return compose(
        ctx,
        payload['uncertain'] === true
          ? 'Publication incertaine : vérification nécessaire'
          : payload['resumes'] === true
            ? 'Un post est retardé : il repartira seul'
            : 'Un post n’a pas pu être publié',
        [str(payload['message'], 'La publication a échoué.')],
        postAction,
        footer,
      );
    case 'post_abandonne':
      return compose(
        ctx,
        payload['validated'] === true ? `Un post validé de ${account} ne partira pas` : `Un post de ${account} est sorti du circuit`,
        [abandonReasonText(payload['reason']), ...(payload['noDecider'] === true ? ['Personne ne valide ce compte : choisissez un validateur pour que ses prochains posts partent.'] : [])],
        payload['noDecider'] === true ? validatorAction : postAction,
        footer,
      );
    case 'post_replanifie': {
      // Un déplacement dans la semaine reste une notification de l'application.
      if (payload['late'] !== true && payload['movedToAnotherWeek'] !== true) return null;
      return compose(
        ctx,
        payload['late'] === true ? `Un post validé de ${account} part à un nouveau créneau` : `Un post de ${account} passe à la semaine suivante`,
        [
          payload['late'] === true
            ? `Il n’a pas pu partir à l’heure prévue. Nouveau départ : ${when(payload['to'], ctx.timeZone)}.`
            : `Faute de validation, il est décalé au ${when(payload['to'], ctx.timeZone)}.`,
          ...(payload['noDecider'] === true ? ['Personne ne valide ce compte : choisissez un validateur pour que ce post puisse partir.'] : []),
        ],
        payload['noDecider'] === true ? validatorAction : postAction,
        footer,
      );
    }
    case 'post_a_revalider':
      // Le titulaire a repris un post que cette personne avait validé.
      if (payload['cause'] === 'titulaire') {
        return compose(
          ctx,
          `Le titulaire a repris un post de ${account} que vous aviez validé`,
          [payload['decision'] === 'refuse' ? 'Il a refusé ce post : il ne partira pas, un autre sujet va être proposé.' : 'Il a demandé une modification : ce post ne partira pas dans cette version.'],
          postAction,
          footer,
        );
      }
      return compose(
        ctx,
        payload['noDecider'] === true ? `Un post de ${account} attend une validation` : `Un post de ${account} attend de nouveau votre validation`,
        [
          payload['cause'] === 'marqueur'
            ? 'Ce post validé contient un passage à compléter : il ne partira pas tant qu’il n’est pas complété et validé.'
            : payload['cause'] === 'visuel'
              ? 'Un nouveau visuel a été préparé pour ce post : relisez-le et validez-le pour qu’il parte à son créneau.'
              : payload['cause'] === 'visuel_demande'
                ? 'Un nouveau visuel a été demandé pour ce post : l’image actuelle ne partira pas. Il attend une nouvelle validation.'
                : payload['cause'] === 'visuel_echec'
                  ? 'Le nouveau visuel de ce post n’a pas pu être préparé. Réessayez, ou gardez l’image actuelle, pour qu’il parte.'
                  : payload['cause'] === 'visuel_ancien'
                    ? 'L’image de ce post reprend un ancien texte ou porte un défaut : refaites-la ou gardez-la, puis validez pour qu’il parte.'
                    : payload['cause'] === 'deconnexion'
                      ? 'Le compte LinkedIn a été déconnecté avant le départ de ce post : une fois le compte reconnecté, relisez-le et validez-le pour qu’il parte.'
                      : 'Ce post validé a été modifié par une autre personne : relisez-le et validez-le pour qu’il parte.',
          ...(payload['noDecider'] === true ? ['Personne ne valide ce compte : choisissez un validateur.'] : []),
        ],
        payload['noDecider'] === true ? validatorAction : postAction,
        footer,
      );
    case 'commentaire_echec':
      return compose(
        ctx,
        `Le premier commentaire d’un post de ${account} n’est pas parti`,
        ['Le post est bien en ligne, mais son premier commentaire n’a pas pu être publié. Ajoutez-le à la main sous le post :', '———', ...str(payload['comment']).split(/\n{2,}/), '———'],
        str(payload['url']) ? [{ label: 'Ouvrir le post sur LinkedIn', url: str(payload['url']) }, postAction] : postAction,
        footer,
      );
    case 'connexion_expire_bientot':
      return compose(
        ctx,
        `La connexion LinkedIn de ${account} expire bientôt`,
        [`La connexion de ${account} expire dans ${plural(Number(payload['daysLeft']), 'jour')}.`, 'Reconnectez-la en un clic pour que les posts continuent de partir.'],
        accountsAction,
        footer,
      );
    case 'connexion_expiree':
      return compose(
        ctx,
        `La connexion LinkedIn de ${account} a expiré`,
        [`Plus aucun post ne peut partir sur ${account} tant que le compte n’est pas reconnecté. Les posts validés attendent et partiront dès la reconnexion.`],
        accountsAction,
        footer,
      );
    case 'nouvelle_version':
      return compose(
        ctx,
        `Nouvelle version d’un post de ${account}`,
        [
          payload['refused'] === true
            ? 'Suite à votre refus, un autre sujet a été rédigé pour ce créneau.'
            : 'Votre demande de modification a été appliquée : la nouvelle version attend votre validation.',
          `Départ prévu le ${when(payload['scheduledAt'], ctx.timeZone)}.`,
        ],
        postAction,
        footer,
      );
    case 'ia_suspendue':
      return compose(
        ctx,
        payload['reason'] === 'auth' ? 'Rostra : clé du fournisseur d’IA refusée' : 'Rostra : plafond de dépenses de l’IA atteint',
        [
          payload['reason'] === 'auth'
            ? 'Le fournisseur d’IA refuse la clé configurée. Corrigez-la dans la configuration du serveur.'
            : 'Le plafond de dépenses du compte du fournisseur d’IA est atteint. Relevez-le dans sa console.',
          'Les rédactions, demandes, reprises et visuels de tous les clients sont en attente. Rien n’est perdu : tout repartira seul une fois le problème réglé.',
        ],
        { label: 'Ouvrir la supervision', url: `${ctx.appUrl}/admin/supervision` },
        null,
      );
    case 'images_fournisseur':
      return compose(ctx, `Rostra : ${imageIncidentTitle(payload)}`, imageIncidentLines(payload), { label: 'Ouvrir la supervision', url: `${ctx.appUrl}/admin/supervision` }, null);
    case 'generation_terminee': {
      const created = Number(payload['created']);
      const runsUrl = `${ctx.appUrl}/planning/${encodeURIComponent(workspaceId)}/redactions`;
      if (payload['failed'] === true) {
        return compose(
          ctx,
          'Votre rédaction n’a pas abouti',
          [
            created > 0
              ? `${plural(created, 'post')} rédigé${created > 1 ? 's' : ''}, mais l’IA n’a pas pu terminer malgré plusieurs essais.`
              : 'L’IA n’a pas pu rédiger vos posts malgré plusieurs essais.',
            'Vos sujets sont conservés. Relancez la rédaction en un clic.',
          ],
          { label: 'Réessayer', url: runsUrl },
          footer,
        );
      }
      if (payload['first'] === true && created > 0 && payload['preparer'] === true) {
        // X2-06 : la personne prépare, une autre décide : on ne l'invite pas à valider.
        const names = Array.isArray(payload['waitingFor']) ? payload['waitingFor'].filter((name): name is string => typeof name === 'string') : [];
        return compose(
          ctx,
          'Vos premiers posts sont prêts',
          [
            names.length > 0
              ? `${plural(created, 'post')} ${created > 1 ? 'attendent' : 'attend'} la validation de ${names.join(', ')}.`
              : `${plural(created, 'post')} ${created > 1 ? 'attendent' : 'attend'} qu’une personne soit désignée pour les valider.`,
            'Vous pouvez les relire et les corriger. La décision de publier revient à cette personne.',
          ],
          { label: 'Voir les posts', url: runsUrl },
          footer,
        );
      }
      if (payload['first'] === true && created > 0) {
        const firstPostId = str(payload['firstPostId']);
        return compose(
          ctx,
          'Votre premier post est prêt',
          [`${plural(created, 'post')} rédigé${created > 1 ? 's' : ''} pour vous. Relisez, corrigez si besoin, puis validez : rien ne part sans votre accord.`],
          { label: 'Valider mon premier post', url: firstPostId ? `${ctx.appUrl}/posts/${encodeURIComponent(firstPostId)}` : `${ctx.appUrl}/` },
          footer,
        );
      }
      if (created === 0) {
        return compose(ctx, 'Rédaction terminée sans nouveau post', [str(payload['reason'], 'Tous les créneaux à venir ont déjà leur post.')], { label: 'Voir la rédaction', url: runsUrl }, footer);
      }
      const lines = [`${plural(created, 'post')} rédigé${created > 1 ? 's' : ''} et proposé${created > 1 ? 's' : ''} à la validation des titulaires.`];
      if (Number(payload['withMarkers']) > 0) lines.push(`${plural(Number(payload['withMarkers']), 'post')} porte${Number(payload['withMarkers']) > 1 ? 'nt' : ''} un marqueur à traiter avant publication.`);
      if (Number(payload['unplaced']) > 0) lines.push(`${plural(Number(payload['unplaced']), 'sujet daté')} n’a pas trouvé de créneau.`);
      if (Number(payload['suspicious']) > 0) lines.push('Des consignes cachées ont été repérées dans des contenus externes et ignorées.');
      if (Number(payload['errors']) > 0) lines.push(`${plural(Number(payload['errors']), 'post')} n’a pas pu être rédigé : voir le rapport.`);
      const runUrl = `${ctx.appUrl}/planning/${encodeURIComponent(workspaceId)}/redactions/${encodeURIComponent(str(payload['runId']))}`;
      return compose(ctx, 'Rédaction de la semaine terminée', lines, { label: 'Voir le rapport', url: runUrl }, footer);
    }
    case 'reprise_manuelle':
      return compose(
        ctx,
        `Un post de ${account} est à reprendre à la main`,
        [
          payload['panne'] === true
            ? 'L’IA n’a pas pu appliquer la modification demandée malgré plusieurs essais. Corrigez le texte vous-même : le post repassera à valider.'
            : 'Ce post a déjà été repris 3 fois sans être validé : il sort du circuit automatique et attend une reprise par l’équipe.',
        ],
        postAction,
        footer,
      );
    case 'publication_manuelle': {
      // PUB-09 : le texte à copier, les images en pièces jointes (ajoutées à l'envoi).
      const images = Number(payload['images']) || 0;
      const comment = str(payload['firstComment']);
      return compose(
        ctx,
        `À publier maintenant sur ${account}`,
        [
          ...(payload['reshare'] === true
            ? [
                `C’est l’heure prévue pour ce relais validé. Depuis ${account}, ouvrez le post de la page${str(payload['reshareUrl']) === '' ? '' : ` (${str(payload['reshareUrl'])})`}, choisissez « Republier » puis « Republier avec votre avis », et collez le texte ci-dessous.`,
              ]
            : [
                `C’est l’heure prévue pour ce post validé. Copiez le texte ci-dessous et publiez-le sur ${account}${images > 0 ? `, avec ${plural(images, 'image')} jointe${images > 1 ? 's' : ''} à cet e-mail` : ''}.`,
              ]),
          ...(payload['resend'] === true ? ['Cet e-mail remplace un envoi précédent qui n’a peut-être pas été reçu. Publiez ce post une seule fois.'] : []),
          ...(payload['soleRecipient'] === true ? ['Vous êtes la seule personne chargée de le publier : le reste de l’équipe en est informé.'] : []),
          '———',
          ...str(payload['body']).split(/\n{2,}/),
          '———',
          ...(payload['video'] === true ? ['La vidéo du post est trop lourde pour un e-mail : téléchargez-la depuis la page du post (bouton ci-dessous), puis ajoutez-la au post sur LinkedIn.', '———'] : []),
          ...pollLines(payload['poll']),
          ...(comment === '' ? [] : ['Ajoutez ensuite ce premier commentaire sous le post :', ...comment.split(/\n{2,}/), '———']),
          'Une fois publié, vous pouvez ajouter le lien du post LinkedIn sur sa page, pour le suivi.',
        ],
        postAction,
        footer,
      );
    }
    case 'rapport_mensuel': {
      // SUI-05 : le PDF est joint à l'envoi.
      const month = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', month: 'long', year: 'numeric' }).format(new Date(str(payload['month'])));
      return compose(
        ctx,
        `Rapport LinkedIn de ${month}`,
        [`Le rapport LinkedIn de ${month} est joint à cet e-mail : posts publiés, statistiques, posts les plus engageants et enseignements du mois.`],
        { label: 'Voir les statistiques', url: `${ctx.appUrl}/?client=${encodeURIComponent(workspaceId)}#statistiques` },
        footer,
      );
    }
    case 'impaye': {
      // FAC-06 : relances à J+3 et J+7, suspension à J+14.
      const billingAction = { label: 'Mettre à jour le paiement', url: `${ctx.appUrl}/abonnement/${encodeURIComponent(workspaceId)}` };
      return payload['step'] === 'j14'
        ? compose(
            ctx,
            'Abonnement suspendu pour impayé',
            [
              'Le paiement de votre abonnement n’a toujours pas abouti : la rédaction et la publication des posts sont suspendues.',
              'Vos données sont conservées 90 jours après cette suspension, puis supprimées après un préavis par e-mail. Tout reprend dès le règlement.',
            ],
            billingAction,
            footer,
          )
        : compose(
            ctx,
            'Le paiement de votre abonnement a échoué',
            [
              'Le dernier prélèvement de votre abonnement n’a pas abouti.',
              `Sans règlement, la rédaction et la publication seront suspendues ${payload['step'] === 'j7' ? 'dans 7 jours' : 'dans 11 jours'}. Vérifiez votre moyen de paiement.`,
            ],
            billingAction,
            footer,
          );
    }
    case 'essai_relance': {
      // M9 : une relance par étape, seulement si l'action attendue n'est pas faite.
      const ws = encodeURIComponent(workspaceId);
      const samples: MailQuote[] = (Array.isArray(payload['samples']) ? payload['samples'] : [])
        .filter((sample): sample is { summary: string; excerpt: string } => typeof sample === 'object' && sample !== null && typeof sample.summary === 'string' && typeof sample.excerpt === 'string')
        .slice(0, 3)
        .map((sample) => ({ title: sample.summary, body: sample.excerpt }));
      switch (payload['step']) {
        case 'demarrage':
          // Les posts d'exemple déjà rédigés à partir du site valent mieux qu'une consigne.
          if (samples.length > 0) {
            return compose(
              ctx,
              'Vos trois premiers posts sont prêts',
              [
                'Rostra a lu votre site et rédigé des posts d’exemple pour votre entreprise. En voici le début :',
                ...samples,
                'Connectez votre compte LinkedIn : ils passent en validation, repris dans votre voix. Rien ne part sans votre accord.',
              ],
              { label: 'Voir les posts et connecter LinkedIn', url: `${ctx.appUrl}/demarrage/${ws}?etape=comptes` },
              footer,
            );
          }
          return compose(
            ctx,
            'Plus que quelques minutes avant vos premiers posts',
            payload['hasWebsite'] === true
              ? ['Votre espace Rostra est ouvert, mais le démarrage n’est pas terminé.', 'Il reste à connecter votre compte LinkedIn et à relire la ligne éditoriale proposée à partir de votre site.']
              : [
                  'Votre espace Rostra est ouvert, mais la ligne éditoriale n’est pas encore enregistrée.',
                  'Indiquez l’adresse de votre site : Rostra en tire une proposition de ligne éditoriale et un post d’exemple, que vous relisez avant de continuer.',
                ],
            { label: 'Reprendre le démarrage', url: `${ctx.appUrl}/demarrage/${ws}` },
            footer,
          );
        case 'connexion':
          return compose(
            ctx,
            'Connectez LinkedIn pour que vos posts partent',
            [
              samples.length > 0 ? 'Vos posts d’exemple sont prêts, mais Rostra ne peut rien publier tant qu’aucun compte LinkedIn n’est connecté :' : 'Rostra ne peut rien publier tant qu’aucun compte LinkedIn n’est connecté.',
              ...samples,
              'La connexion prend deux minutes : vous vous identifiez sur LinkedIn, puis vous revenez dans Rostra. Rien ne part sans votre validation.',
            ],
            { label: 'Connecter LinkedIn', url: `${ctx.appUrl}/comptes/${ws}/connecter` },
            footer,
          );
        case 'premier_post': {
          const post = str(payload['postUrl']);
          return compose(
            ctx,
            'Votre premier post est en ligne',
            [
              'Votre premier post rédigé avec Rostra est publié sur LinkedIn.',
              'Les profils de vos collègues touchent en général plus de monde que la page de l’entreprise. Invitez-en un ou deux : chacun reçoit des posts écrits pour lui, à valider en un clic.',
            ],
            [...(post ? [{ label: 'Voir le post', url: post }] : []), { label: 'Inviter un collègue', url: `${ctx.appUrl}/espace/${ws}` }],
            footer,
          );
        }
        case 'equipe':
          return compose(
            ctx,
            'Et si vos collègues publiaient aussi ?',
            [
              'Votre compte publie avec Rostra depuis une semaine. Vous êtes pour l’instant seul dans l’espace.',
              'Chaque collègue invité reçoit des posts écrits pour lui, dans sa voix, qu’il valide en un clic depuis l’e-mail. Il connecte lui-même son profil LinkedIn.',
            ],
            { label: 'Inviter un collègue', url: `${ctx.appUrl}/espace/${ws}` },
            footer,
          );
        default:
          return null;
      }
    }
    case 'fin_essai': {
      // Trois jours avant, la veille, puis le jour de la fin de l'essai.
      const subscribe = { label: 'Choisir ma formule', url: `${ctx.appUrl}/abonnement/${encodeURIComponent(workspaceId)}` };
      const day = new Intl.DateTimeFormat('fr-FR', { timeZone: ctx.timeZone ?? 'Europe/Paris', day: 'numeric', month: 'long' }).format(new Date(str(payload['endsAt'], new Date().toISOString())));
      return payload['step'] === 'fin'
        ? compose(
            ctx,
            'Votre essai gratuit est terminé',
            [
              'La rédaction de nouveaux posts est en pause. Vos posts déjà validés continuent de partir. Vos données sont conservées 90 jours après la fin de l’essai, puis supprimées après un préavis par e-mail.',
              'Choisissez votre formule pour reprendre, ou demandez à être recontacté depuis la page Abonnement.',
            ],
            subscribe,
            footer,
          )
        : compose(
            ctx,
            payload['step'] === 'j1' ? 'Votre essai gratuit se termine demain' : 'Votre essai gratuit se termine dans 3 jours',
            [
              `Votre essai gratuit se termine le ${day}. Ensuite, la rédaction de nouveaux posts s’arrête ; les posts déjà validés partent toujours.`,
              'Choisissez votre formule pour continuer sans interruption, ou demandez à être recontacté depuis la page Abonnement.',
            ],
            subscribe,
            footer,
          );
    }
    case 'connexion_autorisee':
      return compose(
        ctx,
        payload['approved'] === true ? 'Vous pouvez connecter votre profil LinkedIn' : 'Votre demande de connexion n’est pas retenue',
        [
          payload['approved'] === true
            ? `Votre agence accepte l’ajout de votre profil à l’espace « ${str(payload['workspaceName'], 'votre espace')} ». Connectez-le en une minute.`
            : `Votre agence ne retient pas l’ajout de votre profil à l’espace « ${str(payload['workspaceName'], 'votre espace')} » pour l’instant. Vous continuez à valider les posts de cet espace.`,
        ],
        payload['approved'] === true ? { label: 'Connecter mon profil', url: `${ctx.appUrl}/comptes/${encodeURIComponent(workspaceId)}/connecter` } : null,
        footer,
      );
    case 'limite_comptes':
      if (payload['reason'] === 'accord') {
        return compose(
          ctx,
          'Un nouveau compte LinkedIn attend votre accord',
          [
            `${str(payload['memberName'], 'Un collaborateur')} demande à ajouter un compte LinkedIn à l’espace « ${str(payload['workspaceName'], 'votre espace')} ».`,
            'Ce compte s’ajoutera à votre abonnement : c’est vous qui décidez.',
          ],
          { label: 'Voir la demande', url: `${ctx.appUrl}/comptes/${encodeURIComponent(workspaceId)}#demandes` },
          footer,
        );
      }
      return compose(
        ctx,
        'Limite de comptes de l’essai atteinte',
        [
          `${str(payload['memberName'], 'Un collaborateur')} voudrait connecter son profil LinkedIn à l’espace « ${str(payload['workspaceName'], 'votre espace')} », mais l’essai gratuit est limité à ${String(payload['limit'] ?? 3)} comptes.`,
          'Choisissez une formule pour ajouter ce compte : le collaborateur pourra alors se connecter.',
        ],
        { label: 'Voir les formules', url: `${ctx.appUrl}/abonnement/${encodeURIComponent(workspaceId)}` },
        footer,
      );
    case 'suppression_programmee': {
      // Préavis avant une suppression définitive : la date, ce qui disparaît, comment l'éviter.
      const date = longDate(payload['dueAt']);
      const scope = payload['scope'];
      const name = str(payload['name'], 'votre organisation');
      const reason = payload['reason'];
      const what = scope === 'compte' ? 'Votre compte et vos données personnelles' : scope === 'espace' ? `L’espace « ${name} » et ses données` : `Les données de « ${name} »`;
      const why =
        reason === 'resiliation'
          ? 'Votre abonnement est terminé. Nous conservons les données 90 jours après la fin de l’abonnement.'
          : reason === 'essai'
            ? 'Votre essai gratuit est terminé. Nous conservons les données 90 jours après la fin de l’essai.'
            : reason === 'impaye'
              ? 'Votre abonnement est suspendu pour impayé. Nous conservons les données 90 jours après la suspension.'
              : 'Cette suppression a été demandée depuis Rostra.';
      const avoid =
        reason === 'demande'
          ? 'Vous pouvez l’annuler jusqu’à cette date, et télécharger vos données avant.'
          : 'Pour les conserver, souscrivez ou réglez votre abonnement avant cette date. Vous pouvez aussi télécharger vos données.';
      const target = scope === 'compte' ? `${ctx.appUrl}/moi` : scope === 'espace' ? `${ctx.appUrl}/espaces/${encodeURIComponent(workspaceId)}` : reason === 'demande' ? `${ctx.appUrl}/espaces/${encodeURIComponent(workspaceId)}` : `${ctx.appUrl}/abonnement/${encodeURIComponent(workspaceId)}`;
      return compose(
        ctx,
        `Suppression définitive prévue le ${date}`,
        [`${what} seront définitivement ${scope === 'compte' || scope === 'espace' ? 'supprimés' : 'supprimées'} le ${date}.`, why, avoid],
        { label: reason === 'demande' ? 'Annuler ou exporter' : 'Conserver mes données', url: target },
        null,
      );
    }
    case 'fermeture_levee':
      return compose(
        ctx,
        'Votre organisation reste ouverte',
        [`Votre abonnement est actif : la fermeture de « ${str(payload['name'], 'votre organisation')} » est annulée et vos données sont conservées. La rédaction et la publication reprennent.`],
        { label: 'Voir l’abonnement', url: workspaceId ? `${ctx.appUrl}/abonnement/${encodeURIComponent(workspaceId)}` : `${ctx.appUrl}/` },
        null,
      );
    case 'mfa_rappel': {
      const deadline = longDate(payload['deadline']);
      const open = 'Votre abonnement, vos paiements et l’export de vos données restent accessibles dans tous les cas.';
      return payload['step'] === 'fin'
        ? compose(
            ctx,
            'Activez la double authentification pour continuer',
            ['Depuis cette date, la rédaction et la validation dans l’application attendent que la double authentification soit activée. Cela prend deux minutes avec une application gratuite sur votre téléphone.', open],
            { label: 'L’activer', url: `${ctx.appUrl}/securite` },
            null,
          )
        : compose(
            ctx,
            payload['step'] === 'j1' ? 'Double authentification : à activer avant demain' : 'Double authentification : plus que 3 jours',
            [`Pour protéger les comptes LinkedIn de votre entreprise, la double authentification est obligatoire pour votre rôle à partir du ${deadline}. Cela prend deux minutes avec une application gratuite sur votre téléphone.`, `Sans elle, la rédaction et la validation dans l’application attendront son activation. ${open}`],
            { label: 'L’activer', url: `${ctx.appUrl}/securite` },
            null,
          );
    }
    case 'paiement_orphelin':
      return compose(
        ctx,
        'Rostra : paiement reçu pour une organisation disparue',
        [
          `Stripe signale un paiement ou un abonnement actif sans organisation correspondante (${str(payload['cause'], 'paiement')}).`,
          `Abonnement : ${str(payload['subscriptionId'], 'inconnu')}. Client Stripe : ${str(payload['customerId'], 'inconnu')}. Référence : ${str(payload['ref'], 'aucune')}.`,
          'Vérifiez dans Stripe, annulez l’abonnement s’il court encore et remboursez si nécessaire.',
        ],
        { label: 'Ouvrir la supervision', url: `${ctx.appUrl}/admin/supervision` },
        null,
      );
    case 'purge_reportee':
      return compose(
        ctx,
        `Rostra : suppression reportée pour ${str(payload['orgName'], 'une organisation')}`,
        [
          payload['cause'] === 'abonnement_actif'
            ? 'Stripe indique un abonnement encore en cours alors que la suppression était due : rien n’a été supprimé. Vérifiez l’abonnement dans Stripe.'
            : payload['cause'] === 'fournisseur_absent'
              ? 'Le paiement n’est pas configuré sur le serveur : l’abonnement ne peut pas être annulé, donc rien n’a été supprimé.'
              : 'L’abonnement n’a pas pu être annulé chez Stripe : rien n’a été supprimé. La tâche réessaie à chaque passage.',
        ],
        { label: 'Ouvrir la supervision', url: `${ctx.appUrl}/admin/supervision` },
        null,
      );
    case 'quota_alerte': {
      // FAC-04, RÈG-20 : alerte à 80 %, puis au plafond.
      const full = String(payload['kind']).endsWith('_100');
      const what = String(payload['kind']).startsWith('images') ? 'images' : 'posts';
      const counts = `${String(payload['used'])} ${what} sur ${String(payload['limit'])} ce mois-ci pour ${str(payload['workspaceName'], 'votre espace')}.`;
      const next = full
        ? payload['packs'] === true
          ? 'Ajoutez un pack pour continuer ce mois-ci ; sinon, la rédaction reprend au début du mois de quota suivant.'
          : 'La rédaction reprend au début du mois de quota suivant. Les posts déjà validés partent toujours.'
        : 'Au plafond, la rédaction s’arrête jusqu’au mois suivant, sauf si vous avez choisi les packs supplémentaires.';
      return compose(
        ctx,
        full ? `Quota de ${what} du mois atteint` : `80 % du quota de ${what} utilisé`,
        [counts, next],
        { label: 'Voir l’usage', url: `${ctx.appUrl}/abonnement/${encodeURIComponent(workspaceId)}` },
        footer,
      );
    }
    default:
      return null; // ex. « post_publie » : notification dans l'application seulement
  }
}

const POLL_DURATION_LABELS: Record<string, string> = { ONE_DAY: '1 jour', THREE_DAYS: '3 jours', SEVEN_DAYS: '1 semaine', FOURTEEN_DAYS: '2 semaines' };

/** M4 : le sondage à recréer sur LinkedIn (« Créer un sondage » dans le post). */
function pollLines(value: unknown): string[] {
  if (value === null || typeof value !== 'object') return [];
  const poll = value as { question?: unknown; options?: unknown; duration?: unknown };
  if (typeof poll.question !== 'string' || !Array.isArray(poll.options)) return [];
  return [
    `Ajoutez ce sondage au post (« Créer un sondage » sur LinkedIn), durée ${POLL_DURATION_LABELS[String(poll.duration)] ?? '1 semaine'} :`,
    `Question : ${poll.question}`,
    ...poll.options.map((option, index) => `Réponse ${index + 1} : ${String(option)}`),
    '———',
  ];
}
