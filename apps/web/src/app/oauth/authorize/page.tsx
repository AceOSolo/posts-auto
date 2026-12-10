/**
 * M17 : autorisation d'un assistant (Claude, ChatGPT…). La personne se connecte à Rostra,
 * choisit l'espace, puis autorise ou refuse. L'assistant agit ensuite avec ses droits, sans
 * jamais pouvoir valider ni publier un post.
 */
import { AuthorizationPageError, AuthorizationRedirectError, type AuthorizationRequest, checkAuthorizationRequest, listMyWorkspaces, myIdentity } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { database } from '../../../server/context.ts';
import { currentSession, requireUserId } from '../../../server/session.ts';
import { AuthShell } from '../../connexion/auth-shell.tsx';
import styles from '../../connexion/connexion.module.css';

export const metadata: Metadata = { title: 'Connecter un assistant', robots: { index: false } };
export const dynamic = 'force-dynamic';

const FIELDS = ['client_id', 'redirect_uri', 'response_type', 'state', 'code_challenge', 'code_challenge_method'] as const;

function Refusal({ message }: { message: string }) {
  return (
    <AuthShell title="Connexion impossible">
      <p className={styles.intro}>{message}</p>
      <p className={styles.note}>
        <Link href="/">Revenir à Rostra</Link>
      </p>
    </AuthShell>
  );
}

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = await searchParams;
  const params = Object.fromEntries(FIELDS.map((field) => [field, typeof raw[field] === 'string' ? raw[field] : undefined]));
  let request: AuthorizationRequest;
  try {
    request = await checkAuthorizationRequest(database(), params);
  } catch (error) {
    if (error instanceof AuthorizationPageError) return <Refusal message={error.message} />;
    // Jamais de renvoi automatique avant connexion : l'enregistrement des assistants est ouvert à
    // tous, une adresse de retour enregistrée ferait de Rostra un relais vers n'importe quel site.
    if (error instanceof AuthorizationRedirectError) return <Refusal message={`La demande de l’assistant est incomplète (${error.message}). Relancez la connexion depuis l’assistant.`} />;
    throw error;
  }

  // Connexion d'abord, avec retour ici ; un accès du support ne connecte jamais d'assistant.
  const userId = await requireUserId();
  if ((await currentSession())?.supportAdminId != null) return <Refusal message="Un accès du support ne peut pas connecter d’assistant : seule la personne elle-même le peut." />;
  const [workspaces, identity] = await Promise.all([listMyWorkspaces(database(), userId), myIdentity(database(), userId, new Date())]);
  if (workspaces.length === 0) return <Refusal message="Vous n’êtes membre d’aucun espace Rostra." />;

  return (
    <AuthShell title={`Connecter ${request.clientName}`} intro={`${request.clientName} demande l’accès à Rostra, en votre nom.`}>
      <div className="stack">
        <p>Il pourra :</p>
        <ul>
          <li>lire les comptes LinkedIn et les posts de l’espace ;</li>
          <li>demander un post, que Rostra rédige et que son titulaire valide ;</li>
          <li>proposer une idée de sujet.</li>
        </ul>
        <p>
          <strong>Il ne pourra jamais valider, modifier ni publier un post.</strong> Vous retirez cet accès quand vous voulez, dans Mon compte.
        </p>
      </div>
      <form action="/oauth/authorize/decision" method="post" className={styles.formulaire}>
        {FIELDS.map((field) => {
          const value = field === 'redirect_uri' ? request.redirectUri : params[field];
          return value === undefined ? null : <input key={field} type="hidden" name={field} value={value} />;
        })}
        {workspaces.length === 1 ? (
          <input type="hidden" name="espace" value={workspaces[0]?.id} />
        ) : (
          <>
            <label htmlFor="espace">Espace</label>
            <select id="espace" name="espace" required>
              {workspaces.map((ws) => (
                <option key={ws.id} value={ws.id}>
                  {ws.name}
                </option>
              ))}
            </select>
          </>
        )}
        <button type="submit" name="decision" value="autoriser" className="primary">
          Autoriser
        </button>
        <button type="submit" name="decision" value="refuser" className={styles.actionSecondaire}>
          Refuser
        </button>
      </form>
      <p className={styles.note}>
        Connecté à Rostra en tant que {identity.email}.
      </p>
      <p className={styles.note}>
        Vous serez renvoyé vers l’assistant ({new URL(request.redirectUri).host || new URL(request.redirectUri).protocol}).
      </p>
    </AuthShell>
  );
}
