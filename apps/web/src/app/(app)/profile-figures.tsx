import { type ProfileFiguresResult, PROFILE_STATS_DAYS, liveProfileFigures, liveProfileTotals } from '@posts-auto/services';
import { database, linkedinCommunityApi, linkedinStats, tokenCipher } from '../../server/context.ts';
import styles from './accueil.module.css';

/**
 * M5, décision D1 : statistiques des profils lues en direct sur LinkedIn, jamais enregistrées.
 * Affichées dans un <Suspense> : la page s'ouvre sans attendre LinkedIn.
 */
const number = new Intl.NumberFormat('fr-FR');
const shown = (value: number | null) => (value === null ? '—' : number.format(value));
const day = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', timeZone: 'Europe/Paris' });

/** Pourquoi rien n'est affiché, dit simplement ; null quand il n'y a rien à dire. */
function reason(result: ProfileFiguresResult, managedByAgency = false): string | null {
  switch (result.status) {
    case 'ok':
    case 'hidden':
      return null;
    case 'not_included':
      return managedByAgency ? 'Les statistiques LinkedIn ne sont pas activées pour ce compte.' : 'Les statistiques LinkedIn sont comprises dans les formules Pro et Agence.';
    case 'reconnect':
      return 'Reconnectez ce profil à LinkedIn pour lire ses statistiques.';
    case 'permission':
      return linkedinCommunityApi()
        ? 'Reconnectez ce profil à LinkedIn pour autoriser la lecture de ses statistiques.'
        : 'Les statistiques des profils seront affichées dès que LinkedIn aura ouvert l’accès.';
    case 'unavailable':
      return 'LinkedIn ne donne pas ces chiffres pour le moment. Réessayez plus tard.';
  }
}

async function read<T>(load: (deps: { stats: ReturnType<typeof linkedinStats>; cipher: NonNullable<ReturnType<typeof tokenCipher>> }) => Promise<T>, fallback: T): Promise<T> {
  const cipher = tokenCipher();
  return cipher === null ? fallback : load({ stats: linkedinStats(), cipher });
}

/** Fiche du compte : résultats du profil, réservés au titulaire et à ses délégués. */
export async function ProfileFigures({ userId, accountId, managedByAgency }: { userId: string; accountId: string; managedByAgency: boolean }) {
  const result = await read((deps) => liveProfileFigures(database(), deps, userId, accountId, new Date()), { status: 'unavailable' } as ProfileFiguresResult);
  if (result.status !== 'ok') {
    const text = reason(result, managedByAgency);
    return text === null ? null : <p className="muted">{text}</p>;
  }
  return (
    <>
      <ul className={styles.stats}>
        <li>
          <strong>{shown(result.totals?.impressions ?? null)}</strong> impressions
        </li>
        <li>
          <strong>{shown(result.totals?.membersReached ?? null)}</strong> personnes atteintes
        </li>
      </ul>
      <p className="hint">Sur les {PROFILE_STATS_DAYS} derniers jours, tous les posts du profil compris.</p>
      {result.posts.length > 0 && (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Chiffres des derniers posts, tableau défilable horizontalement">
          <table>
            <caption className="visually-hidden">Chiffres des derniers posts publiés par Rostra</caption>
            <thead>
              <tr>
                <th scope="col">Post</th>
                <th scope="col">Publié le</th>
                <th scope="col">Impressions</th>
                <th scope="col">Réactions</th>
              </tr>
            </thead>
            <tbody>
              {result.posts.map((post) => (
                <tr key={post.postId}>
                  <th scope="row">{post.url === null ? post.excerpt || 'Post' : <a href={post.url} target="_blank" rel="noreferrer">{post.excerpt || 'Post'}</a>}</th>
                  <td>{day.format(post.publishedAt)}</td>
                  <td>{shown(post.impressions)}</td>
                  <td>{shown(post.reactions)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">Chiffres lus en direct sur LinkedIn et visibles seulement du titulaire et de ses délégués. LinkedIn n’autorise pas à les conserver : ils n’entrent ni dans l’export ni dans le rapport mensuel.</p>
    </>
  );
}

/** Accueil : impressions et personnes atteintes des profils que la personne peut voir. */
export async function ProfileTotals({ userId, workspaceId }: { userId: string; workspaceId: string }) {
  const profiles = await read((deps) => liveProfileTotals(database(), deps, userId, workspaceId, new Date()), []);
  if (profiles.length === 0 || profiles.every((p) => p.result.status === 'not_included')) return null;
  const several = profiles.length > 1;
  return (
    <>
      <h3>{several ? 'Vos profils LinkedIn' : 'Votre profil LinkedIn'}, {PROFILE_STATS_DAYS} derniers jours</h3>
      {profiles.map(({ accountId, name, result }) => (
        <div key={accountId}>
          {several && (
            <p>
              <strong>{name}</strong>
            </p>
          )}
          {result.status === 'ok' ? (
            <ul className={styles.stats}>
              <li>
                <strong>{shown(result.totals?.impressions ?? null)}</strong> impressions
              </li>
              <li>
                <strong>{shown(result.totals?.membersReached ?? null)}</strong> personnes atteintes
              </li>
            </ul>
          ) : (
            <p className="muted">{reason(result)}</p>
          )}
        </div>
      ))}
      <p className="hint">Lus en direct sur LinkedIn, visibles seulement du titulaire et de ses délégués.</p>
    </>
  );
}
