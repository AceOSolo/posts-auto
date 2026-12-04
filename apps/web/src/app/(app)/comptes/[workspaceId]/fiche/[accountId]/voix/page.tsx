import { NotFoundError, POST_LANGUAGES, getAccountProfile, getVoiceFingerprint } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Flash } from '../../../../../../../components/flash.tsx';
import { PageHeader } from '../../../../../../../components/page-header.tsx';
import { SubmitButton } from '../../../../../../../components/submit-button.tsx';
import { database } from '../../../../../../../server/context.ts';
import { requireUserId } from '../../../../../../../server/session.ts';
import { forgetVoiceAction, importArchiveAction, saveFingerprintAction, setLanguageAction } from '../../../../voix-actions.ts';

export const metadata: Metadata = { title: 'Voix du compte' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Messages propres à cette page (M1) ; les autres passent par le message commun. */
const VOICE_MESSAGES: Readonly<Record<string, { tone: 'success' | 'error'; text: string }>> = {
  langue_enregistree: { tone: 'success', text: 'Langue enregistrée : elle s’applique dès la prochaine rédaction.' },
  langue_inconnue: { tone: 'error', text: 'Choisissez le français ou l’anglais.' },
  voix_importee: { tone: 'success', text: 'Anciens posts lus : l’empreinte de voix est prête. Elle servira dès la prochaine rédaction.' },
  voix_modifiee: { tone: 'success', text: 'Empreinte de voix enregistrée.' },
  voix_oubliee: { tone: 'success', text: 'Voix oubliée : les posts importés et l’empreinte sont supprimés.' },
  archive_absente: { tone: 'error', text: 'Choisissez l’archive LinkedIn (fichier ZIP) ou son fichier Shares.csv.' },
  archive_trop_lourde: { tone: 'error', text: 'Le fichier dépasse 25 Mo : ouvrez l’archive et déposez seulement son fichier Shares.csv.' },
  archive_sans_posts: { tone: 'error', text: 'L’archive ne contient pas de fichier Shares.csv. Dans LinkedIn, demandez l’archive complète, ou au moins les « Partages ».' },
  archive_illisible: { tone: 'error', text: 'L’archive n’a pas pu être lue. Déposez le fichier ZIP tel que LinkedIn l’a envoyé, ou son fichier Shares.csv.' },
  voix_page: { tone: 'error', text: 'L’archive LinkedIn est celle d’une personne : l’import concerne les profils, pas les pages.' },
  voix_sans_consentement: { tone: 'error', text: 'Le titulaire n’a pas accepté que ses posts servent à améliorer la rédaction. Il peut l’accepter en reconnectant son compte LinkedIn.' },
  voix_trop_peu: { tone: 'error', text: 'Il faut au moins 3 posts de plus de 200 caractères pour apprendre une voix.' },
  voix_vide: { tone: 'error', text: 'L’empreinte de voix n’a pas pu être établie : réessayez.' },
  voix_absente: { tone: 'error', text: 'Importez d’abord les anciens posts.' },
  trop_d_imports: { tone: 'error', text: 'Trop d’imports demandés : réessayez dans une heure.' },
};

const dateFormat = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' });

/** M1 (docs/cadrage/02-ce-qui-manque.md) : voix apprise sur les anciens posts du titulaire. */
export default async function AccountVoicePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string; accountId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId, accountId } = await params;
  const { message } = await searchParams;
  if (!UUID.test(workspaceId) || !UUID.test(accountId)) notFound();
  const userId = await requireUserId();
  const db = database();
  let data;
  try {
    const { profile, rights } = await getAccountProfile(db, userId, accountId);
    const canEdit = rights.canEditAll || rights.canEditOwn;
    data = { profile, canEdit, fingerprint: canEdit ? await getVoiceFingerprint(db, userId, accountId) : null };
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { profile, canEdit, fingerprint } = data;
  if (profile.workspaceId !== workspaceId) notFound();
  const local = typeof message === 'string' ? VOICE_MESSAGES[message] : undefined;
  const back = `/comptes/${workspaceId}/fiche/${accountId}`;

  return (
    <>
      <p className="back-link">
        <Link href={back}>← {profile.displayName ?? 'Fiche du compte'}</Link>
      </p>
      <PageHeader title="Voix du compte" />
      {local !== undefined ? (
        <p className={`flash ${local.tone}`} role={local.tone === 'error' ? 'alert' : 'status'}>
          {local.text}
        </p>
      ) : (
        <Flash code={message} />
      )}

      {/* M18 : langue des posts, pour les profils comme pour les pages. */}
      {canEdit && (
        <section aria-labelledby="langue-titre">
          <h2 id="langue-titre">Langue des posts</h2>
          <form action={setLanguageAction.bind(null, workspaceId, accountId)} className="inline-fields">
            <label htmlFor="langue" className="visually-hidden">
              Langue des posts
            </label>
            <select id="langue" name="langue" defaultValue={profile.language}>
              {Object.entries(POST_LANGUAGES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <SubmitButton>Enregistrer</SubmitButton>
          </form>
        </section>
      )}

      {profile.kind === 'page' ? (
        <p>Une page d’entreprise n’a pas d’archive personnelle : sa voix se règle dans la fiche du compte et la ligne éditoriale.</p>
      ) : !canEdit ? (
        <p>Seuls le titulaire du compte et les personnes qui gèrent le contenu peuvent régler sa voix.</p>
      ) : (
        <>
          <section aria-labelledby="importer-titre">
            <h2 id="importer-titre">Apprendre de vos anciens posts</h2>
            <p>Rostra lit les posts que vous avez déjà publiés, pour que ceux qu’il rédige sonnent comme vous. Seul le texte de vos posts est lu : ni vos messages, ni vos relations.</p>
            <ol>
              <li>
                Dans LinkedIn, ouvrez <strong>Préférences</strong>, puis <strong>Confidentialité des données</strong>, puis <strong>Obtenir une copie de vos données</strong>.
              </li>
              <li>Choisissez l’archive complète, ou seulement les « Partages ». LinkedIn vous l’envoie par e-mail, en général en moins d’une heure.</li>
              <li>Déposez ici le fichier ZIP reçu, tel quel, ou seulement son fichier Shares.csv.</li>
            </ol>
            <form action={importArchiveAction.bind(null, workspaceId, accountId)} className="stack">
              <label htmlFor="archive">Archive LinkedIn (ZIP) ou fichier Shares.csv</label>
              <input id="archive" name="archive" type="file" accept=".zip,.csv,application/zip,text/csv" required />
              <SubmitButton pendingLabel="Lecture des posts…">{fingerprint === null ? 'Apprendre ma voix' : 'Remplacer par une nouvelle archive'}</SubmitButton>
            </form>
            <p className="hint">Les 30 posts récents de plus de 200 caractères sont gardés. Un nouvel import remplace le précédent. Rien n’est utilisé sans votre accord à l’amélioration de la rédaction.</p>
          </section>

          {fingerprint !== null && (
            <section aria-labelledby="empreinte-titre">
              <h2 id="empreinte-titre">Empreinte de voix</h2>
              <p className="muted">
                Tirée de {fingerprint.sampleCount} posts
                {fingerprint.updatedAt !== null ? `, mise à jour le ${dateFormat.format(fingerprint.updatedAt)}` : ''}
                {fingerprint.edited ? ', corrigée à la main' : ''}.
              </p>
              {!fingerprint.consented && (
                <p className="flash error" role="alert">
                  Le titulaire n’a pas accepté que ses posts servent à améliorer la rédaction : cette empreinte n’est pas utilisée.
                </p>
              )}
              <form action={saveFingerprintAction.bind(null, workspaceId, accountId)} className="stack">
                <label htmlFor="empreinte">Un point par ligne. Corrigez ce qui ne vous ressemble pas.</label>
                <textarea id="empreinte" name="empreinte" rows={8} maxLength={4000} defaultValue={fingerprint.summary} />
                <SubmitButton>Enregistrer l’empreinte</SubmitButton>
              </form>
              <form action={forgetVoiceAction.bind(null, workspaceId, accountId)}>
                <button type="submit">Oublier ma voix</button>
              </form>
            </section>
          )}
        </>
      )}
    </>
  );
}
