'use client';

import { LINKEDIN_MAX_CHARACTERS, checkPost } from '@posts-auto/core';
import { useMemo, useState } from 'react';
import styles from './testeur.module.css';

const EXEMPLE = `Dans un monde où tout va vite, la prévention ne doit pas être une option.

Ce n’est pas une contrainte. C’est un investissement.

Le résultat ? Des équipes plus sereines.
Pourquoi ? Parce que tout le monde s’implique.

Et vous, qu’en pensez-vous ?`;

/** M16 : aperçu « voir plus », longueur et tournures qui sonnent écrites par une IA. Rien ne quitte le navigateur. */
export function PostTester() {
  const [text, setText] = useState('');
  const check = useMemo(() => checkPost(text), [text]);
  const empty = text.trim() === '';

  return (
    <div className={styles.tool}>
      <div className={styles.input}>
        <label htmlFor="post">Votre post</label>
        <textarea id="post" rows={14} value={text} onChange={(e) => setText(e.target.value)} placeholder="Collez ici le texte de votre post LinkedIn." />
        <p className={styles.meta}>
          <span className={check.tooLong ? styles.alert : undefined}>
            {check.characters} / {LINKEDIN_MAX_CHARACTERS} caractères
          </span>
          {check.hashtags > 0 && <span>{check.hashtags} hashtag{check.hashtags > 1 ? 's' : ''}</span>}
          <button type="button" className={styles.link} onClick={() => setText(EXEMPLE)}>
            Essayer avec un exemple
          </button>
        </p>
      </div>

      <div className={styles.output} aria-live="polite">
        <h3>Ce que voit le lecteur sur son téléphone</h3>
        <div className={styles.preview}>
          {empty ? (
            <p className={styles.placeholder}>L’aperçu apparaît ici.</p>
          ) : (
            <p className={styles.text}>
              {check.visible}
              {check.folded && <span className={styles.more}> … voir plus</span>}
            </p>
          )}
        </div>
        {!empty && (
          <p className={styles.verdict}>
            {check.folded ? 'Seules ces lignes donnent envie de cliquer sur « voir plus » : tout ce qui compte doit y être.' : 'Le post s’affiche en entier, sans « voir plus ».'}
          </p>
        )}

        <h3>Ce qui sonne écrit par une IA</h3>
        {empty ? (
          <p className={styles.placeholder}>Les tournures repérées apparaissent ici.</p>
        ) : check.tells.length === 0 ? (
          <p className={styles.ok}>Aucune tournure typique repérée.</p>
        ) : (
          <ul className={styles.tells}>
            {check.tells.map((tell) => (
              <li key={`${tell.code}-${tell.excerpt}`}>
                <strong>{tell.label}.</strong> {tell.tip}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
