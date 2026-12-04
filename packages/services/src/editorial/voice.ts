/**
 * Voix apprise sur les anciens posts du titulaire (chantier M1, docs/cadrage/02-ce-qui-manque.md).
 *
 * Le titulaire dépose l'archive de ses données LinkedIn, ou son seul fichier des partages.
 * Seul le texte de ses posts est lu ; les 30 plus récents et assez longs deviennent des
 * exemples « à imiter » marqués « archive », et l'IA en tire une empreinte de voix, visible et
 * modifiable. Un nouvel import remplace le précédent.
 *
 * Consentement (LNK-09) : l'import exige le consentement à l'apprentissage du titulaire, et la
 * rédaction ne lit l'empreinte et les posts importés que tant qu'il est donné. Seuls les profils
 * personnels sont concernés : l'archive d'un membre ne contient pas les posts d'une page.
 */
import { describeVoice, costUsd, type TextModel } from '@posts-auto/ai';
import { isSharesFile, parseLinkedInShares, selectVoiceSamples } from '@posts-auto/core';
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { learningConsented } from '../accounts/learning-consent.ts';
import { audit } from '../audit.ts';
import { assertAiAllowed } from '../billing/allowance.ts';
import { RefusedError } from '../errors.ts';
import { withActionLock } from '../guards.ts';
import { type ReferencePost, requireExampleEditor } from './account-profiles.ts';
import { ZipError, extractZipEntry, isZip } from './zip.ts';

/** Limite d'envoi de l'application web (next.config) : au-delà, déposer le seul Shares.csv. */
export const VOICE_ARCHIVE_MAX_BYTES = 25 * 1024 * 1024;
/** Le fichier des partages, décompressé. */
const SHARES_MAX_BYTES = 20 * 1024 * 1024;
/** En dessous, l'empreinte ne serait pas fiable. */
export const VOICE_MIN_SAMPLES = 3;
/** Chaque import coûte un appel à l'IA. */
export const VOICE_IMPORTS_PER_HOUR = 5;
/** Posts importés montrés au rédacteur à chaque post, en plus des exemples collés. */
export const VOICE_SAMPLES_IN_CONTEXT = 5;

export interface VoiceFingerprint {
  readonly summary: string;
  readonly sampleCount: number;
  readonly updatedAt: Date | null;
  /** Modifiée à la main depuis l'import. */
  readonly edited: boolean;
  /** Le titulaire a donné son consentement à l'apprentissage (sinon rien n'est utilisé). */
  readonly consented: boolean;
}

export interface VoiceImportResult {
  readonly imported: number;
  readonly fingerprint: readonly string[];
  readonly suspiciousInstructions: readonly string[];
}

/** Texte du fichier des partages, que la personne ait déposé l'archive ZIP ou le seul CSV. */
export function sharesTextOf(bytes: Uint8Array): string {
  if (bytes.length > VOICE_ARCHIVE_MAX_BYTES) throw new RefusedError('archive_trop_lourde', 'Le fichier dépasse 25 Mo : ouvrez l’archive et déposez seulement son fichier Shares.csv.');
  let csv: Uint8Array = bytes;
  if (isZip(bytes)) {
    try {
      const entry = extractZipEntry(bytes, isSharesFile, SHARES_MAX_BYTES);
      if (entry === null) throw new RefusedError('archive_sans_posts', 'L’archive ne contient pas de fichier Shares.csv. Dans LinkedIn, demandez l’archive complète, ou au moins les « Partages ».');
      csv = entry;
    } catch (error) {
      if (error instanceof ZipError) throw new RefusedError('archive_illisible', error.message);
      throw error;
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(csv);
}

async function holderConsented(trx: Tx, accountId: string): Promise<boolean> {
  const row = await trx.selectFrom('social_accounts as a').select(learningConsented('a').as('ok')).where('a.id', '=', accountId).executeTakeFirst();
  return row?.ok === true;
}

export async function importLinkedInArchive(
  db: Database,
  model: TextModel,
  userId: string,
  accountId: string,
  file: { readonly bytes: Uint8Array },
  now: Date,
  options: { readonly usdToEur?: number } = {},
): Promise<VoiceImportResult> {
  const profile = await asUser(db, userId, async (trx) => {
    const found = await requireExampleEditor(trx, userId, accountId);
    if (found.kind !== 'profile') throw new RefusedError('voix_page', 'L’archive LinkedIn est celle d’une personne : l’import concerne les profils, pas les pages.');
    if (!(await holderConsented(trx, accountId))) {
      throw new RefusedError('voix_sans_consentement', 'Le titulaire n’a pas accepté que ses posts servent à améliorer la rédaction. Il peut l’accepter sur sa fiche de compte, dans « Consentements ».');
    }
    const recent = await trx
      .selectFrom('audit_log')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('actor_user_id', '=', userId)
      .where('action', '=', 'voix.importee')
      .where('at', '>', new Date(now.getTime() - 3_600_000))
      .executeTakeFirstOrThrow();
    if (Number(recent.n) >= VOICE_IMPORTS_PER_HOUR) throw new RefusedError('trop_d_imports', 'Trop d’imports demandés : réessayez dans une heure.');
    return found;
  });

  const samples = selectVoiceSamples(parseLinkedInShares(sharesTextOf(file.bytes)));
  if (samples.length < VOICE_MIN_SAMPLES) {
    throw new RefusedError('voix_trop_peu', `Il faut au moins ${VOICE_MIN_SAMPLES} posts de plus de 200 caractères pour apprendre une voix ; ce fichier en contient ${samples.length}.`);
  }
  await assertAiAllowed(db, userId, profile.workspaceId, now);

  return withActionLock(db, `voix:${accountId}`, now, async () => {
    const voice = await describeVoice(model, samples);
    if (voice.fingerprint.length === 0) throw new RefusedError('voix_vide', 'L’empreinte de voix n’a pas pu être établie : réessayez.');
    const usd = costUsd(voice.call.model, voice.call.usage);
    await asUser(db, userId, async (trx) => {
      await trx.deleteFrom('reference_posts').where('account_id', '=', accountId).where('source', '=', 'archive').execute();
      await trx
        .insertInto('reference_posts')
        .values(
          samples.map((s) => ({
            workspace_id: profile.workspaceId,
            account_id: accountId,
            body: s.body,
            label: 'imiter',
            source: 'archive',
            published_at: s.publishedAt === null ? null : new Date(s.publishedAt),
            created_by: userId,
            created_at: now,
          })),
        )
        .execute();
      const summary = voice.fingerprint.join('\n');
      await trx
        .insertInto('voice_fingerprints')
        .values({ account_id: accountId, workspace_id: profile.workspaceId, summary, sample_count: samples.length, created_by: userId, edited_by: null })
        .onConflict((oc) => oc.column('account_id').doUpdateSet({ summary, sample_count: samples.length, created_by: userId, edited_by: null }))
        .execute();
      await audit(trx, {
        workspaceId: profile.workspaceId,
        actorUserId: userId,
        action: 'voix.importee',
        entity: 'social_account',
        entityId: accountId,
        details: { posts: samples.length, consignesIgnorees: voice.suspiciousInstructions.length },
        at: now,
      });
    });
    await asSystem(db, (trx) =>
      trx
        .insertInto('ai_usage')
        .values({
          workspace_id: profile.workspaceId,
          provider: voice.call.provider,
          model: voice.call.model,
          purpose: 'learn',
          kind: 'text',
          input_tokens: voice.call.usage.inputTokens,
          output_tokens: voice.call.usage.outputTokens,
          cache_read_tokens: voice.call.usage.cacheReadTokens,
          cache_write_tokens: voice.call.usage.cacheWriteTokens,
          cost_usd: usd.toFixed(6),
          cost_eur: (usd * (options.usdToEur ?? 0.86)).toFixed(6),
          counted_in_quota: false,
          at: now,
        })
        .execute(),
    );
    return { imported: samples.length, fingerprint: voice.fingerprint, suspiciousInstructions: voice.suspiciousInstructions };
  });
}

export async function getVoiceFingerprint(db: Database, userId: string, accountId: string): Promise<VoiceFingerprint | null> {
  return asUser(db, userId, async (trx) => {
    await requireExampleEditor(trx, userId, accountId);
    const row = await trx.selectFrom('voice_fingerprints').select(['summary', 'sample_count', 'updated_at', 'edited_by']).where('account_id', '=', accountId).executeTakeFirst();
    if (row === undefined) return null;
    return { summary: row.summary, sampleCount: row.sample_count, updatedAt: row.updated_at, edited: row.edited_by !== null, consented: await holderConsented(trx, accountId) };
  });
}

/** L'empreinte est visible et modifiable, comme les préférences apprises (EDI-06). */
export async function saveVoiceFingerprint(db: Database, userId: string, accountId: string, summary: string, now: Date): Promise<void> {
  const text = (summary ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 4000);
  await asUser(db, userId, async (trx) => {
    const profile = await requireExampleEditor(trx, userId, accountId);
    const row = await trx.updateTable('voice_fingerprints').set({ summary: text, edited_by: userId }).where('account_id', '=', accountId).returning('account_id').executeTakeFirst();
    if (row === undefined) throw new RefusedError('voix_absente', 'Importez d’abord les anciens posts.');
    await audit(trx, { workspaceId: profile.workspaceId, actorUserId: userId, action: 'voix.modifiee', entity: 'social_account', entityId: accountId, details: {}, at: now });
  });
}

/** Oublier la voix : posts importés et empreinte supprimés. */
export async function forgetVoice(db: Database, userId: string, accountId: string, now: Date): Promise<void> {
  await asUser(db, userId, async (trx) => {
    const profile = await requireExampleEditor(trx, userId, accountId);
    await trx.deleteFrom('reference_posts').where('account_id', '=', accountId).where('source', '=', 'archive').execute();
    await trx.deleteFrom('voice_fingerprints').where('account_id', '=', accountId).execute();
    await audit(trx, { workspaceId: profile.workspaceId, actorUserId: userId, action: 'voix.oubliee', entity: 'social_account', entityId: accountId, details: {}, at: now });
  });
}

/**
 * Ce que la rédaction lit de la voix (code système) : rien sans le consentement du titulaire.
 * L'empreinte va dans le contexte du compte ; les posts importés les plus récents s'ajoutent
 * aux exemples « à imiter ».
 */
export interface VoiceContext {
  readonly fingerprint: string;
  /** Posts importés montrés au rédacteur (les plus récents). */
  readonly samples: ReferencePost[];
  /**
   * Tous les posts importés : une tournure que la personne emploie elle-même n'est pas
   * reprochée par le contrôle « sonne humain » (M2).
   */
  readonly ownWriting: string[];
}

export async function voiceContextOf(trx: Tx, accountId: string, limit = VOICE_SAMPLES_IN_CONTEXT): Promise<VoiceContext> {
  if (!(await holderConsented(trx, accountId))) return { fingerprint: '', samples: [], ownWriting: [] };
  const fingerprint = await trx.selectFrom('voice_fingerprints').select('summary').where('account_id', '=', accountId).executeTakeFirst();
  const rows = await trx
    .selectFrom('reference_posts')
    .select(['id', 'body', 'note', 'created_at', 'published_at'])
    .where('account_id', '=', accountId)
    .where('source', '=', 'archive')
    .orderBy('published_at', 'desc')
    .execute();
  return {
    fingerprint: fingerprint?.summary.trim() ?? '',
    samples: rows
      .slice(0, limit)
      .map((r) => ({ id: r.id, body: r.body, label: 'imiter', note: `Post publié par le titulaire${r.published_at === null ? '' : ` le ${r.published_at.toISOString().slice(0, 10)}`}`, createdAt: r.created_at })),
    ownWriting: rows.map((r) => r.body),
  };
}

/** Texte de l'empreinte pour le contexte de rédaction. */
export function voiceGuidance(fingerprint: string): string {
  return fingerprint === '' ? '' : `Empreinte de voix, tirée de ses posts publiés :\n${fingerprint}`;
}
