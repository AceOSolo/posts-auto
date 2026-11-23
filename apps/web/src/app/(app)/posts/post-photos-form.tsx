'use client';

import { type FormEvent, useState } from 'react';
import { SubmitButton } from '../../../components/submit-button.tsx';
import { photosProblem } from '../../../components/upload-limits.ts';

/** Ajout de photos à un post : trop nombreuses ou trop lourdes, on le dit avant l'envoi. */
export function PostPhotosForm({ action, maxFiles }: { readonly action: (form: FormData) => Promise<void>; readonly maxFiles: number }) {
  const [problem, setProblem] = useState<string | null>(null);

  const check = (event: FormEvent<HTMLFormElement>) => {
    const input = event.currentTarget.elements.namedItem('photos') as HTMLInputElement;
    const found = photosProblem([...(input.files ?? [])], { maxFiles, checkTotal: true });
    setProblem(found);
    if (found !== null) event.preventDefault();
  };

  return (
    <form action={action} onSubmit={check} className="stack">
      <label htmlFor="photos">Ajouter des photos (JPG, PNG ou GIF, 10 Mo au plus chacune)</label>
      <input id="photos" name="photos" type="file" accept="image/jpeg,image/png,image/gif" multiple required onChange={() => setProblem(null)} />
      {problem !== null && (
        <p className="flash error" role="alert">
          {problem}
        </p>
      )}
      <SubmitButton pendingLabel="Envoi des photos…">Ajouter</SubmitButton>
    </form>
  );
}
