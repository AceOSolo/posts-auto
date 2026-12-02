import { ACCOUNT_DELETION_GRACE_DAYS, accountDeletionStatus, mfaStatus, myIdentity, revokeAllSessions } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Flash } from '../../../components/flash.tsx';
import { PageHeader } from '../../../components/page-header.tsx';
import { database } from '../../../server/context.ts';
import { clearSessionCookie, requireUserId } from '../../../server/session.ts';
import { cancelDeletionAction, requestDeletionAction, requestEmailChangeAction, updateNameAction } from './actions.ts';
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
  const [mfa, identity, deletion] = await Promise.all([mfaStatus(database(), userId, now), myIdentity(database(), userId, now), accountDeletionStatus(database(), userId)]);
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
