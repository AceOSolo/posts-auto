'use client';

import { useEffect, useRef, useState } from 'react';
import styles from './install-invite.module.css';

/** Écartée une fois, l'invitation ne revient plus sur cet appareil. */
const DISMISSED_KEY = 'invitation-installation-ecartee';

type Mode = 'cachee' | 'bouton' | 'menu_android' | 'iphone';

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ readonly outcome: 'accepted' | 'dismissed' }>;
}

function installed(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function dismissedBefore(): boolean {
  try {
    return window.localStorage.getItem(DISMISSED_KEY) !== null;
  } catch {
    return true;
  }
}

/**
 * M6 : après une validation sur téléphone, propose d'ajouter l'application à l'écran d'accueil,
 * pour valider la prochaine fois en un geste. Rien sur ordinateur, ni une fois l'application
 * installée ou l'invitation écartée.
 */
export function InstallInvite() {
  const [mode, setMode] = useState<Mode>('cachee');
  const promptEvent = useRef<InstallPromptEvent | null>(null);

  useEffect(() => {
    if (installed() || dismissedBefore() || !window.matchMedia('(pointer: coarse)').matches) return;
    if (/iPhone|iPad|iPod/.test(navigator.userAgent)) {
      setMode('iphone');
      return;
    }
    if (/Android/.test(navigator.userAgent)) setMode('menu_android');
    const onPrompt = (event: Event) => {
      event.preventDefault();
      promptEvent.current = event as InstallPromptEvent;
      setMode('bouton');
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, []);

  function dismiss() {
    try {
      window.localStorage.setItem(DISMISSED_KEY, new Date().toISOString());
    } catch {
      // Stockage refusé (navigation privée) : l'invitation disparaît pour cette page seulement.
    }
    setMode('cachee');
  }

  async function install() {
    const event = promptEvent.current;
    if (event === null) return;
    await event.prompt();
    const choice = await event.userChoice;
    promptEvent.current = null;
    if (choice.outcome === 'accepted') dismiss();
    else setMode('menu_android');
  }

  if (mode === 'cachee') return null;
  return (
    <aside className={styles.invite} aria-labelledby="invitation-installation-titre">
      <p id="invitation-installation-titre" className={styles.title}>
        Validez en un geste la prochaine fois
      </p>
      {mode === 'bouton' && <p>Ajoutez l’application à l’écran d’accueil de votre téléphone : vos posts à valider s’ouvrent depuis son icône.</p>}
      {mode === 'menu_android' && (
        <p>
          Ajoutez l’application à l’écran d’accueil : ouvrez le menu <strong>⋮</strong> du navigateur, puis <strong>Ajouter à l’écran d’accueil</strong>.
        </p>
      )}
      {mode === 'iphone' && (
        <p>
          Ajoutez l’application à l’écran d’accueil : touchez <strong>Partager</strong>, puis <strong>Sur l’écran d’accueil</strong>.
        </p>
      )}
      <p className={styles.actions}>
        {mode === 'bouton' && (
          <button type="button" className="primary" onClick={() => void install()}>
            Ajouter à l’écran d’accueil
          </button>
        )}
        <button type="button" onClick={dismiss}>
          Non merci
        </button>
      </p>
    </aside>
  );
}
