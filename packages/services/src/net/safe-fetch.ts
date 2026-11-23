/**
 * Lecture d'une adresse web saisie par un client (flux RSS, site de l'entreprise).
 *
 * Sécurité (SSRF) : une adresse saisie par un client ne doit jamais permettre d'atteindre
 * le réseau interne de l'hébergement. Le contrôle porte sur l'adresse IP réellement
 * utilisée pour la connexion (résolveur personnalisé d'undici), à chaque redirection :
 * un nom qui changerait d'adresse entre deux résolutions ne passe pas non plus.
 * Ports 80 et 443 seulement, taille et durée bornées, 3 redirections au plus.
 */
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, fetch } from 'undici';

export const SAFE_FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const SAFE_FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

export type SafeFetchErrorCode = 'invalide' | 'interdite' | 'injoignable' | 'statut' | 'trop_volumineux' | 'vide' | 'redirections';

export class SafeFetchError extends Error {
  override readonly name = 'SafeFetchError';
  readonly code: SafeFetchErrorCode;
  readonly status: number | null;
  constructor(code: SafeFetchErrorCode, message: string, status: number | null = null) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Plage IPv4 privée, locale, réservée ou de multidiffusion (d'après ses deux premiers octets). */
function isForbiddenIpv4(a: number, b: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Les 16 octets d'une adresse IPv6, quelle que soit sa notation ; null si elle est invalide. */
function ipv6Bytes(address: string): number[] | null {
  const bare = address.split('%')[0] ?? '';
  if (isIP(bare) !== 6) return null;
  const lastColon = bare.lastIndexOf(':');
  const tail = bare.slice(lastColon + 1);
  let text = bare;
  if (tail.includes('.')) {
    const [a = 0, b = 0, c = 0, d = 0] = tail.split('.').map(Number);
    text = `${bare.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const groupsOf = (part: string | undefined) => (part === undefined || part === '' ? [] : part.split(':').map((group) => Number.parseInt(group, 16)));
  const [head, rest] = text.split('::');
  const left = groupsOf(head);
  const right = groupsOf(rest);
  const groups = [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  return groups.flatMap((group) => [group >> 8, group & 0xff]);
}

/**
 * Adresse privée, locale, réservée ou de multidiffusion : jamais contactée.
 * En IPv6, seules les adresses publiques (2000::/3) passent, et une IPv4 embarquée
 * (::ffff:0:0/96, NAT64, 6to4) est jugée comme l'IPv4 qu'elle désigne.
 */
export function isForbiddenAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    return isForbiddenIpv4(a, b);
  }
  const bytes = ipv6Bytes(address);
  if (bytes === null) return true;
  const at = (index: number) => bytes[index] ?? 0;
  const zeros = (from: number, to: number) => bytes.slice(from, to).every((byte) => byte === 0);
  if (zeros(0, 10) && at(10) === 0xff && at(11) === 0xff) return isForbiddenIpv4(at(12), at(13));
  if (at(0) === 0 && at(1) === 0x64 && at(2) === 0xff && at(3) === 0x9b && zeros(4, 12)) return isForbiddenIpv4(at(12), at(13));
  if (at(0) === 0x20 && at(1) === 0x02) return isForbiddenIpv4(at(2), at(3));
  // Teredo (2001::/32) et documentation (2001:db8::/32).
  if (at(0) === 0x20 && at(1) === 0x01 && ((at(2) === 0 && at(3) === 0) || (at(2) === 0x0d && at(3) === 0xb8))) return true;
  return (at(0) & 0xe0) !== 0x20;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void;

/** Résolveur utilisé pour la connexion elle-même : refuse toute adresse interdite. */
function safeLookup(hostname: string, options: { all?: boolean } & Record<string, unknown>, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    const list = addresses as { address: string; family: number }[];
    if (list.length === 0 || list.some((a) => isForbiddenAddress(a.address))) {
      return callback(Object.assign(new Error(`Adresse interdite pour ${hostname}`), { code: 'EFORBIDDEN' }), []);
    }
    if (options.all) return callback(null, list);
    const first = list[0] as { address: string; family: number };
    return callback(null, first.address, first.family);
  });
}

const agent = new Agent({ connect: { lookup: safeLookup as never, timeout: SAFE_FETCH_TIMEOUT_MS } });

/** Adresse publique http(s) ; lève SafeFetchError sinon. */
export function checkPublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError('invalide', 'Adresse invalide.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SafeFetchError('invalide', 'Seules les adresses http et https sont acceptées.');
  if (url.port !== '' && url.port !== '80' && url.port !== '443') throw new SafeFetchError('invalide', 'Port non autorisé.');
  if (url.username !== '' || url.password !== '') throw new SafeFetchError('invalide', 'Adresse avec identifiants refusée.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 && isForbiddenAddress(host)) throw new SafeFetchError('interdite', 'Adresse interdite.');
  return url;
}

export interface SafeFetchOptions {
  readonly accept: string;
  readonly userAgent: string;
  readonly maxBytes?: number;
}

/** Télécharge un texte en respectant les limites ; lève SafeFetchError sinon. */
export async function safeFetchText(raw: string, options: SafeFetchOptions): Promise<{ readonly text: string; readonly url: string }> {
  const { bytes, url } = await safeFetchBytes(raw, options);
  return { text: Buffer.from(bytes).toString('utf8'), url };
}

/** Télécharge un contenu (texte ou image) en respectant les mêmes limites. */
export async function safeFetchBytes(raw: string, options: SafeFetchOptions): Promise<{ readonly bytes: Uint8Array; readonly url: string; readonly contentType: string | null }> {
  const maxBytes = options.maxBytes ?? SAFE_FETCH_MAX_BYTES;
  let url = checkPublicUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response;
    try {
      response = await fetch(url, {
        dispatcher: agent,
        redirect: 'manual',
        signal: AbortSignal.timeout(SAFE_FETCH_TIMEOUT_MS),
        headers: { accept: options.accept, 'user-agent': options.userAgent },
      });
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause;
      throw cause?.code === 'EFORBIDDEN' ? new SafeFetchError('interdite', 'Adresse interdite.') : new SafeFetchError('injoignable', 'Adresse injoignable.');
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) throw new SafeFetchError('invalide', 'Redirection sans destination.');
      url = checkPublicUrl(new URL(location, url).toString());
      continue;
    }
    if (!response.ok) throw new SafeFetchError('statut', `Le serveur répond ${response.status}.`, response.status);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > maxBytes) throw new SafeFetchError('trop_volumineux', 'Contenu trop volumineux.');
    const reader = response.body?.getReader();
    if (!reader) throw new SafeFetchError('vide', 'Contenu vide.');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new SafeFetchError('trop_volumineux', 'Contenu trop volumineux.');
      }
      chunks.push(value);
    }
    return { bytes: new Uint8Array(Buffer.concat(chunks)), url: url.toString(), contentType: response.headers.get('content-type') };
  }
  throw new SafeFetchError('redirections', 'Trop de redirections.');
}

/** Texte brut d'un contenu HTML : balises retirées, espaces réduits, `max` caractères au plus. */
export function plainText(html: string, max = 5000): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|section|article|header|footer|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;|&rsquo;/g, '’')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n')
    .slice(0, max);
}
