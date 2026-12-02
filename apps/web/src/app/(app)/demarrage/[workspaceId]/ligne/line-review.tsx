'use client';

/**
 * Relecture de la ligne proposée : un résumé, une action principale, un seul champ ouvert à
 * la fois. Chaque correction part au serveur pendant la saisie ; si l'envoi échoue, le texte
 * reste à l'écran et la page prévient avant de se fermer.
 */
import type { DraftField, EditorialLineDraft } from '@posts-auto/services';
import { useCallback, useEffect, useRef, useState } from 'react';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import styles from './line-review.module.css';

const SAVE_DELAY_MS = 700;

const FIELDS: readonly { key: DraftField; title: string; rows: number; required?: boolean; hint?: string }[] = [
  { key: 'positioning', title: 'Qui vous êtes', rows: 4, required: true },
  { key: 'offers', title: 'Ce que vous proposez', rows: 4, required: true },
  { key: 'audiences', title: 'À qui vous parlez', rows: 3, required: true },
  { key: 'allowedProofs', title: 'Ce que vous pouvez affirmer', rows: 3, hint: 'Chiffres, références clients (avec leur accord), labels : seules ces preuves peuvent être citées.' },
  { key: 'tone', title: 'Votre ton', rows: 2 },
  { key: 'bannedPhrases', title: 'À ne jamais écrire', rows: 3, hint: 'Un mot ou une formule par ligne.' },
];

type SaveState = 'idle' | 'saving' | 'saved' | 'error';

interface Props {
  readonly draft: EditorialLineDraft;
  readonly save: (field: string, value: string) => Promise<{ readonly ok: boolean }>;
  readonly validate: () => Promise<void>;
}

export function LineReview({ draft, save, validate }: Props) {
  const [values, setValues] = useState<Record<DraftField, string>>(() => ({
    positioning: draft.positioning,
    offers: draft.offers,
    audiences: draft.audiences,
    allowedProofs: draft.allowedProofs,
    tone: draft.tone,
    bannedPhrases: draft.bannedPhrases,
  }));
  const [open, setOpen] = useState<DraftField | null>(() => FIELDS.find((field) => field.required === true && draft[field.key].trim() === '')?.key ?? null);
  const [state, setState] = useState<SaveState>('idle');
  /** Dernières valeurs à envoyer, par champ ; vide quand tout est enregistré. */
  const unsaved = useRef(new Map<DraftField, string>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = useRef<Promise<void>>(Promise.resolve());

  const flush = useCallback((): Promise<void> => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    // Les envois se suivent : le dernier texte saisi arrive toujours en dernier.
    running.current = running.current.then(async () => {
      for (const [field, value] of [...unsaved.current]) {
        setState('saving');
        try {
          const { ok } = await save(field, value);
          if (!ok) throw new Error('refus');
          if (unsaved.current.get(field) === value) unsaved.current.delete(field);
          setState(unsaved.current.size === 0 ? 'saved' : 'saving');
        } catch {
          setState('error');
          return;
        }
      }
    });
    return running.current;
  }, [save]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (unsaved.current.size > 0) event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const change = (field: DraftField, value: string) => {
    setValues((current) => ({ ...current, [field]: value }));
    unsaved.current.set(field, value);
    setState('saving');
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
  };

  const missing = FIELDS.filter((field) => field.required === true && values[field.key].trim() === '');

  const submit = async () => {
    await flush();
    if (unsaved.current.size > 0) return;
    await validate();
  };

  return (
    <>
      {(draft.sourceUrl !== null || draft.websiteError !== null || draft.toVerify.length > 0 || draft.suspiciousInstructions.length > 0) && (
        <div className={styles.notes}>
          {draft.sourceUrl !== null && <p className="hint">Préparée à partir de {draft.sourceUrl}.</p>}
          {draft.websiteError !== null && <p className="hint">{draft.websiteError}</p>}
          {draft.toVerify.length > 0 && (
            <details>
              <summary>À préciser si vous le pouvez ({draft.toVerify.length})</summary>
              <ul>
                {draft.toVerify.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </details>
          )}
          {draft.suspiciousInstructions.length > 0 && <p className="hint">Consignes trouvées dans les contenus lus, et ignorées : {draft.suspiciousInstructions.map((s) => `« ${s} »`).join(', ')}.</p>}
        </div>
      )}

      <div className={styles.summary}>
        {FIELDS.map((field) => {
          const value = values[field.key];
          const editing = open === field.key;
          return (
            <div key={field.key} className={`${styles.row} ${editing ? styles.rowEditing : ''}`}>
              {editing ? (
                <div className="stack">
                  <label htmlFor={`champ-${field.key}`}>{field.title}</label>
                  <textarea
                    id={`champ-${field.key}`}
                    rows={field.rows}
                    value={value}
                    maxLength={4000}
                    autoFocus
                    onChange={(event) => change(field.key, event.target.value)}
                    onBlur={() => void flush()}
                    {...(field.hint ? { 'aria-describedby': `aide-${field.key}` } : {})}
                  />
                  {field.hint && (
                    <p id={`aide-${field.key}`} className="hint">
                      {field.hint}
                    </p>
                  )}
                  <button
                    type="button"
                    className={styles.close}
                    onClick={() => {
                      void flush();
                      setOpen(null);
                    }}
                  >
                    Fermer
                  </button>
                </div>
              ) : (
                <>
                  <div className={styles.text}>
                    <h2 className={styles.title}>{field.title}</h2>
                    <p className={styles.value}>{value.trim() === '' ? <span className="muted">{field.required ? 'À compléter' : 'Rien pour l’instant'}</span> : value}</p>
                  </div>
                  <button
                    type="button"
                    className={styles.edit}
                    aria-label={`Modifier : ${field.title}`}
                    onClick={() => {
                      void flush();
                      setOpen(field.key);
                    }}
                  >
                    Modifier
                  </button>
                </>
              )}
            </div>
          );
        })}
      </div>

      <p className={styles.status} role="status">
        {state === 'saving' && 'Enregistrement…'}
        {state === 'saved' && 'Corrections enregistrées.'}
        {state === 'error' && <span className={styles.statusError}>Correction non enregistrée : vérifiez votre connexion. Votre texte reste affiché.</span>}
      </p>

      <form action={submit} className={styles.actions}>
        {missing.length > 0 && <p className="hint">À compléter pour continuer : {missing.map((field) => field.title.toLowerCase()).join(', ')}.</p>}
        <SubmitButton className="primary" pendingLabel="Validation…" disabled={missing.length > 0}>
          Valider ma ligne éditoriale
        </SubmitButton>
      </form>
      <p className="hint">Longueur des posts, hashtags et offres : vous pourrez les régler ensuite dans Paramètres, Ligne éditoriale.</p>
    </>
  );
}
