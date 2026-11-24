/**
 * « Refaire le visuel » (VIS-13), toutes les minutes : tâches déposées depuis l'application
 * par le titulaire ou l'équipe, avec une consigne et un choix pour la photo (la garder, en
 * changer, s'en passer).
 *
 * Le droit de modifier le post et RÈG-07 sont appliqués au dépôt de la tâche. Ici, le
 * visuel n'est remplacé que si le post peut encore changer (ni parti, ni sorti du circuit) ;
 * sinon la tâche est abandonnée. Une tâche est prise avec un bail ; après trois échecs,
 * elle est marquée en échec et l'erreur s'affiche sur le post.
 */
import { ModelError, type TextModel } from '@posts-auto/ai';
import { addMinutes } from '@posts-auto/core';
import { type Database, type Tx, asSystem } from '@posts-auto/db';
import { alertDeciders, sendBackToValidation, workspaceMayUseAi } from '@posts-auto/services';
import type { ImageGenerator } from '@posts-auto/visuals';
import { activeAiHold } from '../generation/ai-guard.ts';
import type { MediaStore } from '../media/media-store.ts';
import { type AccountVisual, type CanvaRenderer, prepareVisual, storeVisual } from './prepare.ts';
import { imagesGeneratedFor, loadPreviousVisual, openVisualSession, photoPlan } from './session.ts';

export const VISUAL_TASK_MAX_ATTEMPTS = 3;
export const VISUAL_TASK_LEASE_MINUTES = 10;
const BATCH = 5;
/** Statuts où le visuel d'un post peut encore changer. */
export const VISUAL_EDITABLE_STATUSES = ['brouillon', 'a_valider', 'modif', 'valide'] as const;
const NEW_VISUAL_REASON = 'Nouveau visuel préparé : nouvelle validation nécessaire';

export interface VisualJobDeps {
  readonly db: Database;
  readonly model: TextModel;
  readonly media: MediaStore;
  readonly images?: ImageGenerator | null;
  readonly canva?: CanvaRenderer | null;
  readonly clock?: () => Date;
  readonly usdToEur?: number;
}

export interface VisualTickReport {
  readonly done: readonly string[];
  readonly dropped: readonly string[];
  readonly retrying: readonly string[];
  readonly failed: readonly string[];
}

export async function runVisualTick(deps: VisualJobDeps): Promise<VisualTickReport> {
  const clock = deps.clock ?? (() => new Date());
  const now = clock();
  // Suspension de l'IA : les visuels attendent sa levée, sans consommer d'essai.
  if ((await activeAiHold(deps.db, now)) !== null) return { done: [], dropped: [], retrying: [], failed: [] };
  const claimed = await asSystem(deps.db, async (trx) => {
    const rows = await trx
      .selectFrom('visual_tasks')
      .select('post_id')
      .where('failed_at', 'is', null)
      .where((eb) => eb.or([eb('lease_until', 'is', null), eb('lease_until', '<', now)]))
      // A5-09 : pas d'appel à l'IA après l'essai, une résiliation ou pendant une suspension.
      .where(workspaceMayUseAi('visual_tasks.workspace_id', now))
      .orderBy('created_at')
      .limit(BATCH)
      .forUpdate()
      .skipLocked()
      .execute();
    const ids = rows.map((r) => r.post_id);
    if (ids.length > 0) {
      await trx
        .updateTable('visual_tasks')
        .set((eb) => ({ lease_until: addMinutes(now, VISUAL_TASK_LEASE_MINUTES), attempts: eb('attempts', '+', 1) }))
        .where('post_id', 'in', ids)
        .execute();
    }
    return ids;
  });

  const report = { done: [] as string[], dropped: [] as string[], retrying: [] as string[], failed: [] as string[] };
  for (const postId of claimed) report[await processTask(deps, postId, clock)].push(postId);
  return report;
}

async function processTask(deps: VisualJobDeps, postId: string, clock: () => Date): Promise<'done' | 'dropped' | 'retrying' | 'failed'> {
  const { db } = deps;
  const now = clock();
  const task = await asSystem(db, (trx) =>
    trx
      .selectFrom('visual_tasks as t')
      .innerJoin('posts as p', 'p.id', 't.post_id')
      .innerJoin('post_versions as v', 'v.id', 'p.current_version_id')
      .select(['t.instruction', 't.photo_mode', 't.attempts', 't.created_at as requested_at', 'p.workspace_id', 'p.account_id', 'p.status', 'p.scheduled_at', 'p.source_note', 'p.current_version_id', 'v.body'])
      .where('t.post_id', '=', postId)
      .executeTakeFirst(),
  );
  if (task === undefined) return 'dropped';
  const editable = (status: string) => (VISUAL_EDITABLE_STATUSES as readonly string[]).includes(status);
  if (!editable(task.status)) {
    await asSystem(db, (trx) => trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute());
    return 'dropped';
  }

  try {
    const previous = await asSystem(db, (trx) => loadPreviousVisual(trx, postId));
    const imagesForPost = await asSystem(db, (trx) => imagesGeneratedFor(trx, postId));
    const session = await openVisualSession({ db, model: deps.model, media: deps.media, images: deps.images ?? null, canva: deps.canva ?? null }, task.workspace_id, [task.account_id], now);
    const account = session?.accounts.get(task.account_id) as AccountVisual | undefined;
    if (session === null || account === undefined) throw new Error('Compte introuvable.');
    const withPhoto =
      task.photo_mode === 'new' ||
      (task.photo_mode === 'keep' && (previous !== null ? previous.photo !== null : (photoPlan(session, [{ accountId: task.account_id, at: task.scheduled_at }]).values().next().value ?? false)));
    const prepared = await prepareVisual(session.deps, session.ctx, account, {
      accountId: task.account_id,
      postText: task.body,
      summary: task.source_note ?? '',
      withPhoto,
      instruction: task.instruction,
      previous,
      newPhoto: task.photo_mode !== 'keep',
      imagesForPost,
      fallbackOnModelError: false,
    });
    if (prepared === null) throw new FinalError('Aucun modèle de visuel actif dans l’espace.');

    const stored = await asSystem(db, async (trx) => {
      // Le post a pu partir ou être remplacé pendant la préparation.
      const current = await trx.selectFrom('posts').select(['id', 'workspace_id', 'account_id', 'status']).where('id', '=', postId).forUpdate().executeTakeFirst();
      if (current === undefined || !editable(current.status)) {
        await trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute();
        return false;
      }
      // La demande a été relancée ou close pendant la préparation : ce visuel n'est plus attendu.
      const live = await trx.selectFrom('visual_tasks').select(['created_at', 'from_validated']).where('post_id', '=', postId).forUpdate().executeTakeFirst();
      if (live === undefined || live.created_at.getTime() !== task.requested_at.getTime()) return false;
      // Le texte a pu changer pendant la préparation : l'image reste liée à celui qu'elle reprend.
      await storeVisual(trx, prepared, { workspaceId: task.workspace_id, accountId: task.account_id, postId, runId: null, usdToEur: deps.usdToEur ?? 0.86, replacesAssetId: previous?.assetId ?? null, textVersionId: task.current_version_id }, clock());
      await trx.deleteFrom('visual_tasks').where('post_id', '=', postId).execute();
      // Personne n'a encore vu ce visuel : un post validé ne part pas sans nouvelle validation,
      // et ceux qui décident le savent même s'ils ont quitté la page.
      if (current.status === 'valide') await sendBackToValidation(trx, current, NEW_VISUAL_REASON, 'visuel', clock());
      else if (live.from_validated && current.status === 'a_valider') await alertDeciders(trx, current, 'visuel');
      return true;
    });
    return stored ? 'done' : 'dropped';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Une demande relancée pendant cet essai garde ses essais : cet échec n'est pas le sien.
    const sameRequest = async (trx: Tx) => {
      const live = await trx.selectFrom('visual_tasks').select('created_at').where('post_id', '=', postId).forUpdate().executeTakeFirst();
      return live !== undefined && live.created_at.getTime() === task.requested_at.getTime();
    };
    if (error instanceof ModelError && error.suspendsTasks) {
      const kept = await asSystem(db, async (trx) => {
        if (!(await sameRequest(trx))) return false;
        await trx
          .updateTable('visual_tasks')
          .set((eb) => ({ lease_until: null, error: message, attempts: eb('attempts', '-', 1) }))
          .where('post_id', '=', postId)
          .execute();
        return true;
      });
      return kept ? 'retrying' : 'dropped';
    }
    const retryable = !(error instanceof FinalError) && (error instanceof ModelError ? error.retryable : true);
    const failed = !retryable || task.attempts >= VISUAL_TASK_MAX_ATTEMPTS;
    const recorded = await asSystem(db, async (trx) => {
      const current = await trx.selectFrom('posts').select(['id', 'workspace_id', 'account_id', 'status']).where('id', '=', postId).forUpdate().executeTakeFirst();
      if (!(await sameRequest(trx))) return false;
      await trx
        .updateTable('visual_tasks')
        .set({ lease_until: null, error: message, ...(failed && { failed_at: clock() }) })
        .where('post_id', '=', postId)
        .execute();
      // Y1-01 : l'image reste écartée. Ceux qui décident savent qu'il faut réessayer ou la garder.
      if (failed && current?.status === 'a_valider') await alertDeciders(trx, current, 'visuel_echec');
      return true;
    });
    if (!recorded) return 'dropped';
    return failed ? 'failed' : 'retrying';
  }
}

/** Erreur qu'un nouvel essai ne corrigera pas. */
class FinalError extends Error {}
