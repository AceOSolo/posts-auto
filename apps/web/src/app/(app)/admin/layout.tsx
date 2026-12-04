import type { ReactNode } from 'react';
import { requireAdmin } from '../../../server/admin.ts';

/** Back-office de l'éditeur (ADM-01 à ADM-06). Ses pages sont dans le menu, sous Mon compte › Back-office. */
export default async function AdminLayout({ children }: { children: ReactNode }) {
  await requireAdmin();
  return children;
}
