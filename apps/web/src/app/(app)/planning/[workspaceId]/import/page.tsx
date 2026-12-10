import { isoWeekYear, parseCsv, pastWeekColumns, proposedPlanYear, readPamLayout, readSubjectSheet, subjectsOfCell } from '@posts-auto/core';
import { type SheetSyncStatus, canManageContent, listWorkspaceAccounts, planningGrid, sheetSyncStatus, workspaceRole } from '@posts-auto/services';
import { asUser } from '@posts-auto/db';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../../components/flash.tsx';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import { database, mediaStore } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { previewImportAction, runImportAction, stopSheetSyncAction } from '../../actions.ts';
import { draftKey, draftSourceKey } from '../../import-draft.ts';
import { PlanningBack, mondayWithYear } from '../../planning-ui.tsx';

export const metadata: Metadata = { title: 'Importer un planning' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const normalize = (value: string) =>
  value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();

/** Compte proposé pour une ligne du fichier : même nom, ou nom qui contient le libellé (« Jean-Pierre » → « Jean-Pierre Martin »). */
function guessAccount(label: string, accounts: readonly { id: string; name: string }[]): string {
  const l = normalize(label).trim();
  return (accounts.find((a) => normalize(a.name) === l) ?? accounts.find((a) => normalize(a.name).includes(l) || l.includes(normalize(a.name))))?.id ?? '';
}

async function readStored(key: string): Promise<string | null> {
  try {
    return new TextDecoder().decode(await mediaStore().read(key));
  } catch {
    return null;
  }
}

const SYNC_ERRORS: Record<string, string> = {
  feuille_privee: 'la feuille n’est plus partagée par lien',
  feuille_illisible: 'la feuille n’a pas pu être lue',
  feuille_invalide: 'l’adresse de la feuille n’est plus valable',
  format_non_reconnu: 'les colonnes de semaine ne sont plus reconnues',
  droits: 'la personne qui l’a activée ne peut plus modifier le planning',
  erreur: 'erreur passagère, nouvel essai dans une heure',
};
const syncTime = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

/** PLA-06 : état de la synchronisation avec la feuille, et de quoi l'arrêter. */
function SheetSync({ workspaceId, sync, canEdit }: { workspaceId: string; sync: SheetSyncStatus; canEdit: boolean }) {
  return (
    <section aria-labelledby="synchro-titre" className="card stack">
      <h2 id="synchro-titre">Synchronisé avec la feuille Google Sheets</h2>
      <p>
        Les nouvelles cases de <a href={sync.url}>la feuille</a> arrivent dans le planning toutes les heures. Un sujet modifié ou supprimé ici n’est pas repris de la feuille.
      </p>
      {sync.lastSyncedAt !== null && (
        <p className="muted">
          Dernière lecture le {syncTime.format(sync.lastSyncedAt)}
          {sync.lastError === null && ` : ${sync.lastCreated === 0 ? 'rien de nouveau' : `${sync.lastCreated} sujet${sync.lastCreated > 1 ? 's' : ''} ajouté${sync.lastCreated > 1 ? 's' : ''}`}`}.
        </p>
      )}
      {sync.lastError !== null && <p className="flash error">Lecture impossible : {SYNC_ERRORS[sync.lastError] ?? 'erreur inconnue'}.</p>}
      {sync.unmappedRows.length > 0 && (
        <p className="notice">
          Lignes nouvelles dans la feuille, à relier par un nouvel import : {sync.unmappedRows.join(', ')}.
        </p>
      )}
      {canEdit && (
        <form action={stopSheetSyncAction.bind(null, workspaceId)}>
          <SubmitButton className="link">Arrêter la synchronisation</SubmitButton>
        </form>
      )}
    </section>
  );
}

/** PLA-05 : import d'un CSV (export d'un Google Sheet ou d'Excel), avec aperçu et choix du compte de chaque ligne. */
export default async function ImportPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const query = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const role = await asUser(database(), userId, (trx) => workspaceRole(trx, userId, workspaceId));
  if (role === null) notFound();
  const canEdit = canManageContent(role);
  const accounts = (await listWorkspaceAccounts(database(), userId, workspaceId)).map((a) => ({ id: a.id, name: a.name }));
  const fromWizard = query['depuis'] === 'demarrage';
  const draftId = typeof query['brouillon'] === 'string' && UUID.test(query['brouillon']) ? query['brouillon'] : null;
  const kind = query['type'] === 'banque' ? 'banque' : 'planning';
  const csv = canEdit && draftId !== null ? await readStored(draftKey(workspaceId, draftId)) : null;
  const sheetUrl = canEdit && draftId !== null && kind === 'planning' ? await readStored(draftSourceKey(workspaceId, draftId)) : null;
  const sync = await sheetSyncStatus(database(), userId, workspaceId);
  const table = csv === null ? null : parseCsv(csv);
  const { currentWeek } = await planningGrid(database(), userId, workspaceId, { weeks: 1 }, new Date());
  const chosenYear = Number.parseInt(typeof query['annee'] === 'string' ? query['annee'] : '', 10);
  const hasChosenYear = chosenYear >= 2020 && chosenYear <= 2100;
  const thisYear = isoWeekYear(currentWeek);
  const year = hasChosenYear ? chosenYear : table !== null && kind === 'planning' ? proposedPlanYear(table, currentWeek) : thisYear;
  const layout = table !== null && kind === 'planning' ? readPamLayout(table, year) : null;
  const subjects = table !== null && kind === 'banque' ? readSubjectSheet(table) : null;
  const past = layout === null ? [] : pastWeekColumns(layout, currentWeek);
  const allPast = layout !== null && past.length === layout.weekColumns.length;
  const movedToNextYear = !hasChosenYear && layout !== null && year > thisYear;

  return (
    <>
      <PlanningBack workspaceId={workspaceId} />
      <h1>Importer un planning</h1>
      <Flash code={query['message']} />
      {!canEdit && <p>Seuls les administrateurs et les éditeurs peuvent importer un planning.</p>}
      {sync !== null && csv === null && <SheetSync workspaceId={workspaceId} sync={sync} canEdit={canEdit} />}

      {canEdit && csv === null && (
        <form action={previewImportAction.bind(null, workspaceId)} className="stack">
          <p className="hint">
            Dans Google Sheets : Fichier › Télécharger › Valeurs séparées par des virgules (.csv), onglet par onglet. Dans Excel : Enregistrer sous › CSV.
          </p>
          <fieldset>
            <legend>Contenu du fichier</legend>
            <label className="check">
              <input type="radio" name="type" value="planning" defaultChecked /> Planning : une ligne par compte, une colonne par semaine
            </label>
            <label className="check">
              <input type="radio" name="type" value="banque" /> Banque de sujets : une ligne par sujet (onglets « Edito »)
            </label>
          </fieldset>
          {fromWizard && <input type="hidden" name="depuis" value="demarrage" />}
          <label htmlFor="feuille">Adresse d’une feuille Google Sheets partagée par lien</label>
          <input id="feuille" name="feuille" type="url" inputMode="url" placeholder="https://docs.google.com/spreadsheets/d/…" />
          <p className="hint">Ouvrez l’onglet à importer avant de copier l’adresse. La feuille doit être partagée « à toute personne disposant du lien », en lecture.</p>
          <label htmlFor="fichier">… ou fichier CSV</label>
          <input id="fichier" name="fichier" type="file" accept=".csv,text/csv,text/plain" />
          <label htmlFor="contenu">… ou contenu collé</label>
          <textarea id="contenu" name="contenu" rows={4} />
          <label htmlFor="annee">Année des semaines (facultatif)</label>
          <input id="annee" name="annee" type="number" min={2020} max={2100} placeholder={String(thisYear)} aria-describedby="annee-aide" />
          <p id="annee-aide" className="hint">
            Laissée vide, l’année est déduite du fichier : un plan de janvier préparé en fin d’année va sur l’année suivante.
          </p>
          <SubmitButton className="primary" pendingLabel="Lecture du fichier…">
            Voir l’aperçu
          </SubmitButton>
        </form>
      )}

      {canEdit && draftId !== null && csv === null && <p className="flash error">Ce brouillon d’import n’existe plus. Renvoyez le fichier.</p>}

      {csv !== null && kind === 'planning' && layout === null && (
        <p className="flash error">Aucune colonne de semaine reconnue (« S47 », « 16/11 », « 2026-11-16 »…). Vérifiez le fichier.</p>
      )}

      {csv !== null && draftId !== null && layout !== null && (
        <p>
          {layout.weekColumns.length} semaines reconnues, du {mondayWithYear(layout.weekColumns[0]?.weekStart ?? '')} au {mondayWithYear(layout.weekColumns.at(-1)?.weekStart ?? '')}
          {allPast ? '.' : ' : choisissez à quoi correspond chaque ligne.'}
        </p>
      )}
      {movedToNextYear && <p className="flash info">Ces semaines sont déjà passées en {thisYear} : le plan est placé en {year}.</p>}
      {allPast && <p className="flash error">Toutes ces semaines sont passées : leurs sujets ne seraient jamais rédigés. Choisissez une autre année.</p>}
      {!allPast && past.length > 0 && (
        <p className="flash info">
          {past.length === 1 ? 'Une semaine est déjà passée' : `${past.length} semaines sont déjà passées`} (jusqu’au {mondayWithYear(past.at(-1)?.weekStart ?? '')}) : {past.length === 1 ? 'ses sujets ne seront pas rédigés' : 'leurs sujets ne seront pas rédigés'}.
        </p>
      )}
      {csv !== null && draftId !== null && layout !== null && (
        <details open={allPast}>
          <summary>Changer l’année</summary>
          <form method="get" className="inline-fields">
            <input type="hidden" name="brouillon" value={draftId} />
            <input type="hidden" name="type" value="planning" />
            {fromWizard && <input type="hidden" name="depuis" value="demarrage" />}
            <label htmlFor="annee-apercu">Année des semaines</label>
            <input id="annee-apercu" name="annee" type="number" min={2020} max={2100} defaultValue={year} required />
            <button type="submit">Mettre à jour l’aperçu</button>
          </form>
        </details>
      )}

      {csv !== null && draftId !== null && layout !== null && !allPast && (
        <form action={runImportAction.bind(null, workspaceId, draftId, 'planning', year)} className="stack">
          {fromWizard && <input type="hidden" name="depuis" value="demarrage" />}
          {layout.rows.map((row, i) => {
            const count = row.cells.reduce((n, cell) => n + subjectsOfCell(cell).length, 0);
            return (
              <div key={row.label} className="card">
                <label htmlFor={`ligne-${i}`}>
                  {row.label} <small className="muted">· {count} sujet{count > 1 ? 's' : ''}</small>
                </label>
                <select id={`ligne-${i}`} name={`ligne-${i}`} defaultValue={guessAccount(row.label, accounts) || 'ignorer'}>
                  <option value="ignorer">Ne pas importer</option>
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      Compte : {a.name}
                    </option>
                  ))}
                  <option value="evenement">Ligne d’événements</option>
                  <option value="canal">Autre canal</option>
                </select>
              </div>
            );
          })}
          {sheetUrl !== null && (
            <label className="check">
              <input type="checkbox" name="synchro" value="1" defaultChecked /> Garder le planning à jour avec la feuille : ses nouvelles cases arrivent toutes les heures
            </label>
          )}
          <SubmitButton className="primary" pendingLabel="Import en cours…">
            Importer
          </SubmitButton>
          <p className="hint">Un sujet déjà présent dans la même case n’est pas recréé : vous pouvez relancer l’import d’un fichier mis à jour.</p>
        </form>
      )}

      {csv !== null && kind === 'banque' && subjects === null && <p className="flash error">Aucune colonne « Sujet » trouvée. Vérifiez l’en-tête du fichier.</p>}

      {csv !== null && draftId !== null && subjects !== null && (
        <form action={runImportAction.bind(null, workspaceId, draftId, 'banque', year)} className="stack">
          {fromWizard && <input type="hidden" name="depuis" value="demarrage" />}
          <p>
            {subjects.length} sujet{subjects.length > 1 ? 's' : ''} reconnu{subjects.length > 1 ? 's' : ''}, dont {subjects.filter((s) => s.published).length} déjà publié
            {subjects.filter((s) => s.published).length > 1 ? 's' : ''}.
          </p>
          <ul className="plain">
            {subjects.slice(0, 5).map((s) => (
              <li key={s.sourceRef}>{s.subject}</li>
            ))}
            {subjects.length > 5 && <li className="muted">…</li>}
          </ul>
          <label htmlFor="compte">Banque du compte</label>
          <select id="compte" name="compte" defaultValue="">
            <option value="">Commune à tous les comptes</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <SubmitButton className="primary" pendingLabel="Import en cours…">
            Importer
          </SubmitButton>
        </form>
      )}
    </>
  );
}
