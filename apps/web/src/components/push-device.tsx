'use client';

import { useEffect, useState } from 'react';
import type { PushActionResult } from '../app/(app)/notifications/push-actions.ts';

type State = 'chargement' | 'non_pris_en_charge' | 'iphone_a_installer' | 'refuse' | 'inactif' | 'actif';

/** Clé publique VAPID (base64url) → octets, comme l'attend pushManager.subscribe. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const padded = `${base64url}${'='.repeat((4 - (base64url.length % 4)) % 4)}`.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function isIos(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent);
}

function isInstalled(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/**
 * M6 (NOT-02) : activer ou couper les notifications sur l'appareil en cours. Sur iPhone, Apple
 * ne les permet qu'à une application ajoutée à l'écran d'accueil : la marche à suivre est donnée.
 */
export function PushDevice({
  publicKey,
  subscribe,
  unsubscribe,
}: {
  readonly publicKey: string;
  readonly subscribe: (subscriptionJson: string) => Promise<PushActionResult>;
  readonly unsubscribe: (endpoint: string) => Promise<PushActionResult>;
}) {
  const [state, setState] = useState<State>('chargement');
  const [message, setMessage] = useState<PushActionResult | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void (async () => {
      if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
        setState(isIos() && !isInstalled() ? 'iphone_a_installer' : 'non_pris_en_charge');
        return;
      }
      if (Notification.permission === 'denied') {
        setState('refuse');
        return;
      }
      const registration = await navigator.serviceWorker.getRegistration('/');
      const existing = await registration?.pushManager.getSubscription();
      setState(existing ? 'actif' : 'inactif');
    })();
  }, []);

  async function activate() {
    setBusy(true);
    setMessage(null);
    try {
      const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'refuse' : 'inactif');
        return;
      }
      const subscription = (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }));
      const result = await subscribe(JSON.stringify(subscription.toJSON()));
      setMessage(result);
      if (result.ok) setState('actif');
      else await subscription.unsubscribe();
    } catch {
      setMessage({ ok: false, message: 'Les notifications n’ont pas pu être activées sur cet appareil.' });
    } finally {
      setBusy(false);
    }
  }

  async function deactivate() {
    setBusy(true);
    setMessage(null);
    try {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        setMessage(await unsubscribe(subscription.endpoint));
        await subscription.unsubscribe();
      }
      setState('inactif');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      {state === 'chargement' && <p className="muted">Vérification de cet appareil…</p>}
      {state === 'non_pris_en_charge' && <p>Ce navigateur ne reçoit pas de notifications. Sur téléphone, ouvrez Rostra dans Chrome (Android) ou Safari (iPhone).</p>}
      {state === 'iphone_a_installer' && (
        <p>
          Sur iPhone, ajoutez d’abord Rostra à l’écran d’accueil : touchez <strong>Partager</strong>, puis <strong>Sur l’écran d’accueil</strong>. Ouvrez ensuite Rostra depuis son icône et revenez ici.
        </p>
      )}
      {state === 'refuse' && <p>Les notifications sont bloquées pour Rostra dans les réglages de ce navigateur. Autorisez-les dans ses réglages, puis revenez ici.</p>}
      {state === 'inactif' && (
        <>
          <p>Recevez sur cet appareil les posts à valider, les rappels avant leur départ et les erreurs de publication.</p>
          <p>
            <button type="button" className="primary" onClick={activate} disabled={busy} aria-busy={busy || undefined}>
              {busy ? 'Activation…' : 'Activer les notifications sur cet appareil'}
            </button>
          </p>
        </>
      )}
      {state === 'actif' && (
        <>
          <p>Cet appareil reçoit les notifications de Rostra.</p>
          <p>
            <button type="button" onClick={deactivate} disabled={busy} aria-busy={busy || undefined}>
              Couper sur cet appareil
            </button>
          </p>
        </>
      )}
      {message !== null && (
        <p className={`flash ${message.ok ? 'success' : 'error'}`} role={message.ok ? 'status' : 'alert'}>
          {message.message}
        </p>
      )}
    </div>
  );
}
