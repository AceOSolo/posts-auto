import { TRIAL_DAYS, cleanSignupSource, expressSample } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Flash } from '../../components/flash.tsx';
import { SubmitButton } from '../../components/submit-button.tsx';
import { SubmitToken } from '../../components/submit-token.tsx';
import { database } from '../../server/context.ts';
import { currentUserId } from '../../server/session.ts';
import { requestSignupAction } from './actions.ts';

export const metadata: Metadata = { title: 'Créer un compte' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ONB-01, ONB-02, ONB-06 : inscription en libre-service, essai gratuit sans carte bancaire. */
export default async function SignupPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if ((await currentUserId()) !== null) redirect('/');
  const { message, parrain, depuis, exemple } = await searchParams;
  // M15 : arrivée par un lien de parrainage ; le code suit le formulaire.
  const referral = typeof parrain === 'string' && /^[a-z0-9]{8}$/i.test(parrain) ? parrain.toLowerCase() : null;
  // M16 : arrivée depuis un outil gratuit du site ; l'exemple rédigé donne le nom et le site de l'entreprise.
  const source = cleanSignupSource(typeof depuis === 'string' ? depuis : null);
  const sample = typeof exemple === 'string' && UUID.test(exemple) ? await expressSample(database(), exemple, new Date()) : null;
  return (
    <main className="narrow">
      <h1>Créer un compte</h1>
      <p className="muted">
        Essai gratuit de {TRIAL_DAYS} jours, sans carte bancaire : jusqu’à 3 comptes LinkedIn et 10 posts rédigés par l’IA, publiés pour de vrai après votre validation.
      </p>
      <Flash code={message} />
      {referral !== null && <p>Vous êtes invité par un client de Rostra : un mois vous sera offert après votre premier mois payé.</p>}
      <form action={requestSignupAction} className="stack">
        <SubmitToken />
        {referral !== null && <input type="hidden" name="parrain" value={referral} />}
        {source !== null && <input type="hidden" name="depuis" value={source} />}
        {sample !== null && <input type="hidden" name="exemple" value={sample.id} />}
        <label htmlFor="email">Adresse e-mail professionnelle</label>
        <input id="email" name="email" type="email" autoComplete="email" inputMode="email" required />
        <label htmlFor="nom">Votre nom</label>
        <input id="nom" name="nom" autoComplete="name" maxLength={120} required />
        <label htmlFor="organisation">Nom de votre entreprise ou de votre agence</label>
        <input id="organisation" name="organisation" autoComplete="organization" maxLength={120} required defaultValue={sample?.company ?? undefined} />
        <fieldset className="choices">
          <legend>Vous êtes</legend>
          <label>
            <input type="radio" name="type" value="entreprise" defaultChecked /> Une entreprise : les posts de vos dirigeants, collaborateurs et pages
          </label>
          <label>
            <input type="radio" name="type" value="agence" /> Une agence : les posts de plusieurs clients, chacun dans son espace
          </label>
        </fieldset>
        <label className="check">
          <input type="checkbox" name="conditions" value="oui" required /> J’agis à titre professionnel et j’accepte les <Link href="/cgu">conditions d’utilisation</Link> et les <Link href="/cgv">conditions de vente</Link>.
        </label>
        <p className="hint">
          Vos données sont traitées comme indiqué dans la <Link href="/confidentialite">politique de confidentialité</Link>.
        </p>
        <SubmitButton className="primary" pendingLabel="Envoi du lien…">
          Recevoir mon lien de confirmation
        </SubmitButton>
      </form>
      <p className="hint">
        Pas de mot de passe : vous vous connectez avec un lien reçu par e-mail. Déjà un compte ? <Link href="/connexion">Se connecter</Link>
      </p>
    </main>
  );
}
