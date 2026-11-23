'use client';

/**
 * Ajout de photos à la médiathèque. Avec JavaScript, les photos partent une par une : le total
 * n'est plus limité par la taille d'un envoi, et une photo refusée n'empêche pas les autres.
 * Sans JavaScript, le formulaire s'envoie d'un bloc.
 */
import { useRouter } from 'next/navigation';
import { type FormEvent, useRef, useState } from 'react';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import { photosProblem } from '../../../../../components/upload-limits.ts';

interface Props {
  readonly action: (form: FormData) => Promise<void>;
  readonly uploadOne: (form: FormData) => Promise<{ readonly ok: boolean; readonly message?: string }>;
  readonly maxFiles: number;
  readonly folders: readonly string[];
  readonly basePath: string;
}

export function LibraryUpload({ action, uploadOne, maxFiles, folders, basePath }: Props) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [problems, setProblems] = useState<readonly string[]>([]);

  const send = async (form: HTMLFormElement, files: readonly File[]) => {
    const data = new FormData(form);
    const failed: string[] = [];
    setProblems([]);
    for (const [index, file] of files.entries()) {
      setProgress({ done: index, total: files.length });
      const one = new FormData();
      one.set('photos', file);
      one.set('dossier', String(data.get('dossier') ?? ''));
      one.set('mots-cles', String(data.get('mots-cles') ?? ''));
      try {
        const result = await uploadOne(one);
        if (!result.ok) failed.push(`${file.name} : ${result.message ?? 'photo refusée.'}`);
      } catch {
        failed.push(`${file.name} : l’envoi a échoué, vérifiez votre connexion.`);
      }
    }
    setProgress(null);
    if (failed.length === 0) {
      form.reset();
      router.replace(`${basePath}?message=${files.length > 1 ? 'photos-mediatheque' : 'photo-mediatheque'}`);
    } else {
      setProblems(failed);
    }
    router.refresh();
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (progress !== null) return;
    const files = [...(input.current?.files ?? [])];
    const problem = photosProblem(files, { maxFiles, checkTotal: false });
    if (problem !== null) {
      setProblems([problem]);
      return;
    }
    void send(event.currentTarget, files);
  };

  return (
    <form action={action} onSubmit={onSubmit} className="stack">
      <label htmlFor="photos">Ajouter des photos (JPG, PNG ou GIF, 10 Mo au plus chacune, {maxFiles} à la fois)</label>
      <input ref={input} id="photos" name="photos" type="file" accept="image/jpeg,image/png,image/gif" multiple required />
      <label htmlFor="dossier">Dossier (facultatif)</label>
      <input id="dossier" name="dossier" list="dossiers" maxLength={60} placeholder="Ex. : Chantiers" />
      <datalist id="dossiers">
        {folders.map((f) => (
          <option key={f} value={f} />
        ))}
      </datalist>
      <label htmlFor="mots-cles">Mots-clés, séparés par des virgules (facultatif)</label>
      <input id="mots-cles" name="mots-cles" maxLength={400} placeholder="Ex. : échafaudage, équipe, casque" />
      <div aria-live="polite">
        {problems.length > 0 && (
          <div className="flash error">
            {problems.map((problem) => (
              <p key={problem}>{problem}</p>
            ))}
          </div>
        )}
      </div>
      <SubmitButton className={progress !== null ? 'primary is-pending' : 'primary'} disabled={progress !== null} aria-busy={progress !== null || undefined} pendingLabel="Envoi…">
        {progress === null ? (
          'Ajouter à la médiathèque'
        ) : (
          <>
            <span className="submit-spinner" aria-hidden="true" />
            {`Envoi de la photo ${progress.done + 1} sur ${progress.total}…`}
          </>
        )}
      </SubmitButton>
    </form>
  );
}
