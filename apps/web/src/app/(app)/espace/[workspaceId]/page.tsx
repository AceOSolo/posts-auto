import { connectionLimit, memberRemovalImpact } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../components/flash.tsx';
import { PageHeader } from '../../../../components/page-header.tsx';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { SubmitToken } from '../../../../components/submit-token.tsx';
import { database } from '../../../../server/context.ts';
import { requireUserId } from '../../../../server/session.ts';
import { membersOrNotFound } from '../../../../server/workspace-members.ts';
import { changeRoleAction, inviteAction, removeMemberAction, resendInvitationAction } from '../actions.ts';
import { TeamQuarter } from './equipe-trimestre.tsx';
import styles from './membres.module.css';

export const metadata: Metadata = { title: 'Membres' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES: Record<string, string> = {
  admin: 'Administrateur',
  editor: 'Éditeur (communication)',
  contributor: 'Contributeur',
  viewer: 'Lecteur',
};
const lastLogin = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });

/** Membres de l'espace (ONB-07). Validateurs et pause d'un compte : Comptes LinkedIn. Messagerie et support : ./integrations. */
export default async function WorkspaceSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message, inviter, membre, retirer } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const { members, canManage } = await membersOrNotFound(userId, workspaceId);
  if (members.length === 0 && !canManage) notFound();
  const inviteOpen = members.length <= 1 || inviter === '1';
  // Retrait en deux temps : ce qu'il coupe est annoncé avant de confirmer.
  const leaving = canManage && typeof retirer === 'string' ? members.find((m) => m.userId === retirer && m.userId !== userId) : undefined;
  const impact = leaving === undefined ? null : await memberRemovalImpact(database(), userId, workspaceId, leaving.userId);
  const limit = canManage ? await connectionLimit(database(), userId, workspaceId, new Date()) : null;

  return (
    <>
      <PageHeader
        title="Membres"
        description="Les personnes qui ont accès à cet espace."
        action={
          canManage ? (
            <Link href={`/espace/${workspaceId}?inviter=1#inviter`} className="button primary">
              Inviter une personne
            </Link>
          ) : undefined
        }
      />
      <Flash code={message} />

      {canManage && (
        <section id="inviter" aria-labelledby="inviter-titre" className={`card ${styles.invite}`} hidden={!inviteOpen}>
          <h2 id="inviter-titre">Inviter une personne</h2>
          {/* W2-05 : la limite se voit avant d'inviter, avec ce qu'on peut y faire. */}
          {limit !== null && (
            <p className="notice" role="status">
              <span>
                <strong>Aucun nouveau compte LinkedIn pour l’instant.</strong> La personne invitée aura accès à l’espace, mais ne pourra pas connecter son profil{limit.canSubscribe ? ' tant qu’aucune formule n’est choisie' : ''}.
              </span>
              {limit.canSubscribe && <Link href={`/abonnement/${workspaceId}`}>Choisir une formule</Link>}
            </p>
          )}
          <form action={inviteAction.bind(null, workspaceId)} className="stack">
            <SubmitToken />
            <label htmlFor="invite-email">Adresse e-mail</label>
            <input id="invite-email" name="email" type="email" required autoComplete="off" />
            <label htmlFor="invite-nom">Nom (facultatif)</label>
            <input id="invite-nom" name="nom" type="text" autoComplete="off" />
            <label htmlFor="invite-role">Rôle</label>
            <select id="invite-role" name="role" defaultValue="contributor">
              {Object.entries(ROLES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <p className="hint">La personne reçoit un lien de connexion. Pour publier sur son profil, elle le connecte elle-même ensuite.</p>
            <SubmitButton className="primary" pendingLabel="Envoi…">
              Envoyer l’invitation
            </SubmitButton>
          </form>
          {members.length > 1 && (
            <p>
              <Link href={`/espace/${workspaceId}`}>Annuler</Link>
            </p>
          )}
        </section>
      )}

      <ul className={styles.list} aria-label="Membres de l’espace">
        {members.map((member) => {
          const name = member.fullName ?? member.email;
          const editing = canManage && membre === member.userId;
          return (
            <li key={member.userId} id={`membre-${member.userId}`} className={`${styles.row} ${editing ? styles.rowEditing : ''}`}>
              <div className={styles.who}>
                <strong>{name}</strong>
                <p className="muted">
                  {member.fullName !== null && `${member.email} · `}
                  {!editing && `${ROLES[member.role]} · `}
                  {member.lastLoginAt ? `Dernière connexion : ${lastLogin.format(member.lastLoginAt)}` : 'Invitation envoyée, pas encore acceptée'}
                </p>
                {canManage && member.invitationPending && (
                  <form action={resendInvitationAction.bind(null, workspaceId, member.userId)}>
                    <SubmitToken />
                    <SubmitButton className="link" pendingLabel="Envoi…">
                      Renvoyer l’invitation
                    </SubmitButton>
                  </form>
                )}
              </div>
              {editing ? (
                <>
                  <form action={changeRoleAction.bind(null, workspaceId, member.userId)} className="stack">
                    <label htmlFor={`role-${member.userId}`}>Rôle de {name}</label>
                    <select id={`role-${member.userId}`} name="role" defaultValue={member.role}>
                      {Object.entries(ROLES).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                    <button type="submit">Changer le rôle</button>
                  </form>
                  <div className={styles.editBar}>
                    {member.userId !== userId && leaving?.userId !== member.userId && (
                      <Link href={`/espace/${workspaceId}?membre=${member.userId}&retirer=${member.userId}#membre-${member.userId}`} className="button">
                        Retirer de l’espace
                      </Link>
                    )}
                    <Link href={`/espace/${workspaceId}`}>Annuler</Link>
                  </div>
                  {leaving?.userId === member.userId && impact !== null && (
                    <div role="alert" className="notice">
                      <p>
                        <strong>Retirer {name} de l’espace ?</strong> Cette personne perd son accès et ses délégations.
                        {impact.disconnected > 0 &&
                          ` Son profil LinkedIn sera déconnecté${impact.withdrawn > 0 ? ` et ${impact.withdrawn} post${impact.withdrawn > 1 ? 's' : ''} non parti${impact.withdrawn > 1 ? 's' : ''} sortir${impact.withdrawn > 1 ? 'ont' : 'a'} du circuit` : ''}.`}
                        {impact.withoutValidator.length > 0 && ` Plus personne ne validera ${impact.withoutValidator.join(', ')} : ses posts ne partiront plus tant qu’un autre validateur n’est pas choisi.`}
                      </p>
                      <form action={removeMemberAction.bind(null, workspaceId, member.userId)}>
                        <button type="submit" className="primary">
                          Confirmer le retrait
                        </button>
                      </form>
                    </div>
                  )}
                </>
              ) : (
                canManage && (
                  <Link href={`/espace/${workspaceId}?membre=${member.userId}#membre-${member.userId}`} className={styles.edit} aria-label={`Modifier : ${name}`}>
                    Modifier
                  </Link>
                )
              )}
            </li>
          );
        })}
      </ul>

      {/* M11 : ce que l'équipe a publié ce trimestre. */}
      <TeamQuarter userId={userId} workspaceId={workspaceId} now={new Date()} />
    </>
  );
}
