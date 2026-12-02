import type { ReactNode } from 'react';
import AppLayout from '../(app)/layout.tsx';

/**
 * La page reste dans Mon compte, avec le menu, y compris quand la double authentification est en
 * retard : abonnement, données et déconnexion restent à portée de main.
 */
export default function SecurityLayout({ children }: { children: ReactNode }) {
  return <AppLayout>{children}</AppLayout>;
}
