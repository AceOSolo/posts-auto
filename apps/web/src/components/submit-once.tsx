'use client';

import type { ComponentProps } from 'react';
import { useFormStatus } from 'react-dom';

/** Bouton d'envoi désactivé pendant le traitement : un double clic ne part qu'une fois. */
export function SubmitOnce({ children, disabled, ...props }: Omit<ComponentProps<'button'>, 'type'>) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" {...props} disabled={disabled === true || pending} aria-busy={pending}>
      {children}
    </button>
  );
}
