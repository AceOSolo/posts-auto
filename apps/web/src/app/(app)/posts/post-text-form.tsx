'use client';

import { useActionState, useState } from 'react';
import { SubmitButton } from '../../../components/submit-button.tsx';
import { diffWords } from '../../../components/text-diff.ts';
import { EMPTY_FORM_STATE, type PostFormState, type TextConflict } from './form-state.ts';
import styles from './post-page.module.css';

const same = (a: string, b: string) => a.replace(/\r\n/g, '\n').trim() === b.replace(/\r\n/g, '\n').trim();

function ConflictNotice({ conflict, text, reloadHref, onKeepCurrent }: { readonly conflict: TextConflict; readonly text: string; readonly reloadHref: string; readonly onKeepCurrent: () => void }) {
  return (
    <div className={`flash error ${styles.conflict}`} role="alert">
      <p>
        <strong>Ce post a changé pendant que vous le modifiiez.</strong> {conflict.changedBy === null ? '' : `Dernière version : ${conflict.changedBy}. `}Rien n’a été enregistré et votre saisie est conservée.
      </p>
      {conflict.sameText ? (
        <p>Le texte est le même : ce sont les photos ou le premier commentaire qui ont changé. Relisez le post, puis enregistrez.</p>
      ) : (
        <>
          <p>
            <del>Barré</del> : dans la version actuelle, absent de votre saisie. <ins>Surligné</ins> : ajouté par votre saisie.
          </p>
          <p className={styles.diff}>
            {diffWords(conflict.current, text).map((part, index) =>
              part.kind === 'same' ? <span key={index}>{part.text}</span> : part.kind === 'removed' ? <del key={index}>{part.text}</del> : <ins key={index}>{part.text}</ins>,
            )}
          </p>
        </>
      )}
      <a
        href={reloadHref}
        onClick={(event) => {
          event.preventDefault();
          onKeepCurrent();
        }}
      >
        Reprendre la version actuelle
      </a>
    </div>
  );
}

/**
 * Correction d'un texte du post (corps ou premier commentaire). Le formulaire garde la version
 * sur laquelle la personne travaille : une version plus récente n'est jamais remplacée sans
 * qu'elle l'ait vue et l'ait choisi.
 */
export function PostTextForm({
  action,
  name,
  label,
  initial,
  stamp,
  revision,
  status,
  rows,
  maxLength,
  required = false,
  submitLabel,
  reloadHref,
}: {
  readonly action: (state: PostFormState, form: FormData) => Promise<PostFormState>;
  readonly name: 'texte' | 'commentaire';
  readonly label: string;
  readonly initial: string;
  readonly stamp: string;
  readonly revision: number | null;
  readonly status?: string;
  readonly rows: number;
  readonly maxLength: number;
  readonly required?: boolean;
  readonly submitLabel: string;
  readonly reloadHref: string;
}) {
  const [state, formAction] = useActionState(action, EMPTY_FORM_STATE);
  const [text, setText] = useState(state.value ?? initial);
  const [base, setBase] = useState({ stamp, initial, revision });
  const [settled, setSettled] = useState<string | null>(null);

  // Sans saisie en cours, le formulaire suit la page ; avec une saisie, il garde sa version.
  if (stamp !== base.stamp && (same(text, base.initial) || same(text, initial))) {
    setBase({ stamp, initial, revision });
    setText(initial);
    if (state.conflict !== null) setSettled(state.conflict.stamp);
  }
  const conflict = state.conflict !== null && state.conflict.stamp !== settled ? state.conflict : null;
  const id = name === 'texte' ? 'texte' : 'commentaire-texte';

  return (
    <form action={formAction} className="stack">
      {status !== undefined && <input type="hidden" name="statut" value={status} />}
      <input type="hidden" name="contenu" value={conflict?.stamp ?? base.stamp} />
      <input type="hidden" name="revision" value={base.revision ?? ''} />
      {conflict !== null && (
        <ConflictNotice
          conflict={conflict}
          text={text}
          reloadHref={reloadHref}
          onKeepCurrent={() => {
            setBase({ stamp: conflict.stamp, initial: conflict.current, revision });
            setText(conflict.current);
            setSettled(conflict.stamp);
          }}
        />
      )}
      {state.message !== null && conflict === null && (
        <p className="flash error" role="alert">
          {state.message}
        </p>
      )}
      <label htmlFor={id}>{label}</label>
      <textarea id={id} name={name} value={text} data-draft-original={base.initial} onChange={(event) => setText(event.target.value)} rows={rows} maxLength={maxLength} required={required} />
      <SubmitButton>{conflict !== null && !conflict.sameText ? 'Remplacer par ma version' : submitLabel}</SubmitButton>
    </form>
  );
}
