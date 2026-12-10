import { describe, expect, it } from 'vitest';
import { BrevoMailer, ConsoleMailer, MailError, mailerFromEnv } from './mailer.ts';
import { escapeHtml, loginLinkMail, notificationMail } from './templates.ts';

const ctx = { appUrl: 'https://app.example', recipientName: 'Jean-Pierre', timeZone: 'Europe/Paris' };

describe('modèles d’e-mail', () => {
  it('rappel de validation : créneau en heure de Paris, lien vers le post, pied de page de désinscription', () => {
    const payload = { postId: 'p1', accountName: 'JP', scheduledAt: '2026-11-17T11:00:00Z', hours: 3 };
    // A2-21 : l'échéance réelle, à 40 minutes comme à 3 heures ; le jour s'ajoute s'il diffère.
    const mail = notificationMail('rappel_validation', payload, { ...ctx, now: new Date('2026-11-17T10:20:00Z') });
    expect(mail?.subject).toBe('Dernier rappel : post à valider avant 12 h');
    expect(notificationMail('rappel_validation', payload, { ...ctx, now: new Date('2026-11-16T22:30:00Z') })?.subject).toBe('Dernier rappel : post à valider avant mardi à 12 h');
    expect(mail?.text).toContain('Bonjour Jean-Pierre,');
    expect(mail?.text).toContain('le mardi 17 novembre à 12 h');
    expect(mail?.text).toContain('Voir le post : https://app.example/posts/p1');
    expect(mail?.text).toContain('Pour régler vos notifications');
  });

  it('rappel avec lien de validation : « Valider maintenant » puis « Voir et corriger » (VAL-06)', () => {
    const mail = notificationMail('rappel_validation', { postId: 'p1', hours: 24, scheduledAt: '2026-11-17T11:00:00Z', approvalUrl: 'https://app.example/valider/abc' }, ctx);
    expect(mail?.text).toContain('Valider maintenant : https://app.example/valider/abc');
    expect(mail?.text).toContain('Voir et corriger : https://app.example/posts/p1');
    expect(mail?.html.indexOf('Valider maintenant')).toBeLessThan(mail?.html.indexOf('Voir et corriger') ?? 0);
  });

  it('échappe tout contenu variable dans la version HTML', () => {
    const mail = notificationMail('connexion_expiree', { accountName: '<img src=x onerror=alert(1)>' }, ctx);
    expect(mail?.html).not.toContain('<img src=x');
    expect(mail?.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(escapeHtml(`"'&`)).toBe('&quot;&#39;&amp;');
  });

  it('connexion qui expire : lien direct vers la page des comptes de l’espace (REC-09)', () => {
    const mail = notificationMail('connexion_expire_bientot', { accountName: 'JP', daysLeft: 14, workspaceId: 'ws-1' }, ctx);
    expect(mail?.text).toContain('Reconnecter le compte : https://app.example/comptes/ws-1');
  });

  it('accorde le récapitulatif au nombre de posts', () => {
    expect(notificationMail('recap_hebdo', { count: 1 }, ctx)?.subject).toBe('1 post à valider cette semaine');
    expect(notificationMail('recap_hebdo', { count: 3 }, ctx)?.subject).toBe('3 posts à valider cette semaine');
  });

  it('distingue une publication incertaine d’un échec', () => {
    expect(notificationMail('publication_erreur', { postId: 'p', uncertain: true, message: 'm' }, ctx)?.subject).toMatch(/incertaine/);
    expect(notificationMail('publication_erreur', { postId: 'p', message: 'm' }, ctx)?.subject).toMatch(/n’a pas pu/);
  });

  it('n’envoie pas par e-mail les notifications réservées à l’application', () => {
    expect(notificationMail('post_publie', {}, ctx)).toBeNull();
  });

  it('lien de connexion : bouton vers le lien, sans pied de page de notification', () => {
    const mail = loginLinkMail({ ...ctx, recipientName: null }, 'https://app.example/connexion/lien?jeton=abc');
    expect(mail.html).toContain('href="https://app.example/connexion/lien?jeton=abc"');
    expect(mail.text).not.toContain('régler vos notifications');
  });
});

describe('envoi par Brevo', () => {
  const message = { to: { email: 'jp@exemple.test', name: 'JP' }, subject: 'Objet', text: 'Texte', html: '<p>Texte</p>', tag: 'rappel_validation' };

  it('appelle l’API transactionnelle avec la clé et l’expéditeur', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const mailer = new BrevoMailer({
      apiKey: 'xkeysib-test',
      sender: { email: 'notifications@simplx.example', name: 'Rostra' },
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return Response.json({ messageId: '<1@brevo>' }, { status: 201 });
      }) as unknown as typeof fetch,
    });
    await mailer.send(message);
    expect(calls[0]?.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect((calls[0]?.init.headers as Record<string, string>)['api-key']).toBe('xkeysib-test');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      sender: { email: 'notifications@simplx.example', name: 'Rostra' },
      to: [{ email: 'jp@exemple.test', name: 'JP' }],
      subject: 'Objet',
      textContent: 'Texte',
      htmlContent: '<p>Texte</p>',
      tags: ['rappel_validation'],
    });
    // M14 : une demande de support se répond directement à la personne qui a écrit.
    await mailer.send({ ...message, replyTo: { email: 'client@exemple.test', name: 'Claire' } });
    expect(JSON.parse(String(calls[1]?.init.body)).replyTo).toEqual({ email: 'client@exemple.test', name: 'Claire' });
  });

  it.each([
    [500, true],
    [429, true],
    [400, false],
    [401, false],
  ])('HTTP %i → nouvel essai : %s', async (status, retryable) => {
    const mailer = new BrevoMailer({
      apiKey: 'k',
      sender: { email: 'a@b.c', name: 'x' },
      fetch: (async () => Response.json({ message: 'refusé' }, { status })) as unknown as typeof fetch,
    });
    const error = await mailer.send(message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailError);
    expect(error).toMatchObject({ retryable });
  });

  it('Brevo injoignable : nouvel essai', async () => {
    const mailer = new BrevoMailer({
      apiKey: 'k',
      sender: { email: 'a@b.c', name: 'x' },
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    });
    await expect(mailer.send(message)).rejects.toMatchObject({ retryable: true });
  });

  it.each([
    [400, true],
    [401, true],
    [429, true],
    [500, false],
    [503, false],
  ])('HTTP %i → preuve que rien n’est parti : %s (Z1-04)', async (status, provedNotSent) => {
    const mailer = new BrevoMailer({
      apiKey: 'k',
      sender: { email: 'a@b.c', name: 'x' },
      fetch: (async () => Response.json({ message: 'refusé' }, { status })) as unknown as typeof fetch,
    });
    await expect(mailer.send(message)).rejects.toMatchObject({ provedNotSent });
  });

  it('réponse perdue : rien ne prouve que le message n’est pas parti (Z1-04)', async () => {
    const mailer = new BrevoMailer({
      apiKey: 'k',
      sender: { email: 'a@b.c', name: 'x' },
      fetch: (async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      }) as unknown as typeof fetch,
    });
    await expect(mailer.send(message)).rejects.toMatchObject({ retryable: true, provedNotSent: false });
  });

  it('sans configuration Brevo, les e-mails vont dans la console', () => {
    expect(mailerFromEnv({})).toBeInstanceOf(ConsoleMailer);
    expect(mailerFromEnv({ BREVO_API_KEY: 'k', MAIL_FROM: 'a@b.c' })).toBeInstanceOf(BrevoMailer);
  });
});

describe('publication manuelle d’une vidéo ou d’un sondage (M4)', () => {
  it('la vidéo se télécharge depuis la page du post ; le sondage est à recréer, avec sa durée', () => {
    const mail = notificationMail(
      'publication_manuelle',
      { postId: 'p1', accountName: 'Secutop', body: 'Texte.', images: 0, video: true, poll: { question: 'Quel réflexe ?', options: ['Aérer', 'Ranger'], duration: 'THREE_DAYS' } },
      ctx,
    );
    expect(mail?.text).toContain('téléchargez-la depuis la page du post');
    expect(mail?.text).toContain('durée 3 jours');
    expect(mail?.text).toContain('Question : Quel réflexe ?');
    expect(mail?.text).toContain('Réponse 2 : Ranger');
  });
});

describe('publication manuelle d’un relais (M10)', () => {
  it('demande de repartager le post de la page, pas de publier un post à part', () => {
    const mail = notificationMail('publication_manuelle', { postId: 'p1', accountName: 'Jean', body: 'Fier de cette équipe.', images: 0, reshare: true, reshareUrl: 'https://www.linkedin.com/feed/update/urn:li:share:1/' }, ctx);
    expect(mail?.text).toContain('Republier avec votre avis');
    expect(mail?.text).toContain('https://www.linkedin.com/feed/update/urn:li:share:1/');
    expect(mail?.text).not.toContain('Copiez le texte ci-dessous et publiez-le');
  });
});
