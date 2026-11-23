import type { AiPause } from '@posts-auto/services';
import Link from 'next/link';

/** À la place d'un bouton d'IA quand l'espace n'y a plus droit : la raison et le lien utile. */
export function AiPaused({ pause, primary = false }: { pause: AiPause; primary?: boolean }) {
  return (
    <div className="ai-paused">
      <p>{pause.message}</p>
      {pause.href !== null && (
        <Link href={pause.href} className={primary ? 'button primary' : 'button'}>
          {pause.action}
        </Link>
      )}
    </div>
  );
}
