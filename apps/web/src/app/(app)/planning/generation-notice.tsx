import { frenchHours } from '@posts-auto/core';
import type { GenerationPhase } from '@posts-auto/services';
import { AutoRefresh } from '../demarrage/[workspaceId]/auto-refresh.tsx';

const retryTime = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });

const retryLabel = (at: Date) => frenchHours(retryTime.format(at).replace(/ (\d{2}:\d{2})$/, ' à $1'));
const postsReady = (count: number) => `${count} post${count > 1 ? 's' : ''} déjà prêt${count > 1 ? 's' : ''}.`;

/** Phases où l'écran se met à jour seul. */
const LIVE: readonly GenerationPhase[] = ['requested', 'running', 'retrying', 'held'];

/** L'état réel de la rédaction, en une phrase, sur la page Rédaction et à la fin du démarrage. */
export function GenerationNotice({
  phase,
  retryAt,
  postsInRun,
  className,
  canRelaunch = true,
}: {
  phase: GenerationPhase;
  retryAt: Date | null;
  postsInRun: number;
  className?: string;
  /** Lecteur ou contributeur : pas de bouton pour relancer, la phrase ne le promet pas. */
  canRelaunch?: boolean;
}) {
  if (phase === 'idle') return null;
  const failed = phase === 'failed';
  return (
    <p className={className ?? `flash ${failed ? 'error' : 'info'}`} role={failed ? 'alert' : 'status'}>
      {LIVE.includes(phase) && <AutoRefresh seconds={phase === 'held' ? 30 : 5} />}
      {phase === 'requested' && (
        <>
          <strong>Votre rédaction démarre.</strong> Les premiers posts arrivent dans quelques minutes. Vous pouvez quitter cette page : vous serez prévenu à la fin.
        </>
      )}
      {phase === 'running' && (
        <>
          <strong>L’IA rédige vos posts.</strong> {postsInRun > 0 && `${postsReady(postsInRun)} `}Vous pouvez quitter cette page : vous serez prévenu à la fin.
        </>
      )}
      {phase === 'retrying' && (
        <>
          <strong>L’IA est momentanément indisponible.</strong> {retryAt === null ? 'Un nouvel essai va partir' : `Nouvel essai automatique ${retryLabel(retryAt)}`}. Vos sujets sont conservés.
        </>
      )}
      {phase === 'held' && (
        <>
          <strong>Votre rédaction est retardée.</strong> Elle repartira seule dès que le service sera rétabli : vous n’avez rien à refaire.
        </>
      )}
      {failed && (
        <>
          <strong>La rédaction n’a pas abouti malgré plusieurs essais.</strong> {canRelaunch ? 'Vos sujets sont conservés : relancez-la en un clic.' : 'Vos sujets sont conservés : un administrateur ou un éditeur peut la relancer.'}
        </>
      )}
    </p>
  );
}
