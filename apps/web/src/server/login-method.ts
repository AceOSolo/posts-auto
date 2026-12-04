/**
 * Méthode de connexion retenue sur cet appareil : après une connexion par mot de passe, l'écran
 * de connexion propose d'emblée le mot de passe. Ne dit rien du compte ; simple préférence.
 */
import { cookies } from 'next/headers';

const LOGIN_METHOD_COOKIE = 'rostra-connexion';
const ONE_YEAR_SECONDS = 365 * 24 * 3600;

export type LoginMethod = 'lien' | 'mot-de-passe';

export async function rememberPasswordMethod(): Promise<void> {
  (await cookies()).set(LOGIN_METHOD_COOKIE, 'mot-de-passe', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: ONE_YEAR_SECONDS,
  });
}

export async function forgetPasswordMethod(): Promise<void> {
  (await cookies()).delete(LOGIN_METHOD_COOKIE);
}

/** Méthode demandée dans l'adresse, sinon celle retenue sur l'appareil, sinon le lien. */
export async function loginMethod(requested: unknown): Promise<LoginMethod> {
  if (requested === 'lien' || requested === 'mot-de-passe') return requested;
  return (await cookies()).get(LOGIN_METHOD_COOKIE)?.value === 'mot-de-passe' ? 'mot-de-passe' : 'lien';
}
