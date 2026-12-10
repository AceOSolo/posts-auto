import { visibleFlashCode } from '../server/flash-code.ts';
import { messageFor } from '../server/messages.ts';
import { InstallInvite } from './install-invite.tsx';

/** Message après une action ; annoncé aux lecteurs d'écran (NF-08). */
export async function Flash({ code }: { code: string | string[] | undefined }) {
  const visible = await visibleFlashCode(code);
  const message = messageFor(visible);
  if (message === null) return null;
  const flash = (
    <p className={`flash ${message.tone}`} role={message.tone === 'error' ? 'alert' : 'status'}>
      {message.text}
    </p>
  );
  // M6 : juste après une validation, sur téléphone, l'invitation à installer l'application.
  if (visible !== 'valide' && visible !== 'valide-maintenant') return flash;
  return (
    <>
      {flash}
      <InstallInvite />
    </>
  );
}
