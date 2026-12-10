import { TEAM_GOAL_MAX, type TeamActivity, teamActivity } from '@posts-auto/services';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { database } from '../../../../server/context.ts';
import { leaderboardOptInAction, teamGoalAction } from '../equipe-actions.ts';

const dayMonth = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', timeZone: 'UTC' });
const monthName = new Intl.DateTimeFormat('fr-FR', { month: 'long', timeZone: 'UTC' });

/**
 * M11 (décision D5) : les chiffres de l'équipe pour tous ; le classement ne montre que les
 * volontaires, et seulement à partir de deux. Remis à zéro chaque trimestre. Le défi du mois
 * est un objectif commun : personne n'y est compté à part.
 */
export async function TeamQuarter({ userId, workspaceId, now }: { userId: string; workspaceId: string; now: Date }) {
  const activity = await teamActivity(database(), userId, workspaceId, now);
  if (activity.holders === 0) return null;
  return (
    <section id="equipe" aria-labelledby="equipe-titre">
      <h2 id="equipe-titre">L’équipe depuis le {dayMonth.format(new Date(`${activity.quarterStart}T00:00:00Z`))}</h2>
      <ul className="stat-tiles">
        <li>
          <strong>{activity.published}</strong> {activity.published > 1 ? 'posts publiés' : 'post publié'}
        </li>
        <li>
          <strong>
            {activity.activeHolders} / {activity.holders}
          </strong>{' '}
          personnes ont publié sur leur profil
        </li>
        {activity.streakWeeks > 1 && (
          <li>
            <strong>{activity.streakWeeks}</strong> semaines d’affilée
          </li>
        )}
      </ul>

      <TeamChallengeBlock workspaceId={workspaceId} challenge={activity.challenge} />

      {activity.leaderboard.length > 0 && (
        <>
          <h3>Classement des volontaires</h3>
          <ol>
            {activity.leaderboard.map((row) => (
              <li key={row.name}>
                {row.me ? <strong>{row.name} (vous)</strong> : row.name} : {row.published} {row.published > 1 ? 'posts' : 'post'}
              </li>
            ))}
          </ol>
        </>
      )}

      {activity.me.isHolder && (
        <form action={leaderboardOptInAction.bind(null, workspaceId)} className="stack">
          <p className="hint">
            {activity.me.optedIn
              ? 'Vous figurez dans le classement de l’équipe, remis à zéro chaque trimestre.'
              : 'Le classement ne montre que les personnes qui le souhaitent. Seuls comptent les posts publiés, jamais les statistiques de votre profil.'}
          </p>
          <input type="hidden" name="classement" value={activity.me.optedIn ? 'non' : 'oui'} />
          <SubmitButton>{activity.me.optedIn ? 'Ne plus apparaître dans le classement' : 'Apparaître dans le classement'}</SubmitButton>
        </form>
      )}
    </section>
  );
}

function TeamChallengeBlock({ workspaceId, challenge }: { workspaceId: string; challenge: TeamActivity['challenge'] }) {
  const { target, published, daysLeft, canEdit } = challenge;
  if (target === null && !canEdit) return null;
  const month = monthName.format(new Date(`${challenge.monthStart}T00:00:00Z`));
  const form = (
    <form action={teamGoalAction.bind(null, workspaceId)} className="stack">
      <label htmlFor="defi-objectif">Posts publiés sur les profils de l’équipe, chaque mois</label>
      <input id="defi-objectif" name="objectif" type="number" inputMode="numeric" min={1} max={TEAM_GOAL_MAX} required defaultValue={target ?? challenge.suggested} />
      <p className="actions">
        <SubmitButton>{target === null ? 'Lancer le défi' : 'Enregistrer'}</SubmitButton>
        {target !== null && (
          <SubmitButton name="retirer" value="1" className="link" formNoValidate>
            Retirer le défi
          </SubmitButton>
        )}
      </p>
    </form>
  );
  return (
    <div id="defi" className="stack">
      <h3>Défi du mois</h3>
      {target === null ? (
        <>
          <p className="hint">Un objectif commun pour l’équipe, renouvelé chaque mois. Personne n’y est compté à part.</p>
          {form}
        </>
      ) : (
        <>
          <p>
            <progress value={Math.min(published, target)} max={target} aria-label={`Défi de ${month}`} />{' '}
            <strong>
              {published} / {target}
            </strong>{' '}
            {target > 1 ? 'posts publiés' : 'post publié'} sur les profils de l’équipe en {month}.{' '}
            {published >= target ? 'Défi relevé.' : daysLeft > 1 ? `Encore ${daysLeft} jours.` : 'Dernier jour.'}
          </p>
          {canEdit && (
            <details>
              <summary>Modifier le défi</summary>
              {form}
            </details>
          )}
        </>
      )}
    </div>
  );
}
