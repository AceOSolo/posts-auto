/**
 * Client HTTP LinkedIn, testé contre un faux serveur (fetch remplacé) : forme exacte des
 * requêtes, et classification des pannes selon que le post a pu être créé ou non.
 */
import { describe, expect, it } from 'vitest';
import { type PublishRequest, LinkedInHttpClient, MEDIA_PROCESSING_CODE } from './client.ts';
import { LinkedInError, describeForUser } from './errors.ts';

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = ((call: Recorded) => Response | Promise<Response>) | Response;

function fakeServer(...handlers: Handler[]) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const raw = init?.body;
    const body = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const call = { url: String(input), method: init?.method ?? 'GET', headers, body };
    calls.push(call);
    const handler = handlers[calls.length - 1];
    if (handler === undefined) throw new Error(`Appel inattendu : ${call.method} ${call.url}`);
    return typeof handler === 'function' ? handler(call) : handler;
  }) as typeof fetch;
  return { calls, fetchImpl, client: new LinkedInHttpClient({ apiVersion: '202610', fetch: fetchImpl, sleep: async () => {}, mediaWaitMs: 50 }) };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const created = (urn: string) => new Response(null, { status: 201, headers: { 'x-restli-id': urn } });
const initUpload = (n: number) =>
  json(200, { value: { uploadUrl: `https://upload.example/${n}`, image: `urn:li:image:IMG${n}` } });
const uploaded = () => new Response(null, { status: 201 });
const networkError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: { code } });

const png = (n: number) => ({ bytes: new Uint8Array([n]), mime: 'image/png' as const, altText: `Photo ${n}` });
const request = (images = 0): PublishRequest => ({
  authorUrn: 'urn:li:person:abc123',
  text: 'Trois réflexes (à garder) :\n* aérer',
  images: Array.from({ length: images }, (_, i) => png(i + 1)),
});

async function failureOf(promise: Promise<unknown>): Promise<LinkedInError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof LinkedInError)) throw new Error(`LinkedInError attendue, reçu : ${String(error)}`);
  return error;
}

describe('publication d’un post', () => {
  it('texte seul : en-têtes versionnés, texte échappé, URL du post', async () => {
    const { calls, client } = fakeServer(() => created('urn:li:share:1'));
    const result = await client.publish('TOKEN', request());
    expect(result).toEqual({ postUrn: 'urn:li:share:1', url: 'https://www.linkedin.com/feed/update/urn:li:share:1/' });
    expect(calls[0]).toMatchObject({
      url: 'https://api.linkedin.com/rest/posts',
      method: 'POST',
      headers: { authorization: 'Bearer TOKEN', 'linkedin-version': '202610', 'x-restli-protocol-version': '2.0.0' },
      body: {
        author: 'urn:li:person:abc123',
        commentary: 'Trois réflexes \\(à garder\\) :\n\\* aérer',
        visibility: 'PUBLIC',
        lifecycleState: 'PUBLISHED',
        distribution: { feedDistribution: 'MAIN_FEED' },
      },
    });
    expect(calls[0]?.body).not.toHaveProperty('content');
  });

  it('une image : envoi préalable de l’image, puis post « media »', async () => {
    const { calls, client } = fakeServer(initUpload(1), uploaded, () => created('urn:li:share:2'));
    await client.publish('TOKEN', request(1));
    expect(calls[0]).toMatchObject({
      url: 'https://api.linkedin.com/rest/images?action=initializeUpload',
      body: { initializeUploadRequest: { owner: 'urn:li:person:abc123' } },
    });
    expect(calls[1]).toMatchObject({ url: 'https://upload.example/1', method: 'PUT', headers: { 'content-type': 'image/png' } });
    expect(calls[2]?.body).toMatchObject({ content: { media: { id: 'urn:li:image:IMG1', altText: 'Photo 1' } } });
  });

  it('trois images : post « multiImage » dans l’ordre choisi (REC-05)', async () => {
    const { calls, client } = fakeServer(initUpload(1), uploaded, initUpload(2), uploaded, initUpload(3), uploaded, () =>
      created('urn:li:ugcPost:3'),
    );
    await client.publish('TOKEN', request(3));
    expect(calls[6]?.body).toMatchObject({
      content: { multiImage: { images: [{ id: 'urn:li:image:IMG1' }, { id: 'urn:li:image:IMG2' }, { id: 'urn:li:image:IMG3' }] } },
    });
  });

  it('refuse avant tout appel un texte vide, trop long, ou un auteur invalide', async () => {
    const { calls, client } = fakeServer();
    for (const bad of [
      { ...request(), text: '   ' },
      { ...request(), text: 'x'.repeat(3001) },
      { ...request(), authorUrn: 'jp' },
    ]) {
      expect((await failureOf(client.publish('TOKEN', bad))).kind).toBe('invalid');
    }
    expect(calls).toHaveLength(0);
  });
});

describe('traitement des médias par LinkedIn', () => {
  const pageRequest = (images = 1) => ({ ...request(images), authorUrn: 'urn:li:organization:42' });
  const documentRequest = () => ({ ...request(), document: { bytes: new Uint8Array([1]), title: 'Carrousel' } });
  const initDocument = () => json(200, { value: { uploadUrl: 'https://upload.example/doc', document: 'urn:li:document:DOC1' } });

  it('page : attend que l’image soit disponible avant de créer le post', async () => {
    const { calls, client } = fakeServer(initUpload(1), uploaded, json(200, { status: 'PROCESSING' }), json(200, { status: 'AVAILABLE' }), () => created('urn:li:share:9'));
    await client.publish('TOKEN', pageRequest());
    expect(calls[2]).toMatchObject({ method: 'GET', url: 'https://api.linkedin.com/rest/images/urn%3Ali%3Aimage%3AIMG1' });
    expect(calls[4]).toMatchObject({ method: 'POST', url: 'https://api.linkedin.com/rest/posts' });
  });

  it('document : attend qu’il soit disponible avant de créer le post', async () => {
    const { calls, client } = fakeServer(initDocument(), uploaded, json(200, { status: 'WAITING_UPLOAD' }), json(200, { status: 'AVAILABLE' }), () => created('urn:li:share:10'));
    await client.publish('TOKEN', documentRequest());
    expect(calls[2]?.url).toBe('https://api.linkedin.com/rest/documents/urn%3Ali%3Adocument%3ADOC1');
    expect(calls[4]?.body).toMatchObject({ content: { media: { id: 'urn:li:document:DOC1', title: 'Carrousel' } } });
  });

  it('profil : ne tente pas de relire l’image, interdit à son jeton', async () => {
    const { calls, client } = fakeServer(initUpload(1), uploaded, () => created('urn:li:share:11'));
    await client.publish('TOKEN', request(1));
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
  });

  it('relais (M10) : reshareContext vers le post parent, sans média', async () => {
    const { calls, client } = fakeServer(() => created('urn:li:share:13'));
    await client.publish('TOKEN', { ...request(0), reshareOf: 'urn:li:share:7000' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({ reshareContext: { parent: 'urn:li:share:7000' } });
    expect((calls[0]?.body as Record<string, unknown>)['content']).toBeUndefined();
    expect((await failureOf(client.publish('TOKEN', { ...request(1), reshareOf: 'urn:li:share:7000' }))).kind).toBe('invalid');
    expect((await failureOf(client.publish('TOKEN', { ...request(0), reshareOf: 'https://linkedin.com/x' }))).kind).toBe('invalid');
  });

  it('vidéo (M4) : envoi en parties, ETag dans l’ordre, attente du traitement, puis le post', async () => {
    const bytes = new Uint8Array(200 * 1024).map((_, i) => i % 251);
    const initVideo = json(200, {
      value: {
        video: 'urn:li:video:V1',
        uploadToken: 'TOK',
        uploadInstructions: [
          { uploadUrl: 'https://upload.example/v1', firstByte: 0, lastByte: 99_999 },
          { uploadUrl: 'https://upload.example/v2', firstByte: 100_000, lastByte: bytes.length - 1 },
        ],
      },
    });
    const part = (etag: string) => new Response(null, { status: 200, headers: { etag } });
    const { calls, client } = fakeServer(initVideo, part('"e1"'), part('"e2"'), json(200, {}), json(200, { status: 'PROCESSING' }), json(200, { status: 'AVAILABLE' }), () => created('urn:li:share:20'));
    await client.publish('TOKEN', { ...request(0), video: { bytes, title: 'Chantier de Lyon' } });
    expect(calls[0]?.body).toMatchObject({ initializeUploadRequest: { owner: 'urn:li:person:abc123', fileSizeBytes: bytes.length } });
    expect((calls[1]?.body as Uint8Array).length).toBe(100_000);
    expect((calls[2]?.body as Uint8Array).length).toBe(bytes.length - 100_000);
    expect(calls[3]?.body).toEqual({ finalizeUploadRequest: { video: 'urn:li:video:V1', uploadToken: 'TOK', uploadedPartIds: ['"e1"', '"e2"'] } });
    expect(calls[4]?.url).toBe('https://api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3AV1');
    expect(calls[6]?.body).toMatchObject({ content: { media: { id: 'urn:li:video:V1', title: 'Chantier de Lyon' } } });
  });

  describe('vidéo : renvoi évité, attente bornée (revue du 10/12)', () => {
    const bytes = new Uint8Array(200 * 1024);
    const initVideo = () =>
      json(200, { value: { video: 'urn:li:video:V2', uploadToken: 'TOK', uploadInstructions: [{ uploadUrl: 'https://upload.example/v', firstByte: 0, lastByte: bytes.length - 1 }] } });
    const part = () => new Response(null, { status: 200, headers: { etag: '"e"' } });
    // Horloge simulée : chaque pause avance le temps.
    const clocked = (fetchImpl: typeof fetch, start = 1_000_000) => {
      let t = start;
      return new LinkedInHttpClient({ apiVersion: '202610', fetch: fetchImpl, mediaWaitMs: 50, videoWaitMs: 90_000, now: () => t, sleep: async (ms) => void (t += ms) });
    };

    it('toujours en traitement après 90 s : le post n’est pas créé, l’identifiant est gardé pour l’essai suivant', async () => {
      const processing = () => json(200, { status: 'PROCESSING' });
      const { calls, fetchImpl } = fakeServer(initVideo(), part(), json(200, {}), ...Array.from({ length: 80 }, processing));
      const kept: string[] = [];
      const error = await failureOf(clocked(fetchImpl).publish('TOKEN', { ...request(0), video: { bytes, onUploaded: async (urn) => void kept.push(urn) } }));
      expect(error).toMatchObject({ code: MEDIA_PROCESSING_CODE, outcome: 'not_created' });
      expect(error.retryable).toBe(true);
      expect(kept).toEqual(['urn:li:video:V2']);
      expect(calls.some((c) => c.url.endsWith('/posts'))).toBe(false);
    });

    it('essai suivant : la vidéo déjà envoyée n’est pas renvoyée', async () => {
      const { calls, fetchImpl } = fakeServer(json(200, { status: 'AVAILABLE' }), () => created('urn:li:share:21'));
      const client = clocked(fetchImpl);
      await client.publish('TOKEN', { ...request(0), video: { bytes, uploaded: { urn: 'urn:li:video:V2', at: new Date(1_000_000 - 60_000) } } });
      expect(calls.map((c) => c.url)).toEqual(['https://api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3AV2', 'https://api.linkedin.com/rest/posts']);
    });

    it('profil (état illisible) : pas de post juste après l’envoi, puis créé trois minutes après', async () => {
      const { calls, fetchImpl } = fakeServer(initVideo(), part(), json(200, {}), json(403, { message: 'Not enough permissions' }));
      expect((await failureOf(clocked(fetchImpl).publish('TOKEN', { ...request(0), video: { bytes } }))).code).toBe(MEDIA_PROCESSING_CODE);
      expect(calls.some((c) => c.url.endsWith('/posts'))).toBe(false);

      const later = fakeServer(json(403, { message: 'Not enough permissions' }), () => created('urn:li:share:22'));
      await clocked(later.fetchImpl).publish('TOKEN', { ...request(0), video: { bytes, uploaded: { urn: 'urn:li:video:V2', at: new Date(1_000_000 - 4 * 60_000) } } });
      expect(later.calls.at(-1)?.url).toBe('https://api.linkedin.com/rest/posts');
    });
  });

  it('vidéo trop petite, ou avec des images : refusée avant tout appel', async () => {
    const { calls, client } = fakeServer();
    expect((await failureOf(client.publish('TOKEN', { ...request(0), video: { bytes: new Uint8Array(10) } }))).kind).toBe('invalid');
    expect((await failureOf(client.publish('TOKEN', { ...request(1), video: { bytes: new Uint8Array(100 * 1024) } }))).kind).toBe('invalid');
    expect(calls).toHaveLength(0);
  });

  it('sondage (M4) : question, réponses et durée ; limites contrôlées', async () => {
    const poll = { question: 'Quel réflexe oubliez-vous le plus ?', options: ['Aérer', 'Ranger', 'Signaler'], duration: 'SEVEN_DAYS' as const };
    const { calls, client } = fakeServer(() => created('urn:li:share:21'));
    await client.publish('TOKEN', { ...request(0), poll });
    expect(calls[0]?.body).toMatchObject({
      content: { poll: { question: poll.question, options: [{ text: 'Aérer' }, { text: 'Ranger' }, { text: 'Signaler' }], settings: { duration: 'SEVEN_DAYS' } } },
    });
    for (const bad of [
      { ...poll, options: ['Seule'] },
      { ...poll, options: ['a', 'b', 'c', 'd', 'e'] },
      { ...poll, options: ['x'.repeat(31), 'b'] },
      { ...poll, question: 'q'.repeat(141) },
    ]) {
      expect((await failureOf(client.publish('TOKEN', { ...request(0), poll: bad }))).kind).toBe('invalid');
    }
    expect((await failureOf(client.publish('TOKEN', { ...request(1), poll }))).kind).toBe('invalid');
    expect(calls).toHaveLength(1);
  });

  it('état illisible (403) : la publication continue', async () => {
    const { calls, client } = fakeServer(initDocument(), uploaded, json(403, { message: 'forbidden' }), () => created('urn:li:share:12'));
    await expect(client.publish('TOKEN', documentRequest())).resolves.toMatchObject({ postUrn: 'urn:li:share:12' });
    expect(calls).toHaveLength(4);
  });

  it('traitement en échec : refus définitif, aucun post créé', async () => {
    const { calls, client } = fakeServer(initUpload(1), uploaded, json(200, { status: 'PROCESSING_FAILED' }));
    expect(await failureOf(client.publish('TOKEN', pageRequest()))).toMatchObject({ kind: 'invalid', code: 'PROCESSING_FAILED', outcome: 'not_created', retryable: false });
    expect(calls).toHaveLength(3);
  });

  it('traitement trop long : nouvel essai possible, aucun post créé', async () => {
    const processing = () => json(200, { status: 'PROCESSING' });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('initializeUpload')) return initUpload(1);
      if (init?.method === 'PUT') return uploaded();
      if (url.includes('/rest/images/')) return processing();
      throw new Error(`Appel inattendu : ${url}`);
    }) as typeof fetch;
    const client = new LinkedInHttpClient({ apiVersion: '202610', fetch: fetchImpl, sleep: async () => {}, mediaWaitMs: 0 });
    expect(await failureOf(client.publish('TOKEN', pageRequest()))).toMatchObject({ kind: 'server', outcome: 'not_created', retryable: true });
  });

  it('refus 4xx de la création car le média n’est pas prêt : nouvel essai', async () => {
    const { client } = fakeServer(initUpload(1), uploaded, () => json(422, { message: 'Image asset is still processing', code: 'INVALID_CONTENT' }));
    expect(await failureOf(client.publish('TOKEN', request(1)))).toMatchObject({ kind: 'conflict', outcome: 'not_created', retryable: true, status: 422 });
  });

  it('un autre refus 4xx avec image reste définitif', async () => {
    const { client } = fakeServer(initUpload(1), uploaded, () => json(422, { message: 'Commentary is too long', code: 'FIELD_LENGTH_TOO_LONG' }));
    const error = await failureOf(client.publish('TOKEN', request(1)));
    expect(error).toMatchObject({ kind: 'invalid', retryable: false });
    expect(describeForUser(error)).toMatch(/trop long/);
  });
});

describe('pannes : le post a-t-il pu être créé ?', () => {
  it('connexion refusée à la création : pas créé, nouvel essai possible (REC-08)', async () => {
    const { client } = fakeServer(() => {
      throw networkError('ECONNREFUSED');
    });
    const error = await failureOf(client.publish('TOKEN', request()));
    expect(error).toMatchObject({ kind: 'network', outcome: 'not_created', phase: 'post_create' });
    expect(error.retryable).toBe(true);
  });

  it('coupure après l’envoi de la création : issue incertaine, aucun nouvel essai automatique', async () => {
    const { client } = fakeServer(() => {
      throw networkError('ECONNRESET');
    });
    const error = await failureOf(client.publish('TOKEN', request()));
    expect(error).toMatchObject({ outcome: 'unknown', retryable: false });
    expect(describeForUser(error)).toMatch(/Vérifiez sur LinkedIn avant de réessayer/);
  });

  it('délai dépassé à la création : issue incertaine', async () => {
    const { client } = fakeServer(() => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    });
    expect(await failureOf(client.publish('TOKEN', request()))).toMatchObject({ outcome: 'unknown' });
  });

  it('toute panne pendant l’envoi des images est sans risque : le post n’existe pas encore', async () => {
    const { client } = fakeServer(initUpload(1), () => {
      throw networkError('ECONNRESET');
    });
    const error = await failureOf(client.publish('TOKEN', request(1)));
    expect(error).toMatchObject({ phase: 'image_upload', outcome: 'not_created', retryable: true });
  });

  it.each([
    [503, 'server', 'not_created', true],
    [429, 'rate_limit', 'not_created', true],
    [409, 'conflict', 'not_created', true],
    [500, 'server', 'unknown', false],
    [502, 'server', 'unknown', false],
    [504, 'server', 'unknown', false],
    [401, 'auth', 'not_created', false],
    [403, 'permission', 'not_created', false],
    [422, 'invalid', 'not_created', false],
  ] as const)('HTTP %i à la création → %s, %s, nouvel essai : %s', async (status, kind, outcome, retryable) => {
    const { client } = fakeServer(() => json(status, { message: 'X', code: 'CODE' }));
    expect(await failureOf(client.publish('TOKEN', request()))).toMatchObject({ kind, outcome, retryable, status, code: 'CODE' });
  });

  it('réponse 201 sans identifiant : issue incertaine', async () => {
    const { client } = fakeServer(() => new Response(null, { status: 201 }));
    expect(await failureOf(client.publish('TOKEN', request()))).toMatchObject({ outcome: 'unknown' });
  });

  it('traduit chaque cas pour le titulaire', () => {
    const make = (kind: LinkedInError['kind']) =>
      new LinkedInError({ kind, phase: 'post_create', outcome: 'not_created', message: 'x' });
    expect(describeForUser(make('auth'))).toMatch(/reconnectez le compte/);
    expect(describeForUser(make('permission'))).toMatch(/droits/);
    expect(describeForUser(make('invalid'))).toMatch(/refusé le contenu/);
    expect(describeForUser(make('rate_limit'))).toMatch(/limite/);
    expect(describeForUser(make('server'))).toMatch(/indisponible/);
    expect(describeForUser(make('network'))).toMatch(/injoignable/);
  });
});
