import { ACCOUNT_DELETION_GRACE_DAYS, PASSWORD_MIN_LENGTH, accountDeletionStatus, listConnectedAssistants, mfaStatus, myIdentity, passwordStatus, revokeAllSessions } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Flash } from '../../../components/flash.tsx';
import { PageHeader } from '../../../components/page-header.tsx';
import { database } from '../../../server/context.ts';
import { clearSessionCookie, requireUserId } from '../../../server/session.ts';
import { cancelDeletionAction, removePasswordAction, requestDeletionAction, requestEmailChangeAction, revokeAssistantAction, setPasswordAction, updateNameAction } from './actions.ts';
import styles from './moi.module.css';

export const metadata: Metadata = { title: 'Mon compte' };
export const dynamic = 'force-dynamic';

const longDate = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });

async function signOutEverywhere(): Promise<void> {
  'use server';
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  await revokeAllSessions(database(), userId, new Date());
  await clearSessionCookie();
  redirect('/connexion');
}

/** Identité, sécurité (SEC-03, SEC-04) et maîtrise de ses données (RGPD, section 10.2). */
export default async function MePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  // Export et suppression de ses données : jamais bloqués par la double authentification en retard.
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  const { message } = await searchParams;
  const now = new Date();
  const [mfa, identity, deletion, password, assistants] = await Promise.all([
    mfaStatus(database(), userId, now),
    myIdentity(database(), userId, now),
    accountDeletionStatus(database(), userId),
    passwordStatus(database(), userId),
    listConnectedAssistants(database(), userId, now),
  ]);
  return (
    <>
      <PageHeader title="Mon compte" />
      <Flash code={message} />
      <ul className={styles.list}>
        <li className={styles.row}>
          <div className={styles.text}>
            <h2>{identity.fullName ?? 'Votre nom'}</h2>
            <p>{identity.email}</p>
            {identity.pendingEmail !== null && <p>Nouvelle adresse à confirmer : {identity.pendingEmail}. Le lien est dans cette boîte.</p>}
            <details>
              <summary>Modifier mon nom ou mon adresse</summary>
              <form action={updateNameAction} className="stack">
                <label htmlFor="moi-nom">Nom</label>
                <input id="moi-nom" name="nom" defaultValue={identity.fullName ?? ''} maxLength={120} autoComplete="name" required />
                <button type="submit">Enregistrer le nom</button>
              </form>
              <form action={requestEmailChangeAction} className="stack">
                <label htmlFor="moi-email">Nouvelle adresse e-mail</label>
                <input id="moi-email" name="email" type="email" autoComplete="email" inputMode="email" required />
                <p className="hint">Un lien de confirmation part vers cette adresse. L’adresse actuelle reste valable jusqu’au clic.</p>
                <button type="submit">Changer d’adresse</button>
              </form>
            </details>
          </div>
        </li>
        <li className={styles.row} id="mot-de-passe">
          <div className={styles.text}>
            <h2>Mot de passe</h2>
            <p>
              {password.set && password.updatedAt !== null
                ? `Choisi le ${longDate.format(password.updatedAt)} : connectez-vous avec votre adresse et ce mot de passe, sans attendre d’e-mail.`
                : 'Aucun : vous vous connectez avec un lien reçu par e-mail. Choisissez un mot de passe pour entrer directement.'}
            </p>
            <details>
              <summary>{password.set ? 'Changer de mot de passe' : 'Choisir un mot de passe'}</summary>
              <form action={setPasswordAction} className="stack">
                {/* Pour le gestionnaire de mots de passe du navigateur : l'identifiant associé. */}
                <input type="email" name="username" value={identity.email} autoComplete="username" readOnly hidden />
                <label htmlFor="moi-mot-de-passe">Nouveau mot de passe</label>
                <input id="moi-mot-de-passe" name="mot-de-passe" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} maxLength={128} required />
                <p className="hint">Au moins {PASSWORD_MIN_LENGTH} caractères. Une courte phrase se retient mieux qu’un mot compliqué.</p>
                <label htmlFor="moi-mot-de-passe-confirmation">Le même, une seconde fois</label>
                <input id="moi-mot-de-passe-confirmation" name="confirmation" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} maxLength={128} required />
                <button type="submit">Enregistrer le mot de passe</button>
              </form>
            </details>
            {password.set && (
              <details>
                <summary>Retirer le mot de passe</summary>
                <p>Vous vous connecterez de nouveau avec le lien reçu par e-mail.</p>
                <form action={removePasswordAction}>
                  <button type="submit">Retirer le mot de passe</button>
                </form>
              </details>
            )}
          </div>
        </li>
        <li className={styles.row}>
          <div className={styles.text}>
            <h2>Double authentification</h2>
            <p>{mfa.enabled ? 'Activée : un code vous est demandé à chaque connexion.' : 'Non activée : ajoutez un code sur votre téléphone pour protéger votre compte.'}</p>
          </div>
          <Link href="/securite" className={mfa.enabled ? 'button' : 'button primary'}>
            {mfa.enabled ? 'Gérer' : 'Activer'}
          </Link>
        </li>
        <li className={styles.row}>
          <div className={styles.text}>
            <h2>Mes appareils</h2>
            <p>Un téléphone perdu ou un ordinateur partagé ? Fermez toutes vos sessions.</p>
          </div>
          <form action={signOutEverywhere}>
            <button type="submit">Déconnecter tous mes appareils</button>
          </form>
        </li>
        {/* M17 : n'apparaît que pour qui a connecté un assistant (Claude, ChatGPT…). */}
        {assistants.length > 0 && (
          <li className={styles.row} id="assistants">
            <div className={styles.text}>
              <h2>Assistants IA connectés</h2>
              <p>Ils lisent vos comptes et vos posts, et demandent des posts en votre nom. Ils ne valident ni ne publient jamais rien.</p>
              <ul className="stack">
                {assistants.map((assistant) => (
                  <li key={assistant.id}>
                    <strong>{assistant.name}</strong>, espace {assistant.workspaceName} : connecté le {longDate.format(assistant.createdAt)}
                    {assistant.lastUsedAt !== null ? `, utilisé le ${longDate.format(assistant.lastUsedAt)}` : ''}.
                    <form action={revokeAssistantAction.bind(null, assistant.id)}>
                      <button type="submit">Retirer l’accès</button>
                    </form>
                  </li>
                ))}
              </ul>
            </div>
          </li>
        )}
        <li className={styles.row}>
          <div className={styles.text}>
            <h2>Mes données</h2>
            <p>Une archive de tout ce qui vous concerne : profil, posts, images, décisions et consentements.</p>
          </div>
          <a href="/moi/export" className="button" download>
            Télécharger mes données
          </a>
        </li>
        <li className={styles.row} id="suppression">
          <div className={styles.text}>
            <h2>Supprimer mon compte</h2>
            {deletion.dueAt !== null ? (
              <>
                <p>
                  <strong>Suppression prévue le {longDate.format(deletion.dueAt)}.</strong> Vos profils LinkedIn sont en pause en attendant. Annulez avant cette date pour tout retrouver.
                </p>
                <form action={cancelDeletionAction}>
                  <button type="submit" className="primary">
                    Annuler la suppression
                  </button>
                </form>
              </>
            ) : deletion.ownedOrganizations.length > 0 ? (
              <p>
                Vous êtes seul propriétaire de {deletion.ownedOrganizations.map((org) => org.name).join(', ')}. Transmettez la propriété ou fermez l’organisation d’abord
                {deletion.ownedOrganizations[0]?.workspaceId ? (
                  <>
                    {' : '}
                    <Link href={`/espaces/${deletion.ownedOrganizations[0].workspaceId}#gestion`}>gérer l’organisation</Link>
                  </>
                ) : null}
                .
              </p>
            ) : (
              <details>
                <summary>Supprimer définitivement mon compte</summary>
                <p>
                  Vos profils LinkedIn sont déconnectés, vos posts non publiés retirés, vos données personnelles effacées. Vous avez {ACCOUNT_DELETION_GRACE_DAYS} jours pour changer d’avis ;
                  ensuite, c’est définitif. Pensez à télécharger vos données avant.
                </p>
                <form action={requestDeletionAction} className="stack">
                  <label htmlFor="moi-confirmation">Pour confirmer, saisissez votre adresse : {identity.email}</label>
                  <input id="moi-confirmation" name="confirmation" type="email" autoComplete="off" required />
                  <button type="submit">Supprimer mon compte</button>
                </form>
              </details>
            )}
          </div>
        </li>
      </ul>
    </>
  );
}
