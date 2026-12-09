/**
 * Cycle de vie d'un post (cahier des charges, section 6.1).
 *
 * Toute transition passe par `applyPostCommand`. Une commande exprime une intention
 * (« valider », « refuser »…), jamais un statut cible arbitraire : une transition
 * non prévue ici est refusée, comme l'exige le cahier (« les transitions non listées
 * sont refusées par l'API »).
 */

export const POST_STATUSES = [
  'brouillon',
  'a_valider',
  'modif',
  'refuse',
  'valide',
  'en_publication',
  'publie',
  'erreur',
  'remplace',
  'abandonne',
] as const;

export type PostStatus = (typeof POST_STATUSES)[number];

/** Statuts définitifs : aucune commande ne peut en faire sortir un post. */
export const FINAL_STATUSES: ReadonlySet<PostStatus> = new Set<PostStatus>(['publie', 'remplace']);

/**
 * Statuts qui occupent un créneau : deux posts d'un même compte dans ces statuts ne
 * peuvent pas avoir le même créneau (RÈG-03, index `posts_one_per_slot`).
 */
export const SLOT_OCCUPYING_STATUSES: ReadonlySet<PostStatus> = new Set<PostStatus>([
  'a_valider',
  'valide',
  'en_publication',
  'publie',
]);

/** Motifs de refus proposés au titulaire (VAL-02). « autre » exige une précision. */
export const REFUSAL_REASONS = {
  sujet_non_pertinent: 'Sujet non pertinent pour ce compte',
  information_inexacte: 'Information inexacte ou invérifiable',
  ton_inadapte: 'Ton ou style inadapté',
  sujet_sensible: 'Sujet sensible ou confidentiel',
  deja_traite: 'Sujet déjà traité récemment',
  mauvais_moment: 'Mauvais moment (actualité, calendrier)',
  autre: 'Autre (à préciser)',
} as const;

export type RefusalReason = keyof typeof REFUSAL_REASONS;

/** Motifs d'abandon (statut « abandonne »). */
export const ABANDON_REASONS = {
  trop_de_replanifications: 'Plus de 5 replanifications sans validation',
  evenement_passe: "L'événement annoncé est passé",
  trop_de_reprises: '3 reprises refusées',
  plus_de_creneau: 'Aucun créneau libre disponible',
  compte_deconnecte: 'Compte LinkedIn déconnecté',
  manuel: 'Abandon décidé par un administrateur',
  relais_decline: 'Relais refusé par le titulaire',
} as const;

export type AbandonReason = keyof typeof ABANDON_REASONS;

/** Référence au cahier des charges, jamais montrée au client : « (RÈG-07) », « (LNK-05) ». */
const INTERNAL_REFERENCE = /\s*\((?:[A-ZÉÈ]{2,4}-\d+)[^)]*\)/g;

/**
 * Motif de l'historique, lisible par le client : sans référence interne, et avec le libellé
 * d'un motif de refus ou d'abandon plutôt que sa clé. Sert aussi aux lignes déjà enregistrées.
 */
export function readableReason(reason: string | null): string | null {
  if (reason === null) return null;
  const [key = '', ...rest] = reason.split(' : ');
  const labels: Readonly<Record<string, string>> = { ...REFUSAL_REASONS, ...ABANDON_REASONS };
  const label = Object.hasOwn(labels, key) ? labels[key] : undefined;
  const text = label === undefined ? reason : key === 'autre' && rest.length > 0 ? rest.join(' : ') : [label, ...rest].join(' : ');
  return text.replace(INTERNAL_REFERENCE, '').trim();
}

/**
 * Qui agit.
 * - `system` : tâches de fond (génération, publication, replanification).
 * - `user` : une personne, décrite par son lien avec le compte LinkedIn du post
 *   (titulaire, validateur délégué ou aucun) et par son rôle dans l'espace
 *   (`isWorkspaceManager` = propriétaire ou administrateur).
 *
 * Les droits génériques du rôle (éditeur, contributeur…) sont vérifiés en amont ;
 * ce module ne tranche que ce qui dépend du cycle de vie.
 */
export type Actor =
  | { readonly kind: 'system' }
  | {
      readonly kind: 'user';
      readonly userId: string;
      readonly accountRelation: 'holder' | 'delegate' | 'none';
      readonly isWorkspaceManager: boolean;
    };

/**
 * Autorités utilisées par la table des transitions.
 * - `decider` : le titulaire du compte ou un validateur délégué (ROL-01).
 * - `manager` : propriétaire ou administrateur de l'espace.
 */
type Authority = 'system' | 'decider' | 'manager';

function authoritiesOf(actor: Actor): ReadonlySet<Authority> {
  if (actor.kind === 'system') return new Set<Authority>(['system']);
  const set = new Set<Authority>();
  if (actor.accountRelation !== 'none') set.add('decider');
  if (actor.isWorkspaceManager) set.add('manager');
  return set;
}

export type PostCommand =
  /** Le brouillon (texte + visuel) est prêt : il est soumis au titulaire. */
  | { readonly type: 'submit' }
  /** VAL-02 : valider. Impossible tant qu'il reste un marqueur bloquant (VAL-03). */
  | { readonly type: 'validate' }
  /** VAL-11 : validé par le système, le titulaire ayant activé « publier sans me demander ». */
  | { readonly type: 'autoValidate' }
  /** VAL-02 : demander une modification, note obligatoire. */
  | { readonly type: 'requestChanges'; readonly note: string }
  /** VAL-02 : refuser, motif obligatoire ; « autre » exige une précision. */
  | { readonly type: 'refuse'; readonly reason: RefusalReason; readonly details?: string }
  /** Le titulaire refuse un post déjà validé, tant qu'il n'est pas parti : son refus l'emporte. */
  | { readonly type: 'overrideRefuse'; readonly reason: RefusalReason; readonly details?: string }
  /** Le titulaire demande une modification d'un post déjà validé, tant qu'il n'est pas parti. */
  | { readonly type: 'overrideRequestChanges'; readonly note: string }
  /** Un refus fait par erreur, annulé tant que la reprise n'a pas commencé : le post est à revalider. */
  | { readonly type: 'undoRefuse' }
  /** VAL-08 : retirer un post validé tant qu'il n'est pas parti. */
  | { readonly type: 'withdraw'; readonly reason?: string }
  /** File de publication : l'envoi à LinkedIn commence. */
  | { readonly type: 'startPublishing' }
  /** LinkedIn a confirmé la publication. */
  | { readonly type: 'markPublished' }
  /** PUB-04 : échec après les nouvelles tentatives automatiques. */
  | { readonly type: 'markFailed'; readonly message: string }
  /** PUB-04 : bouton « réessayer ». */
  | { readonly type: 'retry' }
  /** PUB-04 : nouvel essai automatique après une panne, quand le post n'a sûrement pas été créé. */
  | { readonly type: 'autoRetry' }
  /** PUB-03 : issue incertaine, une personne a vérifié que le post est bien en ligne. */
  | { readonly type: 'confirmPublished' }
  /** Après une erreur, remettre le post en validation (ex. pour corriger le texte). */
  | { readonly type: 'backToReview' }
  /** Une reprise ou un autre post prend sa place (GEN-03, GEN-07). */
  | { readonly type: 'replace' }
  /** Sortie du circuit, avec un motif. */
  | { readonly type: 'abandon'; readonly reason: AbandonReason; readonly details?: string }
  /** Réactivation d'un post abandonné par un administrateur. */
  | { readonly type: 'reactivate' }
  /** Relance annulée, rien n'est parti : le post doit de nouveau être validé (LNK-05, RÈG-05). */
  | { readonly type: 'requireRevalidation'; readonly reason: string }
  /** Relance reportée : le post reste validé et reprend sa place dans la file (RÈG-06, LNK-04). */
  | { readonly type: 'requeue'; readonly reason: string }
  /** Relance annulée, le compte n'a plus de titulaire : le post sort du circuit. */
  | { readonly type: 'stopRetry'; readonly reason: AbandonReason; readonly details?: string };

export type PostCommandType = PostCommand['type'];

interface TransitionRule {
  readonly from: readonly PostStatus[];
  readonly to: PostStatus;
  readonly by: readonly Authority[];
}

/**
 * Table des transitions. Elle reprend la section 6.1 du cahier, plus deux transitions
 * que le tableau oubliait mais que ses règles exigent :
 * - a_valider → abandonne (RÈG-10 : plus de 5 replanifications ; RÈG-11 : événement passé) ;
 * - valide → abandonne (RÈG-22 + RÈG-11 : compte resté déconnecté jusqu'après l'événement).
 */
export const TRANSITIONS: Readonly<Record<PostCommandType, TransitionRule>> = {
  submit: { from: ['brouillon'], to: 'a_valider', by: ['system'] },
  validate: { from: ['a_valider'], to: 'valide', by: ['decider'] },
  autoValidate: { from: ['a_valider'], to: 'valide', by: ['system'] },
  requestChanges: { from: ['a_valider'], to: 'modif', by: ['decider'] },
  refuse: { from: ['a_valider'], to: 'refuse', by: ['decider'] },
  // Le service vérifie en plus que rien n'est en cours d'envoi et qui reprend la décision
  // (`mayOverrideValidation`) : ces états ne disent pas à eux seuls que le post n'est pas parti.
  overrideRefuse: { from: ['valide', 'en_publication', 'erreur'], to: 'refuse', by: ['decider'] },
  overrideRequestChanges: { from: ['valide', 'en_publication', 'erreur'], to: 'modif', by: ['decider'] },
  // Le service vérifie en plus que la reprise n'a pas commencé.
  undoRefuse: { from: ['refuse'], to: 'a_valider', by: ['decider'] },
  withdraw: { from: ['valide'], to: 'a_valider', by: ['decider', 'manager', 'system'] },
  startPublishing: { from: ['valide'], to: 'en_publication', by: ['system'] },
  markPublished: { from: ['en_publication'], to: 'publie', by: ['system'] },
  markFailed: { from: ['en_publication'], to: 'erreur', by: ['system'] },
  retry: { from: ['erreur'], to: 'en_publication', by: ['decider', 'manager'] },
  autoRetry: { from: ['erreur'], to: 'en_publication', by: ['system'] },
  confirmPublished: { from: ['erreur'], to: 'publie', by: ['decider', 'manager'] },
  backToReview: { from: ['erreur'], to: 'a_valider', by: ['decider', 'manager'] },
  replace: { from: ['a_valider', 'modif', 'refuse'], to: 'remplace', by: ['system'] },
  abandon: {
    from: ['brouillon', 'a_valider', 'modif', 'refuse', 'valide'],
    to: 'abandonne',
    by: ['system', 'manager'],
  },
  reactivate: { from: ['abandonne'], to: 'a_valider', by: ['manager'] },
  // Réservées au système, et seulement quand aucun envoi n'est en cours (contrôlé par l'appelant).
  requireRevalidation: { from: ['en_publication', 'erreur'], to: 'a_valider', by: ['system'] },
  requeue: { from: ['en_publication', 'erreur'], to: 'valide', by: ['system'] },
  stopRetry: { from: ['en_publication', 'erreur'], to: 'abandonne', by: ['system'] },
};

/** Ce que le moteur doit savoir du post pour décider. */
export interface PostSnapshot {
  readonly status: PostStatus;
  /** Le texte courant contient-il [À COMPLÉTER] ou [À VÉRIFIER] ? (VAL-03) */
  readonly hasBlockingMarkers: boolean;
}

/** Ligne de `post_status_history` : toute transition est enregistrée. */
export interface StatusChange {
  readonly from: PostStatus;
  readonly to: PostStatus;
  readonly actor: Actor;
  readonly at: Date;
  readonly reason: string | null;
}

/** Décision du titulaire ou de son délégué (colonnes `decided_*` de `posts`). */
export interface Decision {
  readonly decidedBy: string;
  readonly decidedAt: Date;
  /** true si la personne a validé à la place du titulaire (ROL-01). */
  readonly asDelegate: boolean;
  readonly note: string | null;
}

export type CommandError =
  /** Le statut actuel ne permet pas cette commande. */
  | 'transition_not_allowed'
  /** La personne n'a pas l'autorité requise (ex. éditeur non délégué qui valide). */
  | 'actor_not_allowed'
  /** VAL-03 : marqueur [À COMPLÉTER] ou [À VÉRIFIER] encore présent. */
  | 'blocking_markers'
  /** VAL-02 : note obligatoire pour une demande de modification. */
  | 'note_required'
  /** VAL-02 : précision obligatoire pour le motif « autre ». */
  | 'details_required'
  /** Message d'erreur LinkedIn manquant. */
  | 'message_required';

export type CommandResult =
  | {
      readonly ok: true;
      readonly status: PostStatus;
      readonly change: StatusChange;
      readonly decision: Decision | null;
    }
  | { readonly ok: false; readonly error: CommandError };

const DECISION_COMMANDS: ReadonlySet<PostCommandType> = new Set<PostCommandType>([
  'validate',
  'requestChanges',
  'refuse',
  'overrideRequestChanges',
  'overrideRefuse',
]);

/**
 * Qui peut revenir sur une validation avant le départ : le titulaire, dont la décision l'emporte
 * sur celle d'un délégué, ou la personne qui a validé elle-même (second onglet).
 */
export function mayOverrideValidation(relation: 'holder' | 'delegate' | 'none', userId: string, decidedBy: string | null): boolean {
  if (relation === 'holder') return true;
  return relation === 'delegate' && decidedBy === userId;
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function guard(post: PostSnapshot, command: PostCommand): CommandError | null {
  switch (command.type) {
    case 'validate':
    case 'autoValidate':
    case 'retry':
    case 'autoRetry':
    case 'requeue':
      return post.hasBlockingMarkers ? 'blocking_markers' : null;
    case 'requestChanges':
    case 'overrideRequestChanges':
      return nonEmpty(command.note) ? null : 'note_required';
    case 'refuse':
    case 'overrideRefuse':
      return command.reason === 'autre' && !nonEmpty(command.details) ? 'details_required' : null;
    case 'markFailed':
      return nonEmpty(command.message) ? null : 'message_required';
    default:
      return null;
  }
}

/** VAL-11 : motif inscrit à l'historique d'un post validé sans relecture. */
export const AUTO_VALIDATION_REASON = 'Validé automatiquement : le titulaire a activé « publier sans me demander »';

function reasonOf(command: PostCommand): string | null {
  switch (command.type) {
    case 'autoValidate':
      return AUTO_VALIDATION_REASON;
    case 'autoRetry':
      return 'Nouvel essai automatique après une panne de LinkedIn';
    case 'confirmPublished':
      return 'Déclaré en ligne après vérification sur LinkedIn';
    case 'undoRefuse':
      return 'Refus annulé : le post attend de nouveau une décision';
    case 'requestChanges':
    case 'overrideRequestChanges':
      return command.note.trim();
    case 'refuse':
    case 'overrideRefuse':
      return nonEmpty(command.details) ? `${command.reason} : ${command.details.trim()}` : command.reason;
    case 'abandon':
    case 'stopRetry':
      return nonEmpty(command.details) ? `${command.reason} : ${command.details.trim()}` : command.reason;
    case 'markFailed':
      return command.message.trim();
    case 'withdraw':
    case 'requireRevalidation':
    case 'requeue':
      return nonEmpty(command.reason) ? command.reason.trim() : null;
    default:
      return null;
  }
}

/**
 * Applique une commande à un post. Fonction pure : elle ne modifie rien, elle dit
 * quel est le nouveau statut, quelle ligne d'historique écrire et, pour une décision
 * du titulaire, quoi enregistrer dans `decided_*`.
 *
 * L'ordre des contrôles est délibéré : statut, puis autorité, puis contenu. Ainsi un
 * éditeur non délégué reçoit « actor_not_allowed » plutôt qu'un message sur le texte.
 */
export function applyPostCommand(
  post: PostSnapshot,
  command: PostCommand,
  actor: Actor,
  at: Date,
): CommandResult {
  const rule = TRANSITIONS[command.type];

  if (!rule.from.includes(post.status)) return { ok: false, error: 'transition_not_allowed' };

  const authorities = authoritiesOf(actor);
  if (!rule.by.some((authority) => authorities.has(authority))) {
    return { ok: false, error: 'actor_not_allowed' };
  }

  const error = guard(post, command);
  if (error !== null) return { ok: false, error };

  const reason = reasonOf(command);
  const change: StatusChange = { from: post.status, to: rule.to, actor, at, reason };

  let decision: Decision | null = null;
  if (DECISION_COMMANDS.has(command.type) && actor.kind === 'user') {
    decision = {
      decidedBy: actor.userId,
      decidedAt: at,
      asDelegate: actor.accountRelation === 'delegate',
      note: reason,
    };
  }

  return { ok: true, status: rule.to, change, decision };
}

/** Commandes possibles pour cet acteur sur ce post (pour n'afficher que les bons boutons). */
export function availableCommands(post: PostSnapshot, actor: Actor): PostCommandType[] {
  const authorities = authoritiesOf(actor);
  return (Object.keys(TRANSITIONS) as PostCommandType[]).filter((type) => {
    const rule = TRANSITIONS[type];
    return rule.from.includes(post.status) && rule.by.some((authority) => authorities.has(authority));
  });
}

/** Statuts dans lesquels le texte peut encore être corrigé (VAL-08 : pas après le départ). */
const EDITABLE_STATUSES: ReadonlySet<PostStatus> = new Set<PostStatus>([
  'brouillon',
  'a_valider',
  'modif',
  'valide',
  'erreur',
]);

export type TextEditOutcome =
  | { readonly allowed: false }
  /** La correction est enregistrée ; le statut ne change pas. */
  | { readonly allowed: true; readonly statusChange: null }
  /** RÈG-07 : correction d'un post validé par quelqu'un qui n'est ni titulaire ni délégué. */
  | { readonly allowed: true; readonly statusChange: StatusChange };

/**
 * Correction du texte d'un post (une « révision », GEN-07).
 * RÈG-07 : un post validé puis corrigé reste validé si la correction vient du
 * titulaire ou d'un délégué ; sinon il repasse « à valider ». De même pour un post en
 * erreur : sa relance publierait un texte que le titulaire n'a pas vu.
 * RÈG-05 : un post validé dont le nouveau texte porte un marqueur ne peut pas partir : il
 * repasse « à valider » dès l'enregistrement, quel que soit l'auteur de la correction.
 *
 * Un post « à modifier » corrigé à la main repasse « à valider » : la personne a fait la
 * modification elle-même, y compris quand la reprise par l'IA a échoué.
 * Le droit de corriger (rôle éditeur, admin, titulaire) est vérifié en amont.
 *
 * `visualOutdated` : le post a un visuel tiré de l'ancien texte. La validation portait sur un
 * ensemble texte et image qui n'existe plus : le post repasse « à valider », quel que soit
 * l'auteur de la correction, et l'image est à refaire ou à garder expressément.
 */
export function onTextEdited(post: PostSnapshot, actor: Actor, at: Date, newTextHasMarkers = false, visualOutdated = false): TextEditOutcome {
  if (!EDITABLE_STATUSES.has(post.status)) return { allowed: false };

  if (post.status === 'valide' && newTextHasMarkers) {
    return {
      allowed: true,
      statusChange: {
        from: post.status,
        to: 'a_valider',
        actor,
        at,
        reason: 'Marqueur [À COMPLÉTER] ou [À VÉRIFIER] ajouté : nouvelle validation nécessaire',
      },
    };
  }
  if ((post.status === 'valide' || post.status === 'erreur') && visualOutdated) {
    return {
      allowed: true,
      statusChange: {
        from: post.status,
        to: 'a_valider',
        actor,
        at,
        reason: 'Texte corrigé : l’image reprend encore l’ancien texte, nouvelle validation nécessaire',
      },
    };
  }
  if (post.status === 'modif') {
    return { allowed: true, statusChange: { from: 'modif', to: 'a_valider', actor, at, reason: 'Texte corrigé à la main : à valider' } };
  }

  const editedByOutsider = actor.kind === 'user' && actor.accountRelation === 'none';
  if ((post.status === 'valide' || post.status === 'erreur') && editedByOutsider) {
    return {
      allowed: true,
      statusChange: {
        from: post.status,
        to: 'a_valider',
        actor,
        at,
        reason: 'Texte corrigé par une personne non déléguée : nouvelle validation nécessaire',
      },
    };
  }
  return { allowed: true, statusChange: null };
}
