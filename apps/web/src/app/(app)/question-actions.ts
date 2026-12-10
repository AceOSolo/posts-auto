'use server';

import { ForbiddenError, NotFoundError, RefusedError, answerWeeklyQuestion, dismissWeeklyQuestion, stopWeeklyQuestions } from '@posts-auto/services';
import { revalidatePath } from 'next/cache';
import { notFound, redirect } from 'next/navigation';
import { database } from '../../server/context.ts';
import { requireUserId } from '../../server/session.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** M3 : réponse à la question de la semaine, ou « pas cette semaine ». */
export async function weeklyQuestionAction(accountId: string, form: FormData): Promise<void> {
  if (!UUID.test(accountId)) notFound();
  const userId = await requireUserId();
  let message: string;
  try {
    if (form.get('choix') === 'plus-tard') {
      await dismissWeeklyQuestion(database(), userId, accountId, new Date());
      message = 'question-ecartee';
    } else {
      await answerWeeklyQuestion(database(), userId, accountId, String(form.get('reponse') ?? ''), new Date());
      message = 'question-repondue';
    }
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    if (error instanceof ForbiddenError) message = 'interdit';
    else if (error instanceof RefusedError) message = error.code;
    else throw error;
  }
  revalidatePath('/');
  redirect(`/?question=${message}#question`);
}

/** M3 : « ne plus me poser de question », pour tous les profils de la personne. */
export async function stopWeeklyQuestionsAction(): Promise<void> {
  const userId = await requireUserId();
  await stopWeeklyQuestions(database(), userId);
  revalidatePath('/');
  redirect('/?question=question-arretee#question');
}
