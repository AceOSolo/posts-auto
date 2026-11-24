/**
 * Q1-02 : un ordre de publication manuelle dont l'issue est inconnue a un destinataire. Seule
 * cette personne sait si elle l'a reçu et si elle s'apprête à publier depuis cet e-mail : un
 * renvoi est sa décision. Si elle n'a plus accès au compte, les personnes qui pilotent l'espace
 * reprennent la main.
 */
import { type Database, asSystem } from '@posts-auto/db';

export interface UncertainOrderRecipient {
  readonly userId: string;
  readonly name: string;
}

/** Le destinataire de l'ordre incertain de ce post, s'il peut encore en décider ; sinon null. */
export async function uncertainOrderRecipient(db: Database, postId: string): Promise<UncertainOrderRecipient | null> {
  return asSystem(db, async (trx) => {
    const last = await trx
      .selectFrom('publish_attempts as a')
      .innerJoin('posts as p', 'p.id', 'a.post_id')
      .select(['a.outcome', 'a.recipient_user_id', 'p.status', 'p.workspace_id', 'p.account_id'])
      .where('a.post_id', '=', postId)
      .orderBy('a.attempt', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (last === undefined || last.status !== 'erreur' || last.outcome !== 'unknown' || last.recipient_user_id === null) return null;
    const recipient = last.recipient_user_id;
    // Les mêmes personnes que celles à qui l'ordre peut être adressé : titulaire, membre qui
    // n'est pas lecteur, propriétaire de l'organisation.
    const person = await trx
      .selectFrom('users as u')
      .select(['u.full_name', 'u.email'])
      .where('u.id', '=', recipient)
      .where((eb) =>
        eb.or([
          eb.exists(eb.selectFrom('social_accounts as s').select('s.id').where('s.id', '=', last.account_id).where('s.holder_user_id', '=', recipient)),
          eb.exists(eb.selectFrom('workspace_members as m').select('m.user_id').where('m.workspace_id', '=', last.workspace_id).where('m.user_id', '=', recipient).where('m.role', '<>', 'viewer')),
          eb.exists(
            eb
              .selectFrom('org_members as o')
              .innerJoin('workspaces as w', 'w.org_id', 'o.org_id')
              .select('o.user_id')
              .where('w.id', '=', last.workspace_id)
              .where('o.user_id', '=', recipient)
              .where('o.role', '=', 'owner'),
          ),
        ]),
      )
      .executeTakeFirst();
    return person === undefined ? null : { userId: recipient, name: person.full_name ?? person.email };
  });
}
