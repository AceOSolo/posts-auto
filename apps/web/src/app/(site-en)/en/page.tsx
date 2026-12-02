import { publicPlans, readSimulatorInput, simulatePrice } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { SubmitButton } from '../../../components/submit-button.tsx';
import { SubmitToken } from '../../../components/submit-token.tsx';
import { appUrl, database } from '../../../server/context.ts';
import { requestDemoAction } from '../../(site)/site/actions.ts';

export const dynamic = 'force-dynamic';

const TITLE = 'Create your LinkedIn posts with AI in just a few minutes';
const DESCRIPTION =
  'Create your LinkedIn posts with AI in just a few minutes. Rostra writes in each person’s voice, every account holder approves in one click, and publishing follows. For SMEs, mid-size companies and agencies.';

/** SIT-09 : version anglaise du site vitrine (le service lui-même reste en français). */
export const metadata: Metadata = {
  title: { absolute: `Rostra · ${TITLE}` },
  description: DESCRIPTION,
  robots: { index: true, follow: true },
  alternates: { canonical: '/en', languages: { fr: '/', en: '/en' } },
  openGraph: { title: TITLE, description: DESCRIPTION, type: 'website', locale: 'en_GB', siteName: 'Rostra', url: '/en', images: [{ url: '/opengraph-image.png', width: 1200, height: 630, alt: 'Rostra: create your LinkedIn posts with AI in just a few minutes.' }] },
};

const FAQ: readonly { q: string; a: string }[] = [
  {
    q: 'Can a post go out without my approval?',
    a: 'No. Every post is sent to the account holder, or the person they appointed, who approves, edits or rejects it. A holder can also turn on publishing without approval for their own account: their posts then go out automatically, except those that need a review, and they can turn it off at any time.',
  },
  {
    q: 'Can the AI make up figures or references?',
    a: 'It is instructed not to invent anything: when information is missing, it leaves a [TO COMPLETE] marker that blocks publishing until it is handled. A second automatic review checks the text before you see it. The AI can still make mistakes, so read each post: you remain responsible for what is published.',
  },
  { q: 'How long does it take to get started?', a: 'A few minutes. You create your account, enter your website, and Rostra proposes your editorial line and writes a first sample post, before you even connect LinkedIn.' },
  { q: 'Do I have to share my LinkedIn password?', a: 'No. Each holder connects their profile, or the pages they manage, through LinkedIn’s official authorisation, and can revoke it at any time.' },
  { q: 'Can I manage several clients?', a: 'Yes: the Agency plan gives one workspace per client, each with its own editorial line, accounts, planning and team, plus a usage export for rebilling.' },
  { q: 'How is pricing calculated?', a: 'Per connected LinkedIn account (profile or page), with a one-account minimum and a number of AI-written posts per account and per month, shared across the workspace. Monthly or yearly billing.' },
  { q: 'Is the service available in English?', a: 'The application and the AI writing are in French for now; English is planned according to client demand.' },
];

/** Pictogrammes en mosaïque des quatre étapes, dans l'ordre de STEPS. */
const STEP_ICONS = ['planning', 'redaction', 'validation', 'publication'] as const;

const STEPS: readonly [string, string][] = [
  ['Planning', 'You set your highlights, events and topics; the AI fills in with ideas and your news watch.'],
  ['AI writing', 'Posts for the next two weeks are written in each account’s voice, with their visual.'],
  ['Approval', 'Each holder approves, edits or rejects, or chooses automatic publishing for their own account.'],
  ['Publishing', 'At the scheduled time, on LinkedIn; you follow page statistics and monthly insights.'],
];

const euros = (cents: number) => new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'EUR', maximumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);

const FEATURE_LABELS: Readonly<Record<string, string>> = {
  canva: 'Canva templates',
  sources: 'External sources and news watch',
  statistiques: 'LinkedIn page statistics',
  rapports: 'Monthly report per client',
};

export default async function EnglishLandingPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const plans = await publicPlans(database());
  const input = readSimulatorInput(query['profiles'], query['pages']);
  const simulation = simulatePrice(plans, input.profiles, input.pages);
  const sent = query['message'] === 'demo-envoyee';
  const failed = typeof query['message'] === 'string' && !sent;
  const jsonLd = [
    { '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Rostra', applicationCategory: 'BusinessApplication', operatingSystem: 'Web', description: DESCRIPTION, url: `${appUrl()}/en`, inLanguage: 'en' },
    { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: FAQ.map((f) => ({ '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } })) },
  ];

  return (
    <main className="site-main" lang="en">
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: données structurées produites ici, sans contenu saisi. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }} />
      <div className="hero">
        <div>
          <h1>
            Create your LinkedIn posts with AI in just{' '}
            <span className="said">
              a few minutes.
              <svg viewBox="0 0 300 24" preserveAspectRatio="none" aria-hidden="true">
                <path d="M4 16C60 6 120 20 170 11S260 6 296 14" strokeWidth="9" fill="none" strokeLinecap="round" />
              </svg>
            </span>
          </h1>
          <p className="lead">
            Rostra writes the LinkedIn posts of your executives, experts and company pages, in each person’s voice. Every holder approves in seconds on their phone; publishing follows.
          </p>
          <div className="actions">
            <Link href="/inscription" className="button primary">
              14-day free trial
            </Link>
            <a href="#demo" className="button">
              Book a demo
            </a>
          </div>
          <p className="hint">No credit card. 3 LinkedIn accounts and 10 posts during the trial. The application is in French.</p>
        </div>
        {/* Illustration: a Roman bust in mosaic takes the floor; a post awaits approval. Decorative. */}
        <div className="hero-art" aria-hidden="true">
          <img src="/marque/buste-mosaique.svg" alt="" width={520} height={520} />
          <div className="post-card">
            <header>
              <span className="li-avatar">CM</span>
              <span className="who">
                Claire M.
                <small>Managing director · Tue 8:30</small>
              </span>
              <span className="badge status-a_valider">To approve</span>
            </header>
            <p>What three years of field training taught me: prevention starts before the very first move…</p>
            <div className="card-actions">
              <span className="ok">Approve</span>
              <span>Edit</span>
            </div>
          </div>
        </div>
      </div>

      <section aria-labelledby="how">
        <h2 id="how">How it works</h2>
        <ol className="steps-list">
          {STEPS.map(([title, text], index) => (
            <li key={title}>
              <img src={`/marque/etape-${STEP_ICONS[index]}.svg`} alt="" width={76} height={76} />
              <h3>{title}</h3>
              <p>{text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="pricing">
        <h2 id="pricing">Pricing</h2>
        <p className="hint">Prices excluding VAT, per connected LinkedIn account (profile or page), one account minimum. Monthly or yearly billing, by card or SEPA direct debit.</p>
        <ul className="plan-grid">
          {plans.map((p) => (
            <li key={p.key}>
              <h3>{p.name}</h3>
              <p className="price">{p.priceMonthlyCents === null ? 'Coming soon' : `${euros(p.priceMonthlyCents)} / account / month`}</p>
              {p.priceYearlyCents !== null && <p className="hint">or {euros(p.priceYearlyCents)} per account per year</p>}
              <ul>
                <li>{p.postsPerAccount} AI-written posts per account per month</li>
                <li>{p.maxWorkspaces === null ? 'Unlimited client workspaces' : 'One workspace'}</li>
                {p.features
                  .filter((f) => FEATURE_LABELS[f] !== undefined)
                  .map((f) => (
                    <li key={f}>{FEATURE_LABELS[f]}</li>
                  ))}
              </ul>
              {p.priceMonthlyCents === null ? (
                <a href="#demo" className="button">
                  Contact us
                </a>
              ) : (
                <Link href="/inscription" className="button primary">
                  {`Try ${p.name}`}
                </Link>
              )}
            </li>
          ))}
        </ul>
        <h3 id="calculator">Price calculator</h3>
        <form method="get" action="/en#calculator" className="inline-fields">
          <label>
            LinkedIn profiles
            <input name="profiles" type="number" min={0} max={500} defaultValue={input.profiles} />
          </label>
          <label>
            Company pages
            <input name="pages" type="number" min={0} max={500} defaultValue={input.pages} />
          </label>
          <button type="submit">Calculate</button>
        </form>
        {input.notice === 'aucun' && <p role="status">Calculated for one account, the subscription minimum.</p>}
        {input.notice === 'bornes' && (
          <p role="status">
            The calculator goes up to 500 accounts. Beyond that, <a href="#demo">ask for a quote</a>.
          </p>
        )}
        <div className="table-scroll" tabIndex={0} role="region" aria-label="Price calculator results, scrollable horizontally">
          <table>
            <thead>
              <tr>
                <th scope="col">Plan</th>
                <th scope="col">Monthly price (excl. VAT)</th>
                <th scope="col">Yearly (per month)</th>
                <th scope="col">Posts written per month</th>
              </tr>
            </thead>
            <tbody>
              {simulation.map((s) => (
                <tr key={s.plan.key}>
                  <th scope="row">{s.plan.name}</th>
                  <td>{s.monthlyCents === null ? 'coming soon' : euros(s.monthlyCents)}</td>
                  <td>{s.yearlyMonthlyCents === null ? '—' : euros(s.yearlyMonthlyCents)}</td>
                  <td>{s.postsPerMonth}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="hint">{`For ${simulation[0]?.accounts ?? 1} account${(simulation[0]?.accounts ?? 1) > 1 ? 's' : ''}.`}</p>
      </section>

      <section aria-labelledby="faq-en">
        <h2 id="faq-en">Frequently asked questions</h2>
        <dl className="faq">
          {FAQ.map((f) => (
            <div key={f.q}>
              <dt>{f.q}</dt>
              <dd>{f.a}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section id="demo" aria-labelledby="demo-en">
        <h2 id="demo-en">Book a demo</h2>
        {sent && (
          <p className="flash success" role="status">
            Thank you: your request has been sent, we will get back to you shortly.
          </p>
        )}
        {failed && (
          <p className="flash error" role="alert">
            Your request could not be sent: please check your name, company and e-mail address.
          </p>
        )}
        <form action={requestDemoAction} className="stack">
          <SubmitToken />
          <input type="hidden" name="langue" value="en" />
          <label>
            Name
            <input name="nom" required maxLength={120} autoComplete="name" />
          </label>
          <label>
            Company
            <input name="entreprise" required maxLength={160} autoComplete="organization" />
          </label>
          <label>
            Business e-mail
            <input name="email" type="email" required autoComplete="email" />
          </label>
          <label>
            Phone
            <input name="telephone" type="tel" maxLength={40} autoComplete="tel" />
          </label>
          <label>
            Number of LinkedIn accounts
            <input name="comptes" type="number" min={1} max={10000} />
          </label>
          <label>
            Message (optional)
            <textarea name="message" rows={3} maxLength={2000} />
          </label>
          <label className="visually-hidden-field" aria-hidden="true">
            Website
            <input name="site" tabIndex={-1} autoComplete="off" />
          </label>
          <p className="hint">
            Your details are only used to contact you about this demo (<Link href="/confidentialite">privacy policy, in French</Link>).
          </p>
          <SubmitButton className="primary" pendingLabel="Sending…">
            Send my request
          </SubmitButton>
        </form>
      </section>
    </main>
  );
}
