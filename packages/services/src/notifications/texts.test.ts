/** Textes de chaque notification : dans l'application et par e-mail (NOT-01, FAC-04, FAC-06, PUB-09, SUI-05). */
import { describe, expect, it } from 'vitest';
import { notificationMail } from '../mail/templates.ts';
import { describeNotification } from './notification-center.ts';

const ctx = { appUrl: 'https://app.test', recipientName: 'Claire', timeZone: 'Europe/Paris' };
const base = { postId: 'p1', accountName: 'Marie Dupont', workspaceId: 'w1', scheduledAt: '2026-11-24T11:00:00Z' };

const CASES: readonly [string, Record<string, unknown>, RegExp, RegExp | null][] = [
  ['rappel_validation', { ...base, hours: 2 }, /Marie Dupont/, /Dernier rappel/],
  ['rappel_validation', { ...base, hours: 24, approvalUrl: 'https://app.test/valider/x' }, /attend/, /Valider maintenant/],
  ['recap_hebdo', { count: 1 }, /à valider/, /1 post/],
  ['recap_hebdo', { count: 3 }, /3 post/, /3 posts/],
  ['post_replanifie', { ...base, movedToAnotherWeek: true, to: base.scheduledAt }, /semaine prochaine/, /semaine suivante/],
  ['post_replanifie', { ...base }, /replanifié faute/, null],
  ['post_replanifie', { ...base, late: true, to: base.scheduledAt }, /nouveau créneau/, /Nouveau départ/],
  ['post_abandonne', { ...base, reason: 'evenement_passe' }, /sorti du circuit/, /événement annoncé/],
  ['post_abandonne', { ...base, reason: 'evenement_passe', validated: true }, /sorti du circuit/, /validé.*ne partira pas/],
  ['post_a_revalider', { ...base, cause: 'marqueur' }, /de nouveau/, /passage à compléter/],
  ['post_a_revalider', base, /de nouveau/, /modifié par une autre personne/],
  ['post_a_revalider', { ...base, cause: 'titulaire', decision: 'refuse' }, /titulaire a refusé/, /ne partira pas/],
  ['post_a_revalider', { ...base, cause: 'titulaire', decision: 'modif' }, /demandé une modification/, /ne partira pas/],
  ['post_a_revalider', { ...base, cause: 'visuel_demande' }, /de nouveau/, /image actuelle ne partira pas/],
  ['post_a_revalider', { ...base, cause: 'visuel_echec' }, /n’a pas pu être préparé/, /Réessayez, ou gardez l’image actuelle/],
  ['publication_manuelle_info', { ...base, publisherName: 'Sophie' }, /Sophie publie.*rien à faire/, null],
  ['commentaire_echec', { ...base, comment: 'Le lien du guide' }, /à ajouter à la main/, /Le lien du guide/],
  ['publication_erreur', { ...base, uncertain: true, message: 'Délai dépassé' }, /incertaine/, /vérification/],
  ['publication_erreur', { ...base, message: 'Refusé' }, /pas pu être publié/, /Refusé/],
  ['publication_erreur', { ...base, resumes: true, message: 'LinkedIn est injoignable' }, /repartira seul/, /repartira seul/],
  ['post_publie', base, /publié/, null],
  ['connexion_expire_bientot', { ...base, daysLeft: 3 }, /3 jour/, /expire dans 3 jours/],
  ['connexion_expiree', base, /a expiré/, /Reconnecter/],
  ['posts_prets', { count: 4 }, /4 nouveau/, null],
  ['nouvelle_version', { ...base, refused: true }, /Nouvelle version/, /autre sujet/],
  ['nouvelle_version', base, /Nouvelle version/, /modification a été appliquée/],
  ['demande_traitee', { workspaceId: 'w1', impossible: true }, /pas pu être traitée/, null],
  ['demande_traitee', { workspaceId: 'w1' }, /est rédigée/, null],
  ['generation_terminee', { workspaceId: 'w1', runId: 'r1', created: 5, withMarkers: 2, unplaced: 1, suspicious: 1, errors: 1 }, /5 post/, /marqueur/],
  ['generation_terminee', { workspaceId: 'w1', runId: 'r1', created: 2, first: true, firstPostId: 'p9' }, /premier post est prêt/, /Valider mon premier post/],
  ['generation_terminee', { workspaceId: 'w1', runId: 'r1', created: 0, errors: 2, failed: true }, /pas abouti/, /Réessayer/],
  ['generation_terminee', { workspaceId: 'w1', runId: 'r1', created: 0, reason: 'Aucun créneau libre sur la période.' }, /sans nouveau post/, /Aucun créneau libre/],
  ['ia_suspendue', { reason: 'quota' }, /Plafond de dépenses/, /Rien n’est perdu/],
  ['ia_suspendue', { reason: 'auth' }, /Clé du fournisseur/, /refuse la clé/],
  ['reprise_manuelle', { ...base, panne: true }, /corrigez-le vous-même/, /Corrigez le texte vous-même/],
  ['reprise_manuelle', base, /repris à la main/, /3 fois/],
  ['publication_manuelle', { ...base, body: 'Premier paragraphe.\n\nSecond.', images: 2 }, /publication manuelle/, /2 images jointes/],
  ['publication_manuelle', { ...base, body: 'Texte', images: 0 }, /publication manuelle/, /Copiez le texte/],
  ['rapport_mensuel', { workspaceId: 'w1', month: '2026-10-15T00:00:00Z' }, /Notification/, /octobre 2026/],
  ['impaye', { workspaceId: 'w1', step: 'j3' }, /moyen de paiement/, /11 jours/],
  ['impaye', { workspaceId: 'w1', step: 'j7' }, /moyen de paiement/, /7 jours/],
  ['impaye', { workspaceId: 'w1', step: 'j14' }, /suspendues/, /90 jours/],
  ['quota_alerte', { workspaceId: 'w1', workspaceName: 'Acme', kind: 'posts_80', used: 26, limit: 32 }, /80 %/, /26 posts sur 32/],
  ['quota_alerte', { workspaceId: 'w1', workspaceName: 'Acme', kind: 'images_100', used: 20, limit: 20, packs: true }, /atteint \(images\)/, /Ajoutez un pack/],
  ['quota_alerte', { workspaceId: 'w1', kind: 'posts_100', used: 32, limit: 32 }, /atteint \(posts\)/, /mois de quota suivant/],
];

describe('textes des notifications', () => {
  it.each(CASES)('%s', (kind, payload, inApp, mail) => {
    const described = describeNotification(kind, payload);
    expect(described.title).toMatch(inApp);
    const rendered = notificationMail(kind, payload, ctx);
    if (mail === null) {
      expect(rendered).toBeNull();
      return;
    }
    expect(rendered).not.toBeNull();
    expect(`${rendered?.subject}\n${rendered?.text}`).toMatch(mail);
    expect(rendered?.html).toContain('Bonjour Claire');
    expect(rendered?.html).not.toMatch(/<script/i);
  });

  it('type inconnu : titre générique, pas d’e-mail', () => {
    expect(describeNotification('inconnu', {})).toEqual({ title: 'Notification', href: null });
    expect(notificationMail('inconnu', {}, ctx)).toBeNull();
  });

  it('liens vers l’abonnement, le planning ou rien selon ce que porte la notification', () => {
    expect(describeNotification('impaye', { workspaceId: 'w1' }).href).toBe('/abonnement/w1');
    expect(describeNotification('impaye', {}).href).toBeNull();
    expect(describeNotification('generation_terminee', { workspaceId: 'w1' }).href).toBeNull();
    expect(describeNotification('quota_alerte', { kind: 'posts_80' }).href).toBeNull();
    expect(describeNotification('demande_traitee', {}).href).toBeNull();
    expect(describeNotification('publication_manuelle', {}).href).toBeNull();
  });
});
