import { publicStatus } from '@posts-auto/services';
import { database } from '../../../server/context.ts';
import { PageIntro, pageMetadata } from '../vitrine.tsx';

export const dynamic = 'force-dynamic';

export const metadata = pageMetadata('État du service | Rostra', 'État en temps réel de Rostra : application, publication sur LinkedIn et rédaction des posts.', '/statut');

const timeFormat = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

/** M14 (docs/cadrage/02-ce-qui-manque.md) : page de statut publique, calculée à chaque visite. */
export default async function StatusPage() {
  const now = new Date();
  const components = await publicStatus(database(), now, process.env);
  const allGood = components.every((c) => c.state === 'operationnel');
  return (
    <main className="site-main vitrine">
      <PageIntro crumb="État du service" title={allGood ? 'Tout fonctionne normalement' : 'Service perturbé'} lead={`Vérifié le ${timeFormat.format(now)}.`}>
        <></>
      </PageIntro>
      <section className="bloc blanc" aria-labelledby="fonctions">
        <div className="wrap">
          <h2 id="fonctions">Par fonction</h2>
          <ul className="cartes">
            {components.map((c) => (
              <li key={c.key}>
                <h3>{c.label}</h3>
                <p>
                  <span className={`badge ${c.state === 'operationnel' ? 'status-publie' : 'status-erreur'}`}>{c.state === 'operationnel' ? 'Opérationnel' : 'Perturbé'}</span>
                </p>
                {c.detail !== null && <p>{c.detail}</p>}
              </li>
            ))}
          </ul>
        </div>
      </section>
    </main>
  );
}
