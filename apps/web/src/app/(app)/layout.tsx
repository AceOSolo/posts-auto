import { TRIAL_MAX_ACCOUNTS, TRIAL_MAX_POSTS, activeAnnouncements, appBrandFor, countPostsToValidate, isPlatformAdmin, listMyWorkspaces, listNotifications, mfaStatus, myPendingErasures, ownedOrganizations, paymentAlerts, pendingOnboardings, publicationSuspensions, trialBanners } from '@posts-auto/services';
import { cookies } from 'next/headers';
import Link from 'next/link';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import type { Reminder } from '../../components/app-nav-model.ts';
import { AppNav } from '../../components/app-nav.tsx';
import { BrandMark, brandClassName, brandStyle } from '../../components/brand-mark.tsx';
import { Logo } from '../../components/logo.tsx';
import { SessionDraftGuard } from '../../components/session-draft.tsx';
import { database } from '../../server/context.ts';
import { currentSession, requireUserId } from '../../server/session.ts';
import { logout } from '../connexion/actions.ts';
import { OnboardingReturnBar } from './demarrage/return-bar.tsx';
import '../marque.css';

/** M12 / ROL-03 : un contact de client d'agence voit le nom de l'agence dans l'onglet du navigateur. */
export async function generateMetadata(): Promise<Metadata> {
  const session = await currentSession();
  const brand = session === null ? null : await appBrandFor(database(), session.userId);
  return brand === null ? {} : { title: { template: `%s · ${brand.name}`, default: brand.name } };
}

/** Pages réservées aux personnes connectées. */
export default async function AppLayout({ children }: { children: ReactNode }) {
  // Chaque page décide si la double authentification en retard la bloque : abonnement, Mon compte
  // et mise en place restent ouverts, avec le menu et la déconnexion.
  const userId = await requireUserId({ mfaOverdueAllowed: true });
  const workspaces = await listMyWorkspaces(database(), userId);
  const { unread } = await listNotifications(database(), userId, 1);
  const toValidate = await countPostsToValidate(database(), userId, new Date());
  const trials = await trialBanners(database(), userId, new Date());
  const suspensions = await publicationSuspensions(database(), userId, new Date());
  const failedPayments = await paymentAlerts(database(), userId, new Date());
  const owned = await ownedOrganizations(database(), userId);
  const setupPending = new Set((await pendingOnboardings(database(), userId)).map((onboarding) => onboarding.workspaceId));
  const mfa = await mfaStatus(database(), userId, new Date());
  const platformAdmin = await isPlatformAdmin(database(), userId);
  const announcements = await activeAnnouncements(database(), new Date());
  const support = (await currentSession())?.supportAdminId ?? null;
  const rememberedWorkspace = (await cookies()).get('rostra_espace')?.value;
  const erasures = await myPendingErasures(database(), userId);
  // M12 / ROL-03 : logo et couleur de l'agence pour les contacts de ses clients.
  const agencyBrand = await appBrandFor(database(), userId);
  const longDate = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long', year: 'numeric' });
  const plural = (count: number, word: string) => `${count} ${word}${count > 1 ? 's' : ''}`;

  // Ce qui peut attendre va dans « À faire » : annonces, essai en cours (ONB-06), double authentification (SEC-04).
  const reminders: Reminder[] = [
    ...(mfa.deadline !== null && !mfa.overdue
      ? [
          {
            key: 'mfa',
            title: 'Double authentification',
            detail: `Obligatoire pour votre rôle, à activer avant le ${new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long' }).format(mfa.deadline)}.`,
            href: '/securite',
            cta: 'L’activer',
          },
        ]
      : []),
    ...trials
      .filter((trial) => !trial.expired)
      .map((trial) => ({
        key: `essai-${trial.orgId}`,
        title: `Essai gratuit : ${plural(trial.daysLeft, 'jour')} restant${trial.daysLeft > 1 ? 's' : ''}`,
        detail: `${plural(trial.posts, 'post')} sur ${TRIAL_MAX_POSTS}, ${plural(trial.accounts, 'compte')} LinkedIn sur ${TRIAL_MAX_ACCOUNTS}.`,
        href: `/abonnement/${trial.workspaceId}`,
        cta: trial.canSubscribe ? 'Souscrire' : 'Voir les formules',
      })),
    ...announcements
      .filter((a) => a.level !== 'maintenance')
      .map((a) => ({ key: `annonce-${a.id}`, title: 'Nouveau', detail: a.message, href: null, cta: null })),
  ];
  const maintenance = announcements.filter((a) => a.level === 'maintenance');
  const expiredTrials = trials.filter((trial) => trial.expired);
  const hasNotices = support !== null || maintenance.length > 0 || expiredTrials.length > 0 || suspensions.length > 0 || failedPayments.length > 0 || erasures.length > 0 || mfa.overdue;

  return (
    <div className={`app-shell ${brandClassName(agencyBrand)}`.trim()} style={brandStyle(agencyBrand)}>
      <AppNav
        brand={agencyBrand === null ? <Logo title="Rostra" /> : <BrandMark brand={agencyBrand} />}
        brandLabel={agencyBrand === null ? 'Rostra, accueil' : `${agencyBrand.name}, accueil`}
        workspaces={workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name, role: workspace.role, agency: workspace.orgKind === 'agence', setupPending: setupPending.has(workspace.id) }))}
        initialWorkspaceId={workspaces.find((workspace) => workspace.id === rememberedWorkspace)?.id ?? workspaces[0]?.id ?? null}
        owned={owned.map((org) => ({ label: org.kind === 'agence' ? 'Clients' : 'Espaces', workspaceId: org.workspaceId, workspaceIds: org.workspaceIds }))}
        platformAdmin={platformAdmin}
        unread={unread}
        toValidate={toValidate}
        reminders={reminders}
        logoutAction={logout}
      />
      <div className="app-content">
        {/* Seul ce qui change ce qui se passe maintenant reste affiché au-dessus de la page. */}
        {hasNotices && (
          <div className="app-notices">
            {/* ADM-02 : session ouverte par le support, avec l'accord du client. */}
            {support !== null && (
              <p className="notice" role="status">
                <span>
                  <strong>Session du support</strong> : ouverte avec votre accord, inscrite au journal d’audit. Elle se termine à la déconnexion ou à la fin de l’accord.
                </span>
              </p>
            )}
            {/* SEC-04 : échéance passée. Abonnement, données et déconnexion restent ouverts. */}
            {mfa.overdue && (
              <p className="notice" role="status">
                <span>
                  <strong>Double authentification à activer</strong> : la rédaction et la validation attendent. Votre abonnement et vos données restent accessibles.
                </span>
                <Link href="/securite">L’activer</Link>
              </p>
            )}
            {/* ADM-06 : maintenance annoncée par l'éditeur. */}
            {maintenance.map((a) => (
              <p key={a.id} className="notice" role="status">
                <span>
                  <strong>Maintenance</strong> : {a.message}
                </span>
              </p>
            ))}
            {/* FAC-06 : plus rien ne part, chacun doit le voir, quelle que soit la page. */}
            {suspensions.map((suspension) => (
              <p key={suspension.orgId} className="notice" role="alert">
                <span>
                  <strong>{suspension.cause === 'paiement' ? `Publication suspendue (${suspension.workspaceName})` : `Service suspendu (${suspension.workspaceName})`}</strong> :{' '}
                  {suspension.cause === 'paiement'
                    ? suspension.canPay
                      ? 'le paiement de l’abonnement n’a pas abouti. Les posts validés attendent et repartiront dès le règlement.'
                      : 'les posts validés attendent : prévenez le propriétaire de l’espace.'
                    : 'la rédaction et la publication sont arrêtées. Contactez le support.'}
                </span>
                {suspension.cause === 'paiement' && suspension.canPay && <Link href={`/abonnement/${suspension.workspaceId}`}>Régler</Link>}
              </p>
            ))}
            {/* W2-13 : dès l'échec du prélèvement, pour le propriétaire, avant toute suspension. */}
            {failedPayments.map((alert) => (
              <p key={alert.orgId} className="notice" role="status">
                <span>
                  <strong>Paiement de l’abonnement en échec</strong> : mettez à jour votre moyen de paiement avant le {longDate.format(alert.suspendsAt)} pour éviter la suspension.
                </span>
                <Link href={`/abonnement/${alert.workspaceId}`}>Régler</Link>
              </p>
            ))}
            {/* Suppression définitive programmée : la date, et où l'annuler. */}
            {erasures.map((erasure) => (
              <p key={erasure.key} className="notice" role="status">
                <span>
                  <strong>Suppression le {longDate.format(erasure.dueAt)}</strong> :{' '}
                  {erasure.scope === 'compte' ? 'votre compte et vos données personnelles.' : erasure.scope === 'espace' ? `l’espace « ${erasure.name} ».` : `les données de « ${erasure.name} ».`}
                </span>
                {erasure.href !== null && <Link href={erasure.href}>Voir</Link>}
              </p>
            ))}
            {/* ONB-06 : essai terminé, la rédaction est arrêtée. */}
            {expiredTrials.map((trial) => (
              <p key={trial.orgId} className="notice" role="status">
                <span>
                  <strong>Essai gratuit terminé</strong> : la rédaction par l’IA est en pause ; les posts déjà validés partent toujours.
                </span>
                <Link href={`/abonnement/${trial.workspaceId}`}>{trial.canSubscribe ? 'Choisir une formule' : 'Voir l’abonnement'}</Link>
              </p>
            ))}
          </div>
        )}
        <main>
          <SessionDraftGuard />
          <OnboardingReturnBar />
          {children}
        </main>
      </div>
    </div>
  );
}
