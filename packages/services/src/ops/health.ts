/**
 * Supervision de la production : une panne doit se voir depuis l'extérieur en quelques minutes.
 *
 * - `serviceHealth` (/sante) : la base répond, les tâches de fond tournent, la publication passe ;
 * - `storageHealth` (/sante/stockage) : sauvegarde récente, disque sous le seuil d'alerte.
 *
 * Le public ne reçoit qu'un état global ; le détail reste dans les journaux du serveur. Hors
 * d'un déploiement public (poste de développement, intégration continue), aucun worker ni
 * conteneur de sauvegarde n'est attendu : seule la base est contrôlée.
 */
import { type Database, asSystem } from '@posts-auto/db';
import { sql } from 'kysely';
import { isPublicDeployment } from '../config/production.ts';

export type HeartbeatName = 'worker' | 'publication' | 'sauvegarde' | 'disque';
export type HealthProblem = 'base_injoignable' | 'worker_arrete' | 'publication_arretee' | 'sauvegarde_ancienne' | 'disque_inconnu' | 'disque_presque_plein';

export interface HealthReport {
  readonly ok: boolean;
  readonly problems: readonly HealthProblem[];
}

export interface Heartbeat {
  readonly beatAt: Date;
  readonly value: number | null;
}

export type Heartbeats = ReadonlyMap<HeartbeatName, Heartbeat>;

/** Le worker bat toutes les minutes. */
export const WORKER_MAX_SILENCE_MS = 5 * 60_000;
/** Une passe de publication a lieu chaque minute, mais peut durer plusieurs minutes. */
export const PUBLICATION_MAX_SILENCE_MS = 15 * 60_000;
/** Sauvegarde quotidienne, avec une marge pour sa durée. */
export const BACKUP_MAX_AGE_MS = 26 * 3_600_000;
/** Le conteneur de sauvegarde mesure le disque toutes les 5 minutes. */
export const DISK_MAX_SILENCE_MS = 20 * 60_000;
export const DISK_ALERT_PERCENT = 80;
const DATABASE_TIMEOUT_MS = 3_000;

const stale = (beat: Heartbeat | undefined, now: Date, maxMs: number) => beat === undefined || now.getTime() - beat.beatAt.getTime() > maxMs;
const report = (problems: HealthProblem[]): HealthReport => ({ ok: problems.length === 0, problems });

export function evaluateService(beats: Heartbeats, now: Date): HealthReport {
  const problems: HealthProblem[] = [];
  if (stale(beats.get('worker'), now, WORKER_MAX_SILENCE_MS)) problems.push('worker_arrete');
  if (stale(beats.get('publication'), now, PUBLICATION_MAX_SILENCE_MS)) problems.push('publication_arretee');
  return report(problems);
}

export function evaluateStorage(beats: Heartbeats, now: Date): HealthReport {
  const problems: HealthProblem[] = [];
  if (stale(beats.get('sauvegarde'), now, BACKUP_MAX_AGE_MS)) problems.push('sauvegarde_ancienne');
  const disk = beats.get('disque');
  if (stale(disk, now, DISK_MAX_SILENCE_MS)) problems.push('disque_inconnu');
  else if ((disk?.value ?? 0) >= DISK_ALERT_PERCENT) problems.push('disque_presque_plein');
  return report(problems);
}

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Base de données sans réponse')), DATABASE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readHeartbeats(db: Database): Promise<Heartbeats> {
  const rows = await withTimeout(asSystem(db, (trx) => trx.selectFrom('system_heartbeats').select(['name', 'beat_at', 'value']).execute()));
  return new Map(rows.map((row) => [row.name as HeartbeatName, { beatAt: row.beat_at, value: row.value }]));
}

type Env = Readonly<Record<string, string | undefined>>;

async function checkHealth(db: Database, env: Env, evaluate: (beats: Heartbeats) => HealthReport): Promise<HealthReport> {
  try {
    if (!isPublicDeployment(env)) {
      await withTimeout(sql`select 1`.execute(db));
      return report([]);
    }
    return evaluate(await readHeartbeats(db));
  } catch {
    return report(['base_injoignable']);
  }
}

export const serviceHealth = (db: Database, now: Date, env: Env): Promise<HealthReport> => checkHealth(db, env, (beats) => evaluateService(beats, now));
export const storageHealth = (db: Database, now: Date, env: Env): Promise<HealthReport> => checkHealth(db, env, (beats) => evaluateStorage(beats, now));

/** Note un signe de vie. Écrit par le worker ; le conteneur de sauvegarde écrit en SQL. */
export async function recordHeartbeat(db: Database, name: HeartbeatName, now: Date = new Date(), value: number | null = null): Promise<void> {
  await asSystem(db, (trx) =>
    trx
      .insertInto('system_heartbeats')
      .values({ name, beat_at: now, value })
      .onConflict((oc) => oc.column('name').doUpdateSet({ beat_at: now, value }))
      .execute(),
  );
}

// --- M14 : page de statut publique (docs/cadrage/02-ce-qui-manque.md) ---

export type ComponentState = 'operationnel' | 'perturbe';

export interface StatusComponent {
  readonly key: 'application' | 'publication' | 'redaction';
  readonly label: string;
  readonly state: ComponentState;
  /** Explication courte, seulement en cas de perturbation. */
  readonly detail: string | null;
}

/**
 * État public de Rostra, par fonction (/statut). Comme /sante, rien de technique n'est exposé :
 * une perturbation est décrite par ce qu'elle change pour le client.
 */
export async function publicStatus(db: Database, now: Date, env: Env): Promise<readonly StatusComponent[]> {
  const health = await serviceHealth(db, now, env);
  const down = health.problems.includes('base_injoignable');
  let aiHeld = false;
  if (!down) {
    try {
      aiHeld = (await withTimeout(asSystem(db, (trx) => trx.selectFrom('ai_service_hold').select('id').where('since', '<=', now).where('until', '>', now).executeTakeFirst()))) !== undefined;
    } catch {
      aiHeld = false;
    }
  }
  const component = (key: StatusComponent['key'], label: string, problem: boolean, detail: string): StatusComponent => ({ key, label, state: down || problem ? 'perturbe' : 'operationnel', detail: down ? 'Rostra est momentanément injoignable. Rien n’est perdu : tout reprend au retour du service.' : problem ? detail : null });
  return [
    component('application', 'Application et validation des posts', false, ''),
    component('publication', 'Publication sur LinkedIn', health.problems.includes('publication_arretee') || health.problems.includes('worker_arrete'), 'Les publications sont retardées ; les posts validés partiront dès le retour à la normale.'),
    component('redaction', 'Rédaction des posts', health.problems.includes('worker_arrete') || aiHeld, 'La rédaction de nouveaux posts est en pause ; elle reprendra seule.'),
  ];
}
