import type { Onboarding, OnboardingStepKey } from '@posts-auto/services';
import Link from 'next/link';

const STEPS: Record<OnboardingStepKey, { title: string; text: string; cta: string }> = {
  entreprise: { title: 'Présentez votre entreprise', text: 'Une minute, pour que l’IA écrive sur votre métier.', cta: 'Continuer le démarrage' },
  comptes: { title: 'Connectez votre compte LinkedIn', text: 'C’est là que vos posts seront publiés, après votre validation.', cta: 'Connecter mon compte LinkedIn' },
  ligne: { title: 'Préparez votre ligne éditoriale', text: 'L’IA a besoin de savoir ce que vous proposez et à qui vous parlez.', cta: 'Préparer ma ligne éditoriale' },
  creneaux: { title: 'Choisissez quand publier', text: 'Un créneau habituel et une personne pour valider chaque compte.', cta: 'Choisir mes créneaux' },
  redaction: { title: 'Lancez votre première rédaction', text: 'L’IA rédige vos premiers posts, que vous relisez avant toute publication.', cta: 'Lancer ma première rédaction' },
};

/**
 * Ce qu'il reste à faire pour démarrer, avec une seule action ; rien une fois le démarrage
 * terminé ou fermé. `always` : la page ne peut rien montrer sans cette étape, même fermée.
 */
export function NextStep({ onboarding, always = false }: { onboarding: Onboarding; always?: boolean }) {
  if (onboarding.current === null || (onboarding.closed && !always)) return null;
  // X2-05 : sur l'espace d'un client, le compte à connecter est le sien.
  const step = onboarding.current === 'comptes' && onboarding.agencyClient ? { title: 'Invitez votre client à connecter son compte', text: 'Ses posts partiront sur son profil, après sa validation.', cta: 'Inviter mon client' } : STEPS[onboarding.current];
  return (
    <section className="card next-step no-print" aria-labelledby="prochaine-etape">
      <div>
        <h2 id="prochaine-etape">{step.title}</h2>
        <p className="muted">{onboarding.canManage ? step.text : 'Un administrateur de l’espace s’occupe de cette étape.'}</p>
      </div>
      {onboarding.canManage && (
        <Link href={`/demarrage/${onboarding.workspaceId}`} className="button primary">
          {step.cta}
        </Link>
      )}
    </section>
  );
}
