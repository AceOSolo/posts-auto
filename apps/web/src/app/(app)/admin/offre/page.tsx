import { LEGAL_FIELDS, loadLegalIdentity, offerSettings, saleReadiness } from '@posts-auto/services';
import type { Metadata } from 'next';
import { Flash } from '../../../../components/flash.tsx';
import { requireAdmin } from '../../../../server/admin.ts';
import { database } from '../../../../server/context.ts';
import { saveLegalIdentityAction, savePackOfferAction, savePlanOfferAction } from '../actions.ts';

export const metadata: Metadata = { title: 'Offre et éditeur' };
export const dynamic = 'force-dynamic';

const amount = (cents: number | null) => (cents === null ? '' : (cents / 100).toFixed(2).replace('.', ',').replace(',00', ''));
const euros = (cents: number) => `${amount(cents)} €`;
const GROUPS = [...new Set(LEGAL_FIELDS.map((f) => f.group))];

/** Mise en vente : prix et identifiants Stripe, identité de l'éditeur, et ce qu'il reste à renseigner. */
export default async function OfferAdminPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const adminId = await requireAdmin();
  const { message } = await searchParams;
  const [offer, readiness, legal] = await Promise.all([offerSettings(database(), adminId), saleReadiness(database()), loadLegalIdentity(database())]);
  return (
    <>
      <h1>Offre et éditeur</h1>
      <Flash code={message} />

      <section aria-labelledby="etat">
        <h2 id="etat">{readiness.ready ? 'La vente est ouverte' : 'La vente n’est pas encore ouverte'}</h2>
        <p>Formules achetables : {readiness.sellablePlans.length > 0 ? readiness.sellablePlans.join(', ') : 'aucune'}.</p>
        {readiness.legalReviewPending && <p className="hint">Les pages légales restent marquées « Projet » jusqu’à la date de relecture par un juriste, à indiquer plus bas.</p>}
        {readiness.missing.length > 0 && (
          <details>
            <summary>Reste à renseigner ({readiness.missing.length})</summary>
            <ul>
              {readiness.missing.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </details>
        )}
      </section>

      <section aria-labelledby="formules">
        <h2 id="formules">Formules</h2>
        <p className="hint">Prix hors taxes par compte LinkedIn. Chaque prix Stripe doit être en euros, hors taxes (« exclusive »), et du même montant que le prix affiché.</p>
        {offer.plans.map((plan) => (
          <details key={plan.key}>
            <summary>
              {plan.name} : {plan.priceMonthlyCents === null ? 'pas de prix' : `${euros(plan.priceMonthlyCents)} par mois`}
              {plan.priceYearlyCents !== null && `, ${euros(plan.priceYearlyCents)} par an`}
            </summary>
            <form action={savePlanOfferAction.bind(null, plan.key)} className="stack">
              <label>
                Prix mensuel (€ HT par compte)
                <input name="prix_mensuel" inputMode="decimal" defaultValue={amount(plan.priceMonthlyCents)} />
              </label>
              <label>
                Identifiant Stripe du prix mensuel
                <input name="stripe_mensuel" placeholder="price_…" defaultValue={plan.stripeMonthly ?? ''} autoComplete="off" />
              </label>
              <label>
                Prix annuel (€ HT par compte et par an)
                <input name="prix_annuel" inputMode="decimal" defaultValue={amount(plan.priceYearlyCents)} />
              </label>
              <label>
                Identifiant Stripe du prix annuel
                <input name="stripe_annuel" placeholder="price_…" defaultValue={plan.stripeYearly ?? ''} autoComplete="off" />
              </label>
              <button type="submit">{`Enregistrer ${plan.name}`}</button>
            </form>
          </details>
        ))}
      </section>

      <section aria-labelledby="packs">
        <h2 id="packs">Packs</h2>
        {offer.packs.map((pack) => (
          <details key={pack.key}>
            <summary>
              {pack.name} : {pack.priceCents === null ? 'pas de prix' : euros(pack.priceCents)}
            </summary>
            <form action={savePackOfferAction.bind(null, pack.key)} className="stack">
              <label>
                Prix (€ HT)
                <input name="prix" inputMode="decimal" defaultValue={amount(pack.priceCents)} />
              </label>
              <label>
                Identifiant Stripe du prix
                <input name="stripe" placeholder="price_…" defaultValue={pack.stripePrice ?? ''} autoComplete="off" />
              </label>
              <button type="submit">{`Enregistrer ${pack.name}`}</button>
            </form>
          </details>
        ))}
      </section>

      <section aria-labelledby="editeur">
        <h2 id="editeur">Identité de l’éditeur</h2>
        <p className="hint">Renseignée ici une seule fois : les mentions légales, les conditions, la confidentialité et les sous-traitants s’y réfèrent.</p>
        <form action={saveLegalIdentityAction} className="stack">
          {GROUPS.map((group) => (
            <fieldset key={group}>
              <legend>{group}</legend>
              {LEGAL_FIELDS.filter((f) => f.group === group).map((field) => (
                <label key={field.key}>
                  {field.label}
                  <input name={field.key} maxLength={300} defaultValue={legal.values[field.key] ?? ''} autoComplete="off" />
                </label>
              ))}
            </fieldset>
          ))}
          <fieldset>
            <legend>Relecture juridique</legend>
            <label>
              Date de relecture des textes par un juriste
              <input name="relecture_juridique" type="date" defaultValue={legal.reviewedOn ?? ''} />
            </label>
          </fieldset>
          <button type="submit">Enregistrer l’identité</button>
        </form>
      </section>
    </>
  );
}
