import { openWeeklyQuestions } from '@posts-auto/services';
import { SubmitButton } from '../../components/submit-button.tsx';
import { database } from '../../server/context.ts';
import { stopWeeklyQuestionsAction, weeklyQuestionAction } from './question-actions.ts';

const MESSAGES: Readonly<Record<string, { tone: 'success' | 'error'; text: string }>> = {
  'question-repondue': { tone: 'success', text: 'Merci : votre réponse devient une idée pour vos prochains posts.' },
  'question-ecartee': { tone: 'success', text: 'D’accord : une nouvelle question arrivera lundi.' },
  'question-arretee': { tone: 'success', text: 'Plus de question de la semaine. Pour la retrouver : Notifications, réglages des e-mails.' },
  reponse_trop_courte: { tone: 'error', text: 'Deux ou trois phrases suffisent, mais il en faut au moins une.' },
};

/**
 * M3 (docs/cadrage/02-ce-qui-manque.md) : la question de la semaine, pour chaque profil dont la
 * personne est titulaire. Une réponse de deux ou trois phrases devient une idée retenue.
 */
export async function WeeklyQuestionCard({ userId, message, now }: { userId: string; message: string | null; now: Date }) {
  const questions = await openWeeklyQuestions(database(), userId, now).catch(() => []);
  const flash = message !== null ? MESSAGES[message] : undefined;
  if (questions.length === 0 && flash === undefined) return null;
  return (
    <section id="question" aria-labelledby="question-titre">
      <h2 id="question-titre">Votre question de la semaine</h2>
      {flash !== undefined && (
        <p className={`flash ${flash.tone}`} role={flash.tone === 'error' ? 'alert' : 'status'}>
          {flash.text}
        </p>
      )}
      {questions.map((q) => (
        <form key={q.accountId} action={weeklyQuestionAction.bind(null, q.accountId)} className="stack">
          <label htmlFor={`reponse-${q.accountId}`}>
            <strong>{q.question}</strong>
            {questions.length > 1 && <span className="muted"> · {q.accountName}</span>}
          </label>
          <textarea id={`reponse-${q.accountId}`} name="reponse" rows={3} maxLength={3000} placeholder="Deux ou trois phrases suffisent. Sur téléphone, vous pouvez dicter." />
          <p className="inline-fields">
            <SubmitButton className="primary" name="choix" value="repondre">
              Envoyer
            </SubmitButton>
            <SubmitButton name="choix" value="plus-tard" formNoValidate>
              Pas cette semaine
            </SubmitButton>
          </p>
        </form>
      ))}
      {questions.length > 0 && (
        <>
          <p className="hint">Votre réponse sert de matière à un post écrit pour vous ; vous le validerez comme les autres.</p>
          <form action={stopWeeklyQuestionsAction}>
            <SubmitButton className="link">{questions.length > 1 ? 'Ne plus me poser de questions' : 'Ne plus me poser de question'}</SubmitButton>
          </form>
        </>
      )}
    </section>
  );
}
