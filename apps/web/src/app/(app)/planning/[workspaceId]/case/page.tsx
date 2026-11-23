import { addDays } from '@posts-auto/core';
import { type RowKey, NotFoundError, getPlanningCell, parseRowKey, planningGrid, rowKeyToString } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../../components/flash.tsx';
import { StatusBadge } from '../../../../../components/status-badge.tsx';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import { SubmitToken } from '../../../../../components/submit-token.tsx';
import { database } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { addEntryAction, deleteEntryAction, moveEntryAction, setAsideAction, updateEntryAction } from '../../actions.ts';
import { STATE_LABELS, mondayLabel, mondayWithYear } from '../../planning-ui.tsx';

export const metadata: Metadata = { title: 'Case du planning' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const dateTime = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
/** Semaines proposées pour déplacer un sujet : un trimestre. */
const MOVE_WEEKS = 13;

function rowFrom(params: Record<string, string | string[] | undefined>): RowKey | null {
  if (typeof params['ligne'] === 'string') return parseRowKey(params['ligne']);
  const type = params['type'];
  const label = typeof params['libelle'] === 'string' ? params['libelle'].trim() : '';
  if ((type === 'evenement' || type === 'canal') && label !== '') return parseRowKey(`${type}:${label}`);
  return null;
}

/** Une case du planning : ses sujets, leur état et les posts qui en sont issus (PLA-02, PLA-07). */
export default async function PlanningCellPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const query = await searchParams;
  const row = rowFrom(query);
  const week = typeof query['semaine'] === 'string' ? query['semaine'] : '';
  if (!UUID.test(workspaceId) || row === null) notFound();
  const userId = await requireUserId();
  let cell;
  let currentWeek;
  try {
    cell = await getPlanningCell(database(), userId, workspaceId, row, week);
    ({ currentWeek } = await planningGrid(database(), userId, workspaceId, { weeks: 1 }, new Date()));
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const rowKey = rowKeyToString(row);
  const moveWeeks = Array.from({ length: MOVE_WEEKS }, (_, i) => addDays(currentWeek, 7 * i)).filter((w) => w !== cell.weekStart);

  return (
    <>
      <p>
        <Link href={`/planning/${workspaceId}?depuis=${cell.weekStart}`}>← Planning</Link>
      </p>
      <h1>
        {cell.label} <small className="muted">· semaine {cell.isoWeek}, du {mondayLabel(cell.weekStart)}</small>
      </h1>
      <Flash code={query['message']} />

      {cell.entries.length === 0 && <p className="muted">{cell.canEdit ? 'Aucun sujet prévu cette semaine : écrivez-en un ci-dessous.' : 'Aucun sujet prévu cette semaine.'}</p>}
      <ul className="cards">
        {cell.entries.map((entry) => (
          <li key={entry.id} className="card">
            <p>
              <span className={`chip state-${entry.status.state}`}>{STATE_LABELS[entry.status.state]}</span>
              {entry.status.needsAttention && <span className="badge status-erreur">À traiter</span>}
            </p>
            <p>
              <strong>{entry.content}</strong>
            </p>
            {entry.setAsideReason && <p className="muted">Mis de côté : {entry.setAsideReason}</p>}
            {entry.posts.length > 0 && (
              <ul className="plain">
                {entry.posts.map((post) => (
                  <li key={post.id}>
                    <Link href={`/posts/${post.id}`}>Post du {dateTime.format(post.scheduledAt)}</Link> <StatusBadge status={post.status} />
                  </li>
                ))}
              </ul>
            )}
            {cell.canEdit && (
              <div className="stack">
                <details>
                  <summary>Modifier le sujet</summary>
                  <form action={updateEntryAction.bind(null, workspaceId, entry.id, rowKey, cell.weekStart)} className="stack">
                    <label htmlFor={`sujet-${entry.id}`}>Sujet</label>
                    <input id={`sujet-${entry.id}`} name="sujet" required maxLength={500} defaultValue={entry.content} />
                    <SubmitButton pendingLabel="Enregistrement…">Enregistrer</SubmitButton>
                  </form>
                </details>
                {entry.posts.some((post) => post.status !== 'remplace' && post.status !== 'refuse' && post.status !== 'abandonne') ? (
                  <p className="hint">Pour le déplacer, changez le créneau de son post.</p>
                ) : (
                  <details>
                    <summary>Déplacer</summary>
                    <form action={moveEntryAction.bind(null, workspaceId, entry.id, rowKey, cell.weekStart)} className="stack">
                      <label htmlFor={`semaine-${entry.id}`}>Vers la semaine du</label>
                      <select id={`semaine-${entry.id}`} name="semaine" defaultValue={moveWeeks[0]}>
                        {moveWeeks.map((w) => (
                          <option key={w} value={w}>
                            {mondayWithYear(w)}
                          </option>
                        ))}
                      </select>
                      <SubmitButton pendingLabel="Déplacement…">Déplacer</SubmitButton>
                    </form>
                  </details>
                )}
                {entry.setAsideReason === null ? (
                  <details>
                    <summary>Mettre de côté</summary>
                    <form action={setAsideAction.bind(null, workspaceId, entry.id, rowKey, cell.weekStart)} className="stack">
                      <label htmlFor={`motif-${entry.id}`}>Pourquoi ?</label>
                      <input id={`motif-${entry.id}`} name="motif" required maxLength={500} />
                      <SubmitButton pendingLabel="Enregistrement…">Mettre de côté</SubmitButton>
                    </form>
                  </details>
                ) : (
                  <form action={setAsideAction.bind(null, workspaceId, entry.id, rowKey, cell.weekStart)}>
                    <SubmitButton name="reprendre" value="1">
                      Remettre dans le planning
                    </SubmitButton>
                  </form>
                )}
                {entry.posts.length === 0 && (
                  <form action={deleteEntryAction.bind(null, workspaceId, entry.id, rowKey, cell.weekStart)}>
                    <SubmitButton pendingLabel="Suppression…">Supprimer le sujet</SubmitButton>
                  </form>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>

      {cell.canEdit && (
        <section aria-labelledby="ajout">
          <h2 id="ajout">Ajouter un sujet</h2>
          <form action={addEntryAction.bind(null, workspaceId, rowKey, cell.weekStart)} className="stack">
            <SubmitToken />
            <label htmlFor="sujet">Sujet (texte court)</label>
            <input id="sujet" name="sujet" required maxLength={500} />
            <SubmitButton className="primary" pendingLabel="Ajout…">
              Ajouter
            </SubmitButton>
          </form>
        </section>
      )}
    </>
  );
}
