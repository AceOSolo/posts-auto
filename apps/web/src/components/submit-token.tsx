import { randomUUID } from 'node:crypto';
import { SUBMIT_TOKEN_FIELD } from '@posts-auto/services';

/**
 * Jeton à usage unique d'un formulaire qui crée quelque chose : le serveur ne crée qu'une fois,
 * même si le formulaire est envoyé deux fois. Le lire avec `submissionToken(form.get(SUBMIT_TOKEN_FIELD))`.
 */
export function SubmitToken() {
  return <input type="hidden" name={SUBMIT_TOKEN_FIELD} value={randomUUID()} />;
}
