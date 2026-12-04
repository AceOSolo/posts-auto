import type { AccountSummary } from '@posts-auto/services';
import Link from 'next/link';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { delegatesAction, pauseAction } from '../../espace/actions.ts';
import { publishModeAction } from '../actions.ts';
import styles from './comptes.module.css';

const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' });

interface Member {
  readonly userId: string;
  readonly fullName: string | null;
  readonly email: string;
  readonly role: string;
}

/**
 * Réglages d'un compte qui ne relèvent pas de sa ligne éditoriale : connexion, mode de
 * publication, validateurs, arrêt. Affichés sur la fiche, ouverte par la roue de la liste.
 */
export function AccountSettings({
  workspaceId,
  account,
  members,
  delegates,
  canManage,
  canResume,
  billedHere,
}: {
  workspaceId: string;
  account: AccountSummary;
  members: readonly Member[];
  delegates: ReadonlySet<string>;
  canManage: boolean;
  canResume: boolean;
  billedHere: boolean;
}) {
  const needsReconnect = account.status === 'expired' || account.status === 'expiring' || account.connectionExpiresAt === null;
  const canReconnect = account.isMine && account.kind === 'profile';
  const showPause = canManage && (account.status !== 'paused' || canResume);

  return (
    <section aria-labelledby="publication-titre" id="publication" className={styles.settings}>
      <h2 id="publication-titre">Publication et validation</h2>
      <p className="muted">
        {account.connectionExpiresAt ? `Connexion valable jusqu’au ${dateFormat.format(account.connectionExpiresAt)}.` : 'Aucune connexion active.'}{' '}
        {canReconnect && <Link href={`/comptes/${workspaceId}/connecter`}>Reconnecter mon profil</Link>}
      </p>

      {/* PUB-09 : publication à la main, le post validé est envoyé par e-mail au titulaire au créneau. */}
      {account.canDisconnect && (
        <form action={publishModeAction.bind(null, workspaceId, account.id)}>
          <input type="hidden" name="mode" value={account.publishMode === 'auto' ? 'manual' : 'auto'} />
          <input type="hidden" name="retour" value="fiche" />
          <SubmitButton>{account.publishMode === 'auto' ? 'Publier moi-même' : 'Reprendre la publication automatique'}</SubmitButton>
          {account.publishMode === 'auto' && <p className="hint">Au créneau, le post validé vous est envoyé par e-mail.{billedHere ? ' Le compte reste facturé.' : ''}</p>}
        </form>
      )}

      {/* ROL-01 : qui peut valider à la place du titulaire. */}
      {canManage && (
        <form action={delegatesAction.bind(null, workspaceId, account.id)} className="stack">
          <input type="hidden" name="retour" value="fiche" />
          <fieldset>
            <legend>{account.holderUserId === null ? 'Peuvent valider les posts de ce compte' : 'Peuvent valider à la place du titulaire'}</legend>
            {members
              .filter((member) => member.userId !== account.holderUserId && member.role !== 'viewer')
              .map((member) => (
                <label key={member.userId} className="check">
                  <input type="checkbox" name="delegue" value={member.userId} defaultChecked={delegates.has(member.userId)} /> {member.fullName ?? member.email}
                </label>
              ))}
          </fieldset>
          <SubmitButton>Enregistrer les validateurs</SubmitButton>
        </form>
      )}

      {/* LNK-07 : ni rédaction ni publication, plus facturé à partir du mois suivant. */}
      {showPause && (
        <form action={pauseAction.bind(null, workspaceId, account.id)}>
          <input type="hidden" name="pause" value={account.status === 'paused' ? 'non' : 'oui'} />
          <input type="hidden" name="retour" value="fiche" />
          <SubmitButton>{account.status === 'paused' ? 'Reprendre ce compte' : billedHere ? 'Arrêter ce compte et sa facturation' : 'Arrêter ce compte'}</SubmitButton>
          {account.status !== 'paused' && <p className="hint">{billedHere ? 'Rien n’est plus rédigé ni publié, et le compte n’est plus facturé à partir du mois suivant.' : 'Rien n’est plus rédigé ni publié.'}</p>}
        </form>
      )}
      {canManage && !canResume && account.status === 'paused' && <p className="hint">Votre agence peut reprendre ce compte.</p>}
    </section>
  );
}
