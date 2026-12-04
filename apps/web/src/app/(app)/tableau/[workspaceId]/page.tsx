import { notFound, redirect } from 'next/navigation';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** L'ancien tableau de bord : tout y doublait l'accueil, ses statistiques sont désormais en pied d'accueil. Reste pour les liens déjà envoyés. */
export default async function DashboardPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  if (!UUID.test(workspaceId)) notFound();
  redirect(`/?client=${workspaceId}#statistiques`);
}
