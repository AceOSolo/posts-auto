/**
 * Identité de l'éditeur et informations des pages légales : un seul endroit, renseigné une
 * fois dans le back-office. Aucune valeur par défaut : tant qu'un champ manque, les pages
 * restent présentées comme des projets et la vente réelle ne s'ouvre pas.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { requirePlatformAdmin } from '../admin/platform.ts';
import { RefusedError } from '../errors.ts';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const LEGAL_FIELDS = [
  { key: 'raison_sociale', label: 'Raison sociale', group: 'Éditeur' },
  { key: 'forme_juridique', label: 'Forme juridique', group: 'Éditeur' },
  { key: 'capital_social', label: 'Capital social', group: 'Éditeur' },
  { key: 'rcs_ville', label: 'Ville du RCS', group: 'Éditeur' },
  { key: 'siren', label: 'SIREN', group: 'Éditeur', format: /^\d{9}$/, hint: '9 chiffres' },
  { key: 'tva', label: 'Numéro de TVA intracommunautaire', group: 'Éditeur', format: /^[A-Z]{2}[0-9A-Z]{2,13}$/, hint: 'par exemple FR suivi de 11 caractères' },
  { key: 'adresse', label: 'Adresse du siège', group: 'Éditeur' },
  { key: 'directeur_publication', label: 'Directeur de la publication', group: 'Éditeur' },
  { key: 'email_contact', label: 'E-mail de contact', group: 'Contacts', format: EMAIL, hint: 'adresse e-mail' },
  { key: 'email_rgpd', label: 'E-mail pour les données personnelles', group: 'Contacts', format: EMAIL, hint: 'adresse e-mail' },
  { key: 'hebergeur_nom', label: 'Nom de l’hébergeur', group: 'Hébergeur' },
  { key: 'hebergeur_adresse', label: 'Adresse de l’hébergeur', group: 'Hébergeur' },
  { key: 'hebergeur_telephone', label: 'Téléphone de l’hébergeur', group: 'Hébergeur' },
  { key: 'tribunal', label: 'Tribunal compétent', group: 'Contrats' },
  { key: 'lieu_images', label: 'Lieu de traitement de Higgsfield (images)', group: 'Sous-traitants' },
  { key: 'lieu_canva', label: 'Lieu de traitement de Canva', group: 'Sous-traitants' },
  { key: 'suivi_commercial', label: 'Outil de suivi commercial (nom et lieu)', group: 'Sous-traitants' },
  { key: 'sauvegarde', label: 'Stockage des sauvegardes (nom et lieu)', group: 'Sous-traitants' },
] as const satisfies readonly { key: string; label: string; group: string; format?: RegExp; hint?: string }[];

export type LegalFieldKey = (typeof LEGAL_FIELDS)[number]['key'];

export interface LegalIdentity {
  readonly values: Readonly<Record<LegalFieldKey, string | null>>;
  /** Date de relecture des textes par un juriste (AAAA-MM-JJ) ; null : pas encore relus. */
  readonly reviewedOn: string | null;
  /** Libellés des champs encore vides. */
  readonly missing: readonly string[];
  /** Tous les champs sont renseignés : la vente réelle peut s'ouvrir. */
  readonly complete: boolean;
  /** Champs renseignés et textes relus : les pages ne sont plus présentées comme des projets. */
  readonly final: boolean;
}

const LEGAL_KEY = 'legal_identity';
const MAX_LENGTH = 300;

function toIdentity(stored: unknown): LegalIdentity {
  const raw = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<string, unknown>;
  const clean = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
  const values = Object.fromEntries(LEGAL_FIELDS.map((f) => [f.key, clean(raw[f.key])])) as Record<LegalFieldKey, string | null>;
  const reviewed = clean(raw['relecture_juridique']);
  const reviewedOn = reviewed !== null && /^\d{4}-\d{2}-\d{2}$/.test(reviewed) ? reviewed : null;
  const missing = LEGAL_FIELDS.filter((f) => values[f.key] === null).map((f) => f.label);
  return { values, reviewedOn, missing, complete: missing.length === 0, final: missing.length === 0 && reviewedOn !== null };
}

export async function loadLegalIdentity(db: Database): Promise<LegalIdentity> {
  const row = await asSystem(db, (trx) => trx.selectFrom('platform_settings').select('value').where('key', '=', LEGAL_KEY).executeTakeFirst());
  return toIdentity(row?.value);
}

/** Saisie du back-office : un champ vide reste à renseigner, un format faux est refusé. */
export async function saveLegalIdentity(db: Database, adminId: string, input: Readonly<Record<string, string>>, now: Date): Promise<LegalIdentity> {
  await requirePlatformAdmin(db, adminId);
  const stored: Record<string, string> = {};
  for (const field of LEGAL_FIELDS) {
    let value = (input[field.key] ?? '').trim().replace(/\s+/g, ' ');
    if (value === '') continue;
    if (field.key === 'siren' || field.key === 'tva') value = value.replace(/\s/g, '').toUpperCase();
    if (value.length > MAX_LENGTH) throw new RefusedError('identite_invalide', `${field.label} : ${MAX_LENGTH} caractères au plus.`);
    if ('format' in field && !field.format.test(value)) throw new RefusedError('identite_invalide', `${field.label} : ${field.hint}.`);
    stored[field.key] = value;
  }
  const review = (input['relecture_juridique'] ?? '').trim();
  if (review !== '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(review) || Number.isNaN(Date.parse(review))) throw new RefusedError('identite_invalide', 'Date de relecture juridique invalide.');
    stored['relecture_juridique'] = review;
  }
  const value = JSON.stringify(stored);
  await asSystem(db, (trx) =>
    trx
      .insertInto('platform_settings')
      .values({ key: LEGAL_KEY, value, updated_at: now, updated_by: adminId })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value, updated_at: now, updated_by: adminId }))
      .execute(),
  );
  return toIdentity(stored);
}
