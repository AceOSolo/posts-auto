import { frenchDateTime } from '@posts-auto/core';
import { asSystem } from '@posts-auto/db';
import { type EditorialProposal, NotFoundError, type OfferItem, aiPauseFor, editorialHistory, getEditorialLine, getOnboarding, hasPlanFeature, isManagedByAgency, listOffer, listSources } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { AiPaused } from '../../../../components/ai-paused.tsx';
import { Flash } from '../../../../components/flash.tsx';
import { PageHeader } from '../../../../components/page-header.tsx';
import { PostPreview } from '../../../../components/post-preview.tsx';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { database, mediaStore } from '../../../../server/context.ts';
import { editorialProposalKey } from '../../../../server/drafts.ts';
import { requireUserId } from '../../../../server/session.ts';
import { addSourceAction, deleteOfferAction, deleteSourceAction, lineSamplePostAction, proposeLineAction, saveLineAction, saveOfferAction, toggleSourceAction } from '../actions.ts';
import styles from './ligne.module.css';
import { PublishedPostsField } from './published-posts-field.tsx';

export const metadata: Metadata = { title: 'Ligne éditoriale' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AVAILABILITY: Record<OfferItem['status'], string> = {
  available: 'Disponible',
  planned: 'En préparation (jamais présentée comme disponible)',
  retired: 'Retirée',
};
const PRICING: Record<string, string> = { free: 'Gratuite', paid: 'Payante', '': 'Non précisé' };

type FieldKey = 'qui' | 'cibles' | 'ton' | 'preuves' | 'interdits' | 'format';

const PencilIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 20h4L19 9l-4-4L4 16z" />
  </svg>
);

/** Une liste courte (« concret, bienveillant ») se lit en étiquettes ; une phrase reste une phrase. */
function pieces(value: string, separators: RegExp = /\r?\n|[,;•]/): string[] | null {
  const parts = value
    .split(separators)
    .map((part) => part.replace(/^[\s\-–•*]+/, '').replace(/[.\s]+$/, '').trim())
    .filter((part) => part !== '');
  if (parts.length === 0 || parts.some((part) => part.length > 70)) return null;
  return parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1));
}

function OfferFields({ item }: { item?: OfferItem }) {
  const prefix = item?.id ?? 'nouvelle';
  return (
    <>
      <label htmlFor={`nom-${prefix}`}>Nom</label>
      <input id={`nom-${prefix}`} name="nom" required maxLength={200} defaultValue={item?.name ?? ''} />
      <label htmlFor={`description-${prefix}`}>Description</label>
      <textarea id={`description-${prefix}`} name="description" rows={2} maxLength={2000} defaultValue={item?.description ?? ''} />
      <label htmlFor={`disponibilite-${prefix}`}>Disponibilité</label>
      <select id={`disponibilite-${prefix}`} name="disponibilite" defaultValue={item?.status ?? 'available'}>
        {Object.entries(AVAILABILITY).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
      <label htmlFor={`prix-${prefix}`}>Prix</label>
      <select id={`prix-${prefix}`} name="prix" defaultValue={item?.pricing ?? ''}>
        {Object.entries(PRICING).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </>
  );
}

/** EDI-01, EDI-02, EDI-03, EDI-07 : la ligne éditoriale en cartes, une rubrique modifiée à la fois, l'offre, un exemple. */
export default async function EditorialLinePage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message, proposition, depuis, modifier, proposer, offre } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  const db = database();
  let data;
  try {
    data = await Promise.all([getEditorialLine(db, userId, workspaceId), listOffer(db, userId, workspaceId), editorialHistory(db, userId, workspaceId), listSources(db, userId, workspaceId)]);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const [{ line, canEdit }, offer, history, sources] = data;
  // A5-06 : hors formule, on le dit avant le clic plutôt que de refuser après.
  const sourcesIncluded = await asSystem(db, (trx) => hasPlanFeature(trx, workspaceId, 'sources', new Date()));
  const agencyContact = !sourcesIncluded && (await isManagedByAgency(db, userId, workspaceId));
  const dateFormat = frenchDateTime({ dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Paris' });
  const shortDate = frenchDateTime({ day: 'numeric', month: 'long', timeZone: 'Europe/Paris' });
  // ONB-04 : proposition de l'IA en cours de relecture (rien n'est enregistré avant validation).
  let proposal: EditorialProposal | null = null;
  if (canEdit && typeof proposition === 'string' && UUID.test(proposition)) {
    try {
      proposal = JSON.parse(new TextDecoder().decode(await mediaStore().read(editorialProposalKey(workspaceId, proposition)))) as EditorialProposal;
    } catch {
      proposal = null;
    }
  }
  const onboarding = canEdit ? await getOnboarding(db, userId, workspaceId) : null;
  const website = onboarding?.company.website ?? null;
  const sample = onboarding?.samplePost ?? null;

  const values = {
    positionnement: proposal?.positioning ?? line.positioning ?? '',
    offres: proposal?.offers ?? line.offers ?? '',
    cibles: proposal?.audiences ?? line.audiences ?? '',
    preuves: proposal?.allowedProofs ?? line.allowedProofs ?? '',
    ton: proposal?.tone ?? line.tone ?? '',
    interdits: (proposal?.bannedPhrases ?? line.bannedPhrases).filter((phrase) => phrase.trim() !== ''),
  };
  const { rules } = line;

  // Tout s'ouvre pour une première saisie, une proposition à relire ou l'étape du démarrage ; sinon, une rubrique à la fois.
  const editAll = canEdit && (line.version === 0 || proposal !== null || depuis === 'demarrage' || modifier === 'tout');
  const isEditing = (key: FieldKey) => canEdit && (editAll || modifier === key);
  const editHref = (key: FieldKey) => `/ligne/${workspaceId}?modifier=${key}#champ-${key}`;
  const aiPause = canEdit ? await aiPauseFor(db, userId, workspaceId, new Date()) : null;
  const wantsProposer = canEdit && proposal === null && (proposer === '1' || line.version === 0);
  const showProposer = wantsProposer && aiPause === null;
  const addingOffer = offer.canEdit && (offre === 'nouvelle' || offer.items.length === 0);

  /** Le bouton crayon d'une carte, ou rien pour qui ne peut pas modifier. */
  const editLink = (key: FieldKey, title: string, dark = false) =>
    canEdit && !isEditing(key) ? (
      <Link href={editHref(key)} className={`${styles.edit} ${dark ? styles.editDark : ''}`} aria-label={`Modifier : ${title}`}>
        <PencilIcon />
      </Link>
    ) : null;

  /** Enregistrer ou annuler, dans la carte ouverte ; la barre du bas sert quand tout est ouvert. */
  const cardSave = editAll ? null : (
    <div className={styles.cardSave}>
      <button type="submit" className="primary">
        Enregistrer
      </button>
      <Link href={`/ligne/${workspaceId}#ligne`}>Annuler</Link>
    </div>
  );

  const textField = (name: keyof typeof values, label: string, rows: number, hint?: string) => (
    <>
      <label htmlFor={name}>{label}</label>
      <textarea id={name} name={name} rows={rows} defaultValue={name === 'interdits' ? values.interdits.join('\n') : values[name]} {...(hint ? { 'aria-describedby': `${name}-aide` } : {})} />
      {hint && (
        <p id={`${name}-aide`} className="hint">
          {hint}
        </p>
      )}
    </>
  );

  /** Les valeurs des rubriques fermées repartent telles quelles avec la rubrique modifiée. */
  const hidden = (key: FieldKey): ReactNode => {
    if (!canEdit || isEditing(key)) return null;
    switch (key) {
      case 'qui':
        return (
          <>
            <input type="hidden" name="positionnement" value={values.positionnement} />
            <input type="hidden" name="offres" value={values.offres} />
          </>
        );
      case 'interdits':
        return <input type="hidden" name="interdits" value={values.interdits.join('\n')} />;
      case 'format':
        return (
          <>
            <input type="hidden" name="hashtags" value={rules.maxHashtags} />
            <input type="hidden" name="emojis" value={rules.emojis} />
            <input type="hidden" name="longueur-min" value={rules.minLength} />
            <input type="hidden" name="longueur-max" value={rules.maxLength} />
            {rules.linksAtEnd && <input type="hidden" name="liens-en-fin" value="on" />}
            {rules.askQuestion && <input type="hidden" name="question" value="on" />}
          </>
        );
      default:
        return <input type="hidden" name={key} value={values[key]} />;
    }
  };

  const empty = <p className="muted">À compléter</p>;
  const chips = (value: string, tone: 'audience' | 'tone') => {
    const list = pieces(value);
    if (value.trim() === '') return empty;
    if (list === null) return <p className={styles.prose}>{value}</p>;
    return (
      <ul className={styles.chips}>
        {list.map((item) => (
          <li key={item} className={tone === 'tone' ? styles.chipTone : styles.chipAudience}>
            {item}
          </li>
        ))}
      </ul>
    );
  };
  const proofs = pieces(values.preuves, /\r?\n|;/);

  const format = [
    { value: `${rules.minLength.toLocaleString('fr-FR')}–${rules.maxLength.toLocaleString('fr-FR')}`, label: 'caractères' },
    { value: String(rules.maxHashtags), label: rules.maxHashtags > 1 ? 'hashtags au plus' : 'hashtag' },
    { value: rules.emojis === 'none' ? '0' : rules.emojis === 'rare' ? '2 max' : 'Libres', label: 'emojis' },
    { value: rules.linksAtEnd ? 'En fin' : 'Libres', label: 'les liens' },
    { value: rules.askQuestion ? 'Oui' : 'Non', label: 'une question au lecteur' },
  ];

  const cards = (
    <div className={styles.cards}>
      <section id="champ-qui" aria-labelledby="titre-qui" className={`${styles.card} ${styles.who} ${isEditing('qui') ? styles.editing : ''}`}>
        <div className={styles.cardHead}>
          <h2 id="titre-qui" className={styles.label}>
            Qui vous êtes
          </h2>
          {editLink('qui', 'qui vous êtes', true)}
        </div>
        {isEditing('qui') ? (
          <div className="stack">
            {textField('positionnement', 'Votre activité, en une ou deux phrases', 3)}
            {textField('offres', 'Ce que vous proposez', 3)}
            {cardSave}
          </div>
        ) : (
          <>
            {values.positionnement === '' ? empty : <p className={styles.headline}>{values.positionnement}</p>}
            {values.offres !== '' && <p className={styles.prose}>{values.offres}</p>}
          </>
        )}
        {hidden('qui')}
      </section>

      <div className={styles.pair}>
        <section id="champ-cibles" aria-labelledby="titre-cibles" className={`${styles.card} ${isEditing('cibles') ? styles.editing : ''}`}>
          <div className={styles.cardHead}>
            <h2 id="titre-cibles" className={styles.label}>
              À qui vous parlez
            </h2>
            {editLink('cibles', 'à qui vous parlez')}
          </div>
          {isEditing('cibles') ? (
            <div className="stack">
              {textField('cibles', 'Vos lecteurs', 3, 'Un public par ligne ou séparés par des virgules.')}
              {cardSave}
            </div>
          ) : (
            chips(values.cibles, 'audience')
          )}
          {hidden('cibles')}
        </section>

        <section id="champ-ton" aria-labelledby="titre-ton" className={`${styles.card} ${isEditing('ton') ? styles.editing : ''}`}>
          <div className={styles.cardHead}>
            <h2 id="titre-ton" className={styles.label}>
              Votre ton
            </h2>
            {editLink('ton', 'votre ton')}
          </div>
          {isEditing('ton') ? (
            <div className="stack">
              {textField('ton', 'Comment vous parlez', 2, 'Quelques mots séparés par des virgules : concret, bienveillant, jamais alarmiste…')}
              {cardSave}
            </div>
          ) : (
            chips(values.ton, 'tone')
          )}
          {hidden('ton')}
        </section>
      </div>

      <div className={styles.pair}>
        <section id="champ-preuves" aria-labelledby="titre-preuves" className={`${styles.card} ${isEditing('preuves') ? styles.editing : ''}`}>
          <div className={styles.cardHead}>
            <h2 id="titre-preuves" className={styles.label}>
              Ce que vous pouvez affirmer
            </h2>
            {editLink('preuves', 'ce que vous pouvez affirmer')}
          </div>
          {isEditing('preuves') ? (
            <div className="stack">
              {textField('preuves', 'Vos preuves', 3, 'Chiffres, références clients (avec leur accord), labels. Une preuve par ligne.')}
              {cardSave}
            </div>
          ) : values.preuves === '' ? (
            empty
          ) : proofs === null ? (
            <p className={styles.prose}>{values.preuves}</p>
          ) : (
            <ul className={styles.checks}>
              {proofs.map((proof) => (
                <li key={proof}>
                  <span aria-hidden="true">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M5 12l5 5 9-10" />
                    </svg>
                  </span>
                  {proof}
                </li>
              ))}
            </ul>
          )}
          {!isEditing('preuves') && <p className={styles.note}>Seules ces preuves peuvent être citées dans vos posts.</p>}
          {hidden('preuves')}
        </section>

        <section id="champ-interdits" aria-labelledby="titre-interdits" className={`${styles.card} ${isEditing('interdits') ? styles.editing : ''}`}>
          <div className={styles.cardHead}>
            <h2 id="titre-interdits" className={styles.label}>
              À ne jamais écrire
            </h2>
            {editLink('interdits', 'à ne jamais écrire')}
          </div>
          {isEditing('interdits') ? (
            <div className="stack">
              {textField('interdits', 'Mots et formules interdits', 3, 'Un mot ou une formule par ligne.')}
              {cardSave}
            </div>
          ) : values.interdits.length === 0 ? (
            <p className="muted">Rien d’interdit pour l’instant.</p>
          ) : (
            <ul className={styles.chips}>
              {values.interdits.map((phrase) => (
                <li key={phrase} className={styles.chipBanned}>
                  {phrase}
                </li>
              ))}
            </ul>
          )}
          {hidden('interdits')}
        </section>
      </div>

      <section id="champ-format" aria-labelledby="titre-format" className={`${styles.card} ${isEditing('format') ? styles.editing : ''}`}>
        <div className={styles.cardHead}>
          <h2 id="titre-format" className={styles.label}>
            Format des posts
          </h2>
          {editLink('format', 'format des posts')}
        </div>
        {isEditing('format') ? (
          <div className={styles.formatFields}>
            <div className="stack">
              <label htmlFor="longueur-min">Longueur minimale (caractères)</label>
              <input id="longueur-min" name="longueur-min" type="number" min={0} max={3000} defaultValue={rules.minLength} />
              <label htmlFor="longueur-max">Longueur maximale (caractères)</label>
              <input id="longueur-max" name="longueur-max" type="number" min={1} max={3000} defaultValue={rules.maxLength} />
              <label htmlFor="hashtags">Hashtags au plus</label>
              <input id="hashtags" name="hashtags" type="number" min={0} max={30} defaultValue={rules.maxHashtags} />
            </div>
            <div className="stack">
              <label htmlFor="emojis">Emojis</label>
              <select id="emojis" name="emojis" defaultValue={rules.emojis}>
                <option value="none">Aucun</option>
                <option value="rare">Rares (2 au plus)</option>
                <option value="free">Libres</option>
              </select>
              <label className="check">
                <input type="checkbox" name="liens-en-fin" defaultChecked={rules.linksAtEnd} /> Liens en fin de texte
              </label>
              <label className="check">
                <input type="checkbox" name="question" defaultChecked={rules.askQuestion} /> Une question posée au lecteur
              </label>
              <p className="hint">L’accroche doit tenir dans les deux premières lignes.</p>
            </div>
            {cardSave}
          </div>
        ) : (
          <ul className={styles.tiles}>
            {format.map((tile) => (
              <li key={tile.label}>
                <strong>{tile.value}</strong>
                <span>{tile.label}</span>
              </li>
            ))}
          </ul>
        )}
        {hidden('format')}
      </section>
    </div>
  );

  const lastSaved = line.savedAt ? `version ${line.version} · ${shortDate.format(line.savedAt)}${line.savedBy ? `, par ${line.savedBy}` : ''}` : null;

  return (
    <div className="wide">
      <PageHeader
        title="Ligne éditoriale"
        description="Ce que Rostra sait de vous pour écrire vos posts. Rien n’est inventé en dehors."
        action={
          canEdit && line.version > 0 && aiPause === null ? (
            <Link href={`/ligne/${workspaceId}?proposer=1#proposer`} className={`button ${styles.aiButton}`}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 3l1.8 4.7 4.7 1.8-4.7 1.8L12 16l-1.8-4.7-4.7-1.8 4.7-1.8z" />
                <path d="M19 15l.8 2.2 2.2.8-2.2.8L19 21l-.8-2.2-2.2-.8 2.2-.8z" />
              </svg>
              Refaire avec l’IA
            </Link>
          ) : undefined
        }
        {...(canEdit && line.version > 0 ? { menu: [{ label: 'Tout modifier', href: `/ligne/${workspaceId}?modifier=tout#ligne` }] } : {})}
      />
      <Flash code={message} />

      {wantsProposer && aiPause !== null && (
        <section className="card" id="proposer" aria-label="Proposition par l’IA">
          <AiPaused pause={aiPause} primary />
        </section>
      )}
      {showProposer && (
        <section className={`card ${styles.proposer}`} id="proposer" aria-labelledby="proposer-titre">
          <h2 id="proposer-titre">{line.version === 0 ? 'Proposer avec l’IA' : 'Refaire avec l’IA'}</h2>
          <form action={proposeLineAction.bind(null, workspaceId)} className="stack">
            <p className="hint">Rostra lit la page d’accueil du site et les posts ajoutés, puis pré-remplit la ligne éditoriale. Vous relisez, corrigez, puis enregistrez : rien n’est enregistré avant.</p>
            <label htmlFor="site">Site de l’entreprise</label>
            <input id="site" name="site" type="text" inputMode="url" defaultValue={website ?? ''} placeholder="www.exemple.fr" maxLength={300} />
            <PublishedPostsField />
            <button type="submit" className="primary">
              Proposer la ligne éditoriale
            </button>
          </form>
        </section>
      )}

      {proposal !== null && (
        <div className="flash success" role="status">
          <p>
            <strong>Proposition de l’IA, à relire.</strong> Le formulaire est pré-rempli{proposal.sourceUrl ? ` à partir de ${proposal.sourceUrl}` : ' à partir de vos posts'} : corrigez-le, puis enregistrez.
            Rien n’est enregistré avant.
          </p>
          {proposal.websiteError && <p>{proposal.websiteError}</p>}
          {proposal.toVerify.length > 0 && (
            <>
              <p>À préciser :</p>
              <ul>
                {proposal.toVerify.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </>
          )}
          {proposal.suspiciousInstructions.length > 0 && <p>Consignes trouvées dans les contenus lus, et ignorées : {proposal.suspiciousInstructions.map((s) => `« ${s} »`).join(', ')}.</p>}
        </div>
      )}

      <div className={styles.columns}>
        <div className={styles.main}>
          <section aria-label="Ligne en vigueur" id="ligne">
            {canEdit ? (
              <form key={proposal === null ? `ligne-${String(modifier)}` : `proposition-${String(proposition)}`} action={saveLineAction.bind(null, workspaceId)}>
                {depuis === 'demarrage' && <input type="hidden" name="depuis" value="demarrage" />}
                {cards}
                {editAll && (
                  <div className={styles.saveBar}>
                    <button type="submit" className="primary">
                      Enregistrer une nouvelle version
                    </button>
                    {line.version > 0 && <Link href={`/ligne/${workspaceId}`}>Annuler</Link>}
                  </div>
                )}
              </form>
            ) : (
              cards
            )}
          </section>

          <section aria-labelledby="offre-titre" id="offre" className={styles.offers}>
            <h2 id="offre-titre">Vos offres</h2>
            <p className={styles.sub}>Rostra ne présente comme disponible que ce qui l’est.</p>
            {offer.items.length === 0 && !offer.canEdit && <p className="muted">Aucune offre renseignée.</p>}
            <ul className={styles.offerGrid}>
              {offer.items.map((item) =>
                offer.canEdit && offre === item.id ? (
                  <li key={item.id} className={`${styles.offer} ${styles.offerWide}`}>
                    <form action={saveOfferAction.bind(null, workspaceId, item.id)} className="stack">
                      <OfferFields item={item} />
                      <div className={styles.cardSave}>
                        <button type="submit" className="primary">
                          Enregistrer
                        </button>
                        <Link href={`/ligne/${workspaceId}#offre`}>Annuler</Link>
                      </div>
                    </form>
                    <form action={deleteOfferAction.bind(null, workspaceId, item.id)} className={styles.offerDelete}>
                      <button type="submit" className="link">
                        Supprimer cette offre
                      </button>
                    </form>
                  </li>
                ) : (
                  <li key={item.id} className={styles.offer}>
                    {offer.canEdit ? (
                      <Link href={`/ligne/${workspaceId}?offre=${item.id}#offre`} className={styles.offerName} aria-label={`Modifier : ${item.name}`}>
                        {item.name}
                      </Link>
                    ) : (
                      <p className={styles.offerName}>{item.name}</p>
                    )}
                    <p className={styles.offerTags}>
                      <span className={item.status === 'available' ? styles.tagOk : item.status === 'planned' ? styles.tagSoon : styles.tagOff}>{AVAILABILITY[item.status].split(' (')[0]}</span>
                      {item.status === 'planned' ? <span className={styles.tagNote}>jamais annoncée comme disponible</span> : item.pricing !== null && <span className={styles.tagPlain}>{PRICING[item.pricing ?? '']}</span>}
                    </p>
                    {item.description && <p className={styles.offerText}>{item.description}</p>}
                  </li>
                ),
              )}
              {addingOffer ? (
                <li className={`${styles.offer} ${styles.offerWide}`}>
                  <form action={saveOfferAction.bind(null, workspaceId, null)} className="stack">
                    <OfferFields />
                    <div className={styles.cardSave}>
                      <button type="submit" className="primary">
                        Ajouter
                      </button>
                      {offer.items.length > 0 && <Link href={`/ligne/${workspaceId}#offre`}>Annuler</Link>}
                    </div>
                  </form>
                </li>
              ) : (
                offer.canEdit && (
                  <li className={styles.offerWide}>
                    <Link href={`/ligne/${workspaceId}?offre=nouvelle#offre`} className={styles.addOffer}>
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                      Ajouter une offre
                    </Link>
                  </li>
                )
              )}
            </ul>
          </section>

          <div className={styles.foot}>
            <details id="sources" open={typeof message === 'string' && message.startsWith('source')}>
              <summary>
                Sources de veille
                <span className={styles.summaryInfo}>
                  {sources.sources.length > 0 ? `${sources.sources.length} suivie${sources.sources.length > 1 ? 's' : ''}` : sourcesIncluded ? 'aucune' : agencyContact ? 'non activées' : 'comprises dans les formules Pro et Agence'}
                </span>
              </summary>
              <div className={styles.footBody}>
                {sourcesIncluded ? (
                  <p className="hint">
                    Adresses de blogs ou de sites d’actualité (blog de l’entreprise, veille réglementaire…), relevées chaque heure. Quand le planning ne remplit pas une semaine, Rostra peut tirer un post d’un article récent, en
                    citant son lien. Le contenu des articles n’est jamais pris pour une consigne.
                  </p>
                ) : agencyContact ? (
                  <p className="muted">Les sources de veille ne sont pas activées pour cet espace.</p>
                ) : (
                  <p className="muted">
                    Les sources de veille sont comprises dans les formules Pro et Agence. {sources.canEdit && <Link href={`/abonnement/${workspaceId}`}>Voir les formules</Link>}
                  </p>
                )}
                {sources.sources.length > 0 && (
                  <ul className="cards">
                    {sources.sources.map((source) => (
                      <li key={source.id} className="card">
                        <p>
                          <strong>{source.label}</strong> {!source.enabled && <span className="badge">Suspendue</span>}
                        </p>
                        <p className="muted pre">{source.url}</p>
                        <p className="muted">
                          {source.lastFetchedAt ? `Relevée le ${dateFormat.format(source.lastFetchedAt)}` : 'Pas encore relevée'} · {source.articles} article
                          {source.articles > 1 ? 's' : ''}, dont {source.unused} disponible{source.unused > 1 ? 's' : ''}
                        </p>
                        {source.lastError && <p className="flash error">Dernière relève : {source.lastError}</p>}
                        {sources.canEdit && (
                          <div className="actions">
                            {(source.enabled || sourcesIncluded) && (
                              <form action={toggleSourceAction.bind(null, workspaceId, source.id, !source.enabled)}>
                                <button type="submit">{source.enabled ? 'Suspendre' : 'Reprendre'}</button>
                              </form>
                            )}
                            <form action={deleteSourceAction.bind(null, workspaceId, source.id)}>
                              <button type="submit">Supprimer</button>
                            </form>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {sources.canEdit && sourcesIncluded && (
                  <form action={addSourceAction.bind(null, workspaceId)} className="stack">
                    <label htmlFor="adresse">Adresse du flux</label>
                    <input id="adresse" name="adresse" type="url" required maxLength={1000} placeholder="https://www.exemple.fr/rss.xml" />
                    <label htmlFor="libelle">Nom de la source</label>
                    <input id="libelle" name="libelle" maxLength={200} />
                    <button type="submit">Suivre cette source</button>
                  </form>
                )}
              </div>
            </details>

            {history.length > 0 && (
              <details>
                <summary>
                  Historique
                  {lastSaved !== null && <span className={styles.summaryInfo}>{lastSaved}</span>}
                </summary>
                <ul className={`notification-list ${styles.footBody}`}>
                  {history.map((entry) => (
                    <li key={entry.version}>
                      <span>
                        Version {entry.version} : {entry.changed.join(', ')}
                      </span>
                      <time dateTime={entry.savedAt.toISOString()}>
                        {dateFormat.format(entry.savedAt)}
                        {entry.savedBy && ` · ${entry.savedBy}`}
                      </time>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        </div>

        {canEdit && (
          <aside id="exemple" aria-labelledby="exemple-titre" className={styles.side}>
            <div>
              <h2 id="exemple-titre">Un post d’exemple</h2>
              <p className={styles.sub}>{sample !== null ? `Rédigé à partir de ${sample.sourceUrl}, de votre activité et de votre ton. Il n’est ni enregistré ni publié.` : 'Voyez ce que donnent votre activité et votre ton sur un vrai post.'}</p>
            </div>
            {sample !== null && (
              <div className={styles.sample}>
                <PostPreview accountName={onboarding?.company.name ?? ''} accountKind="page" body={sample.body} media={[]} expanded />
                <SampleChecks body={sample.body} rules={rules} />
                {sample.suspicious.length > 0 && <p className="hint">{`Consignes trouvées sur le site et ignorées : ${sample.suspicious.join(' · ')}`}</p>}
              </div>
            )}
            {website === null ? (
              <p className="hint">
                Indiquez d’abord le site de l’entreprise dans le <Link href={`/demarrage/${workspaceId}`}>démarrage</Link>.
              </p>
            ) : aiPause !== null ? (
              <AiPaused pause={aiPause} />
            ) : (
              <form action={lineSamplePostAction.bind(null, workspaceId)}>
                <SubmitButton pendingLabel="Rostra rédige l’exemple…" className={styles.sampleButton}>
                  {sample === null ? 'Écrire un exemple' : 'Écrire un autre exemple'}
                </SubmitButton>
              </form>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

/** Ce que l'exemple respecte du format : longueur, hashtags, question au lecteur. */
function SampleChecks({ body, rules }: { body: string; rules: { minLength: number; maxLength: number; maxHashtags: number; askQuestion: boolean } }) {
  const length = [...body].length;
  const hashtags = (body.match(/(^|\s)#[\p{L}\p{N}_]+/gu) ?? []).length;
  const question = body.includes('?');
  const checks = [
    { ok: length >= rules.minLength && length <= rules.maxLength, text: `${length.toLocaleString('fr-FR')} caractères` },
    { ok: hashtags <= rules.maxHashtags, text: hashtags === 0 ? 'sans hashtag' : `${hashtags} hashtag${hashtags > 1 ? 's' : ''}` },
    ...(rules.askQuestion ? [{ ok: question, text: question ? 'question au lecteur' : 'pas de question au lecteur' }] : []),
  ];
  return (
    <ul className={styles.sampleChecks} aria-label="Format de l’exemple">
      {checks.map((check) => (
        <li key={check.text} className={check.ok ? styles.tagOk : styles.tagSoon}>
          {check.text}
        </li>
      ))}
    </ul>
  );
}
