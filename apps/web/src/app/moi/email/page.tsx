import { pendingEmailChange } from '@posts-auto/services';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { database } from '../../../server/context.ts';
import { confirmEmailAction } from './actions.ts';

export const metadata: Metadata = { title: 'Confirmer mon adresse', robots: { index: false } };
export const dynamic = 'force-dynamic';

/** Ouverte depuis l'e-mail : rien n'est appliqué sans le clic (les antivirus ouvrent les liens). */
export default async function ConfirmEmailPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { jeton } = await searchParams;
  if (typeof jeton !== 'string' || jeton.length < 20) redirect('/connexion?message=email_lien');
  const email = await pendingEmailChange(database(), jeton, new Date());
  if (email === null) redirect('/connexion?message=email_lien');
  return (
    <main className="narrow">
      <h1>Confirmer mon adresse</h1>
      <p>
        Votre compte utilisera désormais <strong>{email}</strong>. Vous devrez vous reconnecter avec cette adresse.
      </p>
      <form action={confirmEmailAction}>
        <input type="hidden" name="jeton" value={jeton} />
        <button type="submit" className="primary">
          Confirmer cette adresse
        </button>
      </form>
    </main>
  );
}
