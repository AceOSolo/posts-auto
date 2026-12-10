import { randomUUID } from 'node:crypto';
import { type Database, asSystem } from '@posts-auto/db';
import { addMember, closeTestDatabase, createAccount, createOrganization, createUser, openTestDatabase } from '@posts-auto/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError } from '../errors.ts';
import { listIdeas, listPostRequests } from './ideas-requests.ts';
import {
  INBOUND_DAILY_LIMIT,
  type InboundEmail,
  handleInboundWebhook,
  inboundConfigFromEnv,
  inboundEmailSettings,
  inboundToken,
  parseBrevoInbound,
  parseInboundSubject,
  processInboundEmail,
  readWeeklyReplyToken,
  renewInboundAddress,
  replyWithoutQuote,
  weeklyReplyAddress,
} from './inbound-email.ts';
import { questionFor } from './weekly-question.ts';

const config = { domain: 'reply.exemple.test', secret: 'secret-des-adresses', webhookSecret: 'secret-du-webhook' };
const media = { write: async () => undefined };
const NOW = new Date('2026-11-23T09:00:00Z');

let db: Database;
let workspaceId: string;
let address: string;
const people = { editor: '', contributor: '', viewer: '', stranger: '' };
const emails = { editor: '', contributor: '', viewer: '', stranger: '' };
let held: string;

const mail = (overrides: Partial<InboundEmail> = {}): InboundEmail => ({
  messageId: `<${randomUUID()}@exemple.test>`,
  from: emails.contributor,
  recipients: [address],
  subject: 'Idée : retour de chantier',
  text: 'Belle opération à Lyon. Voir https://exemple.test/article.',
  spamScore: 1,
  spfFailed: false,
  autoReply: false,
  ...overrides,
});

beforeAll(async () => {
  db = await openTestDatabase();
  workspaceId = (await createOrganization(db)).workspaceIds[0] as string;
  for (const name of Object.keys(people) as (keyof typeof people)[]) {
    people[name] = await createUser(db, name);
    const id = people[name];
    emails[name] = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', id).executeTakeFirstOrThrow())).email;
  }
  await addMember(db, workspaceId, people.editor, 'editor');
  await addMember(db, workspaceId, people.contributor, 'contributor');
  await addMember(db, workspaceId, people.viewer, 'viewer');
  held = await createAccount(db, workspaceId, { display_name: 'Profil de l’éditeur', holder_user_id: people.editor });
  address = await renewInboundAddress(db, people.editor, workspaceId, config, NOW);
});
afterAll(() => closeTestDatabase(db));

describe('configuration et adresse', () => {
  it('exige les trois valeurs', () => {
    expect(inboundConfigFromEnv({ INBOUND_EMAIL_DOMAIN: 'Reply.Exemple.test', INBOUND_EMAIL_SECRET: 'a', INBOUND_EMAIL_WEBHOOK_SECRET: 'b' })).toEqual({ domain: 'reply.exemple.test', secret: 'a', webhookSecret: 'b' });
    expect(inboundConfigFromEnv({ INBOUND_EMAIL_DOMAIN: 'reply.exemple.test', INBOUND_EMAIL_SECRET: 'a' })).toBeNull();
  });

  it('dérive une adresse stable, propre à l’espace et à sa rotation', () => {
    const token = inboundToken('s', workspaceId, 1);
    expect(token).toMatch(/^[a-z2-7]{26}$/);
    expect(inboundToken('s', workspaceId, 1)).toBe(token);
    expect(inboundToken('s', workspaceId, 2)).not.toBe(token);
    expect(inboundToken('autre', workspaceId, 1)).not.toBe(token);
  });

  it('montre l’adresse aux membres qui peuvent proposer, pas aux lecteurs', async () => {
    expect(await inboundEmailSettings(db, people.contributor, workspaceId, config)).toEqual({ available: true, address, canManage: false });
    expect(await inboundEmailSettings(db, people.viewer, workspaceId, config)).toEqual({ available: false, address: null, canManage: false });
    expect((await inboundEmailSettings(db, people.editor, workspaceId, null)).available).toBe(false);
    await expect(inboundEmailSettings(db, people.stranger, workspaceId, config)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('crée l’adresse d’elle-même à la première ouverture, une seule fois', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const [a, b] = await Promise.all([inboundEmailSettings(db, org.ownerId, ws, config), inboundEmailSettings(db, org.ownerId, ws, config)]);
    expect(a.address).toMatch(/^idees-[a-z2-7]{26}@reply\.exemple\.test$/);
    expect(b.address).toBe(a.address);
    const owner = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', org.ownerId).executeTakeFirstOrThrow())).email;
    expect((await processInboundEmail(db, media, config, mail({ from: owner, recipients: [a.address as string] }), NOW)).kind).toBe('idea');
  });

  it('réserve le changement d’adresse à la gestion du contenu', async () => {
    await expect(renewInboundAddress(db, people.contributor, workspaceId, config, NOW)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(renewInboundAddress(db, people.editor, workspaceId, null, NOW)).rejects.toMatchObject({ code: 'email_non_configure' });
  });

  it('une adresse renouvelée remplace la précédente', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const first = await renewInboundAddress(db, org.ownerId, ws, config, NOW);
    const second = await renewInboundAddress(db, org.ownerId, ws, config, NOW);
    expect(second).not.toBe(first);
    const owner = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', org.ownerId).executeTakeFirstOrThrow())).email;
    expect(await processInboundEmail(db, media, config, mail({ from: owner, recipients: [first] }), NOW)).toEqual({ kind: 'ignored', reason: 'adresse_inconnue' });
    expect((await processInboundEmail(db, media, config, mail({ from: owner, recipients: [second] }), NOW)).kind).toBe('idea');
  });
});

describe('lecture du webhook Brevo', () => {
  it('accepte les deux formes de la documentation', () => {
    const [a, b] = parseBrevoInbound({
      items: [
        { MessageId: '<a>', From: { Address: 'a@x.test', Name: 'A' }, To: [{ Address: 'to@x.test' }], Recipients: ['rcpt@x.test'], Subject: 'S', ExtractedMarkdownMessage: 'Corps', RawTextBody: 'Brut', SpamScore: 3.3, Headers: { 'Received-SPF': 'pass (ok)' } },
        { MessageId: '<b>', From: { Address: 'b@x.test' }, To: [], Subject: 'T', RawTextBody: 'Brut', Spam: { Score: 7 }, Headers: { 'Received-SPF': ['fail (non)', 'pass'] } },
      ],
    });
    expect(a).toMatchObject({ from: 'a@x.test', recipients: ['rcpt@x.test', 'to@x.test'], text: 'Corps', spamScore: 3.3, spfFailed: false });
    expect(b).toMatchObject({ text: 'Brut', spamScore: 7, spfFailed: true });
  });

  it('écarte un SPF « softfail », un DMARC en échec et les réponses automatiques', () => {
    const one = (item: Record<string, unknown>) => parseBrevoInbound({ items: [{ MessageId: '<c>', From: { Address: 'c@x.test' }, Subject: 'Idée : test', RawTextBody: 'x', ...item }] })[0];
    expect(one({ Headers: { 'Received-SPF': 'softfail (peut-être)' } })).toMatchObject({ spfFailed: true });
    expect(one({ Headers: { 'Received-SPF': 'pass', 'Authentication-Results': 'mx.brevo.com; spf=pass smtp.mailfrom=autre.test; dmarc=fail header.from=x.test' } })).toMatchObject({ spfFailed: true });
    expect(one({ Headers: { 'Received-SPF': 'pass', 'Authentication-Results': 'mx; dmarc=pass header.from=x.test' } })).toMatchObject({ spfFailed: false, autoReply: false });
    expect(one({ Headers: { 'auto-submitted': 'auto-replied' } })).toMatchObject({ autoReply: true });
    expect(one({ Headers: { 'Auto-Submitted': 'no' } })).toMatchObject({ autoReply: false });
    expect(one({ Headers: { Precedence: 'bulk' } })).toMatchObject({ autoReply: true });
    expect(one({ Subject: 'Réponse automatique : absent jusqu’au 5 janvier' })).toMatchObject({ autoReply: true });
    expect(one({ Subject: 'RE: Out of Office' })).toMatchObject({ autoReply: true });
  });

  it('ignore une charge sans e-mails', () => {
    expect(parseBrevoInbound(null)).toEqual([]);
    expect(parseBrevoInbound({ items: 'non' })).toEqual([]);
  });

  it('lit l’objet', () => {
    expect(parseInboundSubject('Demande : post salon')).toEqual({ kind: 'request', title: 'post salon' });
    expect(parseInboundSubject('Fwd: Re: Idée: nouveau chantier')).toEqual({ kind: 'idea', title: 'nouveau chantier' });
    expect(parseInboundSubject('TR : Une info')).toEqual({ kind: 'idea', title: 'Une info' });
  });
});

describe('traitement (IDE-07)', () => {
  it('crée une idée au nom du membre, avec le premier lien', async () => {
    const outcome = await processInboundEmail(db, media, config, mail(), NOW);
    expect(outcome.kind).toBe('idea');
    const { ideas } = await listIdeas(db, people.editor, workspaceId);
    const idea = ideas.find((i) => outcome.kind === 'idea' && i.id === outcome.id);
    expect(idea).toMatchObject({ title: 'retour de chantier', link: 'https://exemple.test/article', status: 'new', allAccounts: true, authorName: 'contributor' });
  });

  it('« Demande : » crée une demande sur les comptes dont l’expéditeur est titulaire', async () => {
    const outcome = await processInboundEmail(db, media, config, mail({ from: emails.editor, subject: 'Demande : post du salon' }), NOW);
    expect(outcome.kind).toBe('request');
    const { requests } = await listPostRequests(db, people.editor, workspaceId);
    expect(requests.find((r) => outcome.kind === 'request' && r.id === outcome.id)).toMatchObject({ title: 'post du salon', accountIds: [held] });
  });

  it('une demande sans compte tenu reste une idée', async () => {
    expect((await processInboundEmail(db, media, config, mail({ subject: 'Demande : sans compte' }), NOW)).kind).toBe('idea');
  });

  it('sans objet, le titre vient de la première ligne', async () => {
    const outcome = await processInboundEmail(db, media, config, mail({ subject: '', text: '\nPremière ligne\nSuite' }), NOW);
    const { ideas } = await listIdeas(db, people.editor, workspaceId);
    expect(ideas.find((i) => outcome.kind === 'idea' && i.id === outcome.id)?.title).toBe('Première ligne');
    expect(await processInboundEmail(db, media, config, mail({ subject: '', text: '' }), NOW)).toEqual({ kind: 'ignored', reason: 'vide' });
  });

  it('écarte les expéditeurs non autorisés', async () => {
    for (const from of [emails.stranger, emails.viewer, 'inconnu@exemple.test', 'pas une adresse', null]) {
      expect(await processInboundEmail(db, media, config, mail({ from }), NOW)).toEqual({ kind: 'ignored', reason: 'expediteur_refuse' });
    }
  });

  it('écarte une adresse inconnue, un autre domaine, un indésirable et un échec SPF', async () => {
    expect(await processInboundEmail(db, media, config, mail({ recipients: ['contact@reply.exemple.test'] }), NOW)).toEqual({ kind: 'ignored', reason: 'adresse_inconnue' });
    expect(await processInboundEmail(db, media, config, mail({ recipients: [address.replace('reply.exemple.test', 'autre.test')] }), NOW)).toEqual({ kind: 'ignored', reason: 'adresse_inconnue' });
    expect(await processInboundEmail(db, media, config, mail({ spamScore: 5 }), NOW)).toEqual({ kind: 'ignored', reason: 'indesirable' });
    expect(await processInboundEmail(db, media, config, mail({ spfFailed: true }), NOW)).toEqual({ kind: 'ignored', reason: 'spf' });
    expect(await processInboundEmail(db, media, config, mail({ autoReply: true }), NOW)).toEqual({ kind: 'ignored', reason: 'reponse_automatique' });
  });

  it('accepte l’adresse quelle que soit la casse', async () => {
    expect((await processInboundEmail(db, media, config, mail({ recipients: [address.toUpperCase()] }), NOW)).kind).toBe('idea');
  });

  it('ne traite pas deux fois le même message, même reçu en même temps', async () => {
    const email = mail();
    const results = await Promise.all([processInboundEmail(db, media, config, email, NOW), processInboundEmail(db, media, config, email, NOW)]);
    expect(results.filter((r) => r.kind === 'idea')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'ignored' && r.reason === 'doublon')).toHaveLength(1);
  });

  it('rend le message à nouveau traitable après une erreur passagère', async () => {
    const email = mail({ subject: 'Idée : erreur passagère' });
    // Transactions : adresse, réservation, puis recherche de l'expéditeur, qui échoue ici.
    let transactions = 0;
    const flaky = new Proxy(db, {
      get(target, key) {
        if (key === 'transaction') {
          transactions += 1;
          if (transactions === 3) throw new Error('base indisponible');
        }
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(processInboundEmail(flaky, media, config, email, NOW)).rejects.toThrow('base indisponible');
    expect((await processInboundEmail(db, media, config, email, NOW)).kind).toBe('idea');
  });

  it('retire les caractères nuls, que la base refuse', async () => {
    const [parsed] = parseBrevoInbound({ items: [{ MessageId: '<n\u0000ul>', From: { Address: `${emails.contributor}\u0000` }, To: [{ Address: address }], Subject: 'Idée : a\u0000b', RawTextBody: 'c\u0000d' }] });
    expect(parsed).toMatchObject({ messageId: '<nul>', from: emails.contributor, subject: 'Idée : ab', text: 'cd' });
    expect((await processInboundEmail(db, media, config, parsed as InboundEmail, NOW)).kind).toBe('idea');
  });

  it('applique la limite quotidienne, puis l’oublie après 24 h', async () => {
    const org = await createOrganization(db);
    const ws = org.workspaceIds[0] as string;
    const to = await renewInboundAddress(db, org.ownerId, ws, config, NOW);
    const owner = (await asSystem(db, (trx) => trx.selectFrom('users').select('email').where('id', '=', org.ownerId).executeTakeFirstOrThrow())).email;
    await asSystem(db, (trx) =>
      trx
        .insertInto('inbound_emails')
        .values(Array.from({ length: INBOUND_DAILY_LIMIT }, (_, i) => ({ workspace_id: ws, message_hash: `limite-${i}`, outcome: 'idea', received_at: NOW })))
        .execute(),
    );
    expect(await processInboundEmail(db, media, config, mail({ from: owner, recipients: [to] }), NOW)).toEqual({ kind: 'ignored', reason: 'limite' });
    const later = new Date(NOW.getTime() + 25 * 3_600_000);
    expect((await processInboundEmail(db, media, config, mail({ from: owner, recipients: [to] }), later)).kind).toBe('idea');
  });
});

describe('webhook', () => {
  const body = () => JSON.stringify({ items: [{ MessageId: `<${randomUUID()}>`, From: { Address: emails.contributor }, To: [{ Address: address }], Subject: 'Idée : par webhook', RawTextBody: 'Texte', SpamScore: 0 }] });

  it('répond selon la configuration, le secret et la charge', async () => {
    expect((await handleInboundWebhook(db, media, null, 'x', body(), NOW)).status).toBe(503);
    expect((await handleInboundWebhook(db, media, config, 'mauvais', body(), NOW)).status).toBe(404);
    expect((await handleInboundWebhook(db, media, config, config.webhookSecret, '{', NOW)).status).toBe(400);
    expect((await handleInboundWebhook(db, media, config, config.webhookSecret, 'x'.repeat(2 * 1024 * 1024 + 1), NOW)).status).toBe(413);
  });

  it('crée l’idée et compte les e-mails écartés', async () => {
    expect(await handleInboundWebhook(db, media, config, config.webhookSecret, body(), NOW)).toEqual({ status: 200, body: { received: true, created: 1, ignored: 0 } });
    const unknown = JSON.stringify({ items: [{ MessageId: '<x>', From: { Address: 'a@b.test' }, To: [{ Address: 'autre@b.test' }], Subject: 'S', RawTextBody: 'T' }] });
    expect(await handleInboundWebhook(db, media, config, config.webhookSecret, unknown, NOW)).toEqual({ status: 200, body: { received: true, created: 0, ignored: 1 } });
  });
});

describe('M3 : réponse par e-mail à la question de la semaine', () => {
  // Lundi 7 décembre, loin de la limite quotidienne essayée plus haut.
  const MONDAY = new Date('2026-12-07T08:00:00Z');
  const WEEK = '2026-12-07';
  const answer = 'Un client nous a demandé si le contrôle des extincteurs était annuel. Oui, et nous lui avons montré le registre de sécurité.';

  it('signe le compte et la semaine dans une adresse de réponse courte', () => {
    const replyAddress = weeklyReplyAddress(config, held, WEEK);
    const [local, domain] = replyAddress.split('@') as [string, string];
    expect(local).toMatch(/^question-[a-z2-7]{45}$/);
    expect(local.length).toBeLessThanOrEqual(64);
    expect(domain).toBe(config.domain);
    const token = local.slice('question-'.length);
    expect(readWeeklyReplyToken(config, token)).toEqual({ accountId: held, week: WEEK });
    const tampered = `${token.slice(0, 10)}${token[10] === 'a' ? 'b' : 'a'}${token.slice(11)}`;
    expect(readWeeklyReplyToken(config, tampered)).toBeNull();
    expect(readWeeklyReplyToken({ ...config, secret: 'autre-secret' }, token)).toBeNull();
    expect(readWeeklyReplyToken(config, 'court')).toBeNull();
  });

  it('ne garde que la réponse, sans l’e-mail cité ni la signature (R-M3-a)', () => {
    const gmail = `${answer}\n\nLe lun. 7 déc. 2026 à 09:00, Rostra <noreply@rostra.pro> a écrit :\n> 3 posts à valider cette semaine`;
    const gmailWrapped = `${answer}\n\nLe lun. 7 déc. 2026 à 09:00, Rostra <noreply@rostra.pro>\na écrit :\n\n> 3 posts`;
    const outlook = `${answer}\n\n________________________________\nDe : Rostra <noreply@rostra.pro>\nEnvoyé : lundi 7 décembre 2026 09:00\nObjet : 3 posts à valider`;
    const outlookMarkdown = `${answer}\n\n**De :** Rostra <noreply@rostra.pro>\n**Envoyé :** lundi 7 décembre 2026`;
    const english = `${answer}\n\nOn Mon, Dec 7, 2026 at 9:00 AM Rostra <noreply@rostra.pro> wrote:\n> 3 posts`;
    const signed = `${answer}\n--\nJean Dupont\n06 00 00 00 00`;
    const forwarded = `${answer}\n\n-----Original Message-----\nFrom: Rostra`;
    for (const text of [gmail, gmailWrapped, outlook, outlookMarkdown, english, signed, forwarded]) expect(replyWithoutQuote(text)).toBe(answer);
    expect(replyWithoutQuote(`Première ligne\r\nDeuxième ligne`)).toBe('Première ligne\nDeuxième ligne');
  });

  it('la réponse du titulaire devient une idée retenue pour son compte', async () => {
    const replyAddress = weeklyReplyAddress(config, held, WEEK);
    const text = `${answer}\n\nLe lun. 7 déc. 2026 à 09:00, Rostra <noreply@rostra.pro> a écrit :\n> Votre question de la semaine`;
    const outcome = await processInboundEmail(db, media, config, mail({ from: emails.editor, recipients: [replyAddress.toUpperCase()], subject: 'Re: 3 posts à valider cette semaine', text }), new Date('2026-12-09T15:00:00Z'));
    expect(outcome.kind).toBe('idea');
    const idea = await asSystem(db, (trx) => trx.selectFrom('ideas').select(['title', 'details', 'status', 'workspace_id']).where('id', '=', outcome.kind === 'idea' ? outcome.id : '').executeTakeFirstOrThrow());
    expect(idea).toMatchObject({ title: questionFor(held, WEEK), status: 'kept', workspace_id: workspaceId });
    expect(idea.details).toContain(answer);
    expect(idea.details).not.toContain('a écrit');
    const prompt = await asSystem(db, (trx) => trx.selectFrom('weekly_prompts').select(['week', 'idea_id', 'answered_by']).where('account_id', '=', held).where('week', '=', WEEK).executeTakeFirstOrThrow());
    expect(prompt).toMatchObject({ idea_id: outcome.kind === 'idea' ? outcome.id : '', answered_by: people.editor });
  });

  it('refuse un autre expéditeur, une réponse vide, une question trop ancienne et une adresse altérée', async () => {
    const replyAddress = weeklyReplyAddress(config, held, WEEK);
    const reply = (overrides: Partial<InboundEmail>) => mail({ from: emails.editor, recipients: [replyAddress], text: answer, ...overrides });
    expect(await processInboundEmail(db, media, config, reply({ from: emails.contributor }), MONDAY)).toEqual({ kind: 'ignored', reason: 'expediteur_refuse' });
    expect(await processInboundEmail(db, media, config, reply({ from: emails.stranger }), MONDAY)).toEqual({ kind: 'ignored', reason: 'expediteur_refuse' });
    expect(await processInboundEmail(db, media, config, reply({ text: 'Merci !\n\n> 3 posts' }), MONDAY)).toEqual({ kind: 'ignored', reason: 'reponse_trop_courte' });
    expect(await processInboundEmail(db, media, config, reply({}), new Date('2027-01-08T08:00:00Z'))).toEqual({ kind: 'ignored', reason: 'question_expiree' });
    const forged = replyAddress.replace(/question-(.)/, (_, c: string) => `question-${c === 'a' ? 'b' : 'a'}`);
    expect(await processInboundEmail(db, media, config, reply({ recipients: [forged] }), MONDAY)).toEqual({ kind: 'ignored', reason: 'adresse_inconnue' });
  });
});
