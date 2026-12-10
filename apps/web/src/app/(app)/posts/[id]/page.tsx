import { REFUSAL_REASONS, frenchDateTime, markerQuestions } from '@posts-auto/core';
import { CONTENT_REPORT_DELAY, NotFoundError, aiPauseFor, getPostDetail, listMyPosts, pendingHooks, reshareOptions } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AiPaused } from '../../../../components/ai-paused.tsx';
import { Flash } from '../../../../components/flash.tsx';
import { GuardedForm } from '../../../../components/guarded-form.tsx';
import { PageHeader } from '../../../../components/page-header.tsx';
import decision from '../../../../components/post-decision.module.css';
import { PostPreview } from '../../../../components/post-preview.tsx';
import { STATUS_LABELS, StatusBadge } from '../../../../components/status-badge.tsx';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { SubmitOnce } from '../../../../components/submit-once.tsx';
import { database } from '../../../../server/context.ts';
import { logDeniedAccess } from '../../../../server/security-log.ts';
import { requireUserId } from '../../../../server/session.ts';
import {
  addPhotosAction,
  applyHookAction,
  assistAction,
  completeMarkersAction,
  declarePublishedAction,
  editTextAction,
  hooksAction,
  clearPollAction,
  removeVideoAction,
  proposePollAction,
  setPollAction,
  proposeReshareAction,
  movePhotoAction,
  redoVisualAction,
  refuseAction,
  removePhotoAction,
  requestChangesAction,
  rescheduleAction,
  reportContentAction,
  retryAction,
  carouselAction,
  mentionAction,
  setFirstCommentAction,
  setManualUrlAction,
  undoRefusalAction,
  validateAction,
  withdrawAction,
} from '../actions.ts';
import { PostPhotosForm } from '../post-photos-form.tsx';
import styles from '../post-page.module.css';
import { PostTextForm } from '../post-text-form.tsx';
import { VisualRefresh } from '../visual-refresh.tsx';

export const metadata: Metadata = { title: 'Post' };
export const dynamic = 'force-dynamic';

const MENTION_FORMAT = /^@\[[^\]\n]{1,100}\]\(urn:li:organization:\d+\)$/;

/** GEN-08 : retouches proposées au moment de valider. */
const ASSIST_BUTTONS = [
  ['raccourcir', 'Raccourcir'],
  ['ton_direct', 'Plus direct'],
  ['ton_chaleureux', 'Plus chaleureux'],
  ['ton_formel', 'Plus formel'],
  ['regenerer', 'Réécrire entièrement'],
] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Valeur d'un champ datetime-local, dans le fuseau de l'espace. */
function localInputValue(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}`;
}

function formatDate(at: Date, timeZone: string): string {
  return frenchDateTime({ timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(at);
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export default async function PostPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const message = query['message'];
  const messageCode = typeof message === 'string' ? message : '';
  // PUB-08 : mention préparée (seul le format exact est affiché).
  const rawMention = typeof query['mention'] === 'string' ? query['mention'] : '';
  const mention = MENTION_FORMAT.test(rawMention) ? rawMention : null;
  if (!UUID.test(id)) notFound();
  const userId = await requireUserId();
  const now = new Date();

  let post;
  try {
    post = await getPostDetail(database(), userId, id, now);
  } catch (error) {
    if (error instanceof NotFoundError) {
      logDeniedAccess({ userId, resource: 'post', id });
      notFound();
    }
    throw error;
  }
  const can = new Set(post.actions.commands);
  const canModify = post.actions.canEdit || can.has('requestChanges');
  // VAL-03 : un passage qui se résume à une question se complète sans ouvrir tout le texte.
  const questions = post.status === 'a_valider' && post.actions.canEdit ? markerQuestions(post.body) : [];
  // Sans JavaScript : le panneau ouvert est porté par l'adresse. Un passage à relire ouvre la correction.
  const modifyOpen = canModify && (query['action'] === 'modifier' || (post.markers.length > 0 && post.actions.canEdit && questions.length === 0));
  const refuseOpen = can.has('refuse') && query['action'] === 'refuser';
  const dateOpen = post.actions.canReschedule && query['action'] === 'date';
  // PUB-03 : issue incertaine : republier est un choix explicite, confirmé sur un second écran.
  // Q1-02 : l'ordre manuel est peut-être dans la messagerie de son destinataire : lui seul décide d'un renvoi.
  const recipientDecides = post.uncertainRecipient !== null && !post.uncertainRecipient.isMe;
  const canRepublish = post.uncertain && can.has('retry') && !recipientDecides;
  const republishOpen = canRepublish && query['action'] === 'republier';
  const carousel = post.media.some((item) => item.isDocument);
  const hooks = post.actions.canEdit && post.status === 'a_valider' ? await pendingHooks(database(), userId, post.id, now) : [];
  // Essai terminé, résiliation ou suspension : les boutons d'IA laissent place à l'explication.
  const aiPause = await aiPauseFor(database(), userId, post.workspaceId, now);
  // M10 : un post publié par la page peut être proposé en relais aux collègues.
  const reshare = post.status === 'publie' && post.accountKind === 'page' ? await reshareOptions(database(), userId, post.workspaceId, post.id) : null;

  // Les posts qui attendent encore une décision, pour enchaîner sans repasser par la liste.
  const queue = (await listMyPosts(database(), userId, now)).filter((item) => item.status === 'a_valider');
  const position = queue.findIndex((item) => item.id === post.id);
  const following = position >= 0 ? queue[position + 1] : undefined;
  const nextAfterDecision = position < 0 ? queue[0] : undefined;

  // VIS-13 : le visuel préparé à partir d'un modèle, et ce qu'on peut faire de sa photo.
  const visual = post.media.find((m) => m.kind === 'rendered') ?? null;
  const task = post.visualTask;
  const photoOptions: readonly (readonly [string, string])[] =
    visual === null
      ? [
          ['keep', 'Au choix de l’outil (une fois sur deux avec photo)'],
          ['new', 'Avec une photo'],
          ['none', 'Sans photo (visuel texte)'],
        ]
      : visual.visual?.photo
        ? [
            ['keep', 'Garder la photo'],
            ['new', 'Changer de photo'],
            ['none', 'Sans photo (visuel texte)'],
          ]
        : [
            ['keep', 'Sans photo, comme maintenant'],
            ['new', 'Avec une photo'],
          ];
  const visualOrigin =
    visual?.visual === null || visual === null
      ? null
      : visual.aiGenerated
        ? 'Visuel préparé à partir d’un modèle de l’espace, avec une image générée par IA (signalée dans le texte alternatif publié).'
        : visual.visual.photo !== null
          ? 'Visuel préparé à partir d’un modèle de l’espace, avec une photo de la médiathèque.'
          : 'Visuel texte préparé à partir d’un modèle de l’espace.';

  // « Plus d'options » s'ouvre seul quand une de ses parties demande de l'attention ou vient de servir.
  // M4 : une vidéo ou un sondage part seul, sans photo ni visuel. M10 : un relais aussi.
  const video = post.media.find((item) => item.isVideo);
  const exclusive = video !== undefined || post.poll !== null || post.reshareOf !== null;
  const showVisual = !exclusive && (visual !== null || task !== null || post.actions.canRedoVisual);
  // L'image à revoir : celui qui décide le voit au-dessus de sa décision, les autres dans « Visuel ».
  const visualReview = post.status === 'a_valider' && can.has('validate') ? post.visualReview : null;
  // Un nouveau visuel demandé écarte l'image actuelle : la décision attend, ou demande de la garder.
  const visualDecision = post.status === 'a_valider' && can.has('validate') && (visualReview !== null || task !== null);
  const visualOpen =
    task !== null ||
    (visualReview === null && ((visual?.visual?.issues.length ?? 0) > 0 || (post.status === 'a_valider' && post.visualReview !== null))) ||
    messageCode.startsWith('visuel') ||
    messageCode.startsWith('carrousel');
  const assistOpen = hooks.length > 0 || messageCode.startsWith('accroche');
  const photosOpen = messageCode.startsWith('photo');
  const formatOpen = messageCode.startsWith('video') || messageCode.startsWith('sondage');
  const commentOpen = post.firstCommentStatus === 'failed' || post.firstCommentHasMarkers || messageCode.startsWith('commentaire');
  const mentionOpen = mention !== null || messageCode.startsWith('mention');
  const moreOpen = (showVisual && visualOpen) || assistOpen || photosOpen || formatOpen || commentOpen || mentionOpen;
  // Toute écriture porte la version affichée : un onglet resté ouvert ne remplace rien.
  const shown = <input type="hidden" name="contenu" value={post.contentStamp} />;
  const currentRevision = post.versions[0]?.revision ?? null;
  // Un nouveau visuel n'a été vu par personne : sur un post validé, il annule la validation.
  const revalidationNotice = post.status === 'valide' && (
    <label className={styles.revalidate}>
      <input type="checkbox" name="revalider" value="oui" required /> Ce post est validé : le nouveau visuel annulera cette validation. Il ne partira qu’une fois validé de nouveau.
    </label>
  );

  return (
    <>
      <p className="back-link">
        <Link href="/">← Accueil</Link>
      </p>
      <PageHeader
        title={
          <>
            {post.accountName} <StatusBadge status={post.status} />
          </>
        }
        {...(position >= 0 && {
          description: (
            <>
              {new Set(queue.map((item) => item.workspaceId)).size > 1 && `${post.workspaceName} · `}
              Post {position + 1} sur {queue.length}
              {following !== undefined && (
                <>
                  {' · '}
                  <Link href={`/posts/${following.id}`}>Passer au suivant</Link>
                </>
              )}
            </>
          ),
        })}
      />
      <Flash code={message} />

      <div className={styles.layout}>
        <div className={styles.post}>
          {post.reshareOf !== null && (
            <p className="hint">
              Relais du post de <strong>{post.reshareOf.pageName}</strong>
              {post.reshareOf.url !== null && (
                <>
                  {' '}
                  (
                  <a href={post.reshareOf.url} target="_blank" rel="noopener noreferrer">
                    voir sur LinkedIn
                  </a>
                  )
                </>
              )}{' '}
              : le texte ci-dessous l’accompagne. « {post.reshareOf.excerpt} »
            </p>
          )}
          <PostPreview accountName={post.accountName} accountKind={post.accountKind} avatarUrl={post.accountAvatarUrl} body={post.body} media={post.media} firstComment={post.firstComment} poll={post.poll} expanded />
          <p className="origin">
            Origine : <strong>{post.origin.label}</strong>
            {post.origin.detail && <> · {post.origin.href ? <Link href={post.origin.href}>{post.origin.detail}</Link> : post.origin.detail}</>}
            {post.origin.versionNo > 1 && <> · reprise n°{post.origin.versionNo - 1}</>}
          </p>
          {post.origin.aiWritten && (
            <p className="ai-note">
              Texte rédigé par une IA : elle peut se tromper. Vérifiez les faits, chiffres et noms avant de valider.{' '}
              <Link href="/comment-fonctionne-la-redaction">Comment fonctionne la rédaction</Link>
            </p>
          )}

          {modifyOpen && (
            <div className={decision.panel}>
              {post.actions.canEdit && (
                <PostTextForm
                  action={editTextAction.bind(null, post.id)}
                  name="texte"
                  label="Corriger le texte moi-même"
                  initial={post.body}
                  stamp={post.contentStamp}
                  revision={currentRevision}
                  status={post.status}
                  rows={12}
                  maxLength={3000}
                  required
                  submitLabel="Enregistrer le texte"
                  reloadHref={`/posts/${post.id}?action=modifier#decision`}
                />
              )}
              {can.has('requestChanges') &&
                (aiPause !== null ? (
                  <AiPaused pause={aiPause} />
                ) : (
                  <GuardedForm action={requestChangesAction.bind(null, post.id)} className="stack">
                    {shown}
                    <label htmlFor="note">Ou demander à l’IA de le refaire</label>
                    <textarea id="note" name="note" rows={3} required placeholder="Ex. : raccourcir, citer le salon de mars, ton plus personnel…" />
                    <SubmitButton pendingLabel="Envoi de la demande…">Envoyer la demande</SubmitButton>
                  </GuardedForm>
                ))}
            </div>
          )}
        </div>

        {/* VAL-02 : la décision, toujours au même endroit. */}
        <aside id="decision" className={styles.side} aria-label="Décision">
          <div className={styles.when}>
            <p className="departure">{post.departure}</p>
            {post.waitingFor !== null && <p>{post.waitingFor.length > 0 ? <>En attente de : <strong>{post.waitingFor.join(', ')}</strong></> : 'Personne n’est encore désigné pour valider ce compte.'}</p>}
            {post.actions.canReschedule && <Link href={dateOpen ? `/posts/${post.id}#decision` : `/posts/${post.id}?action=date#decision`}>{dateOpen ? 'Fermer' : 'Changer'}</Link>}
          </div>
          {dateOpen && (
            <form action={rescheduleAction.bind(null, post.id)} className="stack">
              <label htmlFor="creneau">Nouveau créneau (heure de {post.timeZone === 'Europe/Paris' ? 'Paris' : post.timeZone})</label>
              <input id="creneau" name="creneau" type="datetime-local" required defaultValue={localInputValue(post.scheduledAt, post.timeZone)} />
              <SubmitButton>Changer le créneau</SubmitButton>
            </form>
          )}

          {post.validatedBy !== null && <p className="hint">Validé par {post.validatedBy}</p>}
          {post.lastError && <p className="flash error">{post.lastError}</p>}
          {post.url && (
            <p>
              <a href={post.url} target="_blank" rel="noopener noreferrer">
                Voir le post sur LinkedIn
              </a>
            </p>
          )}
          {reshare !== null && reshare.alreadyProposedTo !== null && <p className="hint">Proposé en relais à {reshare.alreadyProposedTo === 1 ? 'un collègue' : `${reshare.alreadyProposedTo} collègues`}.</p>}
          {reshare !== null && reshare.possible && (
            <form action={proposeReshareAction.bind(null, post.id, post.workspaceId)} className="stack">
              <p className="hint">
                {reshare.profiles.map((profile) => profile.name).join(', ')} : chacun reçoit un court commentaire dans sa voix, à valider avant le repartage.
              </p>
              <SubmitOnce>Proposer en relais aux collègues</SubmitOnce>
            </form>
          )}
          {/* PUB-09 : post envoyé par e-mail pour publication manuelle. */}
          {post.publishedManually && !post.publishedDeclared && post.status === 'publie' && <p className="hint">Envoyé par e-mail au titulaire pour publication manuelle.</p>}
          {post.publishedDeclared && <p className="hint">Déclaré en ligne après vérification sur LinkedIn.</p>}
          {post.status === 'publie' && (post.firstCommentStatus === 'failed' || post.firstCommentStatus === 'skipped') && post.firstComment !== null && (
            <div className="flash error">
              <p>Le premier commentaire n’est pas parti. Ajoutez-le à la main sous le post :</p>
              <p className="pre">{post.firstComment}</p>
            </div>
          )}
          {post.canSetManualUrl && post.url === null && (
            <form action={setManualUrlAction.bind(null, post.id)} className="stack">
              <label htmlFor="lien">Lien du post publié sur LinkedIn</label>
              <input id="lien" name="lien" type="url" inputMode="url" placeholder="https://www.linkedin.com/posts/…" required />
              <SubmitButton>Enregistrer le lien</SubmitButton>
            </form>
          )}

          {questions.length > 0 && (
            <GuardedForm action={completeMarkersAction.bind(null, post.id)} className={styles.fill}>
              {shown}
              <input type="hidden" name="texte" value={post.body} />
              {questions.map((question, index) => (
                <div key={question.start} className="stack">
                  <label htmlFor={`complement-${index}`}>{capitalized(question.label)}</label>
                  <input id={`complement-${index}`} name="complement" required maxLength={300} />
                </div>
              ))}
              <SubmitButton>Compléter le post</SubmitButton>
            </GuardedForm>
          )}

          {visualDecision && (
            <div id="image-a-revoir" className={styles.visualCheck} role="alert">
              <p>
                <strong>
                  {task?.status === 'pending'
                    ? 'Nouveau visuel en préparation.'
                    : task?.status === 'held'
                      ? 'La préparation du nouveau visuel est suspendue.'
                      : task?.status === 'failed'
                        ? 'Le nouveau visuel n’a pas pu être préparé.'
                        : visualReview?.textChanged
                          ? 'L’image reprend encore l’ancien texte.'
                          : 'L’image a un défaut à vérifier.'}
                </strong>
              </p>
              {task?.status === 'held' &&
                (aiPause !== null ? <AiPaused pause={aiPause} /> : <p>L’IA est momentanément indisponible. La préparation reprendra seule et le post vous attendra. Vous pouvez aussi garder l’image actuelle.</p>)}
              {task === null && visualReview !== null && visualReview.issues.length > 0 && (
                <ul>
                  {visualReview.issues.map((issue) => (
                    <li key={issue}>{issue}</li>
                  ))}
                </ul>
              )}
              {task?.status === 'pending' ? (
                <p>La validation sera possible dès qu’il sera prêt.</p>
              ) : (
                <>
                  {post.actions.canRedoVisual && aiPause === null && task?.status !== 'held' && (
                    <GuardedForm action={redoVisualAction.bind(null, post.id)}>
                      {shown}
                      <input type="hidden" name="photo" value={task?.photoMode ?? 'keep'} />
                      {task?.instruction ? <input type="hidden" name="consigne" value={task.instruction} /> : null}
                      <SubmitButton className="primary" pendingLabel="Envoi de la demande…">
                        {task?.status === 'failed' ? 'Réessayer' : 'Refaire le visuel'}
                      </SubmitButton>
                    </GuardedForm>
                  )}
                  <form action={validateAction.bind(null, post.id)}>
                    {shown}
                    <input type="hidden" name="garder-visuel" value="oui" />
                    <SubmitOnce>{visual === null ? 'Valider sans visuel' : 'Garder cette image et valider'}</SubmitOnce>
                  </form>
                </>
              )}
            </div>
          )}

          {(can.has('validate') || canModify || can.has('refuse')) && (
            <div className={`${decision.bar} ${decision.stacked}`}>
              {can.has('validate') && !visualDecision && (
                <form action={validateAction.bind(null, post.id)}>
                  <input type="hidden" name="contenu" value={post.contentStamp} />
                  <SubmitOnce
                    className={`primary ${decision.action} ${decision.validate}`}
                    disabled={post.hasBlockingMarkers}
                    {...(post.hasBlockingMarkers ? { 'aria-describedby': 'markers-hint' } : {})}
                  >
                    Valider
                  </SubmitOnce>
                </form>
              )}
              {canModify && (
                <Link
                  href={modifyOpen ? `/posts/${post.id}#decision` : `/posts/${post.id}?action=modifier#decision`}
                  className={`button ${decision.action} ${decision.modify} ${modifyOpen ? decision.current : ''}`}
                  aria-expanded={modifyOpen}
                >
                  Modifier
                </Link>
              )}
              {can.has('refuse') && (
                <Link
                  href={refuseOpen ? `/posts/${post.id}#decision` : `/posts/${post.id}?action=refuser#decision`}
                  className={`button ${decision.action} ${decision.refuse} ${refuseOpen ? decision.current : ''}`}
                  aria-expanded={refuseOpen}
                >
                  Refuser
                </Link>
              )}
            </div>
          )}
          {can.has('validate') && post.hasBlockingMarkers && (
            <p id="markers-hint" className="hint">
              {post.markers.length === 0 && post.firstCommentHasMarkers ? (
                <>
                  Le premier commentaire contient un passage à compléter : <a href="#commentaire">corrigez-le</a> pour pouvoir valider.
                </>
              ) : questions.length > 0 ? (
                'Complétez ce qui manque pour pouvoir valider.'
              ) : (
                `Complétez les passages surlignés avant de valider (${post.markers.length}).`
              )}
            </p>
          )}

          {refuseOpen && (
            <div className={decision.panel}>
              <h3>Pourquoi refuser ce sujet ?</h3>
              <GuardedForm action={refuseAction.bind(null, post.id)} className={decision.reasons}>
                {shown}
                {post.reshareOf !== null && <input type="hidden" name="relais" value="1" />}
                {Object.entries(REFUSAL_REASONS)
                  .filter(([value]) => value !== 'autre')
                  .map(([value, label]) => (
                    <SubmitButton key={value} name="motif" value={value}>
                      {label}
                    </SubmitButton>
                  ))}
              </GuardedForm>
              <GuardedForm action={refuseAction.bind(null, post.id)} className="stack">
                {shown}
                {post.reshareOf !== null && <input type="hidden" name="relais" value="1" />}
                <input type="hidden" name="motif" value="autre" />
                <label htmlFor="precision">Autre raison</label>
                <textarea id="precision" name="precision" rows={2} required />
                <SubmitButton>Refuser</SubmitButton>
              </GuardedForm>
              <Link href={`/posts/${post.id}#decision`} className={decision.close}>
                Annuler
              </Link>
            </div>
          )}

          {/* Un refus fait par erreur se rattrape tant que la reprise n'a pas commencé. */}
          {post.canUndoRefusal && (
            <form action={undoRefusalAction.bind(null, post.id)}>
              <SubmitOnce className="primary">Annuler ce refus</SubmitOnce>
            </form>
          )}

          {post.uncertainRecipient?.isMe === true && (
            <p className="hint">Cet e-mail vous était adressé. S’il est dans votre messagerie, publiez le post depuis cet e-mail. Vérifiez LinkedIn, puis indiquez ici s’il est en ligne : rien ne sera renvoyé sans votre accord.</p>
          )}
          {recipientDecides && (
            <p className="hint">
              Cet e-mail était adressé à {post.uncertainRecipient?.name}. Seule cette personne peut demander un renvoi.
              {can.has('confirmPublished') && ' Si vous voyez le post sur LinkedIn, indiquez-le ici.'}
            </p>
          )}
          {post.uncertain && can.has('confirmPublished') && (
            <form action={declarePublishedAction.bind(null, post.id)} className="stack">
              <label htmlFor="lien-en-ligne">Lien du post sur LinkedIn (facultatif)</label>
              <input id="lien-en-ligne" name="lien" type="url" inputMode="url" placeholder="https://www.linkedin.com/posts/…" />
              <SubmitOnce className="primary">Il est bien en ligne</SubmitOnce>
            </form>
          )}
          {canRepublish && !republishOpen && (
            <Link href={`/posts/${post.id}?action=republier#decision`} className="button">
              Il n’y est pas, republier
            </Link>
          )}
          {republishOpen && (
            <div className={decision.panel}>
              <h3>Republier ce post ?</h3>
              <p>S’il est déjà sur LinkedIn, il y sera en double. Confirmez seulement après avoir vérifié votre fil.</p>
              <form action={retryAction.bind(null, post.id)}>
                {shown}
                <input type="hidden" name="absent" value="oui" />
                <SubmitOnce className="primary">Je confirme : il n’y est pas, republier</SubmitOnce>
              </form>
              <Link href={`/posts/${post.id}#decision`} className={decision.close}>
                Annuler
              </Link>
            </div>
          )}
          {/* Connexion perdue : réessayer ne servirait à rien, l'action utile est de la rétablir. */}
          {!post.uncertain && can.has('retry') && post.publicationBlock === 'compte_a_reconnecter' && (
            <Link href={post.canReconnectProfile ? `/comptes/${post.workspaceId}/connecter` : `/comptes/${post.workspaceId}`} className="button primary">
              {post.canReconnectProfile ? 'Reconnecter ce compte' : 'Voir le compte à reconnecter'}
            </Link>
          )}
          {!post.uncertain && can.has('retry') && post.publicationBlock !== 'compte_a_reconnecter' && (
            <form action={retryAction.bind(null, post.id)}>
              {shown}
              <SubmitOnce className="primary">Réessayer la publication</SubmitOnce>
            </form>
          )}
          {can.has('withdraw') && (
            <form action={withdrawAction.bind(null, post.id)}>
              <SubmitButton>Retirer la validation</SubmitButton>
            </form>
          )}
          {nextAfterDecision !== undefined && (
            <Link href={`/posts/${nextAfterDecision.id}`} className={post.uncertain ? 'button' : 'button primary'}>
              Post suivant
            </Link>
          )}
        </aside>
      </div>

      <details className={styles.more} open={moreOpen}>
        <summary>Plus d’options</summary>
        <div className="decide">
          {showVisual && (
            <details id="visuel" open={visualOpen}>
              <summary>Visuel</summary>
              {task?.status === 'pending' && (
                <>
                  <VisualRefresh />
                  <p className="flash success" role="status">
                    Nouveau visuel en préparation{task.instruction ? ` (consigne : « ${task.instruction} »)` : ''}. Cette page se met à jour seule.
                  </p>
                </>
              )}
              {task?.status === 'held' && (
                <>
                  <VisualRefresh />
                  <p className="flash error" role="status">
                    Préparation suspendue{task.instruction ? ` (consigne : « ${task.instruction} »)` : ''}.
                  </p>
                </>
              )}
              {task?.status === 'failed' && (
                <p className="flash error" role="alert">
                  Le visuel n’a pas pu être préparé ({task.error ?? 'erreur inconnue'}). Vous pouvez réessayer ci-dessous.
                </p>
              )}
              {visual?.visual && (
                <>
                  <p className="hint">
                    {visualOrigin}
                    {visual.visual.instruction && <> Dernière consigne : « {visual.visual.instruction} ».</>}
                  </p>
                  {visual.visual.issues.length > 0 && (
                    <div className="flash error">
                      À vérifier sur le visuel :
                      <ul>
                        {visual.visual.issues.map((issue) => (
                          <li key={issue}>{issue}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {visual.visual.notes.length > 0 && (
                    <ul className="hint">
                      {visual.visual.notes.map((note) => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  )}
                </>
              )}
              {post.actions.canRedoVisual && task?.status !== 'pending' && task?.status !== 'held' && aiPause !== null && <AiPaused pause={aiPause} />}
              {post.actions.canRedoVisual && task?.status !== 'pending' && task?.status !== 'held' && aiPause === null && (
                <GuardedForm action={redoVisualAction.bind(null, post.id)} className="stack">
                  {shown}
                  <label htmlFor="consigne">Consigne (facultative)</label>
                  <textarea id="consigne" name="consigne" rows={2} maxLength={1000} placeholder="Ex. : titre plus court, mettre le chiffre en avant, photo d’atelier…" />
                  <fieldset className="choices">
                    <legend>Photo</legend>
                    {photoOptions.map(([value, label], index) => (
                      <label key={value}>
                        <input type="radio" name="photo" value={value} defaultChecked={index === 0} /> {label}
                      </label>
                    ))}
                  </fieldset>
                  {revalidationNotice}
                  <SubmitButton pendingLabel="Envoi de la demande…">{visual === null ? 'Préparer un visuel' : 'Refaire le visuel'}</SubmitButton>
                  <p className="hint">Le nouveau visuel prend la place de l’ancien. Pour mettre votre propre image, ajoutez-la dans « Photos » et retirez le visuel.</p>
                </GuardedForm>
              )}
              {/* VIS-10 : carrousel PDF à partir des points clés du visuel. */}
              {post.actions.canRedoVisual && visual !== null && !visual.isDocument && (
                <form action={carouselAction.bind(null, post.id)} className="stack">
                  {shown}
                  {revalidationNotice}
                  <SubmitButton pendingLabel="Préparation du carrousel…">Faire un carrousel PDF</SubmitButton>
                  <p className="hint">Une page de couverture puis une page par point clé, aux couleurs de la charte. Le carrousel remplace le visuel ; « Refaire le visuel » revient à une image.</p>
                </form>
              )}
            </details>
          )}

          {post.actions.canEdit && post.status === 'a_valider' && (
            <details className="assist" open={assistOpen}>
              <summary>Retravailler avec l’IA</summary>
              {aiPause !== null ? (
                <AiPaused pause={aiPause} />
              ) : (
                <>
                  <p className="hint">Une nouvelle version du texte est rédigée et vérifiée ; cela prend jusqu’à une minute. L’ancienne reste dans l’historique.</p>
                  <div className="actions">
                    {ASSIST_BUTTONS.map(([kind, label]) => (
                      <form key={kind} action={assistAction.bind(null, post.id, kind)}>
                        {shown}
                        <SubmitButton pendingLabel="L’IA retravaille le texte…">{label}</SubmitButton>
                      </form>
                    ))}
                    <form action={hooksAction.bind(null, post.id)}>
                      {shown}
                      <SubmitButton pendingLabel="L’IA cherche des accroches…">Proposer 3 accroches</SubmitButton>
                    </form>
                  </div>
                </>
              )}
              {hooks.length > 0 && (
                <ol className="hooks">
                  {hooks.map((hook, index) => (
                    <li key={hook}>
                      <span>{hook}</span>
                      <form action={applyHookAction.bind(null, post.id, index)}>
                        {shown}
                        <SubmitButton>Utiliser cette accroche</SubmitButton>
                      </form>
                    </li>
                  ))}
                </ol>
              )}
            </details>
          )}

          {post.actions.canEdit && !exclusive && (
            <details className="photos" open={photosOpen}>
              <summary>Photos ({post.media.length}/9)</summary>
              {post.media.length > 0 && (
                <ol className="photo-list">
                  {post.media.map((item, index) => (
                    <li key={item.assetId}>
                      {/* eslint-disable-next-line @next/next/no-img-element -- images privées servies par /media */}
                      <img src={`/media/${item.assetId}`} alt={item.altText ?? `Photo ${index + 1}`} width={72} height={72} />
                      <span>{index === 0 ? 'Couverture' : `Photo ${index + 1}`}</span>
                      <form action={movePhotoAction.bind(null, post.id, item.assetId, 'up')}>
                        {shown}
                        <SubmitButton pendingLabel="…" disabled={index === 0} aria-label={`Avancer la photo ${index + 1}`}>
                          ↑
                        </SubmitButton>
                      </form>
                      <form action={movePhotoAction.bind(null, post.id, item.assetId, 'down')}>
                        {shown}
                        <SubmitButton pendingLabel="…" disabled={index === post.media.length - 1} aria-label={`Reculer la photo ${index + 1}`}>
                          ↓
                        </SubmitButton>
                      </form>
                      <form action={removePhotoAction.bind(null, post.id, item.assetId)}>
                        {shown}
                        <SubmitButton aria-label={`Retirer la photo ${index + 1}`}>
                          Retirer
                        </SubmitButton>
                      </form>
                    </li>
                  ))}
                </ol>
              )}
              {carousel && <p className="hint">Ce post est un carrousel PDF : retirez-le pour ajouter des photos.</p>}
              {post.media.length < 9 && !carousel && <PostPhotosForm action={addPhotosAction.bind(null, post.id)} maxFiles={9 - post.media.length} stamp={post.contentStamp} />}
            </details>
          )}

          {/* M4 : vidéo du client ou sondage, à la place des images. */}
          {post.actions.canEdit && post.reshareOf === null && (
            <details id="format" open={formatOpen}>
              <summary>{video !== undefined ? 'Vidéo' : post.poll !== null ? 'Sondage' : 'Vidéo ou sondage'}</summary>
              {video !== undefined && (
                <form action={removeVideoAction.bind(null, post.id, video.assetId)} className="stack">
                  {shown}
                  <p>Ce post part avec la vidéo affichée dans l’aperçu{video.altText ? ` (« ${video.altText} »)` : ''}.</p>
                  <SubmitButton>Retirer la vidéo</SubmitButton>
                </form>
              )}
              {post.poll === null && (
                <form action={`/posts/${post.id}/video`} method="post" encType="multipart/form-data" className="stack">
                  {shown}
                  <label htmlFor="video">{video === undefined ? 'Ajouter une vidéo' : 'Remplacer la vidéo'}</label>
                  <input id="video" name="video" type="file" accept="video/mp4" required />
                  <label htmlFor="titre-video">Titre de la vidéo (facultatif)</label>
                  <input id="titre-video" name="titre" type="text" maxLength={200} />
                  <p className="hint">MP4, de 3 secondes à 30 minutes, 200 Mo au plus. La vidéo remplace les images du post.</p>
                  <SubmitOnce>Envoyer la vidéo</SubmitOnce>
                </form>
              )}
              {video === undefined && (
                <>
                  <form action={setPollAction.bind(null, post.id)} className="stack">
                    {shown}
                    <label htmlFor="question">{post.poll === null ? 'Ou faire un sondage : question' : 'Question du sondage'}</label>
                    <input id="question" name="question" type="text" maxLength={140} required defaultValue={post.poll?.question ?? ''} />
                    {[1, 2, 3, 4].map((n) => (
                      <div key={n} className="stack">
                        <label htmlFor={`reponse${n}`}>Réponse {n}{n > 2 ? ' (facultative)' : ''}</label>
                        <input id={`reponse${n}`} name={`reponse${n}`} type="text" maxLength={30} required={n <= 2} defaultValue={post.poll?.options[n - 1] ?? ''} />
                      </div>
                    ))}
                    <label htmlFor="duree">Durée</label>
                    <select id="duree" name="duree" defaultValue={post.poll?.duration ?? 'SEVEN_DAYS'}>
                      <option value="ONE_DAY">1 jour</option>
                      <option value="THREE_DAYS">3 jours</option>
                      <option value="SEVEN_DAYS">1 semaine</option>
                      <option value="FOURTEEN_DAYS">2 semaines</option>
                    </select>
                    {post.poll === null && <p className="hint">Le sondage remplace les images du post ; le texte l’accompagne.</p>}
                    <SubmitButton>{post.poll === null ? 'Faire un sondage' : 'Enregistrer le sondage'}</SubmitButton>
                  </form>
                  {post.poll === null && aiPause === null && (
                    <form action={proposePollAction.bind(null, post.id)}>
                      {shown}
                      <SubmitOnce>Proposer un sondage avec l’IA</SubmitOnce>
                    </form>
                  )}
                  {post.poll !== null && (
                    <form action={clearPollAction.bind(null, post.id)}>
                      {shown}
                      <SubmitButton>Retirer le sondage</SubmitButton>
                      <p className="hint">Sans sondage, le post part en texte seul ; « Préparer un visuel » lui en ajoute un.</p>
                    </form>
                  )}
                </>
              )}
            </details>
          )}

          {/* PUB-07 : premier commentaire, publié juste après le post. */}
          {(post.actions.canEdit || post.firstComment !== null) && (
            <details id="commentaire" open={commentOpen}>
              <summary>Premier commentaire</summary>
              {post.firstCommentStatus === 'posted' && <p className="muted">Publié sous le post.</p>}
              {post.firstCommentStatus === 'failed' && <p className="flash error">Le commentaire n’a pas pu être publié : {post.firstCommentError}</p>}
              {post.firstCommentStatus === 'skipped' && <p className="hint">{post.firstCommentError}</p>}
              {post.actions.canEdit ? (
                <PostTextForm
                  action={setFirstCommentAction.bind(null, post.id)}
                  name="commentaire"
                  label="Publié automatiquement juste après le post (un lien, un complément). Vide : pas de commentaire."
                  initial={post.firstComment ?? ''}
                  stamp={post.contentStamp}
                  revision={currentRevision}
                  rows={3}
                  maxLength={1250}
                  submitLabel="Enregistrer le commentaire"
                  reloadHref={`/posts/${post.id}#commentaire`}
                />
              ) : (
                <p className="pre">{post.firstComment}</p>
              )}
            </details>
          )}

          {/* PUB-08 : mention d'une page d'entreprise, au format de l'API LinkedIn. */}
          {post.actions.canEdit && (
            <details id="mention" open={mentionOpen}>
              <summary>Mentionner une page</summary>
              {mention !== null && (
                <p className="flash success" role="status">
                  Copiez cette mention à l’endroit voulu du texte : <code>{mention}</code> (elle s’affichera « @{mention.slice(2, mention.indexOf(']'))} » sur LinkedIn).
                </p>
              )}
              <p className="hint">Collez l’adresse de la page LinkedIn de l’entreprise à mentionner. Un « @ » tapé à la main n’est pas transmis à LinkedIn et bloque la validation.</p>
              <form action={mentionAction.bind(null, post.id)} className="stack">
                <label htmlFor="mention-page">Adresse de la page</label>
                <input id="mention-page" name="page" type="url" inputMode="url" placeholder="https://www.linkedin.com/company/…" required />
                <SubmitButton>Préparer la mention</SubmitButton>
              </form>
            </details>
          )}

          <details>
            <summary>Historique</summary>
            <ol className="history">
              {post.history.map((event, index) => (
                <li key={index}>
                  <time dateTime={event.at.toISOString()}>{formatDate(event.at, post.timeZone)}</time> —{' '}
                  {event.fromStatus === event.toStatus
                    ? event.reason
                    : `${event.fromStatus ? STATUS_LABELS[event.fromStatus] : 'Création'} → ${STATUS_LABELS[event.toStatus]}${event.reason ? ` (${event.reason})` : ''}`}
                  {event.actorName ? ` · ${event.actorName}` : ' · système'}
                </li>
              ))}
              {post.versions.map((version) => (
                <li key={`v${version.revision}`}>
                  <time dateTime={version.createdAt.toISOString()}>{formatDate(version.createdAt, post.timeZone)}</time> — Révision{' '}
                  {version.revision} du texte ({version.authorKind === 'ai' ? 'IA' : (version.authorName ?? 'utilisateur')})
                </li>
              ))}
            </ol>
          </details>

          <details className="report">
            <summary>Signaler un contenu</summary>
            <form action={reportContentAction.bind(null, post.id)} className="stack">
              <p className="hint">
                Un texte ou une image qui pose problème (erreur, propos inappropriés, contenu protégé) ? L’éditeur du produit examine chaque signalement sous{' '}
                {CONTENT_REPORT_DELAY}.
              </p>
              <label htmlFor="motif">Ce qui pose problème</label>
              <textarea id="motif" name="motif" rows={3} required maxLength={2000} />
              <SubmitButton>Envoyer le signalement</SubmitButton>
            </form>
          </details>
        </div>
      </details>
    </>
  );
}
