/**
 * Publication d'un post sur LinkedIn (API Posts et API Images, versionnées).
 * Sources :
 * - https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
 * - https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api
 * - https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/multiimage-post-api
 * - https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api
 * - https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/poll-post-api
 */
import { LinkedInError, type LinkedInPhase, errorFromNetwork, errorFromResponse } from './errors.ts';
import { type LittleTextOptions, toLittleText } from './little-text.ts';

/** Formats acceptés par l'API Images. */
export type LinkedInImageMime = 'image/png' | 'image/jpeg' | 'image/gif';

export interface PublishImage {
  readonly bytes: Uint8Array;
  readonly mime: LinkedInImageMime;
  readonly altText?: string;
}

export interface PublishRequest {
  /** urn:li:person:… (profil) ou urn:li:organization:… (page). */
  readonly authorUrn: string;
  /** Texte brut du post ; l'échappement au format little est fait ici. */
  readonly text: string;
  /** Dans l'ordre d'affichage ; la première est la couverture. */
  readonly images: readonly PublishImage[];
  readonly textOptions?: LittleTextOptions;
  /** VIS-10 : carrousel (document PDF) ; remplace les images. */
  readonly document?: { readonly bytes: Uint8Array; readonly title: string };
  /**
   * M4 : vidéo MP4 fournie par le client ; remplace images et document. `uploaded` : la même
   * vidéo déjà envoyée par un essai précédent (identifiant LinkedIn et heure d'envoi), qui
   * n'est pas renvoyée ; `onUploaded` garde l'identifiant d'un nouvel envoi pour les essais suivants.
   */
  readonly video?: {
    readonly bytes: Uint8Array;
    readonly title?: string;
    readonly uploaded?: { readonly urn: string; readonly at: Date };
    readonly onUploaded?: (urn: string) => Promise<void>;
  };
  /** M4 : sondage ; un post-sondage ne porte aucun média. */
  readonly poll?: PublishPoll;
  /** M10 : relais d'un post existant (urn:li:share:… ou urn:li:ugcPost:…), avec un commentaire ; sans média. */
  readonly reshareOf?: string;
}

export type PollDuration = 'ONE_DAY' | 'THREE_DAYS' | 'SEVEN_DAYS' | 'FOURTEEN_DAYS';

export interface PublishPoll {
  /** 140 caractères au plus. */
  readonly question: string;
  /** 2 à 4 réponses de 30 caractères au plus. */
  readonly options: readonly string[];
  readonly duration: PollDuration;
}

export const POLL_LIMITS = { question: 140, option: 30, minOptions: 2, maxOptions: 4 } as const;
/** Limites de l'API Videos. */
export const VIDEO_LIMITS = { minBytes: 75 * 1024, maxBytes: 500 * 1024 * 1024, minSeconds: 3, maxSeconds: 30 * 60 } as const;

export interface PublishedPost {
  readonly postUrn: string;
  readonly url: string;
}

/** Ce dont la file de publication a besoin. Lève une LinkedInError en cas d'échec. */
export interface LinkedInPublisher {
  publish(accessToken: string, request: PublishRequest): Promise<PublishedPost>;
  /** PUB-07 : premier commentaire sous le post, au nom de son auteur (profil ou page). */
  comment?(accessToken: string, request: { readonly postUrn: string; readonly actorUrn: string; readonly text: string }): Promise<void>;
}

export const LINKEDIN_API_BASE = 'https://api.linkedin.com/rest';
/** Limites de l'API : au moins 2 images pour un post multi-images, au plus 20. */
export const MAX_IMAGES_PER_POST = 20;
export const MAX_COMMENTARY_LENGTH = 3000;

export function postUrl(postUrn: string): string {
  return `https://www.linkedin.com/feed/update/${postUrn}/`;
}

export interface LinkedInHttpClientOptions {
  /** Version de l'API au format AAAAMM (en-tête LinkedIn-Version), à monter avant chaque retrait. */
  readonly apiVersion: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  readonly baseUrl?: string;
  /** Attente maximale du traitement d'un média par LinkedIn. */
  readonly mediaWaitMs?: number;
  /** Attente maximale du traitement d'une vidéo pendant un essai. */
  readonly videoWaitMs?: number;
  /** Pour les tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Pour les tests : l'heure, en millisecondes. */
  readonly now?: () => number;
}

/** Intervalle entre deux lectures de l'état d'un média. */
const MEDIA_POLL_MS = 1_500;
const MEDIA_WAIT_MS = 45_000;
/**
 * Une vidéo se traite en minutes : un essai attend au plus 90 s, puis rend la main (MEDIA_PROCESSING)
 * pour ne pas bloquer les autres publications ; l'essai suivant reprend la vidéo déjà envoyée.
 */
const VIDEO_WAIT_MS = 90_000;
/** Vidéo déjà envoyée réutilisée par les essais suivants pendant ce délai. */
export const VIDEO_REUSE_MS = 12 * 60 * 60_000;
/** Jeton de profil : l'état de la vidéo est illisible, on laisse ce délai de traitement avant de créer le post. */
export const VIDEO_BLIND_WAIT_MS = 3 * 60_000;
/** Code de l'erreur « média encore en traitement » : le post n'est pas créé, un essai suivant suffit. */
export const MEDIA_PROCESSING_CODE = 'MEDIA_PROCESSING';
const MEDIA_STATUS_TIMEOUT_MS = 5_000;
/** État illisible (un jeton de profil ne peut pas relire ses images) : court délai de traitement. */
const UNVERIFIABLE_MEDIA_PAUSE_MS = 3_000;

/**
 * Un post créé alors que son média est encore en traitement peut être refusé en 4xx : ce refus
 * n'est pas définitif, le post n'existe pas et un nouvel essai réussira.
 */
function retryIfMediaNotReady(error: unknown): unknown {
  if (!(error instanceof LinkedInError) || error.kind !== 'invalid') return error;
  const detail = `${error.code ?? ''} ${error.message}`;
  if (!/media|image|document|asset/i.test(detail) || !/process|not.?ready|not.?available|unavailable|waiting|pending/i.test(detail)) return error;
  return new LinkedInError({ kind: 'conflict', phase: 'post_create', outcome: 'not_created', status: error.status, code: error.code, message: 'Média encore en cours de traitement chez LinkedIn', cause: error });
}

export class LinkedInHttpClient implements LinkedInPublisher {
  readonly #apiVersion: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #baseUrl: string;
  readonly #mediaWaitMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #videoWaitMs: number;
  readonly #now: () => number;

  constructor(options: LinkedInHttpClientOptions) {
    if (!/^\d{6}$/.test(options.apiVersion)) throw new Error('apiVersion doit être au format AAAAMM');
    this.#apiVersion = options.apiVersion;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#baseUrl = options.baseUrl ?? LINKEDIN_API_BASE;
    this.#mediaWaitMs = options.mediaWaitMs ?? MEDIA_WAIT_MS;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#videoWaitMs = options.videoWaitMs ?? VIDEO_WAIT_MS;
    this.#now = options.now ?? Date.now;
  }

  async publish(accessToken: string, request: PublishRequest): Promise<PublishedPost> {
    validate(request);
    const imageIds: { id: string; altText?: string }[] = [];
    for (const image of request.images) {
      const id = await this.#uploadImage(accessToken, request.authorUrn, image);
      imageIds.push(image.altText === undefined ? { id } : { id, altText: image.altText });
    }
    // L'API Images ne laisse pas un jeton de profil (w_member_social) relire son image.
    if (imageIds.length > 0 && request.authorUrn.startsWith('urn:li:person:')) await this.#sleep(UNVERIFIABLE_MEDIA_PAUSE_MS);
    else await this.#awaitMedia(accessToken, 'images', imageIds.map((image) => image.id));
    const documentId = request.document === undefined ? null : await this.#uploadDocument(accessToken, request.authorUrn, request.document.bytes);
    if (documentId !== null) await this.#awaitMedia(accessToken, 'documents', [documentId]);
    const videoId = request.video === undefined ? null : await this.#videoOf(accessToken, request.authorUrn, request.video);

    const body: Record<string, unknown> = {
      author: request.authorUrn,
      commentary: toLittleText(request.text, request.textOptions),
      visibility: 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
    if (imageIds.length === 1) body['content'] = { media: imageIds[0] };
    if (imageIds.length > 1) body['content'] = { multiImage: { images: imageIds } };
    if (request.document !== undefined && documentId !== null) body['content'] = { media: { id: documentId, title: request.document.title.slice(0, 200) } };
    if (videoId !== null) body['content'] = { media: { id: videoId, ...(request.video?.title && { title: request.video.title.slice(0, 200) }) } };
    if (request.poll !== undefined) {
      body['content'] = { poll: { question: request.poll.question, options: request.poll.options.map((text) => ({ text })), settings: { duration: request.poll.duration } } };
    }
    if (request.reshareOf !== undefined) body['reshareContext'] = { parent: request.reshareOf };

    const hasMedia = imageIds.length > 0 || documentId !== null || videoId !== null;
    const response = await this.#call('post_create', `${this.#baseUrl}/posts`, {
      method: 'POST',
      headers: this.#headers(accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    }).catch((error: unknown) => {
      throw hasMedia ? retryIfMediaNotReady(error) : error;
    });
    const postUrn = response.headers.get('x-restli-id');
    if (postUrn === null || !postUrn.startsWith('urn:li:')) {
      // Réponse 2xx sans identifiant : le post existe probablement, mais on ne sait pas lequel.
      throw new LinkedInError({
        kind: 'server',
        phase: 'post_create',
        outcome: 'unknown',
        status: response.status,
        message: 'LinkedIn a répondu sans identifiant de post',
      });
    }
    return { postUrn, url: postUrl(postUrn) };
  }

  /** PUB-07 : POST /rest/socialActions/{post}/comments (w_member_social ou w_organization_social). */
  async comment(accessToken: string, request: { postUrn: string; actorUrn: string; text: string }): Promise<void> {
    await this.#call('post_create', `${this.#baseUrl}/socialActions/${encodeURIComponent(request.postUrn)}/comments`, {
      method: 'POST',
      headers: this.#headers(accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ actor: request.actorUrn, object: request.postUrn, message: { text: request.text } }),
    });
  }

  /**
   * M4 : identifiant de la vidéo, prête chez LinkedIn. Une vidéo déjà envoyée par un essai
   * précédent n'est pas renvoyée. Encore en traitement après l'attente, ou état illisible (jeton
   * de profil) trop tôt après l'envoi : MEDIA_PROCESSING, le post n'est pas créé.
   */
  async #videoOf(accessToken: string, authorUrn: string, video: NonNullable<PublishRequest['video']>): Promise<string> {
    const reusable = video.uploaded !== undefined && this.#now() - video.uploaded.at.getTime() < VIDEO_REUSE_MS;
    const urn = reusable ? (video.uploaded as { urn: string }).urn : await this.#uploadVideo(accessToken, authorUrn, video.bytes);
    const uploadedAt = reusable ? (video.uploaded as { at: Date }).at.getTime() : this.#now();
    if (!reusable) await video.onUploaded?.(urn);
    const deadline = this.#now() + this.#videoWaitMs;
    for (;;) {
      let status: unknown;
      try {
        const response = await this.#call('image_upload', `${this.#baseUrl}/videos/${encodeURIComponent(urn)}`, { headers: this.#headers(accessToken, {}) }, MEDIA_STATUS_TIMEOUT_MS);
        status = ((await response.json()) as { status?: unknown }).status;
      } catch {
        status = undefined;
      }
      if (status === 'AVAILABLE') return urn;
      if (status === 'PROCESSING_FAILED') {
        throw new LinkedInError({ kind: 'invalid', phase: 'image_upload', outcome: 'not_created', code: 'PROCESSING_FAILED', message: 'LinkedIn n’a pas pu traiter cette vidéo' });
      }
      const unreadable = status !== 'PROCESSING' && status !== 'WAITING_UPLOAD';
      // État illisible : seul le temps écoulé depuis l'envoi dit si la vidéo a pu être traitée.
      if (unreadable && this.#now() - uploadedAt >= VIDEO_BLIND_WAIT_MS) return urn;
      if (unreadable || this.#now() >= deadline) {
        throw new LinkedInError({ kind: 'server', phase: 'image_upload', outcome: 'not_created', code: MEDIA_PROCESSING_CODE, message: 'Vidéo encore en cours de traitement chez LinkedIn' });
      }
      await this.#sleep(MEDIA_POLL_MS);
    }
  }

  /**
   * Attend que LinkedIn ait fini de traiter les médias (AVAILABLE). Si un état est illisible,
   * on laisse un court délai et la création du post tranche : cette lecture ne bloque jamais.
   * L'attente est bornée pour tout le post, afin de rester sous le verrou d'envoi (15 min).
   */
  async #awaitMedia(accessToken: string, resource: 'images' | 'documents' | 'videos', urns: readonly string[], waitMs: number = this.#mediaWaitMs): Promise<void> {
    const deadline = Date.now() + waitMs;
    let paused = false;
    for (const urn of urns) {
      for (;;) {
        let status: unknown;
        try {
          const response = await this.#call('image_upload', `${this.#baseUrl}/${resource}/${encodeURIComponent(urn)}`, { headers: this.#headers(accessToken, {}) }, MEDIA_STATUS_TIMEOUT_MS);
          status = ((await response.json()) as { status?: unknown }).status;
        } catch {
          status = undefined;
        }
        if (status === 'AVAILABLE') break;
        if (status === 'PROCESSING_FAILED') {
          throw new LinkedInError({ kind: 'invalid', phase: 'image_upload', outcome: 'not_created', code: 'PROCESSING_FAILED', message: 'LinkedIn n’a pas pu traiter ce média' });
        }
        if (status !== 'PROCESSING' && status !== 'WAITING_UPLOAD') {
          if (!paused) await this.#sleep(UNVERIFIABLE_MEDIA_PAUSE_MS);
          paused = true;
          break;
        }
        if (Date.now() >= deadline) {
          throw new LinkedInError({ kind: 'server', phase: 'image_upload', outcome: 'not_created', code: 'MEDIA_PROCESSING', message: 'Média encore en cours de traitement chez LinkedIn' });
        }
        await this.#sleep(MEDIA_POLL_MS);
      }
    }
  }

  /** VIS-10 : POST /rest/documents?action=initializeUpload, puis envoi du PDF. */
  async #uploadDocument(accessToken: string, ownerUrn: string, bytes: Uint8Array): Promise<string> {
    const init = await this.#call('image_upload', `${this.#baseUrl}/documents?action=initializeUpload`, {
      method: 'POST',
      headers: this.#headers(accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ initializeUploadRequest: { owner: ownerUrn } }),
    });
    const value = ((await init.json()) as { value?: { uploadUrl?: unknown; document?: unknown } }).value;
    if (typeof value?.uploadUrl !== 'string' || typeof value.document !== 'string') {
      throw new LinkedInError({ kind: 'server', phase: 'image_upload', outcome: 'not_created', status: init.status, message: 'Réponse inattendue de LinkedIn à la préparation de l’envoi du document' });
    }
    await this.#call('image_upload', value.uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/pdf' }, body: new Uint8Array(bytes) });
    return value.document;
  }

  /**
   * M4 : POST /rest/videos?action=initializeUpload, envoi des parties indiquées par LinkedIn
   * (chacune rend un ETag), puis finalizeUpload avec ces ETag dans l'ordre.
   */
  async #uploadVideo(accessToken: string, ownerUrn: string, bytes: Uint8Array): Promise<string> {
    const unexpected = (status: number) =>
      new LinkedInError({ kind: 'server', phase: 'image_upload', outcome: 'not_created', status, message: 'Réponse inattendue de LinkedIn à l’envoi de la vidéo' });
    const init = await this.#call('image_upload', `${this.#baseUrl}/videos?action=initializeUpload`, {
      method: 'POST',
      headers: this.#headers(accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ initializeUploadRequest: { owner: ownerUrn, fileSizeBytes: bytes.length, uploadCaptions: false, uploadThumbnail: false } }),
    });
    const value = ((await init.json()) as { value?: { video?: unknown; uploadToken?: unknown; uploadInstructions?: unknown } }).value;
    const instructions = Array.isArray(value?.uploadInstructions) ? (value.uploadInstructions as { uploadUrl?: unknown; firstByte?: unknown; lastByte?: unknown }[]) : [];
    if (typeof value?.video !== 'string' || instructions.length === 0) throw unexpected(init.status);
    const etags: string[] = [];
    for (const part of instructions) {
      if (typeof part.uploadUrl !== 'string' || typeof part.firstByte !== 'number' || typeof part.lastByte !== 'number') throw unexpected(init.status);
      const response = await this.#call('image_upload', part.uploadUrl, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/octet-stream' },
        body: bytes.slice(part.firstByte, part.lastByte + 1),
      });
      const etag = response.headers.get('etag');
      if (etag === null) throw unexpected(response.status);
      etags.push(etag);
    }
    await this.#call('image_upload', `${this.#baseUrl}/videos?action=finalizeUpload`, {
      method: 'POST',
      headers: this.#headers(accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ finalizeUploadRequest: { video: value.video, uploadToken: typeof value.uploadToken === 'string' ? value.uploadToken : '', uploadedPartIds: etags } }),
    });
    return value.video;
  }

  async #uploadImage(accessToken: string, ownerUrn: string, image: PublishImage): Promise<string> {
    const init = await this.#call('image_upload', `${this.#baseUrl}/images?action=initializeUpload`, {
      method: 'POST',
      headers: this.#headers(accessToken, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ initializeUploadRequest: { owner: ownerUrn } }),
    });
    const value = ((await init.json()) as { value?: { uploadUrl?: unknown; image?: unknown } }).value;
    if (typeof value?.uploadUrl !== 'string' || typeof value.image !== 'string') {
      throw new LinkedInError({
        kind: 'server',
        phase: 'image_upload',
        outcome: 'not_created',
        status: init.status,
        message: 'Réponse inattendue de LinkedIn à la préparation de l’envoi d’image',
      });
    }
    await this.#call('image_upload', value.uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': image.mime },
      // Copie dans un ArrayBuffer simple : fetch n'accepte pas un tampon partagé de Node.
      body: new Uint8Array(image.bytes),
    });
    return value.image;
  }

  #headers(accessToken: string, extra: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      'LinkedIn-Version': this.#apiVersion,
      'X-Restli-Protocol-Version': '2.0.0',
      ...extra,
    };
  }

  async #call(phase: LinkedInPhase, url: string, init: RequestInit, timeoutMs: number = this.#timeoutMs): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw errorFromNetwork(phase, error);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      throw errorFromResponse(phase, response.status, body);
    }
    return response;
  }
}

function validate(request: PublishRequest): void {
  const reject = (message: string) =>
    new LinkedInError({ kind: 'invalid', phase: 'image_upload', outcome: 'not_created', message });
  if (!/^urn:li:(person|organization):[\w-]+$/.test(request.authorUrn)) throw reject('Auteur LinkedIn invalide');
  if (request.text.trim().length === 0) throw reject('Le texte du post est vide');
  if (request.text.length > MAX_COMMENTARY_LENGTH) throw reject(`Le texte dépasse ${MAX_COMMENTARY_LENGTH} caractères`);
  if (request.images.length > MAX_IMAGES_PER_POST) throw reject(`Au plus ${MAX_IMAGES_PER_POST} images par post`);
  if (request.document !== undefined && request.images.length > 0) throw reject('Un carrousel PDF ne s’accompagne pas d’images');
  if (request.document !== undefined && request.document.bytes.length > 100 * 1024 * 1024) throw reject('Document de plus de 100 Mo');
  const formats = [request.images.length > 0, request.document !== undefined, request.video !== undefined, request.poll !== undefined].filter(Boolean).length;
  if (formats > 1) throw reject('Un post porte un seul format : images, document, vidéo ou sondage');
  if (request.video !== undefined && (request.video.bytes.length < VIDEO_LIMITS.minBytes || request.video.bytes.length > VIDEO_LIMITS.maxBytes)) {
    throw reject('Vidéo hors des limites de LinkedIn (75 Ko à 500 Mo)');
  }
  if (request.poll !== undefined) {
    const { question, options } = request.poll;
    if (question.trim() === '' || question.length > POLL_LIMITS.question) throw reject(`Question du sondage vide ou de plus de ${POLL_LIMITS.question} caractères`);
    if (options.length < POLL_LIMITS.minOptions || options.length > POLL_LIMITS.maxOptions) throw reject('Un sondage a de 2 à 4 réponses');
    if (options.some((o) => o.trim() === '' || o.length > POLL_LIMITS.option)) throw reject(`Réponse du sondage vide ou de plus de ${POLL_LIMITS.option} caractères`);
  }
  if (request.reshareOf !== undefined) {
    if (!/^urn:li:(share|ugcPost):[\w-]+$/.test(request.reshareOf)) throw reject('Post relayé invalide');
    if (formats > 0) throw reject('Un relais ne s’accompagne pas de média');
  }
}
