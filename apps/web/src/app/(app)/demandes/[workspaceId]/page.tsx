import { frenchDateTime } from '@posts-auto/core';
import { NotFoundError, type RequestStatus, aiPauseFor, generationStatus, getOnboarding, listPostRequests, listWorkspaceAccounts } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AiPaused } from '../../../../components/ai-paused.tsx';
import { Flash } from '../../../../components/flash.tsx';
import { NextStep } from '../../../../components/next-step.tsx';
import { PageHeader } from '../../../../components/page-header.tsx';
import { StatusBadge } from '../../../../components/status-badge.tsx';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { SubmitToken } from '../../../../components/submit-token.tsx';
import { database } from '../../../../server/context.ts';
import { requireUserId } from '../../../../server/session.ts';
import { PlanningBack } from '../../planning/planning-ui.tsx';
import { createRequestAction, interpretRequestAction, retryRequestAction } from '../actions.ts';
import { RequestForm } from '../request-form.tsx';

export const metadata: Metadata = { title: 'Demander un post' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<RequestStatus, string> = {
  new: 'Reçue : rédaction dans quelques minutes',
  in_progress: 'En cours de rédaction',
  done: 'Traitée',
  impossible: 'Non aboutie',
};
/** Au-delà, la file est chargée : on annonce le délai réel plutôt qu'une promesse dépassée. */
const BUSY_QUEUE_MS = 15 * 60_000;
const dateTime = frenchDateTime({ weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });

/** IDE-03, IDE-06 : demande d'un post précis, et suivi par le demandeur. */
export default async function RequestsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message, toutes, envoi } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const all = toutes === '1';
  let data;
  try {
    data = await Promise.all([listPostRequests(database(), userId, workspaceId, { mine: !all }), listWorkspaceAccounts(database(), userId, workspaceId), getOnboarding(database(), userId, workspaceId), generationStatus(database(), userId, workspaceId, new Date())]);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const [{ requests, canPropose }, accountList, onboarding, generation] = data;
  const canManage = generation.canLaunch;
  const aiPause = await aiPauseFor(database(), userId, workspaceId, new Date());
  const quotaReached = generation.blocker?.code === 'redaction_quota' ? generation.blocker : null;
  const nameOf = new Map(accountList.map((a) => [a.id, a.name]));
  const now = Date.now();

  return (
    <>
      <PlanningBack workspaceId={workspaceId} />
      <PageHeader title="Demander un post" description="Un post précis, à une date donnée : il est rédigé en quelques minutes puis soumis à validation." />
      <Flash code={message} />

      {/* Sans compte LinkedIn, une demande ne pourrait viser personne : on dit quoi faire d'abord. */}
      {accountList.length === 0 && <NextStep onboarding={onboarding} always />}
      {canPropose && accountList.length > 0 && (
        <section aria-labelledby="nouvelle">
          <h2 id="nouvelle">Nouvelle demande</h2>
          {aiPause !== null ? (
            <AiPaused pause={aiPause} primary />
          ) : quotaReached !== null ? (
            <>
              <p>{quotaReached.message}</p>
              <Link href={quotaReached.href} className="button primary">
                {quotaReached.action}
              </Link>
            </>
          ) : (
            <RequestForm
              key={typeof envoi === 'string' ? envoi : 'nouvelle'}
              videoEndpoint={`/demandes/${workspaceId}/envoi`}
              accounts={accountList.map((a) => ({ id: a.id, name: a.name }))}
              action={createRequestAction.bind(null, workspaceId)}
              interpret={interpretRequestAction.bind(null, workspaceId)}
              token={<SubmitToken />}
            />
          )}
        </section>
      )}

      <section aria-labelledby="suivi">
        <h2 id="suivi">Suivi</h2>
        <div role="group" aria-label="Demandes affichées" className="segmented">
          <Link href={`/demandes/${workspaceId}`} aria-current={all ? undefined : 'true'}>
            Mes demandes
          </Link>
          <Link href={`/demandes/${workspaceId}?toutes=1`} aria-current={all ? 'true' : undefined}>
            Toutes les demandes
          </Link>
        </div>
        {requests.length === 0 && <p className="muted">{canPropose && accountList.length > 0 ? 'Aucune demande : décrivez votre premier post ci-dessus.' : 'Aucune demande.'}</p>}
        <ul className="cards">
          {requests.map((request) => (
            <li key={request.id} className="card">
              <p>
                <span className={`badge ${request.status === 'done' ? 'status-publie' : request.status === 'impossible' ? 'status-erreur' : 'status-a_valider'}`}>
                  {request.status === 'new' && now - request.createdAt.getTime() > BUSY_QUEUE_MS ? 'Reçue : beaucoup de demandes, rédaction dans l’heure' : STATUS[request.status]}
                </span>
              </p>
              <p className="pre">{request.rawText ?? request.details}</p>
              <p className="muted">
                {request.accountIds.map((id) => nameOf.get(id) ?? 'Compte').join(', ')}
                {/* Une date à moins de 15 minutes de la demande : c'était « dès que possible ». */}
                {request.wishedAt &&
                  (request.wishedAt.getTime() - request.createdAt.getTime() < 15 * 60_000 ? ' · dès que possible' : ` · souhaité le ${dateTime.format(request.wishedAt)}`)}
                {request.photoCount > 0 && ` · ${request.photoCount} photo${request.photoCount > 1 ? 's' : ''}`}
                {request.hasVideo && ' · vidéo'}
                {all && request.authorName && ` · demandée par ${request.authorName}`}
              </p>
              {request.followup && <p className="ai-note">Suivi : {request.followup}</p>}
              {request.status === 'impossible' && aiPause === null && canPropose && (request.isMine || canManage) && (
                <form action={retryRequestAction.bind(null, workspaceId, request.id)}>
                  <SubmitButton pendingLabel="Relance…">Réessayer</SubmitButton>
                </form>
              )}
              {request.posts.map((post) => (
                <p key={post.id}>
                  <Link href={`/posts/${post.id}`}>
                    Post de {nameOf.get(post.accountId) ?? 'compte'}, {dateTime.format(post.scheduledAt)}
                  </Link>{' '}
                  <StatusBadge status={post.status} />
                </p>
              ))}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
