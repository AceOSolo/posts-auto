import { describe, expect, it } from 'vitest';
import { FakeLinkedInPages, LinkedInPagesClient, connectionScopes } from './pages.ts';
import { FakeLinkedInStats, LinkedInStatsClient } from './stats.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function fetcher(handler: (url: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  const impl = (async (input: string | URL) => {
    urls.push(String(input));
    return handler(String(input));
  }) as unknown as typeof fetch;
  return { impl, urls };
}

describe('statistiques LinkedIn (SUI-03)', () => {
  it('post d’une page : statistiques de l’organisation (share ou ugcPost)', async () => {
    const f = fetcher(() => json({ elements: [{ totalShareStatistics: { impressionCount: 1200, likeCount: 30, commentCount: 4, shareCount: -1 } }] }));
    const stats = new LinkedInStatsClient({ apiVersion: '202610', fetch: f.impl });
    expect(await stats.postStats({ accessToken: 't', postUrn: 'urn:li:share:1', authorUrn: 'urn:li:organization:9' })).toEqual({ impressions: 1200, reactions: 30, comments: 4, shares: null });
    expect(f.urls[0]).toContain('shares=List(urn%3Ali%3Ashare%3A1)');
    await stats.postStats({ accessToken: 't', postUrn: 'urn:li:ugcPost:2', authorUrn: 'urn:li:organization:9' });
    expect(f.urls[1]).toContain('ugcPosts=List(');
    const empty = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({ elements: [] })).impl });
    expect(await empty.postStats({ accessToken: 't', postUrn: 'urn:li:share:1', authorUrn: 'urn:li:organization:9' })).toBeNull();
  });

  it('post d’un profil : une mesure par appel ; permission absente → indisponible', async () => {
    const counts: Record<string, number> = { IMPRESSION: 900, REACTION: 12, COMMENT: 3, RESHARE: 1 };
    const f = fetcher((url) => json({ elements: [{ count: counts[/queryType=(\w+)/.exec(url)?.[1] ?? ''] }] }));
    const stats = new LinkedInStatsClient({ apiVersion: '202610', fetch: f.impl });
    expect(await stats.postStats({ accessToken: 't', postUrn: 'urn:li:share:5', authorUrn: 'urn:li:person:x' })).toEqual({ impressions: 900, reactions: 12, comments: 3, shares: 1 });
    expect(f.urls[0]).toContain('entity=(share:');
    await stats.postStats({ accessToken: 't', postUrn: 'urn:li:ugcPost:5', authorUrn: 'urn:li:person:x' });
    expect(f.urls[4]).toContain('entity=(ugc:');
    const forbidden = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 403)).impl });
    expect(await forbidden.postStats({ accessToken: 't', postUrn: 'urn:li:share:5', authorUrn: 'urn:li:person:x' })).toBeNull();
  });

  it('abonnés d’une page ; panne de LinkedIn ou du réseau : erreur à réessayer', async () => {
    const stats = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({ firstDegreeSize: 4321 })).impl });
    expect(await stats.followers({ accessToken: 't', organizationUrn: 'urn:li:organization:9' })).toBe(4321);
    const unknown = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 404)).impl });
    expect(await unknown.followers({ accessToken: 't', organizationUrn: 'urn:li:organization:9' })).toBeNull();
    const down = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 503)).impl });
    await expect(down.followers({ accessToken: 't', organizationUrn: 'urn:li:organization:9' })).rejects.toMatchObject({ kind: 'server' });
    const offline = new LinkedInStatsClient({ apiVersion: '202610', fetch: (async () => Promise.reject(new Error('ETIMEDOUT'))) as unknown as typeof fetch });
    await expect(offline.followers({ accessToken: 't', organizationUrn: 'urn:li:organization:9' })).rejects.toMatchObject({ kind: 'network' });
  });

  it('M5 : chiffres d’un post de profil lus en direct (impressions, réactions)', async () => {
    const counts: Record<string, number> = { IMPRESSION: 640, REACTION: 9 };
    const f = fetcher((url) => json({ elements: [{ count: counts[/queryType=(\w+)/.exec(url)?.[1] ?? ''] }] }));
    const stats = new LinkedInStatsClient({ apiVersion: '202610', fetch: f.impl });
    expect(await stats.memberPostFigures({ accessToken: 't', postUrn: 'urn:li:ugcPost:7' })).toEqual({ impressions: 640, reactions: 9 });
    expect(f.urls).toHaveLength(2);
    expect(f.urls[0]).toContain('/rest/memberCreatorPostAnalytics?q=entity&entity=(ugc:urn%3Ali%3AugcPost%3A7)');
    expect(f.urls.join(' ')).toContain('aggregation=TOTAL');
    const forbidden = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 403)).impl });
    expect(await forbidden.memberPostFigures({ accessToken: 't', postUrn: 'urn:li:share:7' })).toBeNull();
  });

  it('M5 : total du profil sur une période (q=me) ; éléments additionnés, liste vide = 0', async () => {
    const f = fetcher((url) => (url.includes('MEMBERS_REACHED') ? json({ elements: [] }) : json({ elements: [{ count: 300 }, { count: 45 }] })));
    const stats = new LinkedInStatsClient({ apiVersion: '202610', fetch: f.impl });
    const totals = await stats.memberTotals({ accessToken: 't', from: new Date('2026-11-09T00:00:00Z'), to: new Date('2026-12-09T00:00:00Z') });
    expect(totals).toEqual({ impressions: 345, membersReached: 0 });
    expect(f.urls[0]).toContain('q=me&queryType=IMPRESSION&aggregation=TOTAL&dateRange=(start:(day:9,month:11,year:2026),end:(day:9,month:12,year:2026))');
    const forbidden = new LinkedInStatsClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 401)).impl });
    expect(await forbidden.memberTotals({ accessToken: 't', from: new Date(), to: new Date() })).toBeNull();
  });

  it('statistiques simulées : stables pour un même post', async () => {
    const fake = new FakeLinkedInStats();
    expect(await fake.postStats({ postUrn: 'urn:li:share:1' })).toEqual(await fake.postStats({ postUrn: 'urn:li:share:1' }));
    expect(await fake.followers({ organizationUrn: 'urn:li:organization:1' })).toBeGreaterThanOrEqual(500);
    const from = new Date('2026-11-09T00:00:00Z');
    const to = new Date('2026-12-09T00:00:00Z');
    const totals = await fake.memberTotals({ accessToken: 'a', from, to });
    expect(totals).toEqual(await fake.memberTotals({ accessToken: 'a', from, to }));
    expect(totals.membersReached).toBeLessThan(totals.impressions ?? 0);
  });
});

describe('pages d’entreprise (LNK-02, PUB-08)', () => {
  it('pages administrées : rôles puis noms, sans doublon', async () => {
    const f = fetcher((url) =>
      url.includes('organizationAcls')
        ? json({
            elements: [
              { role: 'ADMINISTRATOR', organization: 'urn:li:organization:1' },
              { role: 'CONTENT_ADMIN', organization: 'urn:li:organization:1' },
              { role: 'ADMINISTRATOR', organization: 'pas-une-urn' },
              { role: 'CONTENT_ADMIN', organizationTarget: 'urn:li:organization:2' },
              { role: 'ANALYST', organization: 'urn:li:organization:3' },
              { organization: 'urn:li:organization:4' },
            ],
          })
        : url.endsWith('/1')
          ? json({ localizedName: 'Secutop', vanityName: 'secutop' })
          : json({}, 403),
    );
    const pages = new LinkedInPagesClient({ apiVersion: '202610', fetch: f.impl });
    expect(await pages.administeredPages('t')).toEqual([
      { urn: 'urn:li:organization:1', name: 'Secutop', vanityName: 'secutop' },
      { urn: 'urn:li:organization:2', name: 'Page 2', vanityName: null },
    ]);
  });

  it('une seule liste de permissions, sans celle réservée à la publicité', () => {
    expect(connectionScopes(false)).toEqual(['openid', 'profile', 'w_member_social']);
    expect(connectionScopes(true)).toEqual(['openid', 'profile', 'w_member_social', 'w_organization_social', 'r_organization_social', 'rw_organization_admin', 'r_member_postAnalytics']);
    expect(connectionScopes(true)).not.toContain('r_organization_admin');
  });

  it('accès refusé ou erreur : message clair', async () => {
    const refused = new LinkedInPagesClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 403)).impl });
    await expect(refused.administeredPages('t')).rejects.toThrow(/Community Management API/);
    const broken = new LinkedInPagesClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 500)).impl });
    await expect(broken.administeredPages('t')).rejects.toThrow(/HTTP 500/);
  });

  it('recherche d’une page par son nom d’adresse (PUB-08)', async () => {
    const found = new LinkedInPagesClient({ apiVersion: '202610', fetch: fetcher(() => json({ elements: [{ id: 77, localizedName: 'Secutop' }] })).impl });
    expect(await found.lookupOrganization('t', 'secutop')).toEqual({ urn: 'urn:li:organization:77', name: 'Secutop' });
    const unnamed = new LinkedInPagesClient({ apiVersion: '202610', fetch: fetcher(() => json({ elements: [{ id: 78 }] })).impl });
    expect(await unnamed.lookupOrganization('t', 'acme')).toEqual({ urn: 'urn:li:organization:78', name: 'acme' });
    const none = new LinkedInPagesClient({ apiVersion: '202610', fetch: fetcher(() => json({ elements: [] })).impl });
    expect(await none.lookupOrganization('t', 'rien')).toBeNull();
    const refused = new LinkedInPagesClient({ apiVersion: '202610', fetch: fetcher(() => json({}, 403)).impl });
    expect(await refused.lookupOrganization('t', 'x')).toBeNull();
    const fake = new FakeLinkedInPages();
    expect(await fake.lookupOrganization('t', 'inconnue')).toBeNull();
    expect((await fake.lookupOrganization('t', 'ma-page'))?.name).toBe('Ma page');
  });
});
