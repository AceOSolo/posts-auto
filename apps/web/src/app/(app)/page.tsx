import type { PostStatus } from '@posts-auto/core';
import { type PostCard, type PublishedPost, hasConnectedProfile, listMyPosts, listMyPublishedPosts, listMyWorkspaces, pendingOnboardings, shouldOfferProfile } from '@posts-auto/services';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { AutoSubmitSelect } from '../../components/auto-submit-select.tsx';
import { Flash } from '../../components/flash.tsx';
import decision from '../../components/post-decision.module.css';
import { PostPreview } from '../../components/post-preview.tsx';
import { StatusBadge } from '../../components/status-badge.tsx';
import { SubmitOnce } from '../../components/submit-once.tsx';
import { database } from '../../server/context.ts';
import { requireUserId } from '../../server/session.ts';
import { validateAction } from './posts/actions.ts';
import page from './posts/post-page.module.css';

export const metadata: Metadata = { title: 'Mes posts' };
export const dynamic = 'force-dynamic';

const GROUPS: { title: string; statuses: readonly PostStatus[]; empty: string }[] = [
  { title: 'À valider', statuses: ['a_valider'], empty: 'Rien à valider pour le moment.' },
  { title: 'Erreurs de publication', statuses: ['erreur'], empty: '' },
  { title: 'Validés, prêts à partir', statuses: ['valide', 'en_publication'], empty: 'Aucun post validé en attente de départ.' },
  { title: 'En cours de reprise', statuses: ['modif', 'refuse'], empty: '' },
];

/** Plusieurs clients dans la file : chaque post dit à qui il appartient. */
function ClientName({ post, shown }: { post: PostCard; shown: boolean }) {
  return shown ? <p className="muted">{post.workspaceName}</p> : null;
}

/** Un post qui attend une décision : l'aperçu et les trois décisions. */
function Card({ post, showClient, clientFilter }: { post: PostCard; showClient: boolean; clientFilter: string | null }) {
  return (
    <li className={`card ${page.listCard}`}>
      <ClientName post={post} shown={showClient} />
      <p className="departure">{post.departure}</p>
      <PostPreview accountName={post.accountName} accountKind={post.accountKind} body={post.body} media={post.media} firstComment={post.firstComment} />
      <div className={decision.bar}>
        {post.visualReview !== null || post.visualRequest !== null ? (
          <Link href={`/posts/${post.id}#image-a-revoir`} className={`button primary ${decision.action} ${decision.validate}`}>
            {post.visualRequest === 'pending' ? 'Voir le visuel en préparation' : 'Revoir l’image'}
          </Link>
        ) : (
          <form action={validateAction.bind(null, post.id)}>
            <input type="hidden" name="retour" value="liste" />
            {clientFilter !== null && <input type="hidden" name="client" value={clientFilter} />}
            <input type="hidden" name="contenu" value={post.contentStamp} />
            <SubmitOnce className={`primary ${decision.action} ${decision.validate}`} disabled={post.hasBlockingMarkers}>
              Valider
            </SubmitOnce>
          </form>
        )}
        <Link href={`/posts/${post.id}?action=modifier#decision`} className={`button ${decision.action} ${decision.modify}`}>
          Modifier
        </Link>
        <Link href={`/posts/${post.id}?action=refuser#decision`} className={`button ${decision.action} ${decision.refuse}`}>
          Refuser
        </Link>
      </div>
      {post.hasBlockingMarkers && <p className="hint">Ce post contient un passage à compléter avant validation.</p>}
      {post.visualRequest === 'pending' && <p className="hint">Nouveau visuel en préparation : la validation sera possible dès qu’il sera prêt.</p>}
      {post.visualRequest === 'held' && <p className="hint">Préparation du visuel suspendue : gardez l’image ou revenez plus tard.</p>}
      {post.visualRequest === 'failed' && <p className="hint">Le nouveau visuel n’a pas pu être préparé : réessayez ou gardez l’image.</p>}
      {post.visualRequest === null && post.visualReview !== null && <p className="hint">{post.visualReview.textChanged ? 'L’image reprend encore l’ancien texte : refaites-la ou gardez-la.' : 'L’image a un défaut à vérifier avant de valider.'}</p>}
    </li>
  );
}

/** Un post qui ne demande rien pour l'instant : une ligne suffit. */
function Row({ post, showClient }: { post: PostCard; showClient: boolean }) {
  return (
    <li className="card">
      <div className={page.row}>
        <div className={page.rowText}>
          <ClientName post={post} shown={showClient} />
          <p>
            <strong>{post.accountName}</strong> <StatusBadge status={post.status} />
          </p>
          <p>{post.departure}</p>
          <p className={page.excerpt}>{post.body}</p>
        </div>
        <Link href={`/posts/${post.id}`} className="button">
          Voir le détail
        </Link>
      </div>
      {post.lastError && <p className="flash error">{post.lastError}</p>}
    </li>
  );
}

/** Un post parti : où il est, et le lien pour le retrouver sur LinkedIn. */
function PublishedRow({ post }: { post: PublishedPost }) {
  return (
    <li className="card">
      <div className={page.row}>
        <div className={page.rowText}>
          <p>
            <strong>{post.accountName}</strong> <StatusBadge status={post.status} />
          </p>
          <p>{post.departure}</p>
          <p className={page.excerpt}>{post.body}</p>
        </div>
        {post.url !== null ? (
          <a href={post.url} target="_blank" rel="noopener noreferrer" className="button">
            Voir sur LinkedIn
          </a>
        ) : (
          <Link href={`/posts/${post.id}`} className="button">
            Voir le détail
          </Link>
        )}
      </div>
    </li>
  );
}

/** VAL-01 : l'espace du titulaire, pensé pour le téléphone, trié par heure de départ. */
export default async function MyPostsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const userId = await requireUserId();
  const { message, client } = await searchParams;
  const allPosts = await listMyPosts(database(), userId, new Date());
  const [workspaces, connected, onboardings, allPublished] = await Promise.all([
    listMyWorkspaces(database(), userId),
    hasConnectedProfile(database(), userId),
    pendingOnboardings(database(), userId),
    listMyPublishedPosts(database(), userId, new Date()),
  ]);
  // Matrice 3.3 : un lecteur ne connecte pas de compte, on ne le lui propose pas.
  const piloted = workspaces.filter((workspace) => workspace.role !== 'viewer');
  const rememberedId = (await cookies()).get('rostra_espace')?.value;
  const firstWorkspace = piloted.find((workspace) => workspace.id === rememberedId) ?? piloted[0];
  // X2-03, X2-05 : ni le validateur d'une page, ni l'agence sur l'espace de son client.
  const offerProfile = !connected && firstWorkspace !== undefined && (await shouldOfferProfile(database(), userId, firstWorkspace.id));
  const pilots = firstWorkspace?.role === 'admin' || firstWorkspace?.role === 'editor';
  // Plusieurs clients dans la file : leur nom sur chaque post, et un filtre. Un seul : rien ne change.
  const clients = [...new Map(allPosts.map((post) => [post.workspaceId, post.workspaceName])).entries()].map(([id, name]) => ({ id, name, toValidate: allPosts.filter((post) => post.workspaceId === id && post.status === 'a_valider').length })).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  const severalClients = clients.length > 1;
  const clientFilter = severalClients && typeof client === 'string' && clients.some((c) => c.id === client) ? client : null;
  const posts = clientFilter === null ? allPosts : allPosts.filter((post) => post.workspaceId === clientFilter);
  const published = clientFilter === null ? allPublished : allPublished.filter((post) => post.workspaceId === clientFilter);

  return (
    <>
      <h1>Mes posts</h1>
      <Flash code={message} />
      {severalClients && (
        <form method="get" className="inline">
          <label htmlFor="client">Client affiché</label>{' '}
          <AutoSubmitSelect id="client" name="client" defaultValue={clientFilter ?? ''}>
            <option value="">Tous les clients ({allPosts.filter((post) => post.status === 'a_valider').length} à valider)</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.toValidate} à valider)
              </option>
            ))}
          </AutoSubmitSelect>
          <noscript>
            <button type="submit">Filtrer</button>
          </noscript>
        </form>
      )}
      {/* ONB-08 : « prêt à publier » tant que l'assistant de démarrage n'est pas terminé. */}
      {onboardings.map((o) => (
        <p key={o.workspaceId} className="card onboarding-indicator">
          <strong>
            {o.workspaceName} : démarrage, {o.doneCount} étape{o.doneCount > 1 ? 's' : ''} sur {o.total}
          </strong>
          <progress value={o.doneCount} max={o.total} aria-label={`Démarrage : ${o.doneCount} étapes sur ${o.total}`} />
          <Link href={`/demarrage/${o.workspaceId}`}>Continuer le démarrage</Link>
        </p>
      ))}
      {/* Pendant le démarrage, son encart suffit : une seule chose à faire à la fois. */}
      {!connected && firstWorkspace && onboardings.length === 0 && (pilots || offerProfile) && (
        <p className="card">
          {/* La com' pilote : son profil personnel reste une option, pas sa première tâche. */}
          {pilots ? (
            <>
              {piloted.length > 1 ? (
                <>
                  Vous pilotez la communication de {piloted.length} espaces. <Link href={`/planning/${firstWorkspace.id}`}>Ouvrir le planning de {firstWorkspace.name}</Link>.
                </>
              ) : (
                <>
                  Vous pilotez la communication de {firstWorkspace.name} depuis le <Link href={`/planning/${firstWorkspace.id}`}>planning</Link>.
                </>
              )}
              {offerProfile && (
                <>
                  {' '}
                  Pour publier aussi en votre nom, <Link href={`/comptes/${firstWorkspace.id}/connecter`}>connectez votre profil LinkedIn</Link>.
                </>
              )}
            </>
          ) : (
            <>
              Pour que des posts puissent partir sur votre profil, connectez-le à LinkedIn (une minute, une seule fois).{' '}
              <Link href={`/comptes/${firstWorkspace.id}/connecter`}>Connecter mon profil LinkedIn</Link>
            </>
          )}
        </p>
      )}
      {GROUPS.map((group) => {
        const items = posts.filter((post) => group.statuses.includes(post.status));
        if (items.length === 0 && group.empty === '') return null;
        return (
          <section key={group.title} aria-labelledby={`g-${group.statuses[0]}`}>
            <div className={page.groupHead}>
              <h2 id={`g-${group.statuses[0]}`}>
                {group.title} <span className="count">{items.length}</span>
              </h2>
              {group.statuses[0] === 'a_valider' && items.length > 1 && (
                <Link href={`/posts/${items[0]?.id}`} className="button">
                  Les traiter un par un
                </Link>
              )}
            </div>
            {items.length === 0 ? (
              <p className="muted">{group.empty}</p>
            ) : (
              <ul className="cards">
                {items.map((post) =>
                  post.status === 'a_valider' ? (
                    <Card key={post.id} post={post} showClient={severalClients && clientFilter === null} clientFilter={clientFilter} />
                  ) : (
                    <Row key={post.id} post={post} showClient={severalClients && clientFilter === null} />
                  ),
                )}
              </ul>
            )}
          </section>
        );
      })}
      {published.length > 0 && (
        <details>
          <summary>
            Publiés <span className="count">{published.length}</span>
          </summary>
          <ul className="cards">
            {published.map((post) => (
              <PublishedRow key={post.id} post={post} />
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
