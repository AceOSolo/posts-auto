import { CANCELLATION_REASONS, CANCELLATION_REASON_LABELS, type CancellationReason, NotFoundError, billingOverview, isCancellationReason } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { Flash } from '../../../../../components/flash.tsx';
import { PageHeader } from '../../../../../components/page-header.tsx';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import { billing, database } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { cancelReasonAction, pauseAction, portalAction, requestContactAction } from '../../actions.ts';

export const metadata: Metadata = { title: 'Résilier l’abonnement' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const day = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' });
const euros = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 });

/** Ce que Rostra propose selon le motif : une piste concrète, jamais un obstacle. */
function proposals(reason: CancellationReason, workspaceId: string, annualSavingCents: number | null): ReactNode[] {
  const accounts = (
    <Link key="comptes" href={`/comptes/${workspaceId}`}>
      Mettre des comptes en pause
    </Link>
  );
  const voice = (
    <Link key="voix" href={`/comptes/${workspaceId}`}>
      Ouvrir la fiche d’un profil
    </Link>
  );
  switch (reason) {
    case 'trop_cher':
      return [
        <>Gardez seulement les comptes qui comptent : un compte mis en pause n’est plus facturé à partir du mois suivant. {accounts}.</>,
        ...(annualSavingCents !== null
          ? [<>Le paiement annuel coûte {euros.format(annualSavingCents / 100)} de moins par compte et par an ; il se choisit sur la page Abonnement.</>]
          : []),
      ];
    case 'pas_de_resultats':
      return [
        <>
          Les statistiques de vos pages sont en bas de l’<Link href="/">Accueil</Link>. Les profils des collègues touchent en général plus de monde que la page : en ajouter un ou deux élargit la portée.
        </>,
        <>Nous pouvons regarder vos posts avec vous et ajuster la ligne éditoriale.</>,
      ];
    case 'textes_a_retoucher':
      return [
        <>Rostra peut apprendre la voix de chacun à partir de ses anciens posts : sur la fiche d’un profil, « Apprendre la voix de ses anciens posts ». {voice}.</>,
        <>
          Les mots à bannir, le ton et la longueur se règlent dans la <Link href={`/ligne/${workspaceId}`}>ligne éditoriale</Link> ; chaque correction est retenue pour les posts suivants.
        </>,
      ];
    case 'plus_le_temps':
      return [<>Chaque titulaire peut valider depuis l’e-mail de rappel, en un clic, sans se connecter.</>, <>Vous pouvez aussi réduire le rythme ou mettre des comptes en pause. {accounts}.</>];
    case 'arret_activite':
      return [<>Mettez vos comptes en pause plutôt que de tout fermer : vos réglages et votre historique sont gardés, et la facture descend au minimum d’un compte. {accounts}.</>];
    case 'autre_outil':
    case 'autre':
      return [<>Dites-nous ce qui vous manque : nous vous rappelons, et votre retour sert directement aux prochaines versions.</>];
  }
}

/** M13 (docs/cadrage/02-ce-qui-manque.md) : motif de résiliation, proposition adaptée, puis le portail. */
export default async function CancelPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message, motif } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  let overview;
  try {
    overview = await billingOverview(database(), userId, workspaceId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const sub = overview.subscription;
  const back = `/abonnement/${workspaceId}`;
  const active = sub !== null && (sub.status === 'active' || sub.status === 'past_due') && !sub.cancelAtPeriodEnd;
  const reason = typeof motif === 'string' && isCancellationReason(motif) ? motif : null;
  // Économie réelle du paiement annuel, d'après la grille affichée ; rien si les prix ne sont pas fixés.
  const plan = overview.plans.find((p) => p.key === sub?.planKey);
  const annualSavingCents =
    sub?.interval === 'month' && plan?.yearly && plan.priceMonthlyCents !== null && plan.priceYearlyCents !== null && plan.priceYearlyCents < plan.priceMonthlyCents * 12
      ? plan.priceMonthlyCents * 12 - plan.priceYearlyCents
      : null;

  return (
    <>
      <p className="back-link">
        <Link href={back}>← Abonnement</Link>
      </p>
      <PageHeader title="Résilier l’abonnement" />
      <Flash code={message} />

      {!overview.canManage || overview.managedByAgency ? (
        <p>Seul le propriétaire de l’organisation peut résilier l’abonnement.</p>
      ) : !active ? (
        <p>{sub?.cancelAtPeriodEnd ? `La résiliation est déjà programmée : l’abonnement s’arrête le ${day.format(sub.periodEnd)}.` : 'Aucun abonnement en cours à résilier.'}</p>
      ) : reason === null ? (
        <form action={cancelReasonAction.bind(null, workspaceId)} className="stack">
          <fieldset>
            <legend>Pourquoi voulez-vous résilier ?</legend>
            {CANCELLATION_REASONS.map((value) => (
              <label key={value} className="check">
                <input type="radio" name="motif" value={value} required /> {CANCELLATION_REASON_LABELS[value]}
              </label>
            ))}
          </fieldset>
          <label htmlFor="precision">Une précision (facultatif)</label>
          <textarea id="precision" name="precision" rows={3} maxLength={1000} />
          <SubmitButton>Continuer</SubmitButton>
        </form>
      ) : (
        <>
          <section aria-labelledby="piste">
            <h2 id="piste">Avant de partir</h2>
            <ul>
              {proposals(reason, workspaceId, annualSavingCents).map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
            {(reason === 'pas_de_resultats' || reason === 'textes_a_retoucher' || reason === 'autre_outil' || reason === 'autre') && (
              <form action={requestContactAction.bind(null, workspaceId)}>
                <button type="submit">Être rappelé par l’équipe Rostra</button>
              </form>
            )}
            {/* M13 : une pause plutôt qu'une résiliation, quand le besoin n'est que passager. */}
            {(reason === 'trop_cher' || reason === 'plus_le_temps' || reason === 'arret_activite' || reason === 'autre') && billing() !== null && (
              <form action={pauseAction.bind(null, workspaceId)} className="inline-fields">
                <label htmlFor="mois">Mettre l’abonnement en pause</label>
                <select id="mois" name="mois" defaultValue="1">
                  <option value="1">1 mois</option>
                  <option value="2">2 mois</option>
                  <option value="3">3 mois</option>
                </select>
                <SubmitButton>Mettre en pause</SubmitButton>
              </form>
            )}
            {(reason === 'trop_cher' || reason === 'plus_le_temps' || reason === 'arret_activite' || reason === 'autre') && (
              <p className="hint">Pendant la pause : ni rédaction ni publication, rien n’est facturé, vos réglages et votre historique sont gardés. L’abonnement reprend seul à la date prévue.</p>
            )}
            <p>
              <Link href={back} className="button primary">
                Garder mon abonnement
              </Link>
            </p>
          </section>
          <section aria-labelledby="confirmer">
            <h2 id="confirmer">Résilier quand même</h2>
            <p>La résiliation prend effet à la fin de la période payée, le {day.format(sub.periodEnd)}. Les posts déjà validés partent jusque-là ; vous pouvez annuler la résiliation à tout moment avant.</p>
            {billing() !== null ? (
              <form action={portalAction.bind(null, workspaceId)}>
                <button type="submit">Résilier dans le portail de paiement</button>
              </form>
            ) : (
              <p className="muted">Le paiement n’est pas configuré sur cette installation.</p>
            )}
          </section>
        </>
      )}
    </>
  );
}
