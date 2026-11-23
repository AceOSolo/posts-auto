import { type CellState, parseCron, timeLabel } from '@posts-auto/core';
import type { GenerationStatus } from '@posts-auto/services';
import Link from 'next/link';
import type { PageMenuItem } from '../../../components/page-header.tsx';

export const STATE_LABELS: Record<CellState, string> = {
  planned: 'Prévu',
  drafted: 'Rédigé',
  validated: 'Validé',
  published: 'Publié',
  set_aside: 'Mis de côté',
};

export const WEEKDAYS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

const shortDate = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** « 16 nov. » pour un lundi AAAA-MM-JJ (date civile, sans fuseau). */
export function mondayLabel(weekStart: string): string {
  return shortDate.format(new Date(`${weekStart}T00:00:00Z`));
}

const yearDate = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** « 5 janv. 2027 » pour un lundi AAAA-MM-JJ : l'année compte dès qu'un plan change d'année. */
export function mondayWithYear(weekStart: string): string {
  return yearDate.format(new Date(`${weekStart}T00:00:00Z`));
}

/** Le jour et l'heure de la rédaction automatique, lus dans sa programmation. */
export function generationSchedule(cron: string): { readonly parsed: boolean; readonly day: number; readonly time: string } {
  const schedule = parseCron(cron);
  const day = schedule && schedule.daysOfWeek.size === 1 ? ([...schedule.daysOfWeek][0] ?? 1) : 1;
  const hour = schedule && schedule.hours.size === 1 ? [...schedule.hours][0] : 7;
  const minute = schedule && schedule.minutes.size === 1 ? [...schedule.minutes][0] : 30;
  return { parsed: schedule !== null, day, time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}

/** Où en est la rédaction, en une phrase, en tête du planning. */
export function generationSummary(status: GenerationStatus): string {
  if (status.phase === 'running') return 'Une rédaction est en cours : les posts arrivent au fil de l’eau.';
  if (status.phase === 'requested') return 'Rédaction lancée : elle démarre dans quelques secondes.';
  if (status.phase === 'retrying') return 'L’IA est momentanément indisponible : un nouvel essai est programmé.';
  if (status.phase === 'held') return 'Rédaction retardée : elle repartira seule.';
  if (status.phase === 'failed') return status.canLaunch ? 'La dernière rédaction n’a pas abouti : relancez-la depuis la page Rédaction.' : 'La dernière rédaction n’a pas abouti.';
  const { parsed, day, time } = generationSchedule(status.cron);
  if (!status.autoGeneration || !parsed) return 'La rédaction automatique est désactivée.';
  return `Vos prochains posts seront rédigés ${WEEKDAYS[day]} à ${timeLabel(time)}.`;
}

/** Retour à la grille, pour les pages d'outils du planning. */
export function PlanningBack({ workspaceId }: { workspaceId: string }) {
  return (
    <p className="back-link no-print">
      <Link href={`/planning/${workspaceId}`}>← Planning</Link>
    </p>
  );
}

/** Retour aux idées, pour les autres sources de sujets. */
export function IdeasBack({ workspaceId }: { workspaceId: string }) {
  return (
    <p className="back-link no-print">
      <Link href={`/idees/${workspaceId}`}>← Idées</Link>
    </p>
  );
}

/** Les usages rares du planning, repliés dans l'en-tête de la page. */
export function planningMenu(workspaceId: string, exportHref: string, canEdit: boolean, addSubjectHref: string | null = null): PageMenuItem[] {
  return [
    ...(addSubjectHref !== null ? [{ label: 'Ajouter un sujet', href: addSubjectHref }] : []),
    { label: 'Vue de la semaine', href: `/planning/${workspaceId}/semaine` },
    ...(canEdit ? [{ label: 'Ajouter une ligne', href: `/planning/${workspaceId}?ajouter=ligne#ajouter-ligne` }] : []),
    ...(canEdit ? [{ label: 'Importer', href: `/planning/${workspaceId}/import` }] : []),
    { label: 'Exporter pour Excel', href: exportHref, download: true },
  ];
}

/** Les autres sources de sujets, repliées dans l'en-tête de la page Idées. */
export function ideasMenu(workspaceId: string): PageMenuItem[] {
  return [
    { label: 'Demander un post', href: `/demandes/${workspaceId}` },
    { label: 'Événements', href: `/planning/${workspaceId}/evenements` },
    { label: 'Banque de sujets', href: `/planning/${workspaceId}/banque` },
  ];
}
