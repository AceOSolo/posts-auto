import { type AccountSummary, connectRefusalMessage, connectionApproval, connectionLimit, getOnboarding, isManagedByAgency, listConnectionRequests, listWorkspaceAccounts } from '@posts-auto/services';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../components/flash.tsx';
import { PageHeader } from '../../../../components/page-header.tsx';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { database, linkedinCommunityApi } from '../../../../server/context.ts';
import { requireUserId } from '../../../../server/session.ts';
import { membersOrNotFound } from '../../../../server/workspace-members.ts';
import { askReconnectAction, pauseAction } from '../../espace/actions.ts';
import { STEP_COOKIE, parseStepCookie } from '../../demarrage/step-cookie.ts';
import { decideConnectionAction, disconnectAction, publishModeAction, startPagesConnection } from '../actions.ts';
import { AccountAvatar } from './account-avatar.tsx';
import styles from './comptes.module.css';

export const metadata: Metadata = { title: 'Comptes LinkedIn' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS: Record<string, string> = {
  connected: 'Connecté',
  expiring: 'Expire bientôt',
  expired: 'À reconnecter',
  paused: 'Arrêté',
};
const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' });

/** Ce que l'utilisateur doit retenir sur ce compte, en une phrase ; rien quand tout va bien. */
function accountState(account: AccountSummary, billedHere: boolean): { text: string; tone: 'stateOk' | 'stateWarning' | 'stateError' | 'stateInfo' } | null {
  if (account.connectionExpiresAt === null || account.status === 'expired') {
    return { text: 'Connexion à renouveler : les posts de ce compte ne partiront pas.', tone: 'stateError' };
  }
  if (account.status === 'paused') return { text: billedHere ? 'Compte arrêté : rien n’est rédigé ni publié, et il n’est plus facturé à partir du mois suivant.' : 'Compte arrêté : rien n’est rédigé ni publié.', tone: 'stateWarning' };
  if (!account.hasValidator) return { text: 'Personne ne valide ce compte : ses posts ne partiront pas. Choisissez qui les valide.', tone: 'stateError' };
  if (account.status === 'expiring') {
    return { text: `La connexion expire le ${dateFormat.format(account.connectionExpiresAt)} : reconnectez ce compte pour que ses posts continuent de partir.`, tone: 'stateWarning' };
  }
  if (account.publishMode === 'manual') {
    return { text: `Publication à la main : au créneau, le post validé est envoyé par e-mail au titulaire.${billedHere ? ' Le compte reste facturé.' : ''}`, tone: 'stateWarning' };
  }
  if (account.publishMode === 'webhook') {
    return { text: `Publication par un ancien scénario (${account.webhookHost ?? 'webhook'}). La publication automatique peut le remplacer.`, tone: 'stateInfo' };
  }
  return null;
}

/** LNK-03 : comptes de l'espace et état de leur connexion. */
export default async function AccountsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message, deconnecter } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const { members, canManage } = await membersOrNotFound(userId, workspaceId);
  const accounts = await listWorkspaceAccounts(database(), userId, workspaceId);
  // Matrice 3.3 : un lecteur ne connecte ni profil ni page ; seuls les gestionnaires connectent les pages.
  const myRole = members.find((member) => member.userId === userId)?.role;
  const canConnectProfile = canManage || (myRole !== undefined && myRole !== 'viewer');
  const showPages = canManage && linkedinCommunityApi();
  const onboarding = canManage && accounts.some((account) => !account.hasUsualSlots) ? await getOnboarding(database(), userId, workspaceId) : null;
  const onboardingOpen = onboarding !== null && !onboarding.closed && onboarding.current !== null;
  // W2-16 : venue du démarrage, la personne a déjà sa barre de retour : pas de second bouton identique.
  const returnBarShown = onboardingOpen && parseStepCookie((await cookies()).get(STEP_COOKIE)?.value)?.workspaceId === workspaceId;
  // W2-05 : la limite se voit ici, avant toute connexion, avec ce que la personne peut y faire.
  const limit = canManage ? await connectionLimit(database(), userId, workspaceId, new Date()) : null;
  // X1-02 : le contact d'un client d'agence ne lit rien sur la facture de l'agence.
  const billedHere = !(await isManagedByAgency(database(), userId, workspaceId));
  const requests = await listConnectionRequests(database(), userId, workspaceId);
  // X2-03 : reprendre un compte arrêté le remet sur la facture de l'agence.
  const pageApproval = await connectionApproval(database(), userId, workspaceId, 'page');
  const canResume = canManage && !pageApproval.required;
  // Un seul bouton, toujours au même endroit : il ouvre la connexion LinkedIn (consentement, puis LinkedIn).
  const canAdd = limit === null && canConnectProfile;

  return (
    <>
      <PageHeader
        title="Comptes LinkedIn"
        action={
          canAdd ? (
            <Link href={`/comptes/${workspaceId}/connecter`} className="button primary">
              Ajouter un compte LinkedIn
            </Link>
          ) : undefined
        }
      />
      <Flash code={message} />
      {limit !== null && (
        <p className="notice" role="status">
          <span>
            {limit.canSubscribe ? connectRefusalMessage(limit.code) : 'Aucun nouveau compte ne peut être ajouté pour l’instant : le propriétaire de l’organisation peut lever cette limite.'}
          </span>
          {limit.canSubscribe && <Link href={`/abonnement/${workspaceId}`}>Choisir une formule</Link>}
        </p>
      )}
      {requests.length > 0 && (
        <section id="demandes" aria-labelledby="demandes-titre" className="card stack">
          <h2 id="demandes-titre">Demandes à décider</h2>
          <p className="hint">Chaque compte autorisé s’ajoute à votre abonnement.</p>
          <ul className={styles.list}>
            {requests.map((request) => (
              <li key={request.userId} className="stack">
                <p>
                  <strong>{request.name}</strong> demande à ajouter un compte LinkedIn.
                </p>
                <form action={decideConnectionAction.bind(null, workspaceId, request.userId, true)}>
                  <SubmitButton className="primary">Autoriser</SubmitButton>
                </form>
                <form action={decideConnectionAction.bind(null, workspaceId, request.userId, false)}>
                  <SubmitButton className="link">Refuser</SubmitButton>
                </form>
              </li>
            ))}
          </ul>
        </section>
      )}
      {accounts.length === 0 ? (
        <p className="muted">Aucun compte connecté dans cet espace.</p>
      ) : (
        <ul className={styles.list} aria-label="Comptes LinkedIn de l’espace">
          {accounts.map((account) => {
            const state = accountState(account, billedHere);
            const canReconnect = account.isMine && account.kind === 'profile';
            const needsReconnect = account.status === 'expired' || account.status === 'expiring' || account.connectionExpiresAt === null;
            const fiche = `/comptes/${workspaceId}/fiche/${account.id}`;
            // Une seule action en vue, celle qui débloque le compte. Les réglages sont derrière la roue.
            const mainAction =
              canReconnect && needsReconnect
                ? 'reconnecter'
                : account.kind === 'page' && needsReconnect && showPages
                  ? 'reconnecter-page'
                  : account.kind === 'profile' && !account.isMine && needsReconnect && canManage && account.holderUserId !== null
                    ? 'demander'
                    : canResume && account.status === 'paused'
                      ? 'reprendre-compte'
                      : !account.hasValidator && canManage
                        ? 'validateurs'
                        : account.canDisconnect && account.publishMode !== 'auto'
                          ? 'reprendre-auto'
                          : !account.hasUsualSlots && (canManage || account.isMine)
                            ? 'creneaux'
                            : null;
            const confirming = account.canDisconnect && deconnecter === account.id;
            return (
              <li key={account.id} id={`compte-${account.id}`} className={`card ${styles.account}`}>
                <div className={styles.identity}>
                  <AccountAvatar name={account.name} src={account.avatarUrl} kind={account.kind} />
                  <div className={styles.who}>
                    <h2 className={styles.name}>{account.name}</h2>
                    <p className={styles.meta}>
                      {account.kind === 'page' ? 'Page LinkedIn' : 'Profil LinkedIn'}
                      {!account.isMine && account.holderName ? ` · ${account.holderName}` : ''}
                    </p>
                    {account.publishMode === 'manual' ? (
                      <span className="badge status-a_valider">Publication à la main</span>
                    ) : account.connectionExpiresAt === null ? (
                      <span className="badge status-erreur">À reconnecter</span>
                    ) : (
                      <span className={`badge ${account.status === 'connected' ? 'status-publie' : 'status-erreur'}`}>{STATUS[account.status] ?? account.status}</span>
                    )}
                  </div>
                </div>
                {state === null ? <span aria-hidden="true" className={styles.stateEmpty} /> : <p className={`${styles.state} ${styles[state.tone]}`}>{state.text}</p>}
                <div className={styles.rowEnd}>
                  {mainAction === 'reconnecter' && (
                    <Link href={`/comptes/${workspaceId}/connecter`} className="button primary">
                      Reconnecter mon profil
                    </Link>
                  )}
                  {/* Page : une nouvelle connexion renouvelle son accès. */}
                  {mainAction === 'reconnecter-page' && (
                    <form action={startPagesConnection.bind(null, workspaceId)}>
                      <SubmitButton className="primary" pendingLabel="Connexion…">
                        Reconnecter cette page
                      </SubmitButton>
                    </form>
                  )}
                  {/* Profil d'un collègue : lui seul peut le reconnecter. */}
                  {mainAction === 'demander' && (
                    <form action={askReconnectAction.bind(null, workspaceId, account.id)}>
                      <SubmitButton className="primary">Lui demander de se reconnecter</SubmitButton>
                    </form>
                  )}
                  {mainAction === 'reprendre-compte' && (
                    <form action={pauseAction.bind(null, workspaceId, account.id)}>
                      <input type="hidden" name="pause" value="non" />
                      <SubmitButton className="primary">Reprendre ce compte</SubmitButton>
                    </form>
                  )}
                  {mainAction === 'validateurs' && (
                    <Link href={`${fiche}#publication`} className="button primary">
                      Choisir qui valide
                    </Link>
                  )}
                  {mainAction === 'reprendre-auto' && (
                    <form action={publishModeAction.bind(null, workspaceId, account.id)}>
                      <input type="hidden" name="mode" value="auto" />
                      <SubmitButton className="primary">Reprendre la publication automatique</SubmitButton>
                    </form>
                  )}
                  {/* Sans créneau : dans le démarrage s'il est en cours, sinon sur la fiche. */}
                  {mainAction === 'creneaux' &&
                    (onboardingOpen ? (
                      !returnBarShown && (
                        <Link href={`/demarrage/${workspaceId}`} className="button primary">
                          Continuer le démarrage
                        </Link>
                      )
                    ) : (
                      <Link href={fiche} className="button primary">
                        Choisir les créneaux
                      </Link>
                    ))}
                  <div className={styles.tools}>
                    <Link href={fiche} className={styles.tool} aria-label={`Réglages : ${account.name}`} title="Réglages">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
                      </svg>
                    </Link>
                    {account.canDisconnect && (
                      <Link
                        href={`/comptes/${workspaceId}?deconnecter=${account.id}#compte-${account.id}`}
                        className={`${styles.tool} ${styles.toolDanger}`}
                        aria-label={`Déconnecter : ${account.name}`}
                        title="Déconnecter ce compte"
                        aria-current={confirming ? 'true' : undefined}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="m18.84 12.25 1.72-1.71a5 5 0 0 0-7.07-7.07l-1.72 1.71M5.17 11.75l-1.71 1.71a5 5 0 0 0 7.07 7.07l1.71-1.71M8 2v3M2 8h3M16 19v3M19 16h3" />
                        </svg>
                      </Link>
                    )}
                  </div>
                </div>
                {/* Déconnexion en deux temps : ce qu'elle coupe est dit avant de confirmer. */}
                {confirming && (
                  <div role="alert" className={`notice ${styles.confirm}`}>
                    <p>
                      <strong>Déconnecter {account.name} ?</strong> Les posts validés de ce compte repasseront « à valider ». Ses données de connexion seront supprimées.
                    </p>
                    <form action={disconnectAction.bind(null, workspaceId, account.id)}>
                      <SubmitButton className="primary">Confirmer la déconnexion</SubmitButton>
                    </form>
                    <Link href={`/comptes/${workspaceId}#compte-${account.id}`}>Annuler</Link>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
