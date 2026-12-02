import { SubmitButton } from '../../../components/submit-button.tsx';
import { SubmitToken } from '../../../components/submit-token.tsx';
import { inviteHolderAction } from './actions.ts';

/** Espace d'un client d'agence : le client connecte lui-même son profil (X2-05). */
export function InviteHolderForm({ workspaceId, back, primary }: { workspaceId: string; back: 'comptes' | 'demarrage'; primary: boolean }) {
  return (
    <form action={inviteHolderAction.bind(null, workspaceId, back)} className="stack">
      <SubmitToken />
      <label htmlFor="titulaire-email">Adresse e-mail du client</label>
      <input id="titulaire-email" name="email" type="email" required autoComplete="off" />
      <label htmlFor="titulaire-nom">Son nom (facultatif)</label>
      <input id="titulaire-nom" name="nom" type="text" autoComplete="off" maxLength={120} />
      <SubmitButton {...(primary ? { className: 'primary' } : {})} pendingLabel="Envoi…">
        Inviter le client à connecter son profil
      </SubmitButton>
    </form>
  );
}
