/**
 * PLA-06 : synchronisation du planning avec la feuille Google Sheets importée, dans le sens
 * feuille → Rostra. La feuille reste partagée par lien, en lecture : aucune connexion Google.
 *
 * - On l'active à l'import d'une feuille (PLA-05), avec la correspondance des lignes choisie.
 * - Toutes les heures, les cases apparues depuis (repérées par ligne et semaine) arrivent dans le planning,
 *   pour la semaine en cours et les suivantes. Une case déjà vue n'est jamais reprise : un sujet
 *   modifié ou supprimé dans Rostra n'est pas recréé, Rostra reste la référence après l'import.
 * - Une ligne nouvelle de la feuille n'est pas devinée : elle est signalée, à relier par un import.
 *
 * Le sens Rostra → feuille (case en vert, ligne de la banque cochée) demande une connexion
 * Google avec droit d'écriture : il n'est pas fait.
 */
import { type PlannedEntry, type RowTarget, pamEntries, parseCsv, readPamLayout } from '@posts-auto/core';
import { type Database, asSystem, asUser } from '@posts-auto/db';
import { sql } from 'kysely';
import { canManageContent, workspaceRole } from '../access.ts';
import { audit } from '../audit.ts';
import { ForbiddenError, NotFoundError, RefusedError } from '../errors.ts';
import { currentWeekOf, googleSheetCsv, importPlanning, isGoogleSheetUrl } from './planning.ts';

/** Intervalle entre deux lectures d'une même feuille (la tâche tourne toutes les heures). */
export const SHEET_SYNC_INTERVAL_MS = 55 * 60_000;

export interface SheetSyncStatus {
  readonly url: string;
  readonly lastSyncedAt: Date | null;
  readonly lastCreated: number;
  /** Code de la dernière erreur de lecture, ou null. */
  readonly lastError: string | null;
  /** Lignes de la feuille sans correspondance : un nouvel import les relie. */
  readonly unmappedRows: readonly string[];
}

async function requireEditor(db: Database, userId: string, workspaceId: string): Promise<void> {
  await asUser(db, userId, async (trx) => {
    const role = await workspaceRole(trx, userId, workspaceId);
    if (role === null) throw new NotFoundError('Espace');
    if (!canManageContent(role)) throw new ForbiddenError('editPlanning');
  });
}

/** Repère d'une case : ligne et semaine, pas l'en-tête de colonne, qu'on peut retoucher sans rien changer. */
const refsOf = (entries: readonly PlannedEntry[]) => [...new Set(entries.map((e) => `${e.sheetRow} | ${e.weekStart}`.slice(0, 300)))];

/**
 * Active (ou remplace) la synchronisation, juste après l'import de la feuille : toutes les cases
 * présentes sont considérées comme vues, importées ou écartées à ce moment-là.
 */
export async function startSheetSync(
  db: Database,
  userId: string,
  workspaceId: string,
  input: { readonly url: string; readonly year: number; readonly targets: ReadonlyMap<string, RowTarget>; readonly csv: string },
  now: Date,
): Promise<void> {
  await requireEditor(db, userId, workspaceId);
  if (!isGoogleSheetUrl(input.url)) throw new RefusedError('feuille_invalide', 'Collez l’adresse d’une feuille Google Sheets (docs.google.com/spreadsheets/…).');
  const layout = readPamLayout(parseCsv(input.csv), input.year);
  if (layout === null) throw new RefusedError('format_non_reconnu', 'Format non reconnu.');
  // Chaque ligne de la feuille a sa cible, « ignorer » compris : seule une ligne ajoutée plus tard est inconnue.
  const targets: Record<string, RowTarget> = {};
  for (const row of layout.rows) targets[row.label] = input.targets.get(row.label) ?? { kind: 'ignore' };
  const seen = refsOf(pamEntries(layout, input.targets));
  const values = { url: input.url.trim(), plan_year: input.year, row_targets: JSON.stringify(targets), seen_refs: seen, created_by: userId, created_at: now, last_synced_at: now, last_created: 0, last_error: null, unmapped_rows: [] };
  await asSystem(db, async (trx) => {
    await trx
      .insertInto('planning_sheet_syncs')
      .values({ workspace_id: workspaceId, ...values })
      .onConflict((oc) => oc.column('workspace_id').doUpdateSet(values))
      .execute();
    await audit(trx, { workspaceId, actorUserId: userId, action: 'planning.synchro_activee', entity: 'workspace', entityId: workspaceId, details: { lignes: layout.rows.length }, at: now });
  });
}

export async function sheetSyncStatus(db: Database, userId: string, workspaceId: string): Promise<SheetSyncStatus | null> {
  return asUser(db, userId, async (trx) => {
    if ((await workspaceRole(trx, userId, workspaceId)) === null) throw new NotFoundError('Espace');
    const row = await trx.selectFrom('planning_sheet_syncs').select(['url', 'last_synced_at', 'last_created', 'last_error', 'unmapped_rows']).where('workspace_id', '=', workspaceId).executeTakeFirst();
    if (row === undefined) return null;
    return { url: row.url, lastSyncedAt: row.last_synced_at, lastCreated: row.last_created, lastError: row.last_error, unmappedRows: row.unmapped_rows };
  });
}

export async function stopSheetSync(db: Database, userId: string, workspaceId: string, now: Date): Promise<void> {
  await requireEditor(db, userId, workspaceId);
  await asSystem(db, async (trx) => {
    const removed = await trx.deleteFrom('planning_sheet_syncs').where('workspace_id', '=', workspaceId).returning('workspace_id').executeTakeFirst();
    if (removed !== undefined) await audit(trx, { workspaceId, actorUserId: userId, action: 'planning.synchro_arretee', entity: 'workspace', entityId: workspaceId, details: {}, at: now });
  });
}

export interface SheetSyncReport {
  readonly read: number;
  readonly created: number;
  readonly failed: number;
}

/** Tâche horaire du worker : lit chaque feuille synchronisée et ajoute ses nouvelles cases. */
export async function runSheetSyncs(db: Database, now: Date, fetchCsv: (url: string) => Promise<string> = (url) => googleSheetCsv(url)): Promise<SheetSyncReport> {
  const due = await asSystem(db, (trx) =>
    trx
      .selectFrom('planning_sheet_syncs')
      .selectAll()
      .where((eb) => eb.or([eb('last_synced_at', 'is', null), eb('last_synced_at', '<=', new Date(now.getTime() - SHEET_SYNC_INTERVAL_MS))]))
      // La plus en retard d'abord : une feuille qui échoue ne bloque pas les suivantes.
      .orderBy(sql`last_synced_at nulls first`)
      .execute(),
  );
  let read = 0;
  let created = 0;
  let failed = 0;
  for (const sync of due) {
    const fail = async (code: string) => {
      failed += 1;
      await asSystem(db, (trx) => trx.updateTable('planning_sheet_syncs').set({ last_synced_at: now, last_error: code, last_created: 0 }).where('workspace_id', '=', sync.workspace_id).execute());
    };
    if (sync.created_by === null) {
      await fail('droits');
      continue;
    }
    let csv: string;
    try {
      csv = await fetchCsv(sync.url);
    } catch (error) {
      await fail(error instanceof RefusedError ? error.code : 'feuille_illisible');
      continue;
    }
    const layout = readPamLayout(parseCsv(csv), sync.plan_year);
    if (layout === null) {
      await fail('format_non_reconnu');
      continue;
    }
    const stored = sync.row_targets as Record<string, RowTarget>;
    const targets = new Map(Object.entries(stored));
    const unmapped = layout.rows.map((r) => r.label).filter((label) => !Object.hasOwn(stored, label));
    const seen = new Set(sync.seen_refs);
    const fresh = pamEntries(layout, targets).filter((e) => !seen.has(refsOf([e])[0] as string));
    // Une case d'une semaine passée ne serait jamais rédigée : elle est seulement notée comme vue.
    const currentWeek = await asSystem(db, (trx) => currentWeekOf(trx, sync.workspace_id, now));
    const upcoming = fresh.filter((e) => e.weekStart >= currentWeek);
    let added = 0;
    if (upcoming.length > 0) {
      try {
        added = (await importPlanning(db, sync.created_by, sync.workspace_id, upcoming, now)).created;
      } catch (error) {
        // Une erreur sur un espace n'arrête pas la synchronisation des autres.
        await fail(error instanceof ForbiddenError || error instanceof NotFoundError ? 'droits' : error instanceof RefusedError ? error.code : 'erreur');
        continue;
      }
    }
    read += 1;
    created += added;
    await asSystem(db, (trx) =>
      trx
        .updateTable('planning_sheet_syncs')
        .set({ seen_refs: [...seen, ...refsOf(fresh)], last_synced_at: now, last_created: added, last_error: null, unmapped_rows: unmapped.slice(0, 20) })
        .where('workspace_id', '=', sync.workspace_id)
        .execute(),
    );
  }
  return { read, created, failed };
}
