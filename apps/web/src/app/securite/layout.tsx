import { mfaStatus } from '@posts-auto/services';
import type { ReactNode } from 'react';
import { database } from '../../server/context.ts';
import { requireUserId } from '../../server/session.ts';
import AppLayout from '../(app)/layout.tsx';

/**
 * La page reste dans Mon compte, avec le menu. Seule exception : quand la double authentification
 * est exigée et en retard, elle s'affiche seule, car le reste de l'application est bloqué.
 */
export default async function SecurityLayout({ children }: { children: ReactNode }) {
  const userId = await requireUserId({ allowMfaSetup: true });
  const { overdue } = await mfaStatus(database(), userId, new Date());
  if (overdue) return <main className="narrow">{children}</main>;
  return <AppLayout>{children}</AppLayout>;
}
