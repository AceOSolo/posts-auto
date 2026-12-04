import { ForbiddenError, NotFoundError, connectRefusalMessage, connectionApproval, connectionHolder, isManagedByAgency, profileConnectionLimit, requireCanConnectProfile } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Flash } from '../../../../../components/flash.tsx';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import { database, linkedinCommunityApi } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { membersOrNotFound } from '../../../../../server/workspace-members.ts';
import { askAgencyAction, askAgencyForPageAction, notifyLimitAction, startConnection, startPagesConnection } from '../../actions.ts';
import { InviteHolderForm } from '../../invite-holder-form.tsx';

export const metadata: Metadata = { title: 'Ajouter un compte LinkedIn' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Consentement avant la connexion (LNK-09) : publication en son nom et conservation du
 * profil (nécessaires), apprentissage (facultatif). Adhésion volontaire (section 10.2) et
 * transparence sur l'IA (GEN-12, politique IA de LinkedIn).
 */
export default async function ConnectPage({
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
  try {
    await requireCanConnectProfile(database(), userId, workspaceId);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) redirect(`/comptes/${workspaceId}?message=interdit`);
    throw error;
  }

  // X2-03 : chez une agence abonnée, un nouveau compte se décide avec elle, avant LinkedIn.
  const approval = await connectionApproval(database(), userId, workspaceId);
  if (approval.required) {
    return (
      <>
        <p>
          <Link href={`/comptes/${workspaceId}`}>← Comptes LinkedIn</Link>
        </p>
        <h1>Connecter mon profil LinkedIn</h1>
        <Flash code={message} />
        <section className="card stack">
          {approval.requested ? (
            <p>Votre demande est partie. Vous recevrez un e-mail dès que votre agence aura répondu.</p>
          ) : (
            <>
              <p>Votre agence décide de l’ajout des comptes LinkedIn sur cet espace. Demandez-lui de connecter votre profil.</p>
              <form action={askAgencyAction.bind(null, workspaceId)}>
                <SubmitButton className="primary" pendingLabel="Envoi…">
                  Prévenir mon agence
                </SubmitButton>
              </form>
            </>
          )}
        </section>
      </>
    );
  }

  // Une limite qui bloquerait au retour de LinkedIn se dit ici, avec ce que la personne peut y faire.
  const limit = await profileConnectionLimit(database(), userId, workspaceId, new Date());
  if (limit !== null) {
    const agencyContact = await isManagedByAgency(database(), userId, workspaceId);
    return (
      <>
        <p>
          <Link href={`/comptes/${workspaceId}`}>← Comptes LinkedIn</Link>
        </p>
        <h1>Connecter mon profil LinkedIn</h1>
        <Flash code={message} />
        {limit.canSubscribe ? (
          <section className="card stack">
            <p>{connectRefusalMessage(limit.code)}</p>
            <Link href={`/abonnement/${workspaceId}`} className="button primary">
              Choisir une formule
            </Link>
          </section>
        ) : (
          <section className="card stack">
            <p>{agencyContact ? 'Un nouveau compte LinkedIn ne peut pas être ajouté pour l’instant. Votre agence peut s’en occuper.' : 'Un nouveau compte LinkedIn ne peut pas être ajouté pour l’instant. Votre administrateur peut lever cette limite.'}</p>
            {message !== 'essai_comptes_prevenu' && message !== 'agence-prevenue' && (
              <form action={notifyLimitAction.bind(null, workspaceId)}>
                <SubmitButton className="primary" pendingLabel="Envoi…">
                  {agencyContact ? 'Prévenir mon agence' : 'Prévenir mon administrateur'}
                </SubmitButton>
              </form>
            )}
          </section>
        )}
      </>
    );
  }

  const holder = await connectionHolder(database(), userId, workspaceId);
  const { canManage } = await membersOrNotFound(userId, workspaceId);
  // LNK-02 : les pages se connectent en une fois, par une personne qui les administre sur LinkedIn.
  const showPages = canManage && linkedinCommunityApi();
  const pageApproval = showPages ? await connectionApproval(database(), userId, workspaceId, 'page') : null;
  return (
    <>
      <p>
        <Link href={`/comptes/${workspaceId}`}>← Comptes LinkedIn</Link>
      </p>
      <h1>Ajouter un compte LinkedIn</h1>
      <Flash code={message} />
      {/* X2-05 : avant LinkedIn, à qui appartient le compte et pour qui il publiera. */}
      {holder.agencyClient && (
        <p className="notice" role="status">
          <span>
            Vous connectez le profil personnel de <strong>{holder.personName}</strong> à l’espace <strong>{holder.workspaceName}</strong> : ses posts partiront sur ce profil.
          </span>
          {holder.confirmHolder && <Link href="#inviter-titulaire">Inviter plutôt le client</Link>}
        </p>
      )}
      <section className="card">
        <h2>Ce que vous acceptez</h2>
        <ul>
          <li>
            <strong>Publication en votre nom.</strong> Des posts préparés avec l’aide de l’IA vous sont proposés. Ils partent sur votre profil
            après validation, par vous ou par une personne que l’administrateur de l’espace a désignée, au créneau indiqué. Vous pouvez toujours les
            corriger, les refuser ou retirer une validation avant le départ.
          </li>
          <li>
            <strong>Conservation de votre profil.</strong> Seuls votre identifiant LinkedIn, votre nom et votre photo sont conservés, pour afficher
            vos posts. Aucune autre donnée de votre profil n’est lue.
          </li>
          <li>
            <strong>Adhésion volontaire.</strong> Connecter votre profil n’est pas une obligation, et refuser n’a aucune conséquence. Vous pouvez
            déconnecter votre profil à tout moment depuis la page des comptes.
          </li>
        </ul>
      </section>
      <form action={startConnection.bind(null, workspaceId)} className="stack">
        <label className="check">
          <input type="checkbox" name="accord" value="oui" required /> J’accepte la publication en mon nom et la conservation de mon profil, comme
          décrit ci-dessus.
        </label>
        {holder.confirmHolder && (
          <label className="check">
            <input type="checkbox" name="rattachement" value="oui" required /> Ce profil est bien le mien, et je veux qu’il publie pour {holder.workspaceName}.
          </label>
        )}
        <label className="check">
          <input type="checkbox" name="apprentissage" value="oui" /> Facultatif : j’accepte que mes corrections et les statistiques de mes posts servent
          à améliorer les textes qui me sont proposés.
        </label>
        <button type="submit" className="primary">
          Continuer vers LinkedIn
        </button>
      </form>

      {/* Les autres façons d'ajouter un compte : une page, ou le profil d'une autre personne. */}
      {showPages && pageApproval !== null && (
        <section aria-labelledby="pages-titre" className="card stack">
          <h2 id="pages-titre">Des pages d’entreprise</h2>
          <p className="hint">Toutes les pages que vous administrez sur LinkedIn, en une fois.</p>
          {pageApproval.required ? (
            pageApproval.requested ? (
              <p className="hint">Demande envoyée à votre agence.</p>
            ) : (
              <form action={askAgencyForPageAction.bind(null, workspaceId)}>
                <SubmitButton pendingLabel="Envoi…">Demander à mon agence d’ajouter une page</SubmitButton>
              </form>
            )
          ) : (
            <form action={startPagesConnection.bind(null, workspaceId)}>
              <SubmitButton pendingLabel="Connexion…">Connecter des pages</SubmitButton>
            </form>
          )}
        </section>
      )}
      {canManage && (
        <section id="inviter-titulaire" aria-labelledby="inviter-titre" className="card stack">
          <h2 id="inviter-titre">{holder.agencyClient ? 'Le profil du client' : 'Le profil d’une autre personne'}</h2>
          <p className="hint">Elle reçoit un lien et connecte elle-même son profil. Ses posts partent sur son compte, après sa validation.</p>
          <InviteHolderForm workspaceId={workspaceId} back="comptes" primary={false} who={holder.agencyClient ? 'client' : 'collegue'} />
        </section>
      )}
    </>
  );
}
