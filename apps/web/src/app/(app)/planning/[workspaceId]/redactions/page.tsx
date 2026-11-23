import { frenchDateTime, timeLabel } from '@posts-auto/core';
import { NotFoundError, aiPauseFor, generationStatus, getOnboarding } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AiPaused } from '../../../../../components/ai-paused.tsx';
import { Flash } from '../../../../../components/flash.tsx';
import { NextStep } from '../../../../../components/next-step.tsx';
import { PageHeader } from '../../../../../components/page-header.tsx';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import { database } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { configureGenerationAction, requestGenerationAction } from '../../actions.ts';
import { GenerationNotice } from '../../generation-notice.tsx';
import { WEEKDAYS, generationSchedule } from '../../planning-ui.tsx';

export const metadata: Metadata = { title: 'Rédaction' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dateTime = frenchDateTime({ dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Paris' });
const STATUS: Record<string, string> = { running: 'En cours', done: 'Terminée', failed: 'Non aboutie' };

/** GEN-01 : lancer et programmer la rédaction, avec son état réel ; GEN-05 : rapports. */
export default async function GenerationPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let status;
  try {
    status = await generationStatus(database(), userId, workspaceId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { parsed, day, time } = generationSchedule(status.cron);
  const canStart = status.canLaunch && ['idle', 'failed', 'retrying'].includes(status.phase);
  const retry = status.phase === 'failed' || status.phase === 'retrying';
  const aiPause = await aiPauseFor(database(), userId, workspaceId, new Date());
  // Compte neuf : rien à lancer ni à lire tant que le démarrage n'est pas fait, seulement la prochaine étape.
  const notReady = aiPause === null && status.runs.length === 0 && (status.blocker?.code === 'redaction_sans_compte' || status.blocker?.code === 'redaction_sans_ligne');
  const onboarding = notReady ? await getOnboarding(database(), userId, workspaceId) : null;

  if (onboarding !== null && onboarding.current !== null) {
    return (
      <>
        <PageHeader title="Rédaction" description="Un post par créneau, sur cette semaine et la suivante. Vos premiers posts arrivent ici une fois le démarrage terminé." />
        <Flash code={message === 'redaction-demandee' ? undefined : message} />
        <NextStep onboarding={onboarding} always />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Rédaction"
        description={
          <>
            Un post par créneau, sur cette semaine et la suivante. Les posts déjà validés ne sont jamais modifiés. <Link href="/comment-fonctionne-la-redaction">En savoir plus</Link>
          </>
        }
      />
      {/* L'état réel s'affiche plus bas : « demandée » ne doit pas rester après la fin. */}
      <Flash code={message === 'redaction-demandee' ? undefined : message} />

      <section aria-labelledby="lancer">
        <h2 id="lancer">{status.canLaunch ? 'Lancer' : 'Où en est la rédaction'}</h2>
        <GenerationNotice phase={status.phase} retryAt={status.retryAt} postsInRun={status.postsInRun} canRelaunch={status.canLaunch} />
        {aiPause !== null && <AiPaused pause={status.canLaunch ? aiPause : { ...aiPause, action: null, href: null }} primary />}
        {aiPause === null && canStart && status.blocker !== null && (
          <>
            <p>{status.blocker.message}</p>
            <Link href={status.blocker.href} className="button primary">
              {status.blocker.action}
            </Link>
          </>
        )}
        {aiPause === null && canStart && status.blocker === null && (
          <form action={requestGenerationAction.bind(null, workspaceId)}>
            <SubmitButton className="primary" pendingLabel="Lancement…">
              {retry ? 'Réessayer' : 'Lancer la rédaction maintenant'}
            </SubmitButton>
          </form>
        )}
        <p className="muted">
          {status.autoGeneration && parsed
            ? `Rédaction automatique chaque ${WEEKDAYS[day]} à ${timeLabel(time)}.`
            : status.canLaunch
              ? 'Rédaction automatique désactivée : la rédaction se lance avec le bouton.'
              : 'Rédaction automatique désactivée.'}
        </p>
      </section>

      {status.canConfigure && (
        <details>
          <summary>Programmer la rédaction automatique</summary>
          <form action={configureGenerationAction.bind(null, workspaceId)} className="stack">
            <label className="check">
              <input type="checkbox" name="auto" defaultChecked={status.autoGeneration} /> Rédiger automatiquement chaque semaine
            </label>
            <div className="inline-fields">
              <div>
                <label htmlFor="jour">Jour</label>
                <select id="jour" name="jour" defaultValue={day}>
                  {WEEKDAYS.slice(1).map((label, index) => (
                    <option key={label} value={index + 1}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="heure">Heure</label>
                <input id="heure" name="heure" type="time" step={300} defaultValue={time} required />
              </div>
            </div>
            <button type="submit">Enregistrer</button>
          </form>
        </details>
      )}

      <section aria-labelledby="mois">
        <h2 id="mois">{status.onTrial ? 'Pendant l’essai' : status.sinceStart ? 'Dans cet espace' : 'Ce mois-ci'}</h2>
        <p>
          {status.month.countedPosts} post{status.month.countedPosts > 1 ? 's' : ''} rédigé{status.month.countedPosts > 1 ? 's' : ''}
          {status.quota.limit !== null && ` · il en reste ${status.quota.remaining} sur ${status.quota.limit}${status.sharedQuota ? ' pour toute l’organisation' : ''}`}
        </p>
      </section>

      <section aria-labelledby="rapports">
        <h2 id="rapports">Dernières rédactions</h2>
        {status.runs.length === 0 && <p className="muted">Aucune rédaction pour l’instant.</p>}
        <ul className="cards">
          {status.runs.map((run) => (
            <li key={run.id} className="card">
              <p>
                <Link href={`/planning/${workspaceId}/redactions/${run.id}`}>{dateTime.format(run.startedAt)}</Link> ·{' '}
                <span className={`badge ${run.status === 'done' ? 'status-publie' : run.status === 'failed' ? 'status-erreur' : 'status-a_valider'}`}>{STATUS[run.status]}</span>
              </p>
              <p className="muted">
                {run.created} post{run.created > 1 ? 's' : ''}
                {run.withMarkers > 0 && ` · ${run.withMarkers} avec un marqueur à traiter`}
                {run.unplaced > 0 && ` · ${run.unplaced} sujet${run.unplaced > 1 ? 's' : ''} sans créneau`}
                {run.errors > 0 && ` · ${run.errors} non rédigé${run.errors > 1 ? 's' : ''}`}
              </p>
              {run.emptyReason && <p className="hint">{run.emptyReason}</p>}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
