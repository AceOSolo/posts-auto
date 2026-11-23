import { LEGAL_FIELDS, type LegalFieldKey, type LegalIdentity, loadLegalIdentity } from '@posts-auto/services';
import type { Metadata } from 'next';
import { cache } from 'react';
import { database } from '../../server/context.ts';

/** Identité de l'éditeur, lue une fois par requête (back-office, « Offre et éditeur »). */
export const legalIdentity = cache((): Promise<LegalIdentity> => loadLegalIdentity(database()));

/** Nom de l'éditeur tel qu'il est connu du public, tant que la raison sociale n'est pas renseignée. */
const EDITOR_NAME = 'SimplX';

export async function editorName(): Promise<string> {
  try {
    return (await legalIdentity()).values.raison_sociale ?? EDITOR_NAME;
  } catch {
    return EDITOR_NAME;
  }
}

export async function Editeur() {
  return <>{await editorName()}</>;
}

/** Une information de l'éditeur : sa valeur, ou un repère visible tant qu'elle n'est pas renseignée. */
export async function Champ({ k }: { k: LegalFieldKey }) {
  const value = (await legalIdentity()).values[k];
  if (value !== null) return <>{value}</>;
  const label = LEGAL_FIELDS.find((f) => f.key === k)?.label ?? k;
  return <span className="todo">[à renseigner : {label.toLowerCase()}]</span>;
}

/** Une page légale n'est indexée qu'une fois complète et relue par un juriste. */
export async function legalMetadata(title: string, description: string, path: string): Promise<Metadata> {
  const final = await legalIdentity().then(
    (identity) => identity.final,
    () => false,
  );
  return { title, description, robots: { index: final, follow: true }, alternates: { canonical: path } };
}

export async function LegalPage({ title, updated, children }: { title: string; updated: string; children: React.ReactNode }) {
  const { final, reviewedOn } = await legalIdentity();
  const reviewed = reviewedOn === null ? null : new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(reviewedOn));
  return (
    <main className="site-main legal">
      <h1>{title}</h1>
      {final ? (
        <p className="hint">
          Dernière mise à jour : {updated}. Texte relu le {reviewed}.
        </p>
      ) : (
        <p className="legal-projet" role="note">
          Projet de texte, version du {updated} : il sera définitif une fois les informations de l’éditeur complétées et sa relecture juridique faite.
        </p>
      )}
      {children}
    </main>
  );
}
