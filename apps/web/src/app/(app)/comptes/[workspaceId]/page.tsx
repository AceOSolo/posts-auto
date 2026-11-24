import { type AccountSummary, connectRefusalMessage, connectionApproval, connectionHolder, connectionLimit, getOnboarding, isManagedByAgency, listConnectionRequests, listDelegates, listWorkspaceAccounts } from '@posts-auto/services';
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
import { askReconnectAction, delegatesAction, pauseAction } from '../../espace/actions.ts';
import { STEP_COOKIE, parseStepCookie } from '../../demarrage/step-cookie.ts';
import { askAgencyForPageAction, autoValidateAction, decideConnectionAction, disconnectAction, publishModeAction, startPagesConnection } from '../actions.ts';
import { InviteHolderForm } from '../invite-holder-form.tsx';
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

/** Ce que l'utilisateur doit retenir sur ce compte, en une phrase. */
function accountState(account: AccountSummary, billedHere: boolean): { text: string; tone: 'stateOk' | 'stateWarning' | 'stateError' | 'stateInfo' } {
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
  if (account.autoValidate) {
    return { text: 'Pilote automatique : les posts partent sans validation. Seuls ceux qui méritent une relecture restent à valider.', tone: 'stateOk' };
  }
  if (!account.hasUsualSlots) return { text: 'Compte connecté. Ses posts partent aux premiers créneaux libres de la semaine ; vous pouvez choisir les vôtres.', tone: 'stateInfo' };
  return { text: 'Tout est en place : vos posts validés partent automatiquement au bon créneau.', tone: 'stateOk' };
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
  const { message } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const { members, canManage } = await membersOrNotFound(userId, workspaceId);
  const accounts = await listWorkspaceAccounts(database(), userId, workspaceId);
  const delegates = new Map(canManage ? await Promise.all(accounts.map(async (account) => [account.id, new Set(await listDelegates(database(), userId, account.id))] as const)) : []);
  const hasMine = accounts.some((account) => account.isMine && account.kind === 'profile');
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
  const holder = await connectionHolder(database(), userId, workspaceId);
  const approval = await connectionApproval(database(), userId, workspaceId);
  const requests = await listConnectionRequests(database(), userId, workspaceId);
  // X2-03 : reprendre un compte arrêté le remet sur la facture de l'agence.
  const pageApproval = await connectionApproval(database(), userId, workspaceId, 'page');
  const canResume = canManage && !pageApproval.required;
  // X2-05 : chez une agence, l'action principale invite le client, jamais son propre profil.
  const inviteFirst = canManage && holder.agencyClient;

  return (
    <>
      <PageHeader
        title="Comptes LinkedIn"
        action={
          <div className={styles.headerActions}>
            {/* LNK-02 : une personne qui administre les pages sur LinkedIn les ajoute en une fois. */}
            {showPages && limit === null && pageApproval.required && !pageApproval.requested && (
              <form action={askAgencyForPageAction.bind(null, workspaceId)}>
                <SubmitButton pendingLabel="Envoi…">Demander à mon agence d’ajouter une page</SubmitButton>
              </form>
            )}
            {showPages && limit === null && pageApproval.required && pageApproval.requested && <p className="hint">Demande envoyée à votre agence.</p>}
            {showPages && limit === null && !pageApproval.required && (
              <form action={startPagesConnection.bind(null, workspaceId)}>
                <button type="submit" {...(hasMine ? { className: 'primary' } : {})}>
                  Connecter des pages d’entreprise
                </button>
              </form>
            )}
            {!hasMine && canConnectProfile && !inviteFirst && (
              <Link href={`/comptes/${workspaceId}/connecter`} className={approval.required ? 'button' : 'button primary'}>
                {approval.required ? 'Demander à connecter mon profil' : 'Connecter mon profil LinkedIn'}
              </Link>
            )}
          </div>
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
      {inviteFirst && (
        <details id="inviter-titulaire" className="card" open={accounts.length === 0}>
          <summary>Inviter le client à connecter son profil</summary>
          <div className="stack">
            <p className="hint">Il reçoit un lien et connecte lui-même son profil LinkedIn. Ses posts partent sur son compte, après sa validation.</p>
            <InviteHolderForm workspaceId={workspaceId} back="comptes" primary />
            {!hasMine && canConnectProfile && <Link href={`/comptes/${workspaceId}/connecter`}>Connecter plutôt mon propre profil</Link>}
          </div>
        </details>
      )}
      {accounts.length === 0 ? (
        <p className="muted">Aucun compte connecté dans cet espace.</p>
      ) : (
        <ul className={`cards ${styles.list}`}>
          {accounts.map((account) => {
            const state = accountState(account, billedHere);
            const canReconnect = account.isMine && account.kind === 'profile';
            const needsReconnect = account.status === 'expired' || account.status === 'expiring' || account.connectionExpiresAt === null;
            // Une seule action en vue : ce qui débloque le compte, sinon sa personnalisation. Le reste est dans « Options ».
            const mainAction =
              canReconnect && needsReconnect
                ? 'reconnecter'
                : account.kind === 'page' && needsReconnect && showPages
                  ? 'reconnecter-page'
                  : account.kind === 'profile' && !account.isMine && needsReconnect && canManage && account.holderUserId !== null
                    ? 'demander'
                    : canResume && account.status === 'paused'
                      ? 'reprendre-compte'
                      : account.canDisconnect && account.publishMode !== 'auto'
                        ? 'reprendre-auto'
                        : 'fiche';
            const pauseForm = (
              <form action={pauseAction.bind(null, workspaceId, account.id)}>
                <input type="hidden" name="pause" value={account.status === 'paused' ? 'non' : 'oui'} />
                <SubmitButton {...(mainAction === 'reprendre-compte' ? { className: 'primary' } : {})}>{account.status === 'paused' ? 'Reprendre ce compte' : billedHere ? 'Arrêter ce compte et sa facturation' : 'Arrêter ce compte'}</SubmitButton>
                {account.status !== 'paused' && <p className="hint">{billedHere ? 'Rien n’est plus rédigé ni publié, et le compte n’est plus facturé à partir du mois suivant.' : 'Rien n’est plus rédigé ni publié.'}</p>}
              </form>
            );
            const publishModeForm = (
              <form action={publishModeAction.bind(null, workspaceId, account.id)}>
                <input type="hidden" name="mode" value={account.publishMode === 'auto' ? 'manual' : 'auto'} />
                <SubmitButton {...(mainAction === 'reprendre-auto' ? { className: 'primary' } : {})}>{account.publishMode === 'auto' ? 'Publier moi-même' : 'Reprendre la publication automatique'}</SubmitButton>
                {account.publishMode === 'auto' && <p className="hint">Au créneau, le post validé vous est envoyé par e-mail.{billedHere ? ' Le compte reste facturé.' : ''}</p>}
              </form>
            );
            // Sans créneau, l'action utile est de les choisir : dans le démarrage s'il est en cours, sinon sur la fiche.
            const slotsMissing = mainAction === 'fiche' && !account.hasUsualSlots && (canManage || account.isMine);
            const ficheLink = (
              <Link href={`/comptes/${workspaceId}/fiche/${account.id}`} {...(mainAction === 'fiche' ? { className: slotsMissing ? 'button primary' : 'button' } : {})}>
                {slotsMissing ? 'Choisir les créneaux' : 'Personnaliser la voix et le rythme'}
              </Link>
            );
            return (
              <li key={account.id} className={`card ${styles.account}`}>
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
                <p className={`${styles.state} ${styles[state.tone]}`}>{state.text}</p>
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
                {mainAction === 'reprendre-compte' && pauseForm}
                {canManage && !canResume && account.status === 'paused' && <p className="hint">Votre agence peut reprendre ce compte.</p>}
                {mainAction === 'reprendre-auto' && publishModeForm}
                {slotsMissing && onboardingOpen ? (
                  !returnBarShown && (
                    <Link href={`/demarrage/${workspaceId}`} className="button primary">
                      Continuer le démarrage
                    </Link>
                  )
                ) : (
                  mainAction === 'fiche' && ficheLink
                )}
                <details className={styles.options} open={!account.hasValidator && canManage}>
                  <summary>Options</summary>
                  <div className={styles.optionsBody}>
                    <p className="muted">
                      {account.connectionExpiresAt ? `Connexion valable jusqu’au ${dateFormat.format(account.connectionExpiresAt)}.` : 'Aucune connexion active.'}
                    </p>
                    {(mainAction !== 'fiche' || (slotsMissing && onboardingOpen)) && <Link href={`/comptes/${workspaceId}/fiche/${account.id}`}>Personnaliser la voix et le rythme</Link>}
                    {canReconnect && !needsReconnect && <Link href={`/comptes/${workspaceId}/connecter`}>Reconnecter mon profil</Link>}
                    {/* VAL-11 : le titulaire seul peut publier sans validation, sur son propre compte. */}
                    {account.isMine &&
                      account.publishMode === 'auto' &&
                      !needsReconnect &&
                      account.status !== 'paused' &&
                      (account.autoValidate ? (
                        <form action={autoValidateAction.bind(null, workspaceId, account.id)}>
                          <input type="hidden" name="actif" value="non" />
                          <SubmitButton className={styles.autoOff}>Revoir mes posts avant publication</SubmitButton>
                        </form>
                      ) : (
                        <details className={styles.autoOption}>
                          <summary>Publier sans me demander</summary>
                          <form action={autoValidateAction.bind(null, workspaceId, account.id)} className={styles.autoForm}>
                            <input type="hidden" name="actif" value="oui" />
                            <p>
                              Vos posts partiront en votre nom, sans relecture. Restent à valider : les passages à compléter, les sujets tirés d’un article, d’une idée ou d’une demande, et
                              les posts que vous avez retouchés.
                            </p>
                            <label className="check">
                              <input type="checkbox" name="accord" value="oui" required /> J’accepte que mes posts soient publiés sans ma validation. Je reste responsable de leur contenu.
                            </label>
                            <SubmitButton className="primary">Activer</SubmitButton>
                          </form>
                        </details>
                      ))}
                    {/* PUB-09 : en pause, le post validé est envoyé par e-mail au titulaire au créneau. */}
                    {account.canDisconnect && mainAction !== 'reprendre-auto' && publishModeForm}
                    {/* ROL-01 : qui peut valider à la place du titulaire. */}
                    {canManage && (
                      <form action={delegatesAction.bind(null, workspaceId, account.id)} className="stack">
                        <fieldset>
                          <legend>{account.holderUserId === null ? 'Peuvent valider les posts de ce compte' : 'Peuvent valider à la place du titulaire'}</legend>
                          {members
                            .filter((member) => member.userId !== account.holderUserId && member.role !== 'viewer')
                            .map((member) => (
                              <label key={member.userId} className="check">
                                <input type="checkbox" name="delegue" value={member.userId} defaultChecked={delegates.get(account.id)?.has(member.userId) ?? false} />{' '}
                                {member.fullName ?? member.email}
                              </label>
                            ))}
                        </fieldset>
                        <SubmitButton>Enregistrer les délégués</SubmitButton>
                      </form>
                    )}
                    {/* LNK-07 : ni rédaction ni publication, plus facturé à partir du mois suivant. */}
                    {canManage && mainAction !== 'reprendre-compte' && (account.status !== 'paused' || canResume) && pauseForm}
                    {account.canDisconnect && (
                      <details>
                        <summary>Déconnecter ce compte</summary>
                        <p className="hint">Les posts validés de ce compte repasseront « à valider ». Ses données de connexion seront supprimées.</p>
                        <form action={disconnectAction.bind(null, workspaceId, account.id)}>
                          <SubmitButton>Confirmer la déconnexion</SubmitButton>
                        </form>
                      </details>
                    )}
                  </div>
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
