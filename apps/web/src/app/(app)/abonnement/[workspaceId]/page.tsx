import { type BillingMode, NotFoundError, type Quota, billingOverview, loadLegalIdentity, referralOverview } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../components/flash.tsx';
import { PageHeader } from '../../../../components/page-header.tsx';
import { appUrl, billing, billingSimulated, database } from '../../../../server/context.ts';
import { requireUserId } from '../../../../server/session.ts';
import { overageAction, packAction, portalAction, requestContactAction, resumeAction, subscribeAction } from '../actions.ts';

export const metadata: Metadata = { title: 'Abonnement' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const day = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });
const euros = (cents: number) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(cents / 100);

const MODE_LABELS: Record<BillingMode, string> = {
  pilot: 'Client pilote : pas de limite de rédaction.',
  trial: 'Essai gratuit en cours.',
  trial_over: 'Pas d’abonnement en cours : la rédaction est arrêtée, les posts déjà validés partent toujours.',
  subscribed: 'Abonnement en cours.',
  suspended: 'Abonnement suspendu pour impayé : ni rédaction ni publication jusqu’au règlement.',
  editor_suspended: 'Service suspendu par l’éditeur.',
};
const STATUS_LABELS: Record<string, string> = { active: 'actif', past_due: 'paiement en échec', unpaid: 'impayé', canceled: 'résilié', incomplete: 'paiement non abouti' };
const FEATURE_LABELS: Record<string, string> = {
  canva: 'Visuels avec Canva',
  sources: 'Veille de sites et de blogs',
  statistiques: 'Statistiques des pages LinkedIn',
  espaces_illimites: 'Espaces clients illimités',
  rapports: 'Rapport mensuel par client',
};

function QuotaCell({ quota, ceiling, paused }: { quota: Quota; ceiling?: number; paused: boolean }) {
  // Sans abonnement en cours, « 0 sur 0 » ne dirait rien : la rédaction est simplement arrêtée.
  if (paused) return <>{quota.used} · rédaction à l’arrêt</>;
  if (quota.limit === null) {
    if (ceiling === undefined) return <>{quota.used} (sans plafond)</>;
    return (
      <>
        {quota.used} sur {ceiling}
      </>
    );
  }
  const full = quota.remaining === 0;
  return (
    <>
      {quota.used} sur {quota.limit} <meter min={0} max={Math.max(1, quota.limit)} value={Math.min(quota.used, quota.limit)} high={quota.limit * 0.8} optimum={0} aria-hidden="true" />
      {full && <strong> · plafond atteint</strong>}
    </>
  );
}

/** FAC-01 à FAC-07 : formule, usage du mois par espace, paiement et factures. */
export default async function SubscriptionPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  let overview;
  try {
    overview = await billingOverview(database(), userId, workspaceId, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const here = overview.usage.find((u) => u.workspaceId === workspaceId) ?? overview.usage[0];
  const mode = here?.allowance.mode ?? 'pilot';
  const sub = overview.subscription;
  const subscribed = sub !== null && sub.status !== 'canceled' && sub.status !== 'incomplete';
  const ended = sub !== null && sub.status === 'canceled';
  const paymentReady = billing() !== null;
  // Paiement réel : la souscription n'ouvre qu'avec l'identité complète de l'éditeur.
  const saleOpen = billingSimulated() || (await loadLegalIdentity(database())).complete;
  const window = here?.allowance.mode === 'subscribed' ? here.allowance : null;
  const paused = mode === 'trial_over' || mode === 'suspended' || mode === 'editor_suspended';
  const fits = (maxWorkspaces: number | null) => maxWorkspaces === null || overview.usage.length <= maxWorkspaces;
  const canBuy = (plan: (typeof overview.plans)[number]) => overview.canManage && paymentReady && saleOpen && (plan.monthly || plan.yearly) && fits(plan.maxWorkspaces);
  const referral = overview.canManage && !overview.managedByAgency ? await referralOverview(database(), userId, workspaceId).catch(() => null) : null;
  const description = ended && mode === 'trial_over' ? `Abonnement terminé le ${day.format(sub.periodEnd)} : la rédaction est arrêtée, les posts déjà validés partent toujours.` : MODE_LABELS[mode];

  // Contact d'un client d'agence : l'abonnement est celui de l'agence, il ne voit que son espace.
  if (overview.managedByAgency) {
    return (
      <>
        <PageHeader title="Abonnement" description="L’abonnement est géré par votre agence." />
        <Flash code={message} />
        {here?.allowance.reason && <p className="hint">{here.allowance.reason}</p>}
        <section aria-labelledby="usage">
          <h2 id="usage">Votre espace</h2>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Tableau, défilable horizontalement">
            <table>
              <thead>
                <tr>
                  <th scope="col">Espace</th>
                  <th scope="col">Comptes actifs</th>
                  <th scope="col">Posts rédigés</th>
                  <th scope="col">Images générées</th>
                </tr>
              </thead>
              <tbody>
                {overview.usage.map((u) => (
                  <tr key={u.workspaceId}>
                    <th scope="row">{u.workspaceName}</th>
                    <td>{u.accounts}</td>
                    <td>{u.allowance.workspacePosts}</td>
                    <td>{u.allowance.images.used}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Abonnement" description={description} />
      <Flash code={message} />
      {mode === 'trial' && overview.trialEndsAt !== null && <p>L’essai se termine le {day.format(overview.trialEndsAt)}. Souscrivez quand vous voulez : l’abonnement prend le relais aussitôt.</p>}
      {here?.allowance.reason && mode !== 'trial_over' && <p className="hint">{here.allowance.reason}</p>}

      {subscribed && (
        <section aria-labelledby="formule">
          <h2 id="formule">Votre formule</h2>
          <ul>
            <li>
              Formule <strong>{sub.planName}</strong>, {sub.interval === 'year' ? 'paiement annuel' : 'paiement mensuel'} · {STATUS_LABELS[sub.status] ?? sub.status}
            </li>
            <li>
              {sub.quantity} compte{sub.quantity > 1 ? 's' : ''} LinkedIn facturé{sub.quantity > 1 ? 's' : ''}, un au minimum ({overview.billableAccounts} en état de publier aujourd’hui : un ajout est facturé au prorata, un retrait ou une connexion expirée compte à la période
              suivante)
            </li>
            <li>
              {sub.cancelAtPeriodEnd ? 'Résiliation programmée : l’abonnement s’arrête le ' : 'Prochaine échéance : '}
              {day.format(sub.periodEnd)}
            </li>
            {sub.pausedUntil !== null && (
              <li>
                <strong>En pause jusqu’au {day.format(sub.pausedUntil)}</strong> : ni rédaction ni publication, rien n’est facturé. L’abonnement reprend seul à cette date.
              </li>
            )}
            {sub.pastDueSince !== null && (
              <li>
                Paiement en échec depuis le {day.format(sub.pastDueSince)} :{' '}
                {mode === 'suspended' ? 'réglez pour reprendre la rédaction et la publication.' : 'mettez à jour votre moyen de paiement pour éviter la suspension.'}
              </li>
            )}
          </ul>
          {overview.closureDueAt !== null && <p className="hint">Fermeture de l’organisation prévue le {day.format(overview.closureDueAt)} : annuler la résiliation dans le portail la lève aussitôt et conserve vos données.</p>}
          {overview.canManage && paymentReady && (
            <form action={portalAction.bind(null, workspaceId)}>
              <button type="submit">Moyen de paiement et factures</button>
            </form>
          )}
          {overview.canManage && sub.pausedUntil !== null && paymentReady && (
            <form action={resumeAction.bind(null, workspaceId)}>
              <button type="submit" className="primary">Reprendre maintenant</button>
            </form>
          )}
          {/* M13 : le motif d'abord, une proposition adaptée, puis le portail. */}
          {overview.canManage && !sub.cancelAtPeriodEnd && (
            <p>
              <Link href={`/abonnement/${workspaceId}/resilier`}>Résilier l’abonnement</Link>
            </p>
          )}
        </section>
      )}

      {/* M15 : parrainage, un mois offert aux deux après le premier mois payé du filleul. */}
      {referral !== null && (
        <section aria-labelledby="parrainage">
          <h2 id="parrainage">Parrainez une entreprise</h2>
          <p>Partagez ce lien : l’entreprise qui s’inscrit avec reçoit un mois offert après son premier mois payé, et vous aussi.</p>
          <p>
            <input type="text" readOnly value={`${appUrl()}/inscription?parrain=${referral.code}`} aria-label="Votre lien de parrainage" style={{ width: "100%" }} />
          </p>
          {referral.signedUp > 0 && (
            <p className="muted">
              {referral.signedUp} entreprise{referral.signedUp > 1 ? 's' : ''} inscrite{referral.signedUp > 1 ? 's' : ''} par votre lien, dont {referral.qualified} abonnée{referral.qualified > 1 ? 's' : ''}.
            </p>
          )}
        </section>
      )}

      <section aria-labelledby="usage">
        <h2 id="usage">{mode === 'trial_over' ? 'Usage' : 'Usage du mois'}</h2>
        {window?.periodStart && window.periodEnd ? (
          <p className="hint">
            Mois de quota du {day.format(window.periodStart)} au {day.format(window.periodEnd)}. Le quota est remis à zéro chaque mois à la date anniversaire ; seules les premières rédactions comptent, pas les reprises.
          </p>
        ) : (
          <p className="hint">Seules les premières rédactions comptent, pas les reprises.</p>
        )}
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Tableau, défilable horizontalement">
          <table>
            <thead>
              <tr>
                <th scope="col">Espace</th>
                <th scope="col">Comptes actifs</th>
                <th scope="col">Posts rédigés</th>
                <th scope="col">Images générées</th>
              </tr>
            </thead>
            <tbody>
              {overview.usage.map((u) => (
                <tr key={u.workspaceId}>
                  <th scope="row">{u.workspaceName}</th>
                  <td>{u.accounts}</td>
                  <td>
                    {/* Essai à plusieurs espaces : le chiffre du client ; le plafond commun est sur la ligne du total. */}
                    {overview.sharedPosts !== null && !paused ? u.allowance.workspacePosts : <QuotaCell quota={u.allowance.posts} paused={paused} />}
                  </td>
                  <td>
                    <QuotaCell quota={u.allowance.images} ceiling={u.imageBudget} paused={paused} />
                  </td>
                </tr>
              ))}
            </tbody>
            {overview.sharedPosts !== null && (
              <tfoot>
                <tr>
                  <th scope="row">Total de l’organisation</th>
                  <td>{overview.usage.reduce((total, u) => total + u.accounts, 0)}</td>
                  <td>
                    <QuotaCell quota={overview.sharedPosts} paused={paused} />
                  </td>
                  <td>{overview.usage.reduce((total, u) => total + u.allowance.images.used, 0)}</td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        {/* FAC-07 : export pour la refacturation des agences à leurs clients. */}
        {overview.canManage && (
          <p>
            <a href={`/abonnement/${workspaceId}/export`}>Exporter l’usage par espace et par mois (CSV pour Excel)</a>
          </p>
        )}
      </section>

      {subscribed && overview.canManage && (
        <section aria-labelledby="plafond">
          <h2 id="plafond">Au plafond du quota</h2>
          <form action={overageAction.bind(null, workspaceId)} className="stack">
            <fieldset className="choices">
              <legend>Quand le quota du mois est atteint :</legend>
              <label>
                <input type="radio" name="depassement" value="suspend" defaultChecked={sub.overagePolicy === 'suspend'} /> la rédaction s’arrête jusqu’au mois suivant
              </label>
              <label>
                <input type="radio" name="depassement" value="packs" defaultChecked={sub.overagePolicy === 'packs'} /> je peux acheter des packs supplémentaires
              </label>
            </fieldset>
            <button type="submit">Enregistrer</button>
          </form>
          {sub.overagePolicy === 'packs' && paymentReady && (
            <>
              <h3>Packs pour {here?.workspaceName}</h3>
              <ul>
                {overview.packs.map((pack) => (
                  <li key={pack.key}>
                    {pack.name}
                    {pack.priceCents !== null && <> · {euros(pack.priceCents)} HT</>}{' '}
                    {pack.available ? (
                      <form action={packAction.bind(null, workspaceId)} className="inline-fields">
                        <input type="hidden" name="pack" value={pack.key} />
                        <button type="submit">Acheter</button>
                      </form>
                    ) : (
                      <span className="muted">(bientôt disponible)</span>
                    )}
                  </li>
                ))}
              </ul>
              <p className="hint">Un pack vaut pour cet espace, jusqu’à la fin du mois de quota en cours.</p>
            </>
          )}
        </section>
      )}

      {sub !== null && sub.status === 'incomplete' && <p className="hint">Le dernier paiement n’a pas abouti : rien n’a été prélevé. Vous pouvez reprendre la souscription ci-dessous.</p>}

      {!subscribed && mode !== 'pilot' && (
        <section aria-labelledby="formules">
          <h2 id="formules">{ended ? 'Se réabonner' : 'Choisir une formule'}</h2>
          {overview.closureDueAt !== null && (
            <p className="notice" role="status">
              <span>
                La fermeture de l’organisation est prévue le {day.format(overview.closureDueAt)}. <strong>Souscrire l’annule</strong> : vos données sont conservées et le service reprend.
              </span>
            </p>
          )}
          <p className="hint">Prix par compte LinkedIn connecté, un compte au minimum. Paiement par carte ou prélèvement SEPA ; TVA calculée au paiement, numéro de TVA intracommunautaire accepté. Codes promo saisis à l’étape de paiement.</p>
          {!overview.canManage && <p>Seul le propriétaire de l’organisation peut souscrire.</p>}
          {!overview.plans.some(canBuy) && (
            <form action={requestContactAction.bind(null, workspaceId)} className="stack">
              <p>Parlons de votre abonnement : nous vous recontactons pour le mettre en place.</p>
              <button type="submit" className="primary">
                Être recontacté
              </button>
            </form>
          )}
          <ul className="cards">
            {overview.plans.map((plan) => (
              <li key={plan.key} className="card">
                <h3>{plan.name}</h3>
                <p>
                  {plan.priceMonthlyCents !== null ? <strong>{euros(plan.priceMonthlyCents)} HT par compte et par mois</strong> : <span className="muted">Bientôt disponible</span>}
                  {plan.priceYearlyCents !== null && <> · ou {euros(plan.priceYearlyCents)} HT par compte et par an</>}
                </p>
                <ul>
                  <li>{plan.postsPerAccount} posts rédigés par compte et par mois, mutualisés dans l’espace</li>
                  <li>{plan.maxWorkspaces === null ? 'Espaces clients illimités' : plan.maxWorkspaces === 1 ? 'Un espace' : `${plan.maxWorkspaces} espaces`}</li>
                  {plan.features.filter((f) => f !== 'espaces_illimites').map((f) => (
                    <li key={f}>{FEATURE_LABELS[f] ?? f}</li>
                  ))}
                </ul>
                {!fits(plan.maxWorkspaces) && (
                  <p className="hint">
                    Votre organisation compte {overview.usage.length} espaces, cette formule en permet {plan.maxWorkspaces}.
                  </p>
                )}
                {canBuy(plan) ? (
                  <form action={subscribeAction.bind(null, workspaceId)} className="stack">
                    <input type="hidden" name="formule" value={plan.key} />
                    <fieldset className="choices">
                      <legend>Paiement</legend>
                      {plan.monthly && (
                        <label>
                          <input type="radio" name="periodicite" value="month" defaultChecked /> mensuel
                        </label>
                      )}
                      {plan.yearly && (
                        <label>
                          <input type="radio" name="periodicite" value="year" defaultChecked={!plan.monthly} /> annuel
                        </label>
                      )}
                    </fieldset>
                    <label className="check">
                      <input type="checkbox" name="cgv" value="oui" required /> J’accepte les <a href="/cgv">conditions de vente</a> et l’<a href="/accord-sous-traitance">accord de sous-traitance</a>.
                    </label>
                    <button type="submit">{`Souscrire à ${plan.name}`}</button>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
