/**
 * Fournisseur d'images mis de côté par la chaîne (clé refusée, solde vide, pannes répétées) :
 * les administrateurs de la plateforme sont prévenus, par e-mail et dans l'application, au plus
 * une fois par jour et par fournisseur. Les clients ne voient rien : un autre fournisseur prend
 * le relais, ou le visuel sort sans photo.
 */
import { type Database, asSystem } from '@posts-auto/db';
import type { ImageProviderIncident } from '@posts-auto/visuals';
import { sql } from 'kysely';

export const IMAGE_INCIDENT_ALERT_HOURS = 24;

/** true : les administrateurs ont été prévenus maintenant. */
export async function alertImageIncident(db: Database, incident: ImageProviderIncident, now: Date): Promise<boolean> {
  return asSystem(db, async (trx) => {
    // Deux incidents simultanés ne donnent qu'une alerte.
    await sql`select pg_advisory_xact_lock(hashtext(${`images_fournisseur:${incident.provider}`}))`.execute(trx);
    const recent = await trx
      .selectFrom('notifications')
      .select('id')
      .where('kind', '=', 'images_fournisseur')
      .where(sql<string>`payload ->> 'provider'`, '=', incident.provider)
      .where('created_at', '>=', new Date(now.getTime() - IMAGE_INCIDENT_ALERT_HOURS * 3_600_000))
      .limit(1)
      .executeTakeFirst();
    if (recent !== undefined) return false;
    const admins = await trx.selectFrom('platform_admins').select('user_id').execute();
    if (admins.length === 0) return false;
    const payload = JSON.stringify({ provider: incident.provider, reason: incident.reason, message: incident.message.slice(0, 300), until: incident.pausedUntil.toISOString() });
    await trx
      .insertInto('notifications')
      .values(admins.flatMap((a) => (['email', 'in_app'] as const).map((channel) => ({ user_id: a.user_id, workspace_id: null, kind: 'images_fournisseur', channel, payload, created_at: now }))))
      .execute();
    return true;
  });
}
