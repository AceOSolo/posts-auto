import Link from 'next/link';
import { appUrl } from '../../../server/context.ts';
import { JsonLd, PageIntro, breadcrumbSchema, pageMetadata } from '../vitrine.tsx';
import { RELEASE_NOTES } from './entries.ts';

export const dynamic = 'force-dynamic';

export const metadata = pageMetadata('Nouveautés | Rostra', 'Ce qui change dans Rostra, daté : nouvelles fonctions pour rédiger, valider et publier vos posts LinkedIn.', '/nouveautes');

const dayFormat = new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

/** Les dates, dans l'ordre de la liste (le plus récent d'abord). */
function releaseDays(): string[] {
  return [...new Set(RELEASE_NOTES.map((note) => note.date))];
}

/** M14 (docs/cadrage/02-ce-qui-manque.md) : page publique des nouveautés, datée. */
export default function ReleaseNotesPage() {
  return (
    <main className="site-main vitrine">
      <JsonLd data={breadcrumbSchema(appUrl(), 'Nouveautés', '/nouveautes')} />
      <PageIntro crumb="Nouveautés" title="Nouveautés" lead="Ce qui change dans Rostra, le plus récent d’abord.">
        <></>
      </PageIntro>
      {releaseDays().map((day, i) => (
        <section key={day} className={`bloc${i % 2 === 0 ? ' blanc' : ''}`} aria-labelledby={`jour-${day}`}>
          <div className="wrap">
            <h2 id={`jour-${day}`}>
              <time dateTime={day}>{dayFormat.format(new Date(`${day}T00:00:00Z`))}</time>
            </h2>
            <ul className="cartes">
              {RELEASE_NOTES.filter((note) => note.date === day).map((note) => (
                <li key={note.title}>
                  <h3>{note.href === undefined ? note.title : <Link href={note.href}>{note.title}</Link>}</h3>
                  <p>{note.text}</p>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}
    </main>
  );
}
