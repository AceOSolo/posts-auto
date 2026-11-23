'use client';

import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useFormStatus } from 'react-dom';

interface SubmitButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'> {
  /** Ce que dit le bouton pendant l'envoi, par exemple « Préparation… ». */
  readonly pendingLabel?: ReactNode;
}

/**
 * Le bouton d'envoi commun : pendant l'envoi, il se bloque et dit ce qui se passe, ce qui
 * évite les doubles clics. À utiliser dans un `<form action={…}>` ; la protection côté serveur
 * vient en plus (`SubmitToken` et `once`), pour les envois qui passeraient quand même.
 */
export function SubmitButton({ children, pendingLabel = 'Un instant…', disabled, className, name, value, 'aria-busy': busy, ...rest }: SubmitButtonProps) {
  const { pending, data } = useFormStatus();
  // Plusieurs boutons dans un formulaire : seul celui qui a été cliqué change de libellé.
  const isSubmitter = pending && (name === undefined || data?.get(name) === String(value));
  return (
    <button
      {...rest}
      type="submit"
      name={name}
      value={value}
      className={[className, isSubmitter ? 'is-pending' : ''].filter(Boolean).join(' ') || undefined}
      disabled={pending || disabled}
      aria-busy={isSubmitter || busy || undefined}
    >
      {isSubmitter && <span className="submit-spinner" aria-hidden="true" />}
      {isSubmitter ? pendingLabel : children}
    </button>
  );
}
