import type { PostStatus } from '@posts-auto/core';
import {
  type OnboardingStep,
  type PostCard,
  type PublishedPost,
  getOnboarding,
  hasConnectedProfile,
  listMyPosts,
  listMyPublishedPosts,
  listMyWorkspaces,
  myIdentity,
  pendingOnboardings,
  shouldOfferProfile,
} from '@posts-auto/services';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AutoSubmitSelect } from '../../components/auto-submit-select.tsx';
import { Flash } from '../../components/flash.tsx';
import decision from '../../components/post-decision.module.css';
import { PostPreview } from '../../components/post-preview.tsx';
import { StatusBadge } from '../../components/status-badge.tsx';
import { SubmitOnce } from '../../components/submit-once.tsx';
import { database } from '../../server/context.ts';
import { requireUserId } from '../../server/session.ts';
import styles from './accueil.module.css';
import { validateAction } from './posts/actions.ts';
import page from './posts/post-page.module.css';

export const metadata: Metadata = { title: 'Accueil' };
export const dynamic = 'force-dynamic';

const TIME_ZONE = 'Europe/Paris';
const READY: readonly PostStatus[] = ['valide', 'en_publication'];
const REWORK: readonly PostStatus[] = ['modif', 'refuse'];
/** Combien de départs le côté de la page annonce. */
const UPCOMING = 5;

/** Le titre de la carte « Votre prochaine étape » pour chaque étape du démarrage. */
const STEP_CALLS: Record<OnboardingStep['key'], string> = {
  entreprise: 'Présentez votre entreprise',
  comptes: 'Connectez votre compte LinkedIn',
  ligne: 'Validez votre ligne éditoriale',
  creneaux: 'Choisissez vos créneaux et qui valide',
  redaction: 'Lancez la première rédaction',
};

/** À quoi sert chaque étape, dit avant qu'elle soit faite. */
const STEP_WHY: Record<OnboardingStep['key'], string> = {
  entreprise: 'Nom, site, secteur et taille : Rostra sait de qui il parle.',
  comptes: 'Le profil ou la page où vos posts partiront.',
  ligne: 'Ce que l’IA sait de vous pour écrire. Rien n’est inventé en dehors.',
  creneaux: 'Quels jours vos posts partent, et qui les valide.',
  redaction: 'Rostra écrit vos premiers posts. Vous les validez, ils partent seuls.',
};

const weekday = new Intl.DateTimeFormat('fr-FR', { timeZone: TIME_ZONE, weekday: 'short' });
const dayMonth = new Intl.DateTimeFormat('fr-FR', { timeZone: TIME_ZONE, day: 'numeric', month: 'long' });
const dayMonthShort = new Intl.DateTimeFormat('fr-FR', { timeZone: TIME_ZONE, weekday: 'short', day: 'numeric', month: 'short' });
const clock = new Intl.DateTimeFormat('fr-FR', { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit', hourCycle: 'h23' });
const isoDay = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' });

/** « 12 h » ou « 9 h 30 ». */
function hour(date: Date): string {
  const parts = clock.formatToParts(date);
  const h = parts.find((p) => p.type === 'hour')?.value ?? '';
  const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return m === '00' ? `${Number(h)} h` : `${Number(h)} h ${m}`;
}

/** « mar. 12 h » dans la semaine qui vient, « mar. 15 déc. 12 h » au-delà. */
function shortDeparture(date: Date, now: Date): string {
  const soon = date.getTime() - now.getTime() < 6 * 24 * 3600 * 1000;
  return `${soon ? weekday.format(date) : dayMonthShort.format(date)} ${hour(date)}`;
}

/** Lundi et dimanche de la semaine en cours, à Paris (minuit, à l'heure près des changements d'heure). */
function currentWeek(now: Date): { start: Date; end: Date } {
  const parts = isoDay.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const offset = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday'));
  const today = Date.UTC(Number(get('year')), Number(get('month')) - 1, Number(get('day')));
  const start = new Date(today - offset * 24 * 3600 * 1000);
  return { start, end: new Date(start.getTime() + 6 * 24 * 3600 * 1000) };
}

/** Première ligne du post, pour le reconnaître dans une liste. */
function topic(body: string): string {
  const line = body.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  return line.length > 48 ? `${line.slice(0, 46).trimEnd()}…` : line;
}

/** Plusieurs clients dans la file : chaque post dit à qui il appartient. */
function ClientName({ post, shown }: { post: PostCard; shown: boolean }) {
  return shown ? <p className="muted">{post.workspaceName}</p> : null;
}

/** Un post qui attend une décision : l'aperçu et les trois décisions. */
function Card({ post, showClient, clientFilter }: { post: PostCard; showClient: boolean; clientFilter: string | null }) {
  return (
    <li className={`card ${page.listCard}`}>
      <ClientName post={post} shown={showClient} />
      <p className="departure">{post.departure}</p>
      <PostPreview accountName={post.accountName} accountKind={post.accountKind} avatarUrl={post.accountAvatarUrl} body={post.body} media={post.media} firstComment={post.firstComment} />
      <div className={decision.bar}>
        {post.visualReview !== null || post.visualRequest !== null ? (
          <Link href={`/posts/${post.id}#image-a-revoir`} className={`button primary ${decision.action} ${decision.validate}`}>
            {post.visualRequest === 'pending' ? 'Voir le visuel en préparation' : 'Revoir l’image'}
          </Link>
        ) : (
          <form action={validateAction.bind(null, post.id)}>
            <input type="hidden" name="retour" value="liste" />
            {clientFilter !== null && <input type="hidden" name="client" value={clientFilter} />}
            <input type="hidden" name="contenu" value={post.contentStamp} />
            <SubmitOnce className={`primary ${decision.action} ${decision.validate}`} disabled={post.hasBlockingMarkers}>
              Valider
            </SubmitOnce>
          </form>
        )}
        <Link href={`/posts/${post.id}?action=modifier#decision`} className={`button ${decision.action} ${decision.modify}`}>
          Modifier
        </Link>
        <Link href={`/posts/${post.id}?action=refuser#decision`} className={`button ${decision.action} ${decision.refuse}`}>
          Refuser
        </Link>
      </div>
      {post.hasBlockingMarkers && <p className="hint">Ce post contient un passage à compléter avant validation.</p>}
      {post.visualRequest === 'pending' && <p className="hint">Nouveau visuel en préparation : la validation sera possible dès qu’il sera prêt.</p>}
      {post.visualRequest === 'held' && <p className="hint">Préparation du visuel suspendue : gardez l’image ou revenez plus tard.</p>}
      {post.visualRequest === 'failed' && <p className="hint">Le nouveau visuel n’a pas pu être préparé : réessayez ou gardez l’image.</p>}
      {post.visualRequest === null && post.visualReview !== null && <p className="hint">{post.visualReview.textChanged ? 'L’image reprend encore l’ancien texte : refaites-la ou gardez-la.' : 'L’image a un défaut à vérifier avant de valider.'}</p>}
    </li>
  );
}

/** Un post qui ne demande rien pour l'instant : une ligne suffit. */
function Row({ post, showClient }: { post: PostCard; showClient: boolean }) {
  return (
    <li className="card">
      <div className={page.row}>
        <div className={page.rowText}>
          <ClientName post={post} shown={showClient} />
          <p>
            <strong>{post.accountName}</strong> <StatusBadge status={post.status} />
          </p>
          <p>{post.departure}</p>
          <p className={page.excerpt}>{post.body}</p>
        </div>
        <Link href={`/posts/${post.id}`} className="button">
          Voir le détail
        </Link>
      </div>
      {post.lastError && <p className="flash error">{post.lastError}</p>}
    </li>
  );
}

/** Un post parti : où il est, et le lien pour le retrouver sur LinkedIn. */
function PublishedRow({ post }: { post: PublishedPost }) {
  return (
    <li className="card">
      <div className={page.row}>
        <div className={page.rowText}>
          <p>
            <strong>{post.accountName}</strong> <StatusBadge status={post.status} />
          </p>
          <p>{post.departure}</p>
          <p className={page.excerpt}>{post.body}</p>
        </div>
        {post.url !== null ? (
          <a href={post.url} target="_blank" rel="noopener noreferrer" className="button">
            Voir sur LinkedIn
          </a>
        ) : (
          <Link href={`/posts/${post.id}`} className="button">
            Voir le détail
          </Link>
        )}
      </div>
    </li>
  );
}

/** Une liste de posts sous un titre, ou rien s'il n'y en a pas. */
function Group({ id, title, items, children }: { id: string; title: string; items: readonly unknown[]; children: ReactNode }) {
  if (items.length === 0) return null;
  return (
    <section aria-labelledby={id} className={styles.group}>
      <h2 id={id}>
        {title} <span className="count">{items.length}</span>
      </h2>
      {children}
    </section>
  );
}

interface NextStep {
  readonly title: string;
  readonly text: string;
  readonly cta: { readonly label: string; readonly href: string } | null;
  readonly secondary?: { readonly label: string; readonly href: string };
}

/** VAL-01, ONB-08 : l'accueil dit quoi faire maintenant, puis montre la semaine et les posts à valider. */
export default async function HomePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const userId = await requireUserId();
  const { message, client } = await searchParams;
  const now = new Date();
  const db = database();
  const [allPosts, workspaces, connected, onboardings, allPublished, identity] = await Promise.all([
    listMyPosts(db, userId, now),
    listMyWorkspaces(db, userId),
    hasConnectedProfile(db, userId),
    pendingOnboardings(db, userId),
    listMyPublishedPosts(db, userId, now),
    myIdentity(db, userId, now),
  ]);
  // Matrice 3.3 : un lecteur ne connecte pas de compte, on ne le lui propose pas.
  const piloted = workspaces.filter((workspace) => workspace.role !== 'viewer');
  const rememberedId = (await cookies()).get('rostra_espace')?.value;
  const firstWorkspace = piloted.find((workspace) => workspace.id === rememberedId) ?? piloted[0];
  // X2-03, X2-05 : ni le validateur d'une page, ni l'agence sur l'espace de son client.
  const offerProfile = !connected && firstWorkspace !== undefined && (await shouldOfferProfile(db, userId, firstWorkspace.id));
  const pilots = firstWorkspace?.role === 'admin' || firstWorkspace?.role === 'editor';
  // Plusieurs clients dans la file : leur nom sur chaque post, et un filtre. Un seul : rien ne change.
  const clients = [...new Map(allPosts.map((post) => [post.workspaceId, post.workspaceName])).entries()]
    .map(([id, name]) => ({ id, name, toValidate: allPosts.filter((post) => post.workspaceId === id && post.status === 'a_valider').length }))
    .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  const severalClients = clients.length > 1;
  const clientFilter = severalClients && typeof client === 'string' && clients.some((c) => c.id === client) ? client : null;
  const posts = clientFilter === null ? allPosts : allPosts.filter((post) => post.workspaceId === clientFilter);
  const published = clientFilter === null ? allPublished : allPublished.filter((post) => post.workspaceId === clientFilter);
  const showClient = severalClients && clientFilter === null;

  const toValidate = posts.filter((post) => post.status === 'a_valider');
  const errors = posts.filter((post) => post.status === 'erreur');
  const ready = posts.filter((post) => READY.includes(post.status));
  const rework = posts.filter((post) => REWORK.includes(post.status));
  const week = currentWeek(now);
  const publishedThisWeek = published.filter((post) => post.publishedAt !== null && post.publishedAt >= week.start).length;
  const upcoming = posts.filter((post) => post.status !== 'erreur' && post.scheduledAt > now);
  const nextDeparture = upcoming[0];

  // Un démarrage en cours passe avant tout : c'est lui qui rend le reste possible.
  const onboarding = onboardings.find((o) => clientFilter === null || o.workspaceId === clientFilter) ?? null;
  const steps = onboarding === null ? [] : (await getOnboarding(db, userId, onboarding.workspaceId, now)).steps;
  const pendingStep = steps.find((step) => !step.done) ?? null;

  // Tant que le compte n'est pas configuré, l'accueil le dit d'abord, étape par étape.
  const inSetup = onboarding !== null && pendingStep !== null;
  let next: NextStep;
  if (inSetup) {
    next = { title: STEP_CALLS[pendingStep.key], text: STEP_WHY[pendingStep.key], cta: { label: 'Continuer', href: `/demarrage/${onboarding.workspaceId}?etape=${pendingStep.key}` } };
  } else if (errors.length > 0) {
    const first = errors[0] as PostCard;
    next = {
      title: errors.length > 1 ? `${errors.length} posts ne sont pas partis` : 'Un post n’est pas parti',
      text: first.lastError ?? 'La publication sur LinkedIn a échoué. Ouvrez le post pour le relancer.',
      cta: { label: 'Voir le post', href: `/posts/${first.id}` },
    };
  } else if (offerProfile && firstWorkspace !== undefined && !pilots) {
    next = {
      title: 'Connectez votre profil LinkedIn',
      text: 'Pour que vos posts partent sur votre profil, connectez-le à LinkedIn. Une minute, une seule fois.',
      cta: { label: 'Connecter mon profil LinkedIn', href: `/comptes/${firstWorkspace.id}/connecter` },
      ...(toValidate.length > 0 ? { secondary: { label: 'Relire d’abord les posts', href: '#a-valider' } } : {}),
    };
  } else if (toValidate.length > 0) {
    next = {
      title: toValidate.length > 1 ? `${toValidate.length} posts attendent votre validation` : 'Un post attend votre validation',
      text: `Le premier est prévu ${shortDeparture((toValidate[0] as PostCard).scheduledAt, now)}. Validez, modifiez ou refusez : rien ne part sans vous.`,
      cta: { label: toValidate.length > 1 ? 'Les traiter un par un' : 'Le relire', href: `/posts/${(toValidate[0] as PostCard).id}` },
    };
  } else if (pilots && firstWorkspace !== undefined) {
    next = {
      title: 'Tout est à jour',
      text: nextDeparture !== undefined ? `Prochain départ : ${shortDeparture(nextDeparture.scheduledAt, now)}. Demandez un post ou préparez les semaines suivantes depuis le planning.` : 'Aucun post prévu pour l’instant. Préparez les prochaines semaines depuis le planning.',
      cta: { label: 'Ouvrir le planning', href: `/planning/${firstWorkspace.id}` },
      ...(offerProfile ? { secondary: { label: 'Publier aussi en mon nom', href: `/comptes/${firstWorkspace.id}/connecter` } } : {}),
    };
  } else {
    next = {
      title: 'Rien à valider',
      text: nextDeparture !== undefined ? `Prochain départ : ${shortDeparture(nextDeparture.scheduledAt, now)}. Les prochains posts à relire apparaîtront ici.` : 'Les prochains posts à relire apparaîtront ici.',
      cta: null,
    };
  }

  const firstName = identity.fullName?.split(/[\s(]/)[0] ?? null;
  const subtitle = [clientFilter !== null ? clients.find((c) => c.id === clientFilter)?.name : !severalClients ? (posts[0]?.workspaceName ?? firstWorkspace?.name) : null, `semaine du ${dayMonth.format(week.start)} au ${dayMonth.format(week.end)}`]
    .filter((part) => part)
    .join(' · ');

  return (
    <div className={`wide ${styles.home}`}>
      <header className={styles.head}>
        <div>
          <h1>{firstName ? `Bonjour ${firstName}` : 'Bonjour'}</h1>
          <p className={styles.subtitle}>{subtitle}</p>
        </div>
        {severalClients && (
          <form method="get" className={styles.filter}>
            <label htmlFor="client">Client affiché</label>
            <AutoSubmitSelect id="client" name="client" defaultValue={clientFilter ?? ''}>
              <option value="">Tous les clients ({allPosts.filter((post) => post.status === 'a_valider').length} à valider)</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.toValidate} à valider)
                </option>
              ))}
            </AutoSubmitSelect>
            <noscript>
              <button type="submit">Filtrer</button>
            </noscript>
          </form>
        )}
      </header>
      <Flash code={message} />

      {inSetup ? (
        <section aria-labelledby="configuration" className={styles.setup}>
          <div className={styles.setupHead}>
            <p className={styles.kicker}>
              Configuration de votre compte{severalClients || onboardings.length > 1 ? ` · ${onboarding.workspaceName}` : ''} · {onboarding.doneCount} étape{onboarding.doneCount > 1 ? 's' : ''} sur {onboarding.total}
            </p>
            <h2 id="configuration">Configurez votre compte, Rostra fait le reste</h2>
            <p>Cinq étapes, une seule fois. Ensuite, vos posts arrivent ici pour validation et partent seuls sur LinkedIn.</p>
          </div>
          <ol className={styles.setupSteps}>
            {steps.map((step, index) => {
              const current = step === pendingStep;
              return (
                <li key={step.key} className={step.done ? styles.done : current ? styles.current : styles.later}>
                  <span className={styles.mark} aria-hidden="true">
                    {step.done ? (
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M5 12l5 5 9-10" />
                      </svg>
                    ) : (
                      index + 1
                    )}
                  </span>
                  <span className={styles.stepText}>
                    <strong>
                      {current ? STEP_CALLS[step.key] : step.title}
                      {step.done && <span className="visually-hidden"> : fait</span>}
                      {current && <span className="visually-hidden"> : étape en cours</span>}
                    </strong>
                    <span>{step.done ? step.detail : STEP_WHY[step.key]}</span>
                  </span>
                  {current ? (
                    <Link href={`/demarrage/${onboarding.workspaceId}?etape=${step.key}`} className="button primary">
                      {onboarding.doneCount === 0 ? 'Commencer' : 'Continuer'}
                    </Link>
                  ) : step.done ? (
                    <Link href={`/demarrage/${onboarding.workspaceId}?etape=${step.key}`} className={styles.stepLink} aria-label={`Revoir : ${step.title}`}>
                      Revoir
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ol>
          {onboardings.length > 1 && (
            <p className={styles.setupOthers}>
              Aussi à configurer :{' '}
              {onboardings
                .filter((o) => o.workspaceId !== onboarding.workspaceId)
                .map((o, i) => (
                  <span key={o.workspaceId}>
                    {i > 0 && ', '}
                    <Link href={`/demarrage/${o.workspaceId}`}>{o.workspaceName}</Link>
                  </span>
                ))}
            </p>
          )}
        </section>
      ) : (
        <section aria-labelledby="etape" className={styles.next}>
          <div className={styles.nextText}>
            <p className={styles.kicker}>Votre prochaine étape</p>
            <h2 id="etape">{next.title}</h2>
            <p>{next.text}</p>
            {(next.cta !== null || next.secondary !== undefined) && (
              <div className={styles.nextActions}>
                {next.cta !== null && (
                  <Link href={next.cta.href} className="button primary">
                    {next.cta.label}
                  </Link>
                )}
                {next.secondary !== undefined && <Link href={next.secondary.href}>{next.secondary.label}</Link>}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Pendant la configuration, des compteurs à zéro n'apprennent rien. */}
      {!inSetup && (
      <section aria-labelledby="semaine">
        <h2 id="semaine">Cette semaine</h2>
        <ul className={styles.stats}>
          <li className={toValidate.length > 0 ? styles.statHot : undefined}>
            {toValidate.length > 0 ? (
              <a href="#a-valider">
                <strong>{toValidate.length}</strong> à valider
              </a>
            ) : (
              <>
                <strong>0</strong> à valider
              </>
            )}
          </li>
          <li>
            <strong>{ready.length}</strong> prêt{ready.length > 1 ? 's' : ''} à partir
          </li>
          <li>
            <strong>{publishedThisWeek}</strong> publié{publishedThisWeek > 1 ? 's' : ''}
          </li>
          <li>
            <strong className={styles.statWhen}>{nextDeparture !== undefined ? shortDeparture(nextDeparture.scheduledAt, now) : '—'}</strong> prochain départ
          </li>
        </ul>
      </section>
      )}

      {/* Aucun post encore : la configuration suffit, le reste viendra avec la première rédaction. */}
      {(!inSetup || posts.length > 0 || published.length > 0) && (
      <div className={styles.columns}>
        <div className={styles.main}>
          <section id="a-valider" aria-labelledby="g-a_valider" className={styles.group}>
            <div className={page.groupHead}>
              <h2 id="g-a_valider">
                À valider <span className="count">{toValidate.length}</span>
              </h2>
              {/* La carte du haut porte déjà ce bouton quand la validation est la prochaine étape. */}
              {toValidate.length > 1 && next.cta?.href !== `/posts/${toValidate[0]?.id}` && (
                <Link href={`/posts/${toValidate[0]?.id}`} className="button">
                  Les traiter un par un
                </Link>
              )}
            </div>
            {toValidate.length === 0 ? (
              <p className="muted">Rien à valider pour le moment.</p>
            ) : (
              <ul className="cards">
                {toValidate.map((post) => (
                  <Card key={post.id} post={post} showClient={showClient} clientFilter={clientFilter} />
                ))}
              </ul>
            )}
          </section>

          <Group id="g-erreur" title="Erreurs de publication" items={errors}>
            <ul className="cards">
              {errors.map((post) => (
                <Row key={post.id} post={post} showClient={showClient} />
              ))}
            </ul>
          </Group>
          <Group id="g-valide" title="Validés, prêts à partir" items={ready}>
            <ul className="cards">
              {ready.map((post) => (
                <Row key={post.id} post={post} showClient={showClient} />
              ))}
            </ul>
          </Group>
          <Group id="g-modif" title="En cours de reprise" items={rework}>
            <ul className="cards">
              {rework.map((post) => (
                <Row key={post.id} post={post} showClient={showClient} />
              ))}
            </ul>
          </Group>
          {published.length > 0 && (
            <details className={styles.group}>
              <summary>
                Publiés <span className="count">{published.length}</span>
              </summary>
              <ul className="cards">
                {published.map((post) => (
                  <PublishedRow key={post.id} post={post} />
                ))}
              </ul>
            </details>
          )}
        </div>

        <aside className={styles.side}>
          <section aria-labelledby="departs" className={styles.panel}>
            <h2 id="departs">Prochains départs</h2>
            {upcoming.length === 0 ? (
              <p className="muted">Aucun post prévu.</p>
            ) : (
              <ol className={styles.departures}>
                {upcoming.slice(0, UPCOMING).map((post) => (
                  <li key={post.id}>
                    <time dateTime={post.scheduledAt.toISOString()}>{shortDeparture(post.scheduledAt, now)}</time>
                    <span>
                      <Link href={`/posts/${post.id}`}>{topic(post.body) || post.accountName}</Link>
                      <StatusBadge status={post.status} />
                    </span>
                  </li>
                ))}
              </ol>
            )}
            {pilots && firstWorkspace !== undefined && <Link href={`/planning/${firstWorkspace.id}`}>Ouvrir le planning</Link>}
          </section>
          {allPublished.length === 0 && (
            <section aria-labelledby="comment" className={`${styles.panel} ${styles.howto}`}>
              <h2 id="comment">Comment ça marche</h2>
              <ol>
                <li>Rostra écrit vos posts à partir de votre ligne éditoriale.</li>
                <li>Vous les validez ici, ou les corrigez en un clic.</li>
                <li>Ils partent seuls sur LinkedIn, au créneau prévu.</li>
              </ol>
            </section>
          )}
        </aside>
      </div>
      )}
    </div>
  );
}
