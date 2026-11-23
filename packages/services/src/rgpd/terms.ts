/**
 * Preuve d'acceptation des conditions : quel texte, quelle version, quand, à quelle occasion.
 *
 * La version est la date de mise à jour affichée sur les pages /cgu, /cgv et
 * /accord-sous-traitance. Quand l'un de ces textes change, il faut changer ici sa version : la
 * prochaine souscription redemande l'accord.
 */
import { type Database, type Tx, asSystem, asUser } from '@posts-auto/db';
import { workspaceRole } from '../access.ts';
import { ForbiddenError, NotFoundError } from '../errors.ts';

export const TERMS_VERSIONS = { cgu: '2026-11-23', cgv: '2026-11-23', dpa: '2026-11-23' } as const;
/** Ce que le propriétaire accepte en souscrivant : les conditions de vente et l'accord de sous-traitance. */
export const SALE_DOCUMENTS = ['cgv', 'dpa'] as const;
/** Version enregistrée avec une demande d'inscription (les deux textes sont acceptés ensemble). */
export const SIGNUP_TERMS_VERSION = `cgu:${TERMS_VERSIONS.cgu};cgv:${TERMS_VERSIONS.cgv}`;

export type TermsDocument = keyof typeof TERMS_VERSIONS;

export interface TermsAcceptance {
  readonly document: TermsDocument;
  readonly version: string;
  readonly context: 'inscription' | 'souscription';
  readonly acceptedAt: Date;
}

/** Enregistre l'accord pour les versions en vigueur, dans la transaction de l'appelant. */
export async function recordTermsAcceptance(
  trx: Tx,
  input: { readonly userId: string; readonly orgId: string; readonly documents: readonly TermsDocument[]; readonly context: 'inscription' | 'souscription'; readonly acceptedAt: Date; readonly ip?: string | null },
): Promise<void> {
  await trx
    .insertInto('terms_acceptances')
    .values(input.documents.map((document) => ({ user_id: input.userId, org_id: input.orgId, document, version: TERMS_VERSIONS[document], context: input.context, accepted_at: input.acceptedAt, ip: input.ip ?? null })))
    .execute();
}

/** Accord donné au moment de souscrire (conditions de vente et accord de sous-traitance en vigueur), par le propriétaire. */
export async function acceptSaleTerms(db: Database, userId: string, workspaceId: string, now: Date, ip?: string): Promise<void> {
  const orgId = await asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (role !== 'owner') throw new ForbiddenError('manageBilling');
    return (await trx.selectFrom('workspaces').select('org_id').where('id', '=', workspaceId).executeTakeFirstOrThrow()).org_id;
  });
  await asSystem(db, (trx) => recordTermsAcceptance(trx, { userId, orgId, documents: SALE_DOCUMENTS, context: 'souscription', acceptedAt: now, ip: ip ?? null }));
}

export async function termsAcceptances(db: Database, userId: string): Promise<TermsAcceptance[]> {
  const rows = await asSystem(db, (trx) =>
    trx.selectFrom('terms_acceptances').select(['document', 'version', 'context', 'accepted_at']).where('user_id', '=', userId).orderBy('accepted_at').execute(),
  );
  return rows.map((r) => ({ document: r.document as TermsDocument, version: r.version, context: r.context as 'inscription' | 'souscription', acceptedAt: r.accepted_at }));
}
