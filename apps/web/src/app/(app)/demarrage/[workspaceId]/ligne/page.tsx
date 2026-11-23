import { ForbiddenError, NotFoundError, getEditorialDraft, getOnboarding } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { Flash } from '../../../../../components/flash.tsx';
import { database } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { saveDraftFieldAction, validateLineAction } from '../../actions.ts';
import styles from '../demarrage.module.css';
import { LineReview } from './line-review.tsx';

export const metadata: Metadata = { title: 'Relire ma ligne éditoriale' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** ONB-04 : la ligne proposée, en résumé ; une action principale, chaque champ modifiable à part. */
export default async function LineReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let data;
  try {
    data = await Promise.all([getOnboarding(database(), userId, workspaceId), getEditorialDraft(database(), userId, workspaceId)]);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) redirect(`/demarrage/${workspaceId}`);
    throw error;
  }
  const [onboarding, draft] = data;
  if (draft === null) redirect(`/demarrage/${workspaceId}?etape=ligne`);
  const index = onboarding.steps.findIndex((step) => step.key === 'ligne');

  return (
    <div className={styles.page}>
      <p className="back-link">
        <Link href={`/demarrage/${workspaceId}?etape=ligne`}>← Étapes du démarrage</Link>
      </p>
      <p className={styles.eyebrow}>
        Étape {index + 1} sur {onboarding.steps.length}
      </p>
      <h1>Relisez votre ligne éditoriale</h1>
      <p>C’est ce que l’IA saura de vous pour écrire vos posts. Vos corrections sont enregistrées au fur et à mesure.</p>
      <Flash code={message} />
      <LineReview draft={draft} save={saveDraftFieldAction.bind(null, workspaceId)} validate={validateLineAction.bind(null, workspaceId)} />
    </div>
  );
}
