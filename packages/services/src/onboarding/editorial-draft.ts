/**
 * Ligne éditoriale en cours de relecture (ONB-04). La proposition de l'IA est gardée par
 * espace : un rechargement, un retour le lendemain ou une autre personne de l'équipe la
 * retrouvent, corrections comprises, sans nouvel appel à l'IA. Elle ne sert aux rédactions
 * qu'une fois validée.
 */
import type { TextModel } from '@posts-auto/ai';
import { DEFAULT_EDITORIAL_RULES } from '@posts-auto/core';
import { type Database, type Tx, asUser } from '@posts-auto/db';
import { canManageContent, workspaceRole } from '../access.ts';
import { cleanLines, cleanText } from '../audit.ts';
import { currentEditorialLine, getEditorialLine, saveEditorialLine } from '../editorial/editorial-line.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { type EditorialProposal, type PageFetcher, type ProposalRequest, proposeEditorialLineFor } from './editorial-proposal.ts';

/** Les champs de la ligne qui se relisent et se corrigent un par un. */
export const DRAFT_FIELDS = ['positioning', 'offers', 'audiences', 'allowedProofs', 'tone', 'bannedPhrases'] as const;
export type DraftField = (typeof DRAFT_FIELDS)[number];

/** Sans ces trois champs, l'IA n'a pas de quoi écrire sur l'entreprise. */
export const REQUIRED_DRAFT_FIELDS: readonly DraftField[] = ['positioning', 'offers', 'audiences'];

export interface EditorialLineDraft {
  readonly positioning: string;
  readonly offers: string;
  readonly audiences: string;
  readonly allowedProofs: string;
  readonly tone: string;
  /** Une formule par ligne. */
  readonly bannedPhrases: string;
  readonly toVerify: readonly string[];
  readonly suspiciousInstructions: readonly string[];
  readonly sourceUrl: string | null;
  readonly websiteError: string | null;
}

const EMPTY_DRAFT: EditorialLineDraft = {
  positioning: '',
  offers: '',
  audiences: '',
  allowedProofs: '',
  tone: '',
  bannedPhrases: '',
  toVerify: [],
  suspiciousInstructions: [],
  sourceUrl: null,
  websiteError: null,
};

const FIELD_MAX = 4000;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function parseEditorialDraft(value: unknown): EditorialLineDraft | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const text = (key: string) => (typeof v[key] === 'string' ? v[key] : '');
  return {
    positioning: text('positioning'),
    offers: text('offers'),
    audiences: text('audiences'),
    allowedProofs: text('allowedProofs'),
    tone: text('tone'),
    bannedPhrases: text('bannedPhrases'),
    toVerify: strings(v['toVerify']),
    suspiciousInstructions: strings(v['suspiciousInstructions']),
    sourceUrl: typeof v['sourceUrl'] === 'string' ? v['sourceUrl'] : null,
    websiteError: typeof v['websiteError'] === 'string' ? v['websiteError'] : null,
  };
}

export function draftFromProposal(proposal: EditorialProposal): EditorialLineDraft {
  return {
    positioning: proposal.positioning,
    offers: proposal.offers,
    audiences: proposal.audiences,
    allowedProofs: proposal.allowedProofs,
    tone: proposal.tone,
    bannedPhrases: proposal.bannedPhrases.join('\n'),
    toVerify: proposal.toVerify,
    suspiciousInstructions: proposal.suspiciousInstructions,
    sourceUrl: proposal.sourceUrl,
    websiteError: proposal.websiteError,
  };
}

/** Champs indispensables encore vides. */
export function missingDraftFields(draft: EditorialLineDraft): DraftField[] {
  return REQUIRED_DRAFT_FIELDS.filter((field) => draft[field].trim() === '');
}

async function requireEditor(trx: Tx, userId: string, workspaceId: string): Promise<void> {
  const role = await workspaceRole(trx, userId, workspaceId);
  if (role === null) throw new NotFoundError('Espace');
  if (!canManageContent(role)) throw new ForbiddenError('editEditorialLine');
}

async function readDraft(trx: Tx, workspaceId: string): Promise<EditorialLineDraft | null> {
  const row = await trx.selectFrom('workspaces').select('editorial_draft').where('id', '=', workspaceId).forUpdate().executeTakeFirstOrThrow();
  return parseEditorialDraft(row.editorial_draft);
}

async function writeDraft(trx: Tx, workspaceId: string, draft: EditorialLineDraft | null): Promise<void> {
  await trx
    .updateTable('workspaces')
    .set({ editorial_draft: draft === null ? null : JSON.stringify(draft) })
    .where('id', '=', workspaceId)
    .execute();
}

/** La ligne en relecture, s'il y en a une. */
export async function getEditorialDraft(db: Database, userId: string, workspaceId: string): Promise<EditorialLineDraft | null> {
  return asUser(db, userId, async (trx) => {
    await requireEditor(trx, userId, workspaceId);
    const row = await trx.selectFrom('workspaces').select('editorial_draft').where('id', '=', workspaceId).executeTakeFirstOrThrow();
    return parseEditorialDraft(row.editorial_draft);
  });
}

/** Garde une proposition de l'IA pour relecture, à la place de la précédente. */
export async function keepEditorialProposal(db: Database, userId: string, workspaceId: string, proposal: EditorialProposal): Promise<EditorialLineDraft> {
  const draft = draftFromProposal(proposal);
  await asUser(db, userId, async (trx) => {
    await requireEditor(trx, userId, workspaceId);
    await writeDraft(trx, workspaceId, draft);
  });
  return draft;
}

/**
 * Prépare la ligne en relecture. Une relecture déjà commencée est rouverte telle quelle :
 * aucun nouvel appel à l'IA, aucune correction perdue, sauf si la personne repart de zéro.
 */
export async function prepareEditorialDraft(
  db: Database,
  model: TextModel,
  userId: string,
  workspaceId: string,
  request: ProposalRequest,
  now: Date,
  options: { readonly restart?: boolean; readonly fetcher?: PageFetcher; readonly usdToEur?: number } = {},
): Promise<EditorialLineDraft> {
  if (options.restart !== true) {
    const existing = await getEditorialDraft(db, userId, workspaceId);
    if (existing !== null) return existing;
  }
  const proposal = await proposeEditorialLineFor(db, model, userId, workspaceId, request, now, {
    ...(options.fetcher !== undefined && { fetcher: options.fetcher }),
    ...(options.usdToEur !== undefined && { usdToEur: options.usdToEur }),
  });
  return keepEditorialProposal(db, userId, workspaceId, proposal);
}

/** Ouvre une relecture pour écrire sa ligne soi-même, à partir de ce qui est déjà enregistré. */
export async function startEmptyDraft(db: Database, userId: string, workspaceId: string): Promise<void> {
  await asUser(db, userId, async (trx) => {
    await requireEditor(trx, userId, workspaceId);
    if ((await readDraft(trx, workspaceId)) !== null) return;
    const line = await currentEditorialLine(trx, workspaceId);
    await writeDraft(trx, workspaceId, {
      ...EMPTY_DRAFT,
      positioning: line.positioning ?? '',
      offers: line.offers ?? '',
      audiences: line.audiences ?? '',
      allowedProofs: line.allowedProofs ?? '',
      tone: line.tone ?? '',
      bannedPhrases: line.bannedPhrases.join('\n'),
    });
  });
}

/** Enregistre la correction d'un champ dès sa saisie. */
export async function updateDraftField(db: Database, userId: string, workspaceId: string, field: DraftField, value: string): Promise<EditorialLineDraft> {
  if (!DRAFT_FIELDS.includes(field)) throw new RefusedError('champ_inconnu', 'Champ inconnu.');
  const text = field === 'bannedPhrases' ? cleanLines(value.split(/\r?\n/), 200, 200).join('\n') : (cleanText(value, FIELD_MAX) ?? '');
  return asUser(db, userId, async (trx) => {
    await requireEditor(trx, userId, workspaceId);
    const next = { ...((await readDraft(trx, workspaceId)) ?? EMPTY_DRAFT), [field]: text };
    await writeDraft(trx, workspaceId, next);
    return next;
  });
}

/** Abandonne la relecture ; la ligne en vigueur, s'il y en a une, ne change pas. */
export async function discardEditorialDraft(db: Database, userId: string, workspaceId: string): Promise<void> {
  await asUser(db, userId, async (trx) => {
    await requireEditor(trx, userId, workspaceId);
    await writeDraft(trx, workspaceId, null);
  });
}

/** Valide la ligne relue : elle devient la ligne en vigueur, et la relecture se referme. */
export async function validateEditorialDraft(db: Database, userId: string, workspaceId: string, now: Date): Promise<{ readonly version: number }> {
  const draft = await getEditorialDraft(db, userId, workspaceId);
  if (draft === null) throw new RefusedError('ligne_sans_brouillon', 'Aucune ligne éditoriale à valider.');
  if (missingDraftFields(draft).length > 0) throw new RefusedError('ligne_incomplete', 'Complétez qui vous êtes, ce que vous proposez et à qui vous parlez.');
  const { line } = await getEditorialLine(db, userId, workspaceId);
  const saved = await saveEditorialLine(
    db,
    userId,
    workspaceId,
    {
      positioning: draft.positioning,
      offers: draft.offers,
      audiences: draft.audiences,
      allowedProofs: draft.allowedProofs,
      tone: draft.tone,
      bannedPhrases: draft.bannedPhrases.split('\n'),
      rules: line.version > 0 ? line.rules : DEFAULT_EDITORIAL_RULES,
    },
    now,
  );
  await discardEditorialDraft(db, userId, workspaceId);
  return { version: saved.version };
}
