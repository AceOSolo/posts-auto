import { timeLabel } from '@posts-auto/core';
import { type AiPause, COMPANY_SIZES, type GenerationPhase, type GenerationProgress, NotFoundError, type Onboarding, type OnboardingStepKey, aiPauseFor, getOnboarding, listMyPosts, postsAwaitingOthers } from '@posts-auto/services';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { AiPaused } from '../../../../components/ai-paused.tsx';
import { Flash } from '../../../../components/flash.tsx';
import { PostPreview } from '../../../../components/post-preview.tsx';
import { SubmitButton } from '../../../../components/submit-button.tsx';
import { SubmitToken } from '../../../../components/submit-token.tsx';
import { database } from '../../../../server/context.ts';
import { requireUserId } from '../../../../server/session.ts';
import { InviteHolderForm } from '../../comptes/invite-holder-form.tsx';
import { GenerationNotice } from '../../planning/generation-notice.tsx';
import {
  applySlotsAction,
  assignValidatorAction,
  closeOnboardingAction,
  inviteValidatorAction,
  launchFirstRunAction,
  openStepAction,
  prepareLineAction,
  prepareLineFromAnswersAction,
  restartLineAction,
  samplePostAction,
  saveCompanyAction,
  validateMyselfAction,
  writeLineMyselfAction,
} from '../actions.ts';
import { AutoRefresh } from './auto-refresh.tsx';
import styles from './demarrage.module.css';

export const metadata: Metadata = { title: 'Démarrage' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIZE_LABELS: Record<string, string> = { '1-9': '1 à 9 personnes', '10-49': '10 à 49 personnes', '50-249': '50 à 249 personnes', '250+': '250 personnes ou plus' };
const DAYS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];

/** Pour chaque étape : ce qu'il faut faire, pourquoi, et le temps que cela prend. */
const GUIDE: Record<OnboardingStepKey, { heading: string; why: string; time: string }> = {
  entreprise: { heading: 'Présentez votre entreprise', why: 'L’IA s’en sert pour écrire sur votre métier, et non sur un secteur en général.', time: '1 minute' },
  comptes: { heading: 'Connectez votre compte LinkedIn', why: 'C’est là que vos posts seront publiés. Rien ne part sans votre accord.', time: '1 minute' },
  ligne: { heading: 'Préparez votre ligne éditoriale', why: 'Ce que vous proposez, à qui vous parlez, votre ton. L’IA la prépare à partir de votre site ou de vos réponses ; vous la relisez, puis vous la validez.', time: '3 minutes' },
  creneaux: { heading: 'Choisissez quand publier', why: 'Chaque compte a besoin d’un créneau habituel et d’une personne pour valider ses posts.', time: '1 minute' },
  redaction: { heading: 'Lancez votre première rédaction', why: 'L’IA rédige les posts des deux prochaines semaines. Vous les relirez avant toute publication.', time: 'quelques minutes' },
};

function CompanyFields({ company }: { company: Onboarding['company'] }) {
  return (
    <>
      <label htmlFor="nom">Nom (de l’entreprise, ou du client pour une agence)</label>
      <input id="nom" name="nom" defaultValue={company.name} maxLength={120} required />
      <label htmlFor="site">Site web</label>
      <input id="site" name="site" type="text" inputMode="url" defaultValue={company.website ?? ''} placeholder="www.exemple.fr" maxLength={300} />
      <label htmlFor="secteur">Secteur d’activité</label>
      <input id="secteur" name="secteur" defaultValue={company.sector ?? ''} placeholder="Ex. : prévention des risques professionnels" maxLength={120} required />
      <label htmlFor="taille">Taille</label>
      <select id="taille" name="taille" defaultValue={company.size ?? ''} required>
        <option value="" disabled>
          Choisir
        </option>
        {COMPANY_SIZES.map((size) => (
          <option key={size} value={size}>
            {SIZE_LABELS[size]}
          </option>
        ))}
      </select>
    </>
  );
}

/** Part faire l'étape sur sa page ; la barre de retour ramène ensuite à la suite. */
function OpenStep({ workspaceId, step, target, primary, children }: { workspaceId: string; step: OnboardingStepKey; target: string; primary?: boolean; children: ReactNode }) {
  return (
    <form action={openStepAction.bind(null, workspaceId, step, target)}>
      <SubmitButton className={primary ? 'primary' : 'link'}>{children}</SubmitButton>
    </form>
  );
}

function Stepper({ onboarding, active }: { onboarding: Onboarding; active: OnboardingStepKey | 'prise-en-main' }) {
  const { steps, workspaceId, current } = onboarding;
  return (
    <ol className={styles.stepper} aria-label={`${onboarding.doneCount} étapes faites sur ${steps.length}`}>
      {steps.map((step, index) => {
        const isActive = step.key === active;
        // Le client invité connectera son profil plus tard : l'étape reste ouverte pendant la suite.
        const reachable = step.done || step.key === current || (step.key === 'comptes' && onboarding.invitedHolders.length > 0);
        const content = (
          <>
            <span className={styles.dot} aria-hidden="true">
              {step.done ? '✓' : index + 1}
            </span>
            <span className={styles.stepLabel}>{step.title}</span>
            {step.done && <span className="visually-hidden"> (fait)</span>}
          </>
        );
        return (
          <li key={step.key} className={`${step.done ? styles.stepDone : ''} ${isActive ? styles.stepActive : ''}`} aria-current={isActive ? 'step' : undefined}>
            {reachable && !isActive ? <Link href={`/demarrage/${workspaceId}?etape=${step.key}`}>{content}</Link> : <span className={styles.stepInner}>{content}</span>}
          </li>
        );
      })}
    </ol>
  );
}

function CompanyStep({ onboarding }: { onboarding: Onboarding }) {
  return (
    <form action={saveCompanyAction.bind(null, onboarding.workspaceId)} className="stack">
      <CompanyFields company={onboarding.company} />
      <SubmitButton className="primary" pendingLabel="Enregistrement…">
        Enregistrer et continuer
      </SubmitButton>
    </form>
  );
}

/** X2-05 : sur l'espace d'un client, le profil à connecter est le sien. */
function ClientAccountsStep({ onboarding }: { onboarding: Onboarding }) {
  const { workspaceId, invitedHolders, canAssignValidators } = onboarding;
  return (
    <>
      {invitedHolders.length > 0 && (
        <p className={styles.doneSummary}>
          Invitation envoyée à <strong>{invitedHolders.map((person) => person.name).join(', ')}</strong>. Son profil apparaîtra ici dès qu’il sera connecté.
        </p>
      )}
      {canAssignValidators ? <InviteHolderForm workspaceId={workspaceId} back="demarrage" primary={invitedHolders.length === 0} /> : <p className="hint">Un administrateur de l’espace invite le client.</p>}
      <details className={styles.more}>
        <summary>Plus d’options</summary>
        <ul className={styles.plain}>
          <li>
            <OpenStep workspaceId={workspaceId} step="comptes" target="comptes">
              Connecter plutôt une page d’entreprise
            </OpenStep>
          </li>
          <li>
            <OpenStep workspaceId={workspaceId} step="comptes" target="profil">
              Connecter mon propre profil sur cet espace
            </OpenStep>
          </li>
        </ul>
      </details>
    </>
  );
}

/** Les trois posts d'exemple rédigés à partir du site, qui attendent la connexion. */
function StarterSamples({ onboarding }: { onboarding: Onboarding }) {
  const { company, starterSamples } = onboarding;
  if (starterSamples.adopted) return null;
  if (starterSamples.posts.length === 0) {
    return starterSamples.writing ? (
      <div className={styles.starter} role="status">
        <p className="hint">Rostra rédige trois posts d’exemple à partir de votre site.</p>
        <AutoRefresh seconds={10} />
      </div>
    ) : null;
  }
  return (
    <div className={styles.starter}>
      <h3>Vos trois premiers posts sont prêts</h3>
      <p className="hint">Rédigés à partir de votre site. Dès que le compte est connecté, ils passent en validation, repris dans sa voix.</p>
      <ol className={styles.starterList}>
        {starterSamples.posts.map((post, index) => (
          <li key={index}>
            <PostPreview accountName={company.name} accountKind="page" body={post.body} media={[]} />
          </li>
        ))}
      </ol>
    </div>
  );
}

function AccountsStep({ workspaceId }: { workspaceId: string }) {
  return (
    <>
      <OpenStep workspaceId={workspaceId} step="comptes" target="profil" primary>
        Connecter mon profil LinkedIn
      </OpenStep>
      <details className={styles.more}>
        <summary>Plus d’options</summary>
        <OpenStep workspaceId={workspaceId} step="comptes" target="comptes">
          Connecter plutôt une page d’entreprise
        </OpenStep>
      </details>
    </>
  );
}

const TONES = ['Professionnel et concret, en vouvoyant le lecteur.', 'Chaleureux et proche, en vouvoyant le lecteur.', 'Direct et franc, en vouvoyant le lecteur.', 'Pédagogue et rassurant, en vouvoyant le lecteur.'];

/** Autres façons de faire l'étape : ses anciens posts, ou tout écrire soi-même. */
function LineOptions({ workspaceId, ownProfiles }: { workspaceId: string; ownProfiles: Onboarding['ownProfiles'] }) {
  return (
    <details className={styles.more}>
      <summary>Plus d’options</summary>
      <ul className={styles.plain}>
        <li>
          <OpenStep workspaceId={workspaceId} step="ligne" target="ligne">
            Partir de mes anciens posts
          </OpenStep>
        </li>
        {/* M1 : la voix de chaque profil s'apprend aussi de l'archive LinkedIn, une fois le profil connecté. */}
        {ownProfiles.length === 0 ? (
          <li className="hint">Une fois votre profil connecté, Rostra peut aussi apprendre votre voix à partir de l’archive de vos posts LinkedIn : fiche du compte › « Voix et langue des posts ».</li>
        ) : (
          ownProfiles.map((profile) => (
            <li key={profile.id}>
              <Link href={`/comptes/${workspaceId}/fiche/${profile.id}/voix`}>
                {ownProfiles.length === 1 ? 'Apprendre ma voix de mes anciens posts LinkedIn' : `Apprendre la voix de ${profile.name} de ses anciens posts`}
              </Link>
            </li>
          ))
        )}
        <li>
          <form action={writeLineMyselfAction.bind(null, workspaceId)}>
            <SubmitButton className="link">Écrire ma ligne moi-même</SubmitButton>
          </form>
        </li>
      </ul>
    </details>
  );
}

/** Sans site ni posts : trois questions suffisent à l'IA pour proposer une ligne. */
function LineQuestions({ workspaceId, ownProfiles }: { workspaceId: string; ownProfiles: Onboarding['ownProfiles'] }) {
  return (
    <>
      <form action={prepareLineFromAnswersAction.bind(null, workspaceId)} className="stack">
        <label htmlFor="vend">Que vendez-vous ?</label>
        <input id="vend" name="vend" required maxLength={500} placeholder="Ex. : des formations à la sécurité sur les chantiers" />
        <label htmlFor="cible">À qui ?</label>
        <input id="cible" name="cible" required maxLength={500} placeholder="Ex. : les dirigeants de PME du bâtiment" />
        <label htmlFor="ton">Sur quel ton ?</label>
        <select id="ton" name="ton" defaultValue={TONES[0]}>
          {TONES.map((tone) => (
            <option key={tone} value={tone}>
              {tone.split(',')[0]}
            </option>
          ))}
        </select>
        <SubmitButton className="primary" pendingLabel="L’IA prépare votre ligne…">
          Préparer ma ligne éditoriale
        </SubmitButton>
      </form>
      <LineOptions workspaceId={workspaceId} ownProfiles={ownProfiles} />
    </>
  );
}

function LineStep({ onboarding, siteUnreadable, withoutSite, aiPause }: { onboarding: Onboarding; siteUnreadable: boolean; withoutSite: boolean; aiPause: AiPause | null }) {
  const { workspaceId, company, hasEditorialDraft, ownProfiles } = onboarding;
  if (hasEditorialDraft) {
    return (
      <>
        <p className={styles.doneSummary}>Votre ligne est prête à relire, avec vos corrections.</p>
        <Link href={`/demarrage/${workspaceId}/ligne`} className="button primary">
          Reprendre ma ligne éditoriale
        </Link>
        <details className={styles.more}>
          <summary>Plus d’options</summary>
          <form action={restartLineAction.bind(null, workspaceId)}>
            <SubmitButton className="link">Repartir de zéro</SubmitButton>
          </form>
        </details>
      </>
    );
  }
  if (aiPause !== null) {
    return (
      <>
        <AiPaused pause={aiPause} primary />
        <form action={writeLineMyselfAction.bind(null, workspaceId)}>
          <SubmitButton className="link">Écrire ma ligne moi-même</SubmitButton>
        </form>
      </>
    );
  }
  if (company.website === null || withoutSite) return <LineQuestions workspaceId={workspaceId} ownProfiles={ownProfiles} />;
  if (siteUnreadable) {
    return (
      <>
        <Link href={`/demarrage/${workspaceId}?etape=ligne&sans-site=1`} className="button primary">
          Continuer sans site
        </Link>
        <Link href={`/demarrage/${workspaceId}?etape=entreprise`}>Corriger l’adresse du site</Link>
      </>
    );
  }
  return (
    <>
      <form action={prepareLineAction.bind(null, workspaceId)}>
        <SubmitButton className="primary" pendingLabel="L’IA lit votre site…">
          Préparer ma ligne éditoriale
        </SubmitButton>
      </form>
      <LineOptions workspaceId={workspaceId} ownProfiles={ownProfiles} />
    </>
  );
}

function SlotsStep({ onboarding }: { onboarding: Onboarding }) {
  const { workspaceId, accountsToFinish, canAssignValidators, validatorCandidates, agencyClient } = onboarding;
  const withoutSlots = accountsToFinish.filter((account) => account.needsSlots);
  const withoutValidator = accountsToFinish.filter((account) => account.needsValidator);
  if (withoutSlots.length > 0) {
    return (
      <>
        <ul className={styles.summary}>
          {withoutSlots.map((account) => (
            <li key={account.id}>
              <strong>{account.name}</strong> : {account.suggestedSlots.map((slot) => `${DAYS[slot.weekday]} à ${timeLabel(slot.time)}`).join(', ')}
            </li>
          ))}
        </ul>
        <form action={applySlotsAction.bind(null, workspaceId)}>
          <SubmitButton className="primary" pendingLabel="Enregistrement…">
            Adopter ces créneaux
          </SubmitButton>
        </form>
        <details className={styles.more}>
          <summary>Choisir d’autres créneaux</summary>
          <ul className={styles.plain}>
            {withoutSlots.map((account) => (
              <li key={account.id}>
                <OpenStep workspaceId={workspaceId} step="creneaux" target={`fiche:${account.id}`}>
                  {`Régler ${account.name}`}
                </OpenStep>
              </li>
            ))}
          </ul>
        </details>
      </>
    );
  }
  return (
    <>
      <p>
        Qui valide les posts de <strong>{withoutValidator.map((account) => account.name).join(', ')}</strong> ?
      </p>
      {canAssignValidators ? (
        <>
          {/* Chez une agence, c'est d'abord le client qui décide de ce qui part en son nom. */}
          {agencyClient && <InviteValidatorForm workspaceId={workspaceId} primary />}
          <form action={validateMyselfAction.bind(null, workspaceId)}>
            <SubmitButton {...(agencyClient ? { className: 'link' } : { className: 'primary' })} pendingLabel="Enregistrement…">
              Je valide moi-même
            </SubmitButton>
          </form>
          <details className={styles.more}>
            <summary>Choisir quelqu’un d’autre</summary>
            {validatorCandidates.length > 0 && (
              <form action={assignValidatorAction.bind(null, workspaceId)} className="stack">
                <label htmlFor="validateur">Une personne de l’espace</label>
                <select id="validateur" name="membre" required defaultValue="">
                  <option value="" disabled>
                    Choisir
                  </option>
                  {validatorCandidates.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
                <SubmitButton pendingLabel="Enregistrement…">Confirmer ce choix</SubmitButton>
              </form>
            )}
            {!agencyClient && <InviteValidatorForm workspaceId={workspaceId} primary={false} />}
          </details>
        </>
      ) : (
        <p className="hint">Un administrateur de l’espace choisit qui valide.</p>
      )}
    </>
  );
}

/** X2-04 : inviter la personne qui valide, sans quitter l'étape. */
function InviteValidatorForm({ workspaceId, primary }: { workspaceId: string; primary: boolean }) {
  return (
    <form action={inviteValidatorAction.bind(null, workspaceId)} className="stack">
      <SubmitToken />
      <label htmlFor="validateur-email">Inviter par e-mail</label>
      <input id="validateur-email" name="email" type="email" required autoComplete="off" />
      <label htmlFor="validateur-nom">Son nom (facultatif)</label>
      <input id="validateur-nom" name="nom" type="text" autoComplete="off" maxLength={120} />
      <SubmitButton {...(primary ? { className: 'primary' } : {})} pendingLabel="Envoi…">
        Inviter et confirmer
      </SubmitButton>
    </form>
  );
}

const GENERATION_PHASE: Partial<Record<GenerationProgress, GenerationPhase>> = { demandee: 'requested', en_cours: 'running', relance: 'retrying', en_pause: 'held', echec: 'failed' };

function GenerationStep({ onboarding, aiPause }: { onboarding: Onboarding; aiPause: AiPause | null }) {
  const { workspaceId, generation, generationRetryAt, generationPosts, weeklyOnLaunch } = onboarding;
  const phase = GENERATION_PHASE[generation];
  const notice = phase === undefined ? null : <GenerationNotice phase={phase} retryAt={generationRetryAt} postsInRun={generationPosts} {...(phase !== 'failed' && { className: styles.waiting })} />;
  if (generation === 'demandee' || generation === 'en_cours' || generation === 'en_pause') return notice;
  if (aiPause !== null) return <AiPaused pause={aiPause} primary />;
  const retry = generation === 'echec' || generation === 'relance' || generation === 'sans_post';
  return (
    <>
      {notice}
      {generation === 'sans_post' && (
        <p className="flash error" role="alert">
          La rédaction s’est terminée sans aucun post. <Link href={`/planning/${workspaceId}/redactions`}>Voir pourquoi</Link>
        </p>
      )}
      {weeklyOnLaunch && <p className="hint">Ensuite, Rostra préparera vos posts chaque semaine. Vous pourrez l’arrêter à tout moment dans Créer, onglet Rédaction.</p>}
      <form action={launchFirstRunAction.bind(null, workspaceId)}>
        <SubmitButton className="primary" pendingLabel="Lancement…">
          {retry ? 'Réessayer' : 'Lancer ma première rédaction'}
        </SubmitButton>
      </form>
    </>
  );
}

/** Une étape déjà faite : son résumé, de quoi la modifier, et la suite. */
function DoneStep({ onboarding, stepKey }: { onboarding: Onboarding; stepKey: OnboardingStepKey }) {
  const { workspaceId, steps } = onboarding;
  const step = steps.find((candidate) => candidate.key === stepKey);
  if (step === undefined) return null;
  const target = stepKey === 'comptes' ? 'comptes' : stepKey === 'ligne' ? 'ligne' : stepKey === 'creneaux' ? 'comptes' : 'redaction';
  return (
    <>
      <p className={styles.doneSummary}>
        <span aria-hidden="true">✓ </span>
        {step.detail}
      </p>
      {stepKey === 'comptes' && onboarding.starterSamples.adopted && <p className="hint">Les trois posts d’exemple sont repris pour ce compte : ils arrivent en validation.</p>}
      <Link href={`/demarrage/${workspaceId}`} className="button primary">
        Continuer
      </Link>
      <details className={styles.more}>
        <summary>Modifier</summary>
        {stepKey === 'entreprise' ? (
          <CompanyStep onboarding={onboarding} />
        ) : (
          <OpenStep workspaceId={workspaceId} step={stepKey} target={target}>
            {`Ouvrir ${step.title}`}
          </OpenStep>
        )}
      </details>
    </>
  );
}

/** La prise en main : le premier post à valider, le rythme de la semaine, et où trouver quoi. */
function GettingStarted({ onboarding, firstPostId, awaiting }: { onboarding: Onboarding; firstPostId: string | null; awaiting: { readonly count: number; readonly deciders: readonly string[] } }) {
  const { workspaceId, autoGeneration, canManage, closed } = onboarding;
  return (
    <section aria-labelledby="prise-en-main" className={`card ${styles.stepCard}`}>
      <p className={styles.eyebrow}>Prise en main</p>
      <h2 id="prise-en-main">Tout est prêt. Voici comment ça marche</h2>
      <ol className={styles.howto}>
        <li>
          <strong>Rostra rédige.</strong>{' '}
          {autoGeneration ? (
            'Vos posts sont préparés chaque semaine, sans rien à lancer.'
          ) : (
            <>
              La rédaction de chaque semaine n’est pas activée : <Link href={`/planning/${workspaceId}/redactions`}>l’activer dans Créer, onglet Rédaction</Link>.
            </>
          )}
        </li>
        <li>
          {firstPostId === null && awaiting.deciders.length > 0 ? (
            <>
              <strong>{awaiting.deciders.join(', ')} valide.</strong> Vous pouvez relire et corriger les posts ; la décision de publier revient à cette personne.
            </>
          ) : (
            <>
              <strong>Vous validez.</strong> Lisez, corrigez si besoin et validez, dans l’application ou depuis l’e-mail de rappel.
            </>
          )}
        </li>
        <li>
          <strong>Rostra publie.</strong> Chaque post validé part seul sur LinkedIn, au créneau prévu.
        </li>
      </ol>
      {/* X2-06 : une personne qui prépare n'est pas invitée à valider ce qu'elle ne peut pas valider. */}
      {firstPostId === null && awaiting.count > 0 ? (
        <>
          <p>
            {awaiting.count} post{awaiting.count > 1 ? 's' : ''} {awaiting.count > 1 ? 'attendent' : 'attend'} {awaiting.deciders.length > 0 ? `la validation de ${awaiting.deciders.join(', ')}` : 'qu’une personne soit désignée pour les valider'}.
          </p>
          <Link href={`/planning/${workspaceId}`} className="button primary">
            Voir les posts
          </Link>
        </>
      ) : (
        <Link href={firstPostId === null ? '/' : `/posts/${firstPostId}`} className="button primary">
          {firstPostId === null ? 'Voir mes posts à valider' : 'Valider mon premier post'}
        </Link>
      )}
      <details className={styles.more}>
        <summary>Où trouver quoi</summary>
        <dl className={styles.menuGuide}>
          <dt>Accueil</dt>
          <dd>Vos posts à relire, ceux qui vont partir et les statistiques du mois.</dd>
          <dt>Créer</dt>
          <dd>Le planning, la rédaction, vos idées, les demandes et les visuels.</dd>
          <dt>Équipe</dt>
          <dd>Les comptes LinkedIn et les membres.</dd>
          <dt>Paramètres</dt>
          <dd>La ligne éditoriale, l’abonnement et ce démarrage.</dd>
          <dt>Mon compte</dt>
          <dd>Vos données, votre sécurité et vos notifications.</dd>
        </dl>
      </details>
      {canManage && !closed && (
        <form action={closeOnboardingAction.bind(null, workspaceId, true)}>
          <SubmitButton className="link">Terminer le démarrage</SubmitButton>
        </form>
      )}
    </section>
  );
}

function SampleAndOptions({ onboarding, step, aiPause }: { onboarding: Onboarding; step: OnboardingStepKey; aiPause: AiPause | null }) {
  const { workspaceId, company, samplePost, canManage, closed, current, brandDone } = onboarding;
  return (
    <div className={styles.extras}>
      {canManage && company.website !== null && onboarding.starterSamples.posts.length === 0 && (
        <details id="exemple" className={styles.extra} open={samplePost !== null}>
          <summary>Un exemple tout de suite</summary>
          {samplePost === null ? (
            <p className="hint">L’IA lit la page d’accueil de votre site et en tire un premier post, pour voir le résultat avant de continuer.</p>
          ) : (
            <>
              <p className="hint">{`Rédigé à partir de ${samplePost.sourceUrl}. Il n’est ni enregistré comme post ni publié ; les passages surlignés sont à compléter : l’IA n’invente ni chiffre ni référence.`}</p>
              <PostPreview accountName={company.name} accountKind="page" body={samplePost.body} media={[]} expanded />
              {samplePost.suspicious.length > 0 && <p className="hint">{`Consignes trouvées sur le site et ignorées : ${samplePost.suspicious.join(' · ')}`}</p>}
            </>
          )}
          {aiPause !== null ? (
            <AiPaused pause={aiPause} />
          ) : (
            <form action={samplePostAction.bind(null, workspaceId)}>
              <SubmitButton pendingLabel="L’IA rédige l’exemple…">{samplePost === null ? 'Rédiger un post d’exemple à partir de mon site' : 'Rédiger un autre exemple'}</SubmitButton>
            </form>
          )}
        </details>
      )}
      {canManage && (
        <details className={styles.extra}>
          <summary>Facultatif</summary>
          <ul className={styles.plain}>
            <li>
              <OpenStep workspaceId={workspaceId} step={step} target="charte">
                {brandDone ? 'Modifier la charte visuelle' : 'Proposer la charte à partir de votre site'}
              </OpenStep>
              <span className="hint">Couleurs, police des titres et logo de vos visuels.</span>
            </li>
            <li>
              <OpenStep workspaceId={workspaceId} step={step} target="import">
                Importer votre planning existant
              </OpenStep>
              <span className="hint">Fichier Excel enregistré en CSV, ou feuille Google Sheets partagée par lien.</span>
            </li>
          </ul>
          {closed ? (
            <form action={closeOnboardingAction.bind(null, workspaceId, false)}>
              <SubmitButton className="link">Rouvrir le démarrage</SubmitButton>
            </form>
          ) : (
            current !== null && (
              <form action={closeOnboardingAction.bind(null, workspaceId, true)}>
                <SubmitButton className="link">Fermer le démarrage pour l’instant</SubmitButton>
              </form>
            )
          )}
        </details>
      )}
    </div>
  );
}

/** ONB-03 : un écran par étape, dans l'ordre, repris là où on s'est arrêté, puis la prise en main. */
export default async function OnboardingPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { workspaceId } = await params;
  const { message, etape, 'sans-site': sansSite } = await searchParams;
  if (!UUID.test(workspaceId)) notFound();
  const userId = await requireUserId();
  let onboarding: Onboarding;
  try {
    onboarding = await getOnboarding(database(), userId, workspaceId);
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { steps, current, canManage } = onboarding;
  const aiPause = await aiPauseFor(database(), userId, workspaceId, new Date());

  // Une étape déjà faite se rouvre ; une étape à venir attend son tour.
  const asked = steps.find((step) => step.key === etape && (step.done || step.key === current || (step.key === 'comptes' && onboarding.invitedHolders.length > 0)));
  const active: OnboardingStepKey | 'prise-en-main' = asked?.key ?? current ?? 'prise-en-main';
  const activeIndex = steps.findIndex((step) => step.key === active);
  const activeStep = steps[activeIndex];

  let firstPostId: string | null = null;
  if (active === 'prise-en-main') {
    const posts = await listMyPosts(database(), userId, new Date());
    firstPostId = posts.find((post) => post.workspaceId === workspaceId && post.status === 'a_valider')?.id ?? null;
  }
  const awaiting = active === 'prise-en-main' ? await postsAwaitingOthers(database(), userId, workspaceId) : { count: 0, deciders: [] };

  return (
    <div className={styles.page}>
      <h1>Démarrage · {onboarding.workspaceName}</h1>
      <Flash code={message} />
      <Stepper onboarding={onboarding} active={active} />
      {activeStep === undefined ? (
        <GettingStarted onboarding={onboarding} firstPostId={firstPostId} awaiting={awaiting} />
      ) : (
        <>
          <section aria-labelledby="etape-titre" className={`card ${styles.stepCard}`}>
            <p className={styles.eyebrow}>
              Étape {activeIndex + 1} sur {steps.length}
              {!activeStep.done && ` · ${GUIDE[activeStep.key].time.startsWith('quelques') ? '' : 'environ '}${GUIDE[activeStep.key].time}`}
            </p>
            <h2 id="etape-titre">{activeStep.key === 'comptes' && onboarding.agencyClient ? 'Connectez le compte LinkedIn de votre client' : GUIDE[activeStep.key].heading}</h2>
            <p>{activeStep.key === 'comptes' && onboarding.agencyClient ? 'Votre client connecte lui-même son profil. Ses posts partiront sur son compte, jamais sur le vôtre.' : GUIDE[activeStep.key].why}</p>
            {activeStep.done ? (
              canManage ? (
                <DoneStep onboarding={onboarding} stepKey={activeStep.key} />
              ) : (
                <p className={styles.doneSummary}>{activeStep.detail}</p>
              )
            ) : !canManage ? (
              <p className="hint">Un administrateur de l’espace s’occupe de cette étape.</p>
            ) : activeStep.key === 'entreprise' ? (
              <CompanyStep onboarding={onboarding} />
            ) : activeStep.key === 'comptes' ? (
              <>
                {onboarding.agencyClient ? <ClientAccountsStep onboarding={onboarding} /> : <AccountsStep workspaceId={workspaceId} />}
                <StarterSamples onboarding={onboarding} />
              </>
            ) : activeStep.key === 'ligne' ? (
              <LineStep onboarding={onboarding} siteUnreadable={message === 'site_illisible'} withoutSite={sansSite === '1'} aiPause={aiPause} />
            ) : activeStep.key === 'creneaux' ? (
              <SlotsStep onboarding={onboarding} />
            ) : (
              <GenerationStep onboarding={onboarding} aiPause={aiPause} />
            )}
          </section>
          <SampleAndOptions onboarding={onboarding} step={activeStep.key} aiPause={aiPause} />
        </>
      )}
    </div>
  );
}
