/**
 * Erreurs de l'API LinkedIn, classées pour décider de la suite (PUB-03, PUB-04).
 *
 * La question décisive n'est pas « l'appel a-t-il échoué ? » mais « le post a-t-il pu
 * être créé quand même ? ». L'API Posts n'offre pas de clé d'unicité : réessayer après
 * une issue incertaine risquerait une double publication. D'où `outcome` :
 * - `not_created` : le post n'existe sûrement pas (échec pendant l'envoi des images,
 *   connexion refusée, refus explicite de LinkedIn) ; réessayer est sans danger ;
 * - `unknown` : la requête de création a pu être traitée (coupure après l'envoi,
 *   erreur 500, 502, 504) ; aucune nouvelle tentative automatique.
 */

export type LinkedInErrorKind =
  /** Jeton absent, expiré ou révoqué (401) : il faut reconnecter le compte. */
  | 'auth'
  /** Permission ou rôle insuffisant sur la page (403). */
  | 'permission'
  /** Requête refusée pour son contenu (400, 404, 422) : réessayer ne changera rien. */
  | 'invalid'
  /** Limite d'appels atteinte (429). */
  | 'rate_limit'
  /** Conflit d'écriture (409) : LinkedIn invite à réessayer. */
  | 'conflict'
  /** Erreur du côté de LinkedIn (5xx). */
  | 'server'
  /** Problème réseau (connexion, délai dépassé). */
  | 'network';

export type LinkedInPhase = 'image_upload' | 'post_create';
export type LinkedInOutcome = 'not_created' | 'unknown';

export class LinkedInError extends Error {
  override readonly name = 'LinkedInError';
  readonly kind: LinkedInErrorKind;
  readonly phase: LinkedInPhase;
  readonly outcome: LinkedInOutcome;
  readonly status: number | null;
  /** Code d'erreur LinkedIn (ex. FIELD_LENGTH_TOO_LONG), si fourni. */
  readonly code: string | null;

  constructor(init: {
    kind: LinkedInErrorKind;
    phase: LinkedInPhase;
    outcome: LinkedInOutcome;
    status?: number | null;
    code?: string | null;
    message: string;
    cause?: unknown;
  }) {
    super(init.message, { cause: init.cause });
    this.kind = init.kind;
    this.phase = init.phase;
    this.outcome = init.outcome;
    this.status = init.status ?? null;
    this.code = init.code ?? null;
  }

  /** Une nouvelle tentative automatique est-elle sans danger et utile ? */
  get retryable(): boolean {
    if (this.outcome !== 'not_created') return false;
    return this.kind === 'rate_limit' || this.kind === 'conflict' || this.kind === 'server' || this.kind === 'network';
  }
}

/** Erreur à partir d'une réponse HTTP de LinkedIn. */
export function errorFromResponse(
  phase: LinkedInPhase,
  status: number,
  body: { message?: unknown; code?: unknown; serviceErrorCode?: unknown } | null,
): LinkedInError {
  const kind: LinkedInErrorKind =
    status === 401 ? 'auth'
    : status === 403 ? 'permission'
    : status === 409 ? 'conflict'
    : status === 429 ? 'rate_limit'
    : status >= 500 ? 'server'
    : 'invalid';
  // 503 : service indisponible, la requête n'a pas été traitée. 500, 502, 504 : issue incertaine.
  const uncertain = phase === 'post_create' && (status === 500 || status === 502 || status === 504);
  const code = typeof body?.code === 'string' ? body.code : null;
  const detail = typeof body?.message === 'string' ? body.message : `HTTP ${status}`;
  return new LinkedInError({
    kind,
    phase,
    outcome: uncertain ? 'unknown' : 'not_created',
    status,
    code,
    message: detail,
  });
}

/**
 * Codes d'erreur réseau qui garantissent que la requête n'est jamais partie
 * (la connexion n'a pas pu s'établir).
 */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function networkCode(error: unknown): string | null {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' ? cause.code : null;
}

/** Erreur à partir d'une exception de fetch (aucune réponse HTTP reçue). */
export function errorFromNetwork(phase: LinkedInPhase, error: unknown): LinkedInError {
  const code = networkCode(error);
  const certainlyNotSent = code !== null && NOT_SENT_CODES.has(code);
  const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
  return new LinkedInError({
    kind: 'network',
    phase,
    outcome: phase === 'image_upload' || certainlyNotSent ? 'not_created' : 'unknown',
    code,
    message: timedOut ? 'Délai de réponse de LinkedIn dépassé' : `Erreur réseau${code ? ` (${code})` : ''}`,
    cause: error,
  });
}

/** Un fichier du post n'existe plus : un nouvel essai échouerait de la même façon. */
export const MEDIA_MISSING_CODE = 'MEDIA_NOT_FOUND';
export const MEDIA_MISSING_MESSAGE = 'Une image de ce post est introuvable : retirez-la ou remplacez-la, puis réessayez la publication.';
/** Le stockage des images ne répond pas : LinkedIn n'y est pour rien, un nouvel essai a du sens. */
export const MEDIA_UNAVAILABLE_CODE = 'MEDIA_UNAVAILABLE';
/** M10 : le post de la page à relayer n'est pas en ligne, ou le compte ne publie pas par l'API. */
export const RESHARE_PARENT_MISSING_CODE = 'RESHARE_PARENT_MISSING';
export const RESHARE_NEEDS_API_CODE = 'RESHARE_NEEDS_API';
/** M4 : vidéo ou sondage, impossibles par un scénario Make. */
export const FORMAT_NEEDS_API_CODE = 'FORMAT_NEEDS_API';
const RESHARE_MESSAGES: Record<string, string> = {
  [FORMAT_NEEDS_API_CODE]: 'Une vidéo ou un sondage ne passe pas par un scénario Make : publiez ce post depuis LinkedIn.',
  [RESHARE_PARENT_MISSING_CODE]: 'Le post de la page n’est pas en ligne sur LinkedIn : ce relais ne peut pas partir.',
  [RESHARE_NEEDS_API_CODE]: 'Un relais ne passe pas par un scénario Make : repartagez le post de la page depuis LinkedIn.',
};

/** Les quotas de LinkedIn repartent à minuit UTC : premier essai utile après une limite d'appels. */
export function afterRateLimitReset(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1, 0, 5));
}

/** Les essais rapprochés sont épuisés, mais le post repartira seul : c'est ce que dit le message. */
export function describeRecovery(error: LinkedInError): string {
  if (error.code === MEDIA_UNAVAILABLE_CODE) return 'Les images de ce post sont momentanément inaccessibles : il repartira seul dès leur retour.';
  switch (error.kind) {
    case 'rate_limit':
      return 'LinkedIn limite temporairement les publications de ce compte : le post repartira seul après la remise à zéro de la limite.';
    case 'network':
      return 'LinkedIn est injoignable : le post repartira seul dès son retour.';
    default:
      return 'LinkedIn est momentanément indisponible : le post repartira seul dès son retour.';
  }
}

/** Plus aucun essai automatique n'est prévu : le message dit ce qu'il reste à faire. */
export function describeFinalFailure(error: LinkedInError): string {
  if (error.outcome === 'unknown' || !error.retryable) return describeForUser(error);
  if (error.code === MEDIA_UNAVAILABLE_CODE) return 'Les images de ce post sont restées inaccessibles : le post n’est pas parti. Utilisez « Réessayer la publication ».';
  return error.kind === 'rate_limit'
    ? 'LinkedIn limite encore les publications de ce compte : le post n’est pas parti. Utilisez « Réessayer la publication » un peu plus tard.'
    : 'LinkedIn est resté indisponible : le post n’est pas parti. Utilisez « Réessayer la publication ».';
}

/** Message en français pour le titulaire et l'admin (PUB-04 : « message LinkedIn traduit »). */
export function describeForUser(error: LinkedInError): string {
  if (error.outcome === 'unknown') {
    return 'Publication incertaine : LinkedIn n’a pas confirmé la création du post. Vérifiez sur LinkedIn avant de réessayer, pour éviter un doublon.';
  }
  if (error.code === MEDIA_MISSING_CODE) return MEDIA_MISSING_MESSAGE;
  if (error.code !== null && error.code !== undefined && RESHARE_MESSAGES[error.code] !== undefined) return RESHARE_MESSAGES[error.code] as string;
  if (error.code === MEDIA_UNAVAILABLE_CODE) return 'Les images de ce post sont momentanément inaccessibles : nouvel essai plus tard.';
  switch (error.kind) {
    case 'auth':
      return 'La connexion LinkedIn de ce compte a expiré ou a été révoquée : reconnectez le compte.';
    case 'permission':
      return 'LinkedIn refuse la publication : la personne connectée n’a plus les droits nécessaires sur ce compte ou cette page.';
    case 'invalid':
      // La limite de 3 000 caractères peut compter l'échappement des caractères spéciaux.
      if (error.code === 'FIELD_LENGTH_TOO_LONG' || /too long|exceeds? .*length|length .*exceed/i.test(error.message)) {
        return 'Ce texte est trop long pour LinkedIn une fois mis en forme : raccourcissez-le, surtout s’il contient beaucoup de parenthèses ou de symboles.';
      }
      return `LinkedIn a refusé le contenu du post${error.code ? ` (${error.code})` : ''} : vérifiez le texte et les images.`;
    case 'rate_limit':
      return 'LinkedIn limite temporairement le nombre de publications : nouvel essai plus tard.';
    case 'conflict':
    case 'server':
      return 'LinkedIn est momentanément indisponible : nouvel essai plus tard.';
    case 'network':
      return 'LinkedIn est injoignable : nouvel essai plus tard.';
  }
}
