import { ACTIVATION_DAYS, ASSISTANT_ACTIVE_DAYS, CANCELLATION_REASON_LABELS, featureUsage, SIGNUP_ORIGIN_LABELS, npsSummary, referralsToCredit, ACTIVATION_POSTS, FUNNEL_LABELS, FUNNEL_STEPS, type FunnelStep, type Health, growthReport } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { requireAdmin } from '../../../../server/admin.ts';
import { database } from '../../../../server/context.ts';
import { markReferralCreditedAction } from '../actions.ts';

export const metadata: Metadata = { title: 'Croissance' };
export const dynamic = 'force-dynamic';

const percent = (part: number, whole: number) => (whole === 0 ? '—' : `${Math.round((part / whole) * 100)} %`);
const plural = (n: number, one: string, many: string) => (n > 1 ? many : one);
const weekLabel =new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });

function delay(hours: number | null): string {
  if (hours === null) return '—';
  if (hours < 48) return `${Math.round(hours)} h`;
  return `${Math.round(hours / 24)} j`;
}

const HEALTH: Readonly<Record<Health, { label: string; badge: string }>> = {
  a_risque: { label: 'À risque', badge: 'status-erreur' },
  a_surveiller: { label: 'À surveiller', badge: 'status-a_valider' },
  bonne: { label: 'Bonne', badge: 'status-publie' },
};

/** Les étapes affichées dans le tableau des cohortes (les inscrits sont en tête de ligne). */
const COLUMNS: readonly FunnelStep[] = FUNNEL_STEPS.filter((s) => s !== 'inscrits');

/** M8 : entonnoir d'activation, conversion des essais, santé des clients. Rien d'autre n'est collecté. */
export default async function GrowthPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const adminId = await requireAdmin();
  const { message } = await searchParams;
  const report = await growthReport(database(), adminId, new Date());
  const toCredit = await referralsToCredit(database(), adminId);
  const nps = await npsSummary(database(), adminId, new Date());
  const usage = await featureUsage(database(), adminId, new Date());
  const { total } = report;
  const atRisk = report.health.filter((h) => h.health !== 'bonne');

  return (
    <>
      <h1>Croissance</h1>
      <p className="hint">
        Organisations inscrites en libre-service ces 12 dernières semaines (les pilotes ne comptent pas). Tout est calculé à partir des données du service : aucun traceur, rien de nouveau n’est
        collecté. Une organisation est « activée » quand elle a publié {ACTIVATION_POSTS} posts dans les {ACTIVATION_DAYS} jours qui suivent son inscription.
      </p>

      <section aria-labelledby="essentiel">
        <h2 id="essentiel">L’essentiel</h2>
        <ul className="stat-tiles">
          <li>
            <strong>{total.inscrits}</strong> inscrits
          </li>
          <li>
            <strong>{percent(total.active, total.inscrits)}</strong> activés ({total.active})
          </li>
          <li>
            <strong>{delay(report.medianHoursToFirstPost)}</strong> jusqu’au premier post publié (médiane)
          </li>
          <li>
            {report.trialConversion === null ? (
              'Aucun essai terminé'
            ) : (
              <>
                <strong>{Math.round(report.trialConversion * 100)} %</strong> des {report.trialsEnded} essais terminés devenus abonnés
              </>
            )}
          </li>
        </ul>
        <p className="muted">Repères du marché : activation moyenne autour de 37 % ; essai sans carte converti à 4–6 % en moyenne, 10–15 % pour les meilleurs (docs/cadrage/02-ce-qui-manque.md).</p>
      </section>

      <section aria-labelledby="entonnoir">
        <h2 id="entonnoir">Entonnoir par semaine d’inscription</h2>
        {report.cohorts.length === 0 ? (
          <p className="muted">Aucune inscription sur la période.</p>
        ) : (
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Entonnoir par semaine, tableau défilable horizontalement">
            <table>
              <thead>
                <tr>
                  <th scope="col">Semaine du</th>
                  <th scope="col">{FUNNEL_LABELS.inscrits}</th>
                  {COLUMNS.map((step) => (
                    <th key={step} scope="col">
                      {FUNNEL_LABELS[step]}
                    </th>
                  ))}
                  <th scope="col">Délai médian du premier post</th>
                </tr>
              </thead>
              <tbody>
                {report.cohorts.map((cohort) => (
                  <tr key={cohort.week}>
                    <th scope="row">{weekLabel.format(new Date(`${cohort.week}T00:00:00Z`))}</th>
                    <td>{cohort.counts.inscrits}</td>
                    {COLUMNS.map((step) => (
                      <td key={step}>
                        {cohort.counts[step]} <span className="muted">({percent(cohort.counts[step], cohort.counts.inscrits)})</span>
                      </td>
                    ))}
                    <td>{delay(cohort.medianHoursToFirstPost)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="origines">
        <h2 id="origines">D’où viennent les inscrits</h2>
        <p className="hint">Les liens « Essai gratuit » des outils gratuits portent leur origine, sans cookie ni traceur ; un filleul compte dans « Parrainage ».</p>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Inscrits par origine, tableau défilable horizontalement">
          <table>
            <thead>
              <tr>
                <th scope="col">Origine</th>
                <th scope="col">{FUNNEL_LABELS.inscrits}</th>
                <th scope="col">{FUNNEL_LABELS.connecte}</th>
                <th scope="col">Activés</th>
                <th scope="col">{FUNNEL_LABELS.abonne}</th>
              </tr>
            </thead>
            <tbody>
              {report.origins.map((row) => (
                <tr key={row.origin}>
                  <th scope="row">{SIGNUP_ORIGIN_LABELS[row.origin]}</th>
                  <td>{row.signups}</td>
                  <td>
                    {row.connected} <span className="muted">({percent(row.connected, row.signups)})</span>
                  </td>
                  <td>
                    {row.active} <span className="muted">({percent(row.active, row.signups)})</span>
                  </td>
                  <td>
                    {row.subscribed} <span className="muted">({percent(row.subscribed, row.signups)})</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="usage">
        <h2 id="usage">Usage des fonctions</h2>
        <p className="hint">Toutes les organisations, pilotes compris. Question de la semaine sur 4 semaines ; le reste sur 12 semaines.</p>
        <ul className="stat-tiles">
          <li>
            {usage.weeklyQuestion.answerRate === null ? (
              'Aucun profil ne reçoit la question de la semaine'
            ) : (
              <>
                <strong>{Math.round(usage.weeklyQuestion.answerRate * 100)} %</strong> de réponses à la question de la semaine ({usage.weeklyQuestion.answered} pour{' '}
                {usage.weeklyQuestion.profiles} {plural(usage.weeklyQuestion.profiles, 'profil', 'profils')}, {usage.weeklyQuestion.dismissed}{' '}
                {plural(usage.weeklyQuestion.dismissed, 'écartée', 'écartées')})
              </>
            )}
          </li>
          <li>
            <strong>{percent(usage.weeklyQuestion.answersPosted, usage.weeklyQuestion.answers12Weeks)}</strong> des réponses devenues un post ({usage.weeklyQuestion.answersPosted} sur{' '}
            {usage.weeklyQuestion.answers12Weeks})
          </li>
          <li>
            <strong>{percent(usage.validation.asDelivered, usage.validation.validated)}</strong> des posts validés tels que livrés ({usage.validation.asDelivered} sur {usage.validation.validated})
          </li>
          <li>
            <strong>{percent(usage.relays.validated, usage.relays.proposed)}</strong> des relais proposés acceptés ({usage.relays.validated} sur {usage.relays.proposed}, {usage.relays.refused}{' '}
            {plural(usage.relays.refused, 'refusé', 'refusés')}, {usage.relays.pending} en attente)
          </li>
          <li>
            <strong>{usage.assistant.connected}</strong> {plural(usage.assistant.connected, 'assistant IA connecté', 'assistants IA connectés')}, {usage.assistant.used}{' '}
            {plural(usage.assistant.used, 'utilisé', 'utilisés')} ces {ASSISTANT_ACTIVE_DAYS} derniers jours ({usage.assistant.people} {plural(usage.assistant.people, 'personne', 'personnes')})
          </li>
        </ul>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Posts d’exemple du démarrage, tableau défilable horizontalement">
          <table>
            <thead>
              <tr>
                <th scope="col">Essais</th>
                <th scope="col">{FUNNEL_LABELS.inscrits}</th>
                <th scope="col">{FUNNEL_LABELS.connecte}</th>
                <th scope="col">Délai médian de connexion</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Avec posts d’exemple', usage.starterSamples.withSamples],
                  ['Sans posts d’exemple', usage.starterSamples.without],
                ] as const
              ).map(([label, row]) => (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td>{row.orgs}</td>
                  <td>
                    {row.connected} <span className="muted">({percent(row.connected, row.orgs)})</span>
                  </td>
                  <td>{delay(row.medianHoursToConnect)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="avis-titre">
        <h2 id="avis-titre">Avis des clients (12 mois)</h2>
        {nps.score === null ? (
          <p className="muted">Pas encore d’avis : la question est posée au propriétaire 30 jours après l’inscription.</p>
        ) : (
          <>
            <ul className="stat-tiles">
              <li>
                <strong>{nps.score}</strong> NPS ({nps.responses} avis)
              </li>
            </ul>
            <p className="muted">Repère : NPS médian des logiciels B2B autour de 30 à 40.</p>
            {nps.comments.length > 0 && (
              <ul>
                {nps.comments.map((c) => (
                  <li key={c.at.toISOString()}>
                    <strong>{c.score}</strong> · « {c.comment} »
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      <section aria-labelledby="departs">
        <h2 id="departs">Pourquoi ils partent</h2>
        {(report.cancellations ?? []).length === 0 ? (
          <p className="muted">Aucun motif de résiliation sur la période.</p>
        ) : (
          <ul>
            {(report.cancellations ?? []).map((c) => (
              <li key={c.reason}>
                <strong>{c.count}</strong> · {CANCELLATION_REASON_LABELS[c.reason]}
                {c.comments.length > 0 && (
                  <ul>
                    {c.comments.map((comment, i) => (
                      <li key={i} className="muted">
                        « {comment} »
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* M15 : mois offerts que la facturation n'a pas encore pu créditer dans Stripe. */}
      <section aria-labelledby="parrainages">
        <h2 id="parrainages">Parrainages à créditer</h2>
        {message === 'parrainage-credite' && (
          <p className="flash success" role="status">
            Parrainage marqué comme crédité.
          </p>
        )}
        {toCredit.length === 0 ? (
          <p className="muted">Aucun mois offert en attente.</p>
        ) : (
          <>
            <p className="hint">
              Le mois offert est crédité tout seul dans Stripe, sur la prochaine facture, dès que l’organisation a un abonnement actif. Restent ici les parrainages dont un côté attend : parrain encore en
              essai, abonnement suspendu ou refus de Stripe. Pour finir à la main, créditez dans Stripe le côté restant, puis marquez le parrainage comme crédité.
            </p>
            <ul className="cards">
              {toCredit.map((r) => (
                <li key={r.id} className="card">
                  <Link href={`/admin/organisations/${r.referrerOrgId}`}>{r.referrerName}</Link> a parrainé <Link href={`/admin/organisations/${r.referredOrgId}`}>{r.referredName}</Link>
                  <p className="muted">
                    Parrain : {r.referrerCredited ? 'crédité' : 'à créditer'} · Filleul : {r.referredCredited ? 'crédité' : 'à créditer'}
                  </p>
                  <form action={markReferralCreditedAction.bind(null, r.id)}>
                    <button type="submit">Marquer comme crédité</button>
                  </form>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section aria-labelledby="sante">
        <h2 id="sante">Clients à appeler</h2>
        {atRisk.length === 0 ? (
          <p className="muted">Aucune organisation à risque ni à surveiller.</p>
        ) : (
          <ul className="cards">
            {atRisk.map((org) => (
              <li key={org.orgId} className="card">
                <span className={`badge ${HEALTH[org.health].badge}`}>{HEALTH[org.health].label}</span>{' '}
                <Link href={`/admin/organisations/${org.orgId}`}>{org.name}</Link>
                <ul>
                  {org.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
