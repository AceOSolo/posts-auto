'use client';

import { type FormEvent, useActionState, useState } from 'react';
import { SubmitButton } from '../../../components/submit-button.tsx';
import { photosProblem } from '../../../components/upload-limits.ts';
import { EMPTY_FORM_STATE, type PostFormState } from './form-state.ts';

/** Ajout de photos à un post : trop nombreuses ou trop lourdes, on le dit avant l'envoi. */
export function PostPhotosForm({
  action,
  maxFiles,
  stamp,
}: {
  readonly action: (state: PostFormState, form: FormData) => Promise<PostFormState>;
  readonly maxFiles: number;
  readonly stamp: string;
}) {
  const [state, formAction] = useActionState(action, EMPTY_FORM_STATE);
  const [problem, setProblem] = useState<string | null>(null);

  const check = (event: FormEvent<HTMLFormElement>) => {
    const input = event.currentTarget.elements.namedItem('photos') as HTMLInputElement;
    const found = photosProblem([...(input.files ?? [])], { maxFiles, checkTotal: true });
    setProblem(found);
    if (found !== null) event.preventDefault();
  };
  const shown = problem ?? state.message;

  return (
    <form
      action={formAction}
      onSubmit={check}
      onReset={(event) => {
        // Envoi refusé : les photos choisies restent sélectionnées.
        if (state.message !== null) event.preventDefault();
      }}
      className="stack"
    >
      <input type="hidden" name="contenu" value={stamp} />
      <label htmlFor="photos">Ajouter des photos (JPG, PNG ou GIF, 10 Mo au plus chacune)</label>
      <input id="photos" name="photos" type="file" accept="image/jpeg,image/png,image/gif" multiple required onChange={() => setProblem(null)} />
      {shown !== null && (
        <p className="flash error" role="alert">
          {shown}
        </p>
      )}
      <SubmitButton pendingLabel="Envoi des photos…">Ajouter</SubmitButton>
    </form>
  );
}
