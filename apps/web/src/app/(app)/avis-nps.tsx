import { npsDue } from '@posts-auto/services';
import { SubmitButton } from '../../components/submit-button.tsx';
import { database } from '../../server/context.ts';
import { npsAction } from './avis-actions.ts';

const MESSAGES: Readonly<Record<string, { tone: 'success' | 'error'; text: string }>> = {
  'avis-merci': { tone: 'success', text: 'Merci pour votre avis : il est lu par l’équipe Rostra.' },
  'avis-plus-tard': { tone: 'success', text: 'D’accord, nous vous reposerons la question plus tard.' },
  note_invalide: { tone: 'error', text: 'Choisissez une note de 0 à 10.' },
};

/** M8 (docs/cadrage/02-ce-qui-manque.md) : une question, une fois par trimestre au plus, au propriétaire. */
export async function NpsCard({ userId, message, now }: { userId: string; message: string | null; now: Date }) {
  const flash = message !== null ? MESSAGES[message] : undefined;
  const due = await npsDue(database(), userId, now).catch(() => false);
  if (!due && flash === undefined) return null;
  return (
    <section id="avis" aria-labelledby="avis-titre">
      <h2 id="avis-titre">Votre avis</h2>
      {flash !== undefined && (
        <p className={`flash ${flash.tone}`} role={flash.tone === 'error' ? 'alert' : 'status'}>
          {flash.text}
        </p>
      )}
      {due && (
        <form action={npsAction} className="stack">
          <fieldset>
            <legend>Recommanderiez-vous Rostra à une autre entreprise ? (0 : pas du tout, 10 : sans hésiter)</legend>
            <p className="inline-fields">
              {Array.from({ length: 11 }, (_, n) => (
                <label key={n} className="check">
                  <input type="radio" name="note" value={n} /> {n}
                </label>
              ))}
            </p>
          </fieldset>
          <label htmlFor="avis-commentaire">Qu’est-ce qui compte le plus pour vous ? (facultatif)</label>
          <textarea id="avis-commentaire" name="commentaire" rows={2} maxLength={1000} />
          <p className="inline-fields">
            <SubmitButton className="primary" name="choix" value="envoyer">
              Envoyer
            </SubmitButton>
            <SubmitButton name="choix" value="plus-tard">
              Plus tard
            </SubmitButton>
          </p>
        </form>
      )}
    </section>
  );
}
