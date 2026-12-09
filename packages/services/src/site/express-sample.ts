/**
 * Outil gratuit du site (chantier M16, outil 3 ; docs/cadrage/02-ce-qui-manque.md) : l'adresse du
 * site d'une entreprise suffit pour lire un post LinkedIn d'exemple rédigé par Rostra, sans compte.
 *
 * Mêmes règles que le post d'exemple du démarrage : rien d'inventé (marqueurs [À COMPLÉTER]), les
 * consignes cachées dans le site ne sont jamais suivies, la lecture du site est protégée (pas
 * d'accès au réseau interne).
 *
 * Coût de l'IA borné : 3 essais par heure et par adresse IP (gardée sous forme d'empreinte), et un
 * plafond quotidien pour tout le site. Le résultat reste consultable 7 jours par son lien.
 */
import { createHash } from 'node:crypto';
import { type TextModel, costUsd, writeSamplePost } from '@posts-auto/ai';
import { type Database, asSystem } from '@posts-auto/db';
import { cleanText } from '../audit.ts';
import { RefusedError } from '../errors.ts';
import { SafeFetchError } from '../net/safe-fetch.ts';
import { type PageFetcher, fetchPage, pageText } from '../onboarding/editorial-proposal.ts';

export const EXPRESS_PER_IP_PER_HOUR = 3;
export const EXPRESS_DEFAULT_DAILY_CAP = 100;
export const EXPRESS_RESULT_DAYS = 7;

export interface ExpressSample {
  readonly id: string;
  readonly website: string;
  readonly company: string | null;
  readonly body: string;
  readonly createdAt: Date;
}

const hashIp = (ip: string) => createHash('sha256').update(`rostra-outil:${ip}`).digest('hex');

/** Nom d'entreprise lisible tiré de l'adresse, faute de mieux (« secutop.fr » → « Secutop »). */
export function companyFromWebsite(url: string): string {
  const host = url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]?.replace(/^www\./i, '') ?? '';
  const name = host.split('.')[0] ?? '';
  return name === '' ? 'l’entreprise' : name.charAt(0).toUpperCase() + name.slice(1);
}

export async function writeExpressSample(
  db: Database,
  model: TextModel,
  input: { readonly website: string; readonly company?: string | null; readonly ip: string },
  now: Date,
  options: { readonly fetcher?: PageFetcher; readonly dailyCap?: number } = {},
): Promise<string> {
  const website = cleanText(input.website, 300);
  if (website === null || !/^(https?:\/\/)?[\p{L}\p{N}.-]+\.[\p{L}]{2,}(\/\S*)?$/iu.test(website)) throw new RefusedError('site_requis', 'Indiquez l’adresse du site de l’entreprise.');
  const company = cleanText(input.company, 120);
  const ipHash = hashIp(input.ip);
  const counts = await asSystem(db, async (trx) => ({
    ip: Number((await trx.selectFrom('public_sample_runs').select((eb) => eb.fn.countAll<string>().as('n')).where('ip_hash', '=', ipHash).where('created_at', '>', new Date(now.getTime() - 3_600_000)).executeTakeFirstOrThrow()).n),
    day: Number((await trx.selectFrom('public_sample_runs').select((eb) => eb.fn.countAll<string>().as('n')).where('created_at', '>', new Date(now.getTime() - 86_400_000)).executeTakeFirstOrThrow()).n),
  }));
  if (counts.ip >= EXPRESS_PER_IP_PER_HOUR) throw new RefusedError('trop_d_essais', 'Vous avez fait plusieurs essais : réessayez dans une heure, ou créez votre compte pour aller plus loin.');
  if (counts.day >= (options.dailyCap ?? EXPRESS_DEFAULT_DAILY_CAP)) throw new RefusedError('outil_sature', 'L’outil a beaucoup servi aujourd’hui : réessayez demain, ou créez votre compte.');

  let page: { url: string; text: string };
  try {
    const fetched = await (options.fetcher ?? fetchPage)(/^https?:\/\//i.test(website) ? website : `https://${website}`);
    page = { url: fetched.url, text: pageText(fetched.text) };
  } catch (error) {
    if (!(error instanceof SafeFetchError)) throw error;
    throw new RefusedError('site_illisible', 'Le site n’a pas pu être lu. Vérifiez l’adresse, ou essayez la page d’accueil.');
  }
  if (page.text.length < 50) throw new RefusedError('site_sans_texte', 'La page d’accueil du site ne contient presque pas de texte lisible.');

  const { draft, call } = await writeSamplePost(model, { companyName: company ?? companyFromWebsite(page.url), sector: null, editorial: null, pages: [page] });
  const row = await asSystem(db, (trx) =>
    trx
      .insertInto('public_sample_runs')
      .values({ ip_hash: ipHash, website: page.url.slice(0, 300), company, body: draft.body.slice(0, 5000), cost_usd: costUsd(call.model, call.usage).toFixed(6), created_at: now })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return row.id;
}

/** Résultat par son lien, tant qu'il a moins de 7 jours. */
export async function expressSample(db: Database, id: string, now: Date): Promise<ExpressSample | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const row = await asSystem(db, (trx) =>
    trx
      .selectFrom('public_sample_runs')
      .select(['id', 'website', 'company', 'body', 'created_at'])
      .where('id', '=', id)
      .where('created_at', '>', new Date(now.getTime() - EXPRESS_RESULT_DAYS * 86_400_000))
      .executeTakeFirst(),
  );
  return row === undefined ? null : { id: row.id, website: row.website, company: row.company, body: row.body, createdAt: row.created_at };
}
