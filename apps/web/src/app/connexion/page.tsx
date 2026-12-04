import { safeReturnPath } from '@posts-auto/core';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Flash } from '../../components/flash.tsx';
import { SessionDraftKeeper } from '../../components/session-draft.tsx';
import { ssoProviders } from '../../server/context.ts';
import { type LoginMethod, loginMethod } from '../../server/login-method.ts';
import { currentUserId } from '../../server/session.ts';
import { passwordLogin, requestLink } from './actions.ts';
import { AuthShell, SsoIcon } from './auth-shell.tsx';
import styles from './connexion.module.css';

export const metadata: Metadata = { title: 'Connexion' };
// Les fournisseurs de connexion proposés dépendent de la configuration du serveur.
export const dynamic = 'force-dynamic';

export default async function LoginPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { message, retour, mode } = await searchParams;
  // Retour exact à la page demandée, à travers le lien reçu par e-mail ; adresse interne uniquement.
  const back = safeReturnPath(retour);
  if ((await currentUserId()) !== null) redirect(back ?? '/');
  const backQuery = back === null ? '' : `?retour=${encodeURIComponent(back)}`;
  const switchTo = (target: LoginMethod) => `/connexion?mode=${target}${back === null ? '' : `&retour=${encodeURIComponent(back)}`}`;

  // Lien demandé : un seul message à lire, sans le formulaire. Le texte ne dit pas si l'adresse existe.
  if (message === 'envoye') {
    return (
      <AuthShell title="Regardez votre boîte mail">
        <Flash code={message} />
        <p className={styles.note}>Rien reçu ? Pensez à vérifier vos indésirables.</p>
        <Link href={`/connexion${backQuery}`} className={`button ${styles.actionSecondaire}`}>
          Utiliser une autre adresse
        </Link>
      </AuthShell>
    );
  }

  // Mot de passe choisi dans Mon compte : proposé d'emblée sur l'appareil où il a déjà servi.
  const method = await loginMethod(mode);
  const providers = ssoProviders();
  return (
    <AuthShell
      title="Connexion"
      intro={method === 'mot-de-passe' ? 'Avec votre adresse e-mail et votre mot de passe.' : 'Recevez un lien par e-mail, sans mot de passe.'}
      footer={
        <p>
          Pas encore de compte ? <Link href="/inscription">Essayer gratuitement</Link>
        </p>
      }
    >
      <Flash code={message} />
      {message === 'session-expiree' && <SessionDraftKeeper back={back} />}
      {method === 'mot-de-passe' ? (
        <>
          <form action={passwordLogin} className={styles.formulaire}>
            {back !== null && <input type="hidden" name="retour" value={back} />}
            <label htmlFor="email">Adresse e-mail professionnelle</label>
            <input id="email" name="email" type="email" autoComplete="username" inputMode="email" placeholder="vous@entreprise.fr" required />
            <label htmlFor="mot-de-passe">Mot de passe</label>
            <input id="mot-de-passe" name="mot-de-passe" type="password" autoComplete="current-password" maxLength={128} required />
            <button type="submit" className="primary">
              Se connecter
            </button>
          </form>
          <p className={styles.note}>
            Mot de passe oublié ou pas encore choisi ? <Link href={switchTo('lien')}>Recevoir un lien par e-mail</Link>
          </p>
        </>
      ) : (
        <>
          <form action={requestLink} className={styles.formulaire}>
            {back !== null && <input type="hidden" name="retour" value={back} />}
            <label htmlFor="email">Adresse e-mail professionnelle</label>
            <input id="email" name="email" type="email" autoComplete="email" inputMode="email" placeholder="vous@entreprise.fr" required />
            <button type="submit" className="primary">
              Recevoir mon lien
            </button>
          </form>
          <p className={styles.note}>
            <Link href={switchTo('mot-de-passe')}>Se connecter avec mon mot de passe</Link>
          </p>
        </>
      )}
      {/* ONB-01 : connexion avec Google ou Microsoft, pour un compte existant. */}
      {providers.length > 0 && (
        <>
          <p className={styles.separateur}>ou continuer avec</p>
          <div className={styles.sso}>
            {providers.map((p) => (
              <a key={p.key} href={`/connexion/sso/${p.key}${backQuery}`} className="button" aria-label={`Se connecter avec ${p.label}`}>
                <SsoIcon provider={p.key} />
                {p.label}
              </a>
            ))}
          </div>
          <p className={styles.note}>Première connexion ? Passez par le lien e-mail ou par votre invitation.</p>
        </>
      )}
    </AuthShell>
  );
}
