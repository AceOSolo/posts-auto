import { frenchDateTime } from '@posts-auto/core';
import { CHAT_EVENTS, CHAT_PROVIDERS, SUPPORT_MAX_HOURS, SUPPORT_MESSAGE_MAX, SUPPORT_TOPICS, getTeamChat, isManagedByAgency, listSupportGrants } from '@posts-auto/services';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../../components/flash.tsx';
import { SubmitButton } from '../../../../../components/submit-button.tsx';
import Link from 'next/link';
import { PageHeader } from '../../../../../components/page-header.tsx';
import { database } from '../../../../../server/context.ts';
import { requireUserId } from '../../../../../server/session.ts';
import { membersOrNotFound } from '../../../../../server/workspace-members.ts';
import { contactSupportAction, grantSupportAction, removeTeamChatAction, revokeSupportAction, saveTeamChatAction, testTeamChatAction } from '../../actions.ts';

export const metadata: Metadata = { title: 'Intégrations et support' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Support (M14) : aide et formulaire de contact pour tous ; messagerie d'équipe et accès du support (ADM-02) pour les administrateurs. */
export default async function IntegrationsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const db = database();
  const { members, canManage } = await membersOrNotFound(userId, workspaceId);
  if (members.length === 0 && !canManage) notFound();
  const agencyContact = await isManagedByAgency(db, userId, workspaceId);
  const supportGrants = canManage ? await listSupportGrants(db, userId, workspaceId, new Date()) : [];
  const teamChat = canManage ? await getTeamChat(db, userId, workspaceId).catch(() => null) : null;
  const when = frenchDateTime({ timeZone: 'Europe/Paris', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  return (
    <>
      <PageHeader title={teamChat === null ? 'Support' : 'Intégrations et support'} />
      <Flash code={message} />
      {/* M14 : les réponses d'abord, puis le formulaire (D7), puis l'accès du support. */}
      <p>
        Une question ? Le <Link href="/aide">centre d’aide</Link> répond aux plus fréquentes. L’<Link href="/statut">état du service</Link> indique en direct si une fonction est perturbée.
      </p>

      <section className="card stack" id="contact" aria-labelledby="contact-titre">
        <h2 id="contact-titre">{agencyContact ? 'Écrire à votre agence' : 'Écrire au support'}</h2>
        <form action={contactSupportAction.bind(null, workspaceId)} className="stack">
          <label>
            Sujet
            <select name="sujet" required defaultValue="">
              <option value="" disabled>
                Choisir…
              </option>
              {Object.entries(SUPPORT_TOPICS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Message
            <textarea name="message" rows={6} maxLength={SUPPORT_MESSAGE_MAX} required />
          </label>
          <p className="hint">La réponse arrive par e-mail. Si quelque chose ne marche pas, dites sur quel écran et ce que vous avez fait juste avant.</p>
          <SubmitButton className="primary" pendingLabel="Envoi…">
            Envoyer
          </SubmitButton>
        </form>
      </section>

      {/* Aucun canal à créer ici. Un espace déjà relié garde ses annonces et ses réglages. */}
      {teamChat !== null && (
        <details id="messagerie" open>
          <summary>Messagerie d’équipe ({CHAT_PROVIDERS[teamChat.provider]})</summary>
          <p>
            {`Reliée à ${CHAT_PROVIDERS[teamChat.provider]} (${teamChat.urlHint})`}
            {teamChat.lastSentAt !== null && ` · dernier message le ${when.format(teamChat.lastSentAt)}`}
            {teamChat.lastError !== null && <strong>{` · dernier envoi en échec : ${teamChat.lastError}`}</strong>}
          </p>
          <form action={saveTeamChatAction.bind(null, workspaceId)} className="stack">
            <input type="hidden" name="messagerie" value={teamChat.provider} />
            <fieldset>
              <legend>Annoncer</legend>
              {Object.entries(CHAT_EVENTS).map(([value, label]) => (
                <label key={value} className="check">
                  <input type="checkbox" name="evenements" value={value} defaultChecked={teamChat.events.includes(value as keyof typeof CHAT_EVENTS)} /> {label}
                </label>
              ))}
            </fieldset>
            <details>
              <summary>Changer de canal</summary>
              <label htmlFor="messagerie-adresse">Nouvelle adresse du canal (laisser vide pour garder la même)</label>
              <input id="messagerie-adresse" name="adresse" type="url" inputMode="url" autoComplete="off" maxLength={1000} />
            </details>
            <button type="submit">Enregistrer</button>
          </form>
          <div className="inline-fields">
            <form action={testTeamChatAction.bind(null, workspaceId)}>
              <button type="submit">Envoyer un message d’essai</button>
            </form>
            <form action={removeTeamChatAction.bind(null, workspaceId)}>
              <button type="submit">Retirer la messagerie</button>
            </form>
          </div>
        </details>
      )}

      {canManage && (
        <details id="support" open={supportGrants.length > 0}>
          <summary>Accès du support</summary>
          <p className="hint">
            Pour qu’une personne du support puisse voir l’espace comme vous le voyez et vous aider, accordez-lui un accès limité dans le temps. Ses interventions sont inscrites au journal
            d’audit ; vous pouvez retirer l’accès à tout moment.
          </p>
          {supportGrants.length > 0 && (
            <ul>
              {supportGrants.map((g) => (
                <li key={g.id}>
                  Accordé par {g.grantedBy} jusqu’au {when.format(g.expiresAt)}
                  {g.reason && <> · « {g.reason} »</>}
                  <form action={revokeSupportAction.bind(null, workspaceId, g.id)} className="inline-fields">
                    <button type="submit">Retirer l’accès</button>
                  </form>
                </li>
              ))}
            </ul>
          )}
          <form action={grantSupportAction.bind(null, workspaceId)} className="stack">
            <label>
              Durée (heures, {SUPPORT_MAX_HOURS} au plus)
              <input name="heures" type="number" min={1} max={SUPPORT_MAX_HOURS} defaultValue={24} required />
            </label>
            <label>
              Motif (facultatif)
              <input name="motif" maxLength={500} />
            </label>
            <button type="submit">Accorder l’accès au support</button>
          </form>
        </details>
      )}
    </>
  );
}
