import { ForbiddenError, NotFoundError, ORG_CLOSURE_GRACE_DAYS, WORKSPACE_DELETION_GRACE_DAYS, WORKSPACE_NAME_MAX, listOrgWorkspaces, mfaStatus, orgErasureStatus, ownershipCandidates, whiteLabelSettings } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../components/flash.tsx';
import { database } from '../../../../server/context.ts';
import { requireUserId } from '../../../../server/session.ts';
import {
  cancelOrgClosureAction,
  cancelWorkspaceDeletionAction,
  createWorkspaceAction,
  requestOrgClosureAction,
  requestWorkspaceDeletionAction,
  transferOwnershipAction,
  whiteLabelAction,
  whiteLabelBrandAction,
} from '../actions.ts';

export const metadata: Metadata = { title: 'Espaces' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const longDate = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });

/** Espaces de l'organisation ; pour une agence, un espace par client (section 3.1). */
export default async function WorkspacesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  // C'est ici qu'on annule une fermeture : la page reste ouverte en toutes circonstances.
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  let data;
  let erasure;
  let candidates;
  try {
    [data, erasure, candidates] = await Promise.all([listOrgWorkspaces(database(), userId, workspaceId), orgErasureStatus(database(), userId, workspaceId), ownershipCandidates(database(), userId, workspaceId)]);
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ForbiddenError) notFound();
    throw error;
  }
  const agency = data.orgKind === 'agence';
  const current = data.workspaces.find((w) => w.id === workspaceId);
  const remaining = data.workspaces.filter((w) => w.deletionDueAt === null).length;
  const mfaOverdue = (await mfaStatus(database(), userId, new Date())).overdue;
  // M12 : le nom, la couleur et le logo vus par les clients, pour le propriétaire d'une agence.
  const brand = agency ? await whiteLabelSettings(database(), userId, workspaceId).catch(() => null) : null;

  return (
    <>
      <h1>
        {agency ? 'Clients' : 'Espaces'} · {data.orgName}
      </h1>
      <Flash code={message} />
      {erasure.closureDueAt !== null && (
        <section className="notice" role="status">
          <p>La rédaction et la publication sont arrêtées. Toutes les données de l’organisation seront définitivement supprimées à la date annoncée.</p>
          <form action={cancelOrgClosureAction.bind(null, workspaceId)}>
            <button type="submit" className="primary">
              Annuler la fermeture
            </button>
          </form>
        </section>
      )}
      {erasure.retention !== null && (
        <section className="notice" role="status">
          <p>
            {erasure.retention.reason === 'essai' ? 'Votre essai est terminé.' : erasure.retention.reason === 'impaye' ? 'Votre abonnement est suspendu pour impayé.' : 'Votre abonnement est terminé.'}{' '}
            <Link href={`/abonnement/${workspaceId}`}>Conserver mes données</Link>
          </p>
        </section>
      )}
      <p className="hint">
        {agency
          ? 'Chaque client a son espace : sa ligne éditoriale, ses comptes LinkedIn, son planning et son équipe. Une personne invitée dans l’espace d’un client ne voit que celui-ci. La facturation est celle de l’agence, tous clients confondus.'
          : 'Chaque espace a sa ligne éditoriale, ses comptes LinkedIn, son planning et son équipe.'}
      </p>
      <div className="table-scroll" tabIndex={0} role="region" aria-label="Tableau, défilable horizontalement">
        <table>
          <thead>
            <tr>
              <th scope="col">{agency ? 'Client' : 'Espace'}</th>
              <th scope="col">Comptes actifs</th>
              <th scope="col">Personnes</th>
              <th scope="col">À valider</th>
              <th scope="col">Démarrage</th>
            </tr>
          </thead>
          <tbody>
            {data.workspaces.map((w) => (
              <tr key={w.id}>
                <th scope="row">
                  <Link href={`/?client=${w.id}`}>{w.name}</Link>
                </th>
                <td>{w.accounts}</td>
                <td>{w.members}</td>
                <td>{w.pendingValidation}</td>
                <td>
                  {w.deletionDueAt !== null ? (
                    <>
                      Suppression le {longDate.format(w.deletionDueAt)}
                      <form action={cancelWorkspaceDeletionAction.bind(null, w.id)}>
                        <button type="submit" className="link">
                          Annuler
                        </button>
                      </form>
                    </>
                  ) : w.onboarded ? (
                    'terminé'
                  ) : (
                    <Link href={`/demarrage/${w.id}`}>à poursuivre</Link>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section aria-labelledby="nouvel-espace">
        <h2 id="nouvel-espace">{agency ? 'Ajouter un client' : 'Ajouter un espace'}</h2>
        {data.canCreate ? (
          <form action={createWorkspaceAction.bind(null, workspaceId)} className="stack">
            <label>
              Nom {agency ? 'du client' : 'de l’espace'}
              <input name="nom" required maxLength={WORKSPACE_NAME_MAX} autoComplete="organization" />
            </label>
            <button type="submit">{agency ? 'Créer l’espace du client' : 'Créer l’espace'}</button>
          </form>
        ) : (
          <p>
            Votre formule permet {data.maxWorkspaces} espace{(data.maxWorkspaces ?? 0) > 1 ? 's' : ''}. <Link href={`/abonnement/${workspaceId}`}>Voir les formules</Link> (la formule Agence permet des espaces illimités).
          </p>
        )}
      </section>

      {brand !== null && (
        <section aria-labelledby="marque-titre" id="marque">
          <h2 id="marque-titre">Votre marque auprès de vos clients</h2>
          {(message === 'marque-blanche-enregistree' || message === 'marque-agence-enregistree') && (
            <p className="flash success" role="status">
              {message === 'marque-agence-enregistree' ? 'Enregistré : vos clients voient votre logo et votre couleur.' : 'Enregistré : vos clients reçoivent leurs e-mails sous ce nom.'}
            </p>
          )}
          <form action={whiteLabelAction.bind(null, workspaceId)} className="stack">
            <label htmlFor="marque">Nom de l’expéditeur des e-mails envoyés à vos clients</label>
            <input id="marque" name="marque" maxLength={60} defaultValue={brand.name ?? ''} placeholder={data.orgName} />
            <p className="hint">Vos clients reçoivent les rappels et les récapitulatifs sous ce nom. Votre équipe garde le nom Rostra. Laissez vide pour revenir à Rostra.</p>
            <button type="submit">Enregistrer</button>
          </form>
          {/* ROL-03 : dans l'application, sur la page de validation et dans le rapport mensuel. */}
          <form action={whiteLabelBrandAction.bind(null, workspaceId)} className="stack">
            <p className="hint">Vos clients voient aussi votre logo et votre couleur : dans l’application, sur la page de validation ouverte depuis un e-mail et dans le rapport mensuel.</p>
            {brand.logoVersion !== null && (
              <div className="inline-fields">
                <span className="marque-logo">
                  <img src={`/logo-agence/${brand.orgId}?v=${brand.logoVersion}`} alt="Votre logo actuel" />
                </span>
                <label className="check">
                  <input type="checkbox" name="retirer-logo" value="oui" /> Retirer le logo
                </label>
              </div>
            )}
            <label htmlFor="marque-logo">{brand.logoVersion === null ? 'Logo' : 'Nouveau logo'} (PNG ou JPEG, 300 Ko au plus)</label>
            <input id="marque-logo" name="logo" type="file" accept="image/png,image/jpeg" />
            <label htmlFor="marque-couleur">Couleur des boutons et des liens</label>
            <input id="marque-couleur" name="couleur" type="color" defaultValue={brand.color ?? '#b0154c'} />
            <label className="check">
              <input type="checkbox" name="sans-couleur" value="oui" defaultChecked={brand.color === null} /> Garder la couleur de Rostra
            </label>
            <p className="hint">Les boutons portent un texte blanc : une couleur trop claire est refusée.</p>
            <button type="submit">Enregistrer le logo et la couleur</button>
          </form>
        </section>
      )}

      <section aria-labelledby="gestion-titre" id="gestion">
        <h2 id="gestion-titre">Gestion de l’organisation</h2>
        <details>
          <summary>Transmettre la propriété</summary>
          {candidates.length === 0 ? (
            <p className="hint">Nommez d’abord un administrateur dans un espace : la propriété se transmet à un administrateur.</p>
          ) : (
            <form action={transferOwnershipAction.bind(null, workspaceId)} className="stack">
              <label htmlFor="proprietaire">Nouveau propriétaire</label>
              <select id="proprietaire" name="proprietaire" required>
                {candidates.map((c) => (
                  <option key={c.userId} value={c.userId}>
                    {c.name}
                  </option>
                ))}
              </select>
              <p className="hint">Cette personne gérera l’abonnement et l’organisation. Vous restez administrateur de chaque espace.</p>
              <button type="submit">Transmettre la propriété</button>
            </form>
          )}
        </details>
        {current !== undefined && current.deletionDueAt === null && remaining > 1 && (
          <details>
            <summary>{agency ? `Supprimer le client « ${current.name} »` : `Supprimer l’espace « ${current.name} »`}</summary>
            <p>
              Comptes LinkedIn, posts, ligne éditoriale et visuels de cet espace seront effacés. La publication s’arrête tout de suite ; vous avez {WORKSPACE_DELETION_GRACE_DAYS} jours pour annuler.
              Pensez à{' '}
              <a href={`/tableau/${workspaceId}/export`} download>
                exporter ses posts
              </a>
              .
            </p>
            {/* Cette suppression reste soumise à la double authentification : on le dit avant la saisie. */}
            {mfaOverdue ? (
              <p className="hint">
                Pour supprimer cet espace, <Link href="/securite">activez d’abord la double authentification</Link>. Fermer l’organisation ou transmettre la propriété reste possible sans elle.
              </p>
            ) : (
              <form action={requestWorkspaceDeletionAction.bind(null, workspaceId)} className="stack">
                <label htmlFor="confirmation-espace">Pour confirmer, saisissez son nom : {current.name}</label>
                <input id="confirmation-espace" name="confirmation" autoComplete="off" required />
                <button type="submit">Supprimer cet espace</button>
              </form>
            )}
          </details>
        )}
        {erasure.closureDueAt === null && (
          <details>
            <summary>Fermer l’organisation</summary>
            {erasure.subscriptionBlocksClosure ? (
              <p>
                Résiliez d’abord votre abonnement depuis la page <Link href={`/abonnement/${workspaceId}`}>Abonnement</Link>.
              </p>
            ) : (
              <>
                <p>
                  Tous les espaces, comptes, posts et visuels de {erasure.orgName} seront effacés, ainsi que les comptes des personnes qui n’appartiennent à aucune autre organisation. La
                  publication s’arrête tout de suite ; vous avez {ORG_CLOSURE_GRACE_DAYS} jours pour annuler. Les factures restent conservées 10 ans, comme la loi l’exige.
                </p>
                <form action={requestOrgClosureAction.bind(null, workspaceId)} className="stack">
                  <label htmlFor="confirmation-org">Pour confirmer, saisissez le nom de l’organisation : {erasure.orgName}</label>
                  <input id="confirmation-org" name="confirmation" autoComplete="off" required />
                  <button type="submit">Fermer l’organisation</button>
                </form>
              </>
            )}
          </details>
        )}
      </section>
    </>
  );
}
