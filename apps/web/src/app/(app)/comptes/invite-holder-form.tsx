import { SubmitButton } from '../../../components/submit-button.tsx';
import { SubmitToken } from '../../../components/submit-token.tsx';
import { inviteHolderAction } from './actions.ts';

/** La personne invitée connecte elle-même son profil : le client d'une agence (X2-05) ou un collègue. */
export function InviteHolderForm({ workspaceId, back, primary, who = 'client' }: { workspaceId: string; back: 'comptes' | 'demarrage'; primary: boolean; who?: 'client' | 'collegue' }) {
  return (
    <form action={inviteHolderAction.bind(null, workspaceId, back)} className="stack">
      <SubmitToken />
      <label htmlFor="titulaire-email">{who === 'client' ? 'Adresse e-mail du client' : 'Adresse e-mail de la personne'}</label>
      <input id="titulaire-email" name="email" type="email" required autoComplete="off" />
      <label htmlFor="titulaire-nom">Son nom (facultatif)</label>
      <input id="titulaire-nom" name="nom" type="text" autoComplete="off" maxLength={120} />
      <SubmitButton {...(primary ? { className: 'primary' } : {})} pendingLabel="Envoi…">
        {who === 'client' ? 'Inviter le client à connecter son profil' : 'Envoyer l’invitation'}
      </SubmitButton>
    </form>
  );
}
