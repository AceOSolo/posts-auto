import { isManagedByAgency, monthlyOverview, valueSummary } from '@posts-auto/services';
import Link from 'next/link';
import { Suspense } from 'react';
import { database } from '../../server/context.ts';
import styles from './accueil.module.css';
import { ProfileTotals } from './profile-figures.tsx';
import { reportEmailAction } from './tableau/[workspaceId]/actions.ts';

const number = new Intl.NumberFormat('fr-FR');

/** SUI-03 à SUI-06 : en pied d'accueil, les chiffres LinkedIn du mois, les enseignements, les rapports et l'export. */
export async function MonthlyStats({ userId, workspaceId, workspaceName, now }: { userId: string; workspaceId: string; workspaceName: string | null; now: Date }) {
  const db = database();
  const monthly = await monthlyOverview(db, userId, workspaceId, now);
  const value = await valueSummary(db, userId, workspaceId, now);
  const agencyContact = !monthly.statsIncluded && (await isManagedByAgency(db, userId, workspaceId));
  const { totals } = monthly;
  const profilesUnavailable = (totals.profilesUnavailable ?? 0) > 0;

  return (
    <section id="statistiques" aria-labelledby="statistiques-titre" className={styles.monthly}>
      {/* M7 : ce que Rostra a fait pour l'espace, en données du service. */}
      {value.publishedTotal > 0 && (
        <>
          <h2 id="regularite-titre">Votre régularité</h2>
          <ul className={styles.stats} aria-labelledby="regularite-titre">
            {value.streakWeeks > 0 && (
              <li>
                <strong>{value.streakWeeks}</strong> {value.streakWeeks > 1 ? 'semaines d’affilée' : 'semaine'} avec au moins un post publié
              </li>
            )}
            <li>
              <strong>{number.format(value.publishedTotal)}</strong> {value.publishedTotal > 1 ? 'posts publiés' : 'post publié'}
            </li>
            <li>
              <strong>≈ {number.format(value.hoursSaved)} h</strong> de rédaction évitées
            </li>
          </ul>
          <p className="hint">Estimation : {value.minutesPerPost} minutes de rédaction par post publié.</p>
        </>
      )}
      <h2 id="statistiques-titre">
        Statistiques LinkedIn du mois{workspaceName !== null && <span className={styles.monthlyName}> · {workspaceName}</span>}
      </h2>
      {agencyContact ? (
        <p className="muted">Les statistiques LinkedIn ne sont pas activées pour cet espace.</p>
      ) : !monthly.statsIncluded ? (
        <p className="muted">
          Les statistiques LinkedIn sont comprises dans les formules Pro et Agence.
          {monthly.canManage && (
            <>
              {' '}
              <Link href={`/abonnement/${workspaceId}`}>Voir les formules</Link>
            </>
          )}
        </p>
      ) : totals.withStats === 0 ? (
        <p className="muted">{profilesUnavailable ? 'Pas de statistiques de page ce mois-ci. Les chiffres des profils sont lus en direct sur LinkedIn, ci-dessous.' : 'Pas encore de statistiques ce mois-ci : elles arrivent quelques jours après la publication.'}</p>
      ) : (
        <ul className={styles.stats}>
          <li>
            <strong>{number.format(totals.impressions)}</strong> impressions
          </li>
          <li>
            <strong>{number.format(totals.reactions)}</strong> réactions
          </li>
          <li>
            <strong>{number.format(totals.comments)}</strong> commentaires
          </li>
          <li>
            <strong>{number.format(totals.shares)}</strong> partages
          </li>
        </ul>
      )}
      {totals.withStats > 0 && profilesUnavailable && <p className="hint">Ces chiffres portent sur les pages. Ceux des profils sont lus en direct sur LinkedIn, ci-dessous.</p>}
      {/* M5 (D1) : chiffres des profils lus en direct, sans faire attendre l'accueil. */}
      {monthly.statsIncluded && !agencyContact && (
        <Suspense fallback={<p className="hint">Lecture des chiffres de LinkedIn…</p>}>
          <ProfileTotals userId={userId} workspaceId={workspaceId} />
        </Suspense>
      )}
      {monthly.followers.map((f) => (
        <p key={f.name}>
          Abonnés de {f.name} : {f.start} → {f.end}
        </p>
      ))}
      {monthly.statsIncluded && (
        <>
          <h3>Enseignements du mois dernier</h3>
          {monthly.lastInsights === null || monthly.lastInsights.insights.length === 0 ? (
            <p className="muted">Pas encore assez de posts mesurés ou de décisions pour tirer un enseignement fiable.</p>
          ) : (
            <>
              <ul className={styles.insights}>
                {monthly.lastInsights.insights.map((i) => (
                  <li key={i.title}>
                    <strong>{i.title}</strong> · {i.detail}
                  </li>
                ))}
              </ul>
              <p className="hint">Ces enseignements sont transmis à la rédaction du mois en cours.</p>
            </>
          )}
        </>
      )}
      <div className={styles.downloads}>
        <a href={`/tableau/${workspaceId}/export`} download>
          Exporter tous les posts (Excel)
        </a>
        {monthly.reportsIncluded && (
          <>
            <a href={`/tableau/${workspaceId}/rapport`} download>
              Rapport PDF du mois
            </a>
            <a href={`/tableau/${workspaceId}/rapport?mois=precedent`} download>
              Rapport du mois dernier
            </a>
            {/* M7 : bilan trimestriel à montrer à la direction, valeur médiatique des pages au choix. */}
            <form action={`/tableau/${workspaceId}/bilan`} method="get">
              <label className="check">
                <input type="checkbox" name="valeur" value="oui" /> Bilan avec la valeur médiatique des pages
              </label>
              <button type="submit" name="trimestre" value="en-cours" className="link">
                Bilan du trimestre (PDF)
              </button>
              <button type="submit" name="trimestre" value="precedent" className="link">
                Bilan du trimestre dernier
              </button>
            </form>
          </>
        )}
        {/* SUI-05 : rapport mensuel par e-mail. */}
        {monthly.canManage && monthly.reportsIncluded && (
          <form action={reportEmailAction.bind(null, workspaceId, !monthly.reportByEmail)}>
            <button type="submit" className="link">
              {monthly.reportByEmail ? 'Ne plus recevoir le rapport chaque mois' : 'Recevoir le rapport PDF chaque mois par e-mail'}
            </button>
          </form>
        )}
      </div>
    </section>
  );
}
