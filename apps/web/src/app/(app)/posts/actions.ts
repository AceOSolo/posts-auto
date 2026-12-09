'use server';

import { DEFAULT_WORKSPACE_CALENDAR, REFUSAL_REASONS, type RefusalReason, atLocal, fillMarkers, hasBlockingMarkers } from '@posts-auto/core';
import { type AssistKind, ModelError } from '@posts-auto/ai';
import {
  addPostPhotos,
  applyHook,
  assistPost,
  decidePost,
  type Decision,
  declarePublished,
  editPostText,
  escapeHtml,
  ForbiddenError,
  getPostDetail,
  movePostPhoto,
  NotFoundError,
  type PhotoMode,
  proposeHooks,
  proposePageReshare,
  proposePoll,
  setPostPoll,
  undoRefusal,
  RefusedError,
  removePostPhoto,
  reportContent,
  requestVisualRedo,
  reschedulePost,
  retryPublicationOutcome,
  makeCarousel,
  resolvePageMention,
  setFirstComment,
  setManualPostUrl,
  withdrawPost,
} from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { appUrl, database, linkedinPages, mailer, mediaStore, model, tokenCipher, usdToEur } from '../../../server/context.ts';
import { messageFor } from '../../../server/messages.ts';
import { requireUserId } from '../../../server/session.ts';
import { EMPTY_FORM_STATE, type PostFormState, type TextConflict } from './form-state.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Retour après l'action : la liste « Mes posts » ou le détail du post (jamais une adresse libre). */
function destination(postId: string, formData: FormData, message: string): string {
  const base = formData.get('retour') === 'liste' ? '/' : `/posts/${postId}`;
  // Agence : après une validation depuis la file filtrée, on reste sur le même client.
  const client = formData.get('client');
  const filter = base === '/' && typeof client === 'string' && UUID.test(client) ? `&client=${client}` : '';
  return `${base}?message=${encodeURIComponent(message)}${filter}`;
}

/**
 * Exécute l'action, puis redirige avec un code de message. Les erreurs métier deviennent
 * un message ; « introuvable » devient une page 404 (REC-01).
 */
async function run(postId: string, formData: FormData, action: (userId: string, now: Date) => Promise<string>): Promise<never> {
  if (!UUID.test(postId)) notFound();
  const userId = await requireUserId();
  let message: string;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath('/');
  redirect(destination(postId, formData, message));
}

/** Refus d'une décision sur un post qui a changé d'état entre l'affichage et le clic. */
const DECISION_TOO_LATE: ReadonlySet<string> = new Set(['deja_valide', 'envoi_en_cours', 'publication_a_verifier', 'transition_not_allowed']);

/**
 * Comme `run`, pour un formulaire où la personne a saisi quelque chose : un refus ne la fait pas
 * changer de page, le motif s'affiche et sa saisie reste en place.
 */
async function runKeepingInput(
  postId: string,
  formData: FormData,
  action: (userId: string, now: Date) => Promise<string>,
  onChanged?: (userId: string) => Promise<PostFormState>,
): Promise<PostFormState> {
  if (!UUID.test(postId)) notFound();
  const userId = await requireUserId();
  let message: string;
  try {
    message = await action(userId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) return { ...EMPTY_FORM_STATE, message: messageFor('interdit')?.text ?? error.message };
    if (!(error instanceof RefusedError)) throw error;
    // Le post a changé d'état : ce formulaire ne sera plus affiché. Le message passe par la page,
    // pour que la personne voie toujours ce qui s'est passé.
    if (DECISION_TOO_LATE.has(error.code)) {
      revalidatePath('/');
      redirect(destination(postId, formData, error.code));
    }
    // La page se remet à jour derrière le message : la personne voit la version actuelle.
    revalidatePath(`/posts/${postId}`);
    if (error.code === 'contenu_change' && onChanged !== undefined) return onChanged(userId);
    return { ...EMPTY_FORM_STATE, message: messageFor(error.code)?.text ?? error.message };
  }
  revalidatePath('/');
  redirect(destination(postId, formData, message));
}

/** L'empreinte de ce qui était affiché ; un formulaire sans empreinte est refusé. */
function shownStamp(formData: FormData): string {
  const shown = formData.get('contenu');
  if (typeof shown !== 'string' || shown === '') throw new RefusedError('contenu_change', 'Rechargez le post avant de continuer.');
  return shown;
}

/** Ce qu'il faut montrer quand un texte en cours de correction a été changé entre-temps. */
async function textConflict(userId: string, postId: string, field: 'texte' | 'commentaire', typed: string, shownRevision: FormDataEntryValue | null): Promise<PostFormState> {
  const post = await getPostDetail(database(), userId, postId, new Date());
  const latest = post.versions[0];
  const current = field === 'texte' ? post.body : (post.firstComment ?? '');
  const sameText = field === 'texte' ? String(latest?.revision ?? '') === shownRevision : current === typed.trim();
  const changedBy = field === 'texte' && !sameText && latest !== undefined ? (latest.authorKind === 'ai' ? 'l’IA' : (latest.authorName ?? null)) : null;
  const conflict: TextConflict = { stamp: post.contentStamp, current, sameText, changedBy };
  return { message: null, conflict, value: typed };
}

export async function validateAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    // On ne valide que la version affichée : un formulaire sans empreinte est refusé.
    // « Garder cette image et valider » : la personne a vu que l'image est à revoir.
    const keepVisual = formData.get('garder-visuel') === 'oui';
    const outcome = await decidePost(database(), userId, postId, { type: 'validate', contentStamp: shownStamp(formData), ...(keepVisual && { keepVisual }) }, now);
    return outcome.departsNow ? 'valide-maintenant' : 'valide';
  });
}

/** Un refus fait par erreur, annulé tant que la reprise n'a pas commencé. */
export async function undoRefusalAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await undoRefusal(database(), userId, postId, now);
    return 'refus-annule';
  });
}

export async function requestChangesAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  const note = String(formData.get('note') ?? '');
  return runKeepingInput(postId, formData, async (userId, now) => {
    const outcome = await decidePost(database(), userId, postId, { type: 'requestChanges', note, contentStamp: shownStamp(formData) }, now);
    return outcome.overrodeValidation ? 'modif-apres-validation' : 'modif';
  });
}

export async function refuseAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  const reason = String(formData.get('motif') ?? '');
  const details = String(formData.get('precision') ?? '').trim();
  return runKeepingInput(postId, formData, async (userId, now) => {
    if (!(reason in REFUSAL_REASONS)) throw new RefusedError('details_required', 'Motif inconnu');
    const decision: Decision = {
      type: 'refuse',
      reason: reason as RefusalReason,
      contentStamp: shownStamp(formData),
      ...(details === '' ? {} : { details }),
    };
    const outcome = await decidePost(database(), userId, postId, decision, now);
    // M10 : un relais refusé n'est pas remplacé par un autre sujet.
    if (formData.get('relais') === '1') return 'refuse-relais';
    return outcome.overrodeValidation ? 'refuse-apres-validation' : 'refuse';
  });
}

export async function editTextAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  // Les navigateurs envoient des fins de ligne CRLF : on les normalise.
  const body = String(formData.get('texte') ?? '').replace(/\r\n/g, '\n');
  const state = await runKeepingInput(
    postId,
    formData,
    async (userId, now) => {
      const outcome = await editPostText(database(), userId, postId, body, now, { contentStamp: shownStamp(formData) });
      if (outcome.hasBlockingMarkers && outcome.status === 'a_valider' && formData.get('statut') === 'valide') return 'corrige-marqueur';
      if (outcome.visualNeedsReview) return 'corrige-visuel';
      return outcome.status === 'a_valider' && formData.get('statut') === 'valide' ? 'corrige-a-valider' : 'corrige';
    },
    (userId) => textConflict(userId, postId, 'texte', body, formData.get('revision')),
  );
  return { ...state, value: body };
}

/** VAL-03 : compléter les passages demandés sans ouvrir tout le texte. */
export async function completeMarkersAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  const shown = String(formData.get('texte') ?? '').replace(/\r\n/g, '\n');
  const answers = formData.getAll('complement').map(String);
  return runKeepingInput(postId, formData, async (userId, now) => {
    const { body } = await getPostDetail(database(), userId, postId, now);
    // Le texte a pu changer depuis l'affichage : les réponses ne correspondraient plus aux passages.
    if (body !== shown) throw new RefusedError('texte_change', 'Le texte a changé entre-temps.');
    const filled = fillMarkers(body, answers);
    const outcome = await editPostText(database(), userId, postId, filled, now, { contentStamp: shownStamp(formData) });
    if (hasBlockingMarkers(filled)) return 'corrige';
    return outcome.visualNeedsReview ? 'corrige-visuel' : 'passage-complete';
  });
}

export async function rescheduleAction(postId: string, formData: FormData): Promise<void> {
  const value = String(formData.get('creneau') ?? '');
  await run(postId, formData, async (userId, now) => {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(value);
    if (match === null) return 'date_invalide';
    // L'heure saisie est l'heure locale de l'espace du post.
    const { timeZone } = await getPostDetail(database(), userId, postId, now);
    let at: Date | null;
    try {
      at = atLocal(match[1] as string, match[2] as string, { ...DEFAULT_WORKSPACE_CALENDAR, timeZone });
    } catch {
      return 'date_invalide'; // ex. 30 février
    }
    if (at === null) return 'date_invalide'; // heure inexistante (passage à l'heure d'été)
    const outcome = await reschedulePost(database(), userId, postId, at, now);
    return outcome.outsideAllowedHours ? 'replanifie-hors-plage' : 'replanifie';
  });
}

/** VIS-13, REC-11 : ajout de photos depuis le téléphone ou l'ordinateur. */
export async function addPhotosAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  const files = formData.getAll('photos').filter((value): value is File => value instanceof File && value.size > 0);
  return runKeepingInput(postId, formData, async (userId, now) => {
    const photos = await Promise.all(files.map(async (file) => ({ bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type })));
    await addPostPhotos(database(), mediaStore(), userId, postId, photos, now, { contentStamp: shownStamp(formData) });
    return 'photos-ajoutees';
  });
}

export async function removePhotoAction(postId: string, assetId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    if (!UUID.test(assetId)) throw new NotFoundError('Photo');
    await removePostPhoto(database(), userId, postId, assetId, now, { contentStamp: shownStamp(formData) });
    return 'photo-retiree';
  });
}

/** M4 : la vidéo est retirée ; le post repart en texte seul. */
export async function removeVideoAction(postId: string, assetId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    if (!UUID.test(assetId)) throw new NotFoundError('Vidéo');
    await removePostPhoto(database(), userId, postId, assetId, now, { contentStamp: shownStamp(formData) });
    return 'video-retiree';
  });
}

export async function movePhotoAction(postId: string, assetId: string, direction: 'up' | 'down', formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    if (!UUID.test(assetId)) throw new NotFoundError('Photo');
    await movePostPhoto(database(), userId, postId, assetId, direction, now, { contentStamp: shownStamp(formData) });
    return 'photos-reordonnees';
  });
}

/** M4 : le post devient un sondage (il remplace les images), ou le sondage est modifié. */
export async function setPollAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    const options = [1, 2, 3, 4].map((n) => String(formData.get(`reponse${n}`) ?? ''));
    await setPostPoll(database(), userId, postId, { question: String(formData.get('question') ?? ''), options, duration: String(formData.get('duree') ?? '') }, now, { contentStamp: shownStamp(formData) });
    return 'sondage-enregistre';
  });
}

export async function clearPollAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await setPostPoll(database(), userId, postId, null, now, { contentStamp: shownStamp(formData) });
    return 'sondage-retire';
  });
}

/** M4 : l'IA tire un sondage du texte du post. */
export async function proposePollAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await proposePoll(database(), model(), userId, postId, now, usdToEur(), { contentStamp: shownStamp(formData) });
    return 'sondage-propose';
  });
}

/** VIS-13 : refaire le visuel avec une consigne (ou en ajouter un) ; préparé par le worker. */
export async function redoVisualAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  const instruction = String(formData.get('consigne') ?? '');
  const photoMode = String(formData.get('photo') ?? '') as PhotoMode;
  const confirmRevalidation = formData.get('revalider') === 'oui';
  return runKeepingInput(postId, formData, async (userId, now) => {
    await requestVisualRedo(database(), userId, postId, { instruction, photoMode, contentStamp: shownStamp(formData), confirmRevalidation }, now);
    return confirmRevalidation ? 'visuel-demande-revalidation' : 'visuel-demande';
  });
}

export async function withdrawAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await withdrawPost(database(), userId, postId, now);
    return 'retire';
  });
}

export async function retryAction(postId: string, formData: FormData): Promise<void> {
  const confirmedAbsent = formData.get('absent') === 'oui';
  await run(postId, formData, async (userId, now) => {
    const { status, postponedTo, cause, outdatedVisual } = await retryPublicationOutcome(database(), userId, postId, now, { confirmedAbsent, contentStamp: shownStamp(formData) });
    if (outdatedVisual === true && status === 'a_valider') return 'visuel_a_revoir';
    if (status === 'a_valider') return 'reessai-a-revalider';
    if (status === 'abandonne') return 'reessai-sans-creneau';
    if (postponedTo === null) return 'reessai';
    return cause === 'hors_plage' ? 'reessai-hors-plage' : cause === 'creneau_a_venir' ? 'reessai-a-son-creneau' : 'reessai-reporte';
  });
}

/** M10 : le post publié par la page est proposé en relais aux profils de l'espace. */
export async function proposeReshareAction(postId: string, workspaceId: string, formData: FormData): Promise<void> {
  if (!UUID.test(workspaceId)) notFound();
  await run(postId, formData, async (userId, now) => {
    await proposePageReshare(database(), userId, workspaceId, postId, now);
    return 'relais-propose';
  });
}

/** PUB-03 : issue incertaine, la personne a vu le post sur LinkedIn : rien n'est renvoyé. */
export async function declarePublishedAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await declarePublished(database(), userId, postId, String(formData.get('lien') ?? ''), now);
    return 'declare-en-ligne';
  });
}

/**
 * GEN-12 : « Signaler un contenu ». Le signalement est enregistré, et l'éditeur du produit
 * est prévenu à l'adresse SUPPORT_EMAIL (sans elle, l'e-mail s'affiche dans la console).
 */
export async function reportContentAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    const reason = String(formData.get('motif') ?? '');
    const receipt = await reportContent(database(), userId, postId, reason, now);
    const support = process.env['SUPPORT_EMAIL'] ?? 'support@exemple.invalid';
    const text = [
      `Signalement n° ${receipt.reportId}`,
      `Espace : ${receipt.workspaceName} — compte : ${receipt.accountName}`,
      `Signalé par : ${receipt.reporterEmail}`,
      `Motif : ${reason.trim()}`,
      `Post : ${appUrl()}/posts/${postId}`,
    ].join('\n');
    await mailer().send({ to: { email: support }, subject: `Signalement d’un contenu (${receipt.workspaceName})`, text, html: `<pre>${escapeHtml(text)}</pre>`, tag: 'signalement' });
    return 'contenu-signale';
  });
}

/** GEN-08 : retouche du texte par l'IA (raccourcir, changer de ton, régénérer). */
export async function assistAction(postId: string, kind: AssistKind, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    try {
      const result = await assistPost(database(), model(), userId, postId, kind, now, usdToEur(), { contentStamp: shownStamp(formData) });
      return result.remaining.length > 0 ? 'retouche-a-verifier' : 'retouche-faite';
    } catch (error) {
      if (error instanceof ModelError) return 'ia-indisponible';
      throw error;
    }
  });
}

/** GEN-08 : trois accroches proposées, affichées sur la page du post. */
export async function hooksAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    try {
      await proposeHooks(database(), model(), userId, postId, now, usdToEur(), { contentStamp: shownStamp(formData) });
      return 'accroches-proposees';
    } catch (error) {
      if (error instanceof ModelError) return 'ia-indisponible';
      throw error;
    }
  });
}

export async function applyHookAction(postId: string, index: number, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await applyHook(database(), userId, postId, index, now, { contentStamp: shownStamp(formData) });
    return 'accroche-utilisee';
  });
}

/** PUB-09 : lien du post publié à la main. */
export async function setManualUrlAction(postId: string, formData: FormData): Promise<void> {
  await run(postId, formData, async (userId, now) => {
    await setManualPostUrl(database(), userId, postId, String(formData.get('lien') ?? ''), now);
    return 'lien-enregistre';
  });
}

/** PUB-07 : premier commentaire du post. */
export async function setFirstCommentAction(postId: string, _state: PostFormState, formData: FormData): Promise<PostFormState> {
  const text = String(formData.get('commentaire') ?? '').replace(/\r\n/g, '\n');
  const state = await runKeepingInput(
    postId,
    formData,
    async (userId, now) => {
      await setFirstComment(database(), userId, postId, text, now, { contentStamp: shownStamp(formData) });
      return 'commentaire-enregistre';
    },
    (userId) => textConflict(userId, postId, 'commentaire', text, formData.get('revision')),
  );
  return { ...state, value: text };
}

/** PUB-08 : mention d'une page d'entreprise, à placer dans le texte. */
export async function mentionAction(postId: string, formData: FormData): Promise<void> {
  if (!UUID.test(postId)) notFound();
  const userId = await requireUserId();
  const cipher = tokenCipher();
  let target: string;
  try {
    if (cipher === null) throw new RefusedError('mention_indisponible', 'Chiffrement non configuré.');
    const found = await resolvePageMention(database(), { pages: linkedinPages(), cipher }, userId, postId, String(formData.get('page') ?? ''));
    target = `/posts/${postId}?message=mention-prete&mention=${encodeURIComponent(found.mention)}#mention`;
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) target = `/posts/${postId}?message=interdit`;
    else if (error instanceof RefusedError) target = `/posts/${postId}?message=${encodeURIComponent(error.code)}#mention`;
    else throw error;
  }
  redirect(target);
}

/** VIS-10 : carrousel PDF à partir des points clés du visuel. */
export async function carouselAction(postId: string, formData: FormData): Promise<void> {
  const confirmRevalidation = formData.get('revalider') === 'oui';
  await run(postId, formData, async (userId, now) => {
    await makeCarousel(database(), mediaStore(), userId, postId, now, { contentStamp: shownStamp(formData), confirmRevalidation });
    return confirmRevalidation ? 'carrousel-pret-revalidation' : 'carrousel-pret';
  });
}
