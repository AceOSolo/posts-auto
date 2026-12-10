import { SUPPORT_TOPICS, listFailedGenerations, listOpenSupportRequests, listPublicationsInError, supervision } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Flash } from '../../../../components/flash.tsx';
import { requireAdmin } from '../../../../server/admin.ts';
import { database } from '../../../../server/context.ts';
import { markSupportRequestHandledAction, relaunchGenerationAction, retryPublicationAction } from '../actions.ts';

export const metadata: Metadata = { title: 'Supervision' };
export const dynamic = 'force-dynamic';

const date = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const eur = (n: number) => `${n.toFixed(2).replace('.', ',')} €`;

/** ADM-03 : files de travail, erreurs LinkedIn, connexions, coûts de l'IA. */
export default async function SupervisionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const adminId = await requireAdmin();
  const { message } = await searchParams;
  const now = new Date();
  const s = await supervision(database(), adminId, now);
  const publications = await listPublicationsInError(database(), adminId, now);
  const generations = await listFailedGenerations(database(), adminId, now);
  const requests = await listOpenSupportRequests(database(), adminId);
  return (
    <>
      <h1>Supervision</h1>
      <Flash code={message} />
      {s.aiHold !== null && (
        <p className="flash error" role="alert">
          <strong>{s.aiHold.reason === 'auth' ? 'Clé du fournisseur d’IA refusée.' : 'Plafond de dépenses de l’IA atteint.'}</strong> Rédactions, demandes, reprises et visuels attendent depuis le{' '}
          {date.format(s.aiHold.since)}. Prochain essai le {date.format(s.aiHold.until)}. Rien n’est perdu : tout repartira seul une fois le problème réglé.
        </p>
      )}

      {/* M14 : messages du formulaire de contact. La réponse se fait par e-mail ; ici, on classe. */}
      <section aria-labelledby="demandes-support">
        <h2 id="demandes-support">Demandes de support</h2>
        {requests.length === 0 ? (
          <p className="muted">Aucune demande en attente.</p>
        ) : (
          <ul className="cards">
            {requests.map((r) => (
              <li key={r.id} className="card stack">
                <p>
                  <strong>{SUPPORT_TOPICS[r.topic]}</strong> · <Link href={`/admin/organisations/${r.orgId}`}>{r.orgName}</Link> · {r.workspaceName} · {r.fromName ?? r.fromEmail} (
                  <a href={`mailto:${r.fromEmail}`}>{r.fromEmail}</a>) · {date.format(r.createdAt)}
                </p>
                <p style={{ whiteSpace: 'pre-wrap' }}>{r.message}</p>
                <form action={markSupportRequestHandledAction.bind(null, r.id)} className="inline-fields">
                  <button type="submit">Classer : réponse envoyée</button>
                </form>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="a-relancer">
        <h2 id="a-relancer">À relancer</h2>
        <h3>Publications en erreur</h3>
        {publications.length === 0 ? (
          <p className="muted">Aucune publication en erreur.</p>
        ) : (
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Publications en erreur, tableau défilable horizontalement">
            <table>
              <thead>
                <tr>
                  <th scope="col">Organisation</th>
                  <th scope="col">Espace</th>
                  <th scope="col">Compte</th>
                  <th scope="col">Créneau</th>
                  <th scope="col">Erreur</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {publications.map((p) => (
                  <tr key={p.postId}>
                    <th scope="row">
                      <Link href={`/admin/organisations/${p.orgId}`}>{p.orgName}</Link>
                    </th>
                    <td>{p.workspaceName}</td>
                    <td>{p.accountName}</td>
                    <td>{date.format(p.scheduledAt)}</td>
                    <td>{p.error?.slice(0, 200) ?? '—'}</td>
                    <td>
                      {p.blockedBy ?? (
                        <form action={retryPublicationAction.bind(null, p.postId)} className="inline-fields">
                          <button type="submit">Relancer</button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <h3>Rédactions en échec</h3>
        {generations.length === 0 ? (
          <p className="muted">Aucune rédaction en échec.</p>
        ) : (
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Rédactions en échec, tableau défilable horizontalement">
            <table>
              <thead>
                <tr>
                  <th scope="col">Organisation</th>
                  <th scope="col">Espace</th>
                  <th scope="col">Échec</th>
                  <th scope="col">Erreur</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {generations.map((g) => (
                  <tr key={g.workspaceId}>
                    <th scope="row">
                      <Link href={`/admin/organisations/${g.orgId}`}>{g.orgName}</Link>
                    </th>
                    <td>{g.workspaceName}</td>
                    <td>{date.format(g.failedAt)}</td>
                    <td>{g.error?.slice(0, 200) ?? '—'}</td>
                    <td>
                      {g.blockedBy ?? (
                        <form action={relaunchGenerationAction.bind(null, g.workspaceId)} className="inline-fields">
                          <button type="submit">Relancer</button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="files">
        <h2 id="files">Files de travail</h2>
        <ul className="stat-tiles">
          <li>
            <strong>{s.generation.running}</strong> rédaction{s.generation.running > 1 ? 's' : ''} en cours
            {s.generation.oldestRunningAt && <> (depuis {date.format(s.generation.oldestRunningAt)})</>}
          </li>
          <li>
            <strong>{s.generation.doneLast24h}</strong> rédactions terminées (24 h)
          </li>
          <li>
            <strong>{s.generation.failedLast7d}</strong> rédactions en échec (7 jours)
          </li>
          <li>
            <strong>{s.requests.waiting}</strong> demande{s.requests.waiting > 1 ? 's' : ''} en attente
            {s.requests.oldestAt && <> (la plus ancienne : {date.format(s.requests.oldestAt)})</>}
          </li>
          <li>
            <strong>{s.visuals.waiting}</strong> visuels à refaire · <strong>{s.visuals.failed}</strong> en échec
          </li>
        </ul>
        <h3>Publication</h3>
        <ul className="stat-tiles">
          <li>
            <strong>{s.publication.late}</strong> post{s.publication.late > 1 ? 's' : ''} validé{s.publication.late > 1 ? 's' : ''} en retard (plus de 10 min)
          </li>
          <li>
            <strong>{s.publication.publishing}</strong> en cours de publication
          </li>
          <li>
            <strong>{s.publication.inError}</strong> en erreur
          </li>
          <li>
            <strong>{s.publication.publishedLast24h}</strong> publiés (24 h)
          </li>
        </ul>
      </section>

      <section aria-labelledby="erreurs">
        <h2 id="erreurs">Erreurs LinkedIn par type (7 jours)</h2>
        {s.linkedinErrors.length === 0 ? (
          <p className="muted">Aucune erreur.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th scope="col">Type</th>
                <th scope="col">Nombre</th>
                <th scope="col">Dernière</th>
              </tr>
            </thead>
            <tbody>
              {s.linkedinErrors.map((e) => (
                <tr key={e.code}>
                  <th scope="row">{e.code}</th>
                  <td>{e.count}</td>
                  <td>{date.format(e.lastAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {s.recentFailures.length > 0 && (
          <>
            <h3>Derniers échecs de rédaction et de visuel</h3>
            <ul>
              {s.recentFailures.map((f, i) => (
                <li key={`${f.at.toISOString()}-${i}`}>
                  {date.format(f.at)} · {f.orgName} · {f.workspaceName} · {f.what} : {f.error.slice(0, 200)}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section aria-labelledby="connexions">
        <h2 id="connexions">Connexions LinkedIn</h2>
        <p>
          {s.accounts.expiring} expirent bientôt · {s.accounts.expired} expirées · {s.accounts.revoked} déconnectées · {s.accounts.paused} en pause
        </p>
        {s.expiredAccounts.length > 0 && (
          <ul>
            {s.expiredAccounts.map((a, i) => (
              <li key={`${a.orgName}-${a.accountName}-${i}`}>
                {a.orgName} · {a.workspaceName} · {a.accountName} : {a.status === 'expired' ? 'expirée' : 'expire bientôt'} (depuis {date.format(a.since)})
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="couts">
        <h2 id="couts">Coûts de l’IA par fournisseur</h2>
        <table>
          <thead>
            <tr>
              <th scope="col">Fournisseur</th>
              <th scope="col">Type</th>
              <th scope="col">Appels ce mois</th>
              <th scope="col">Images ce mois</th>
              <th scope="col">Coût ce mois</th>
              <th scope="col">Coût le mois dernier</th>
            </tr>
          </thead>
          <tbody>
            {s.aiCosts.map((c) => (
              <tr key={`${c.provider}-${c.kind}`}>
                <th scope="row">{c.provider}</th>
                <td>{c.kind === 'image' ? 'images' : 'texte'}</td>
                <td>{c.calls}</td>
                <td>{c.kind === 'image' ? c.units : '—'}</td>
                <td>{eur(c.costEurThisMonth)}</td>
                <td>{eur(c.costEurLastMonth)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
