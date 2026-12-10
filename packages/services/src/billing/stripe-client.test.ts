/** Client Stripe par l'API REST (FAC-01, FAC-02, FAC-05) et traduction des événements. */
import { describe, expect, it } from 'vitest';
import { BillingError, FakeBilling, STRIPE_API_VERSION, StripeBilling, parseStripeEvent } from './stripe.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function stripe(handler: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; body: string; version: string | null }[] = [];
  const impl = (async (input: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(input), body: String(init.body ?? ''), version: new Headers(init.headers).get('stripe-version') });
    return handler(String(input), init);
  }) as unknown as typeof fetch;
  return { client: new StripeBilling({ secretKey: 'sk_test', fetch: impl }), calls };
}

describe('client Stripe', () => {
  it('client, paiement d’abonnement (carte + SEPA, TVA, codes promo) et de pack', async () => {
    const { client, calls } = stripe((url) => (url.endsWith('/v1/customers') ? json({ id: 'cus_1' }) : json({ url: 'https://checkout.stripe.test/s' })));
    expect(await client.createCustomer({ email: 'a@b.fr', name: 'Acme', orgId: 'o' })).toBe('cus_1');
    const request = { customerId: 'cus_1', priceId: 'price_1', quantity: 3, successUrl: 'https://app/ok', cancelUrl: 'https://app/ko', metadata: { org_id: 'o' } };
    expect(await client.createCheckout({ ...request, mode: 'subscription' })).toEqual({ url: 'https://checkout.stripe.test/s' });
    const subscription = decodeURIComponent(calls[1]?.body ?? '');
    // Depuis la version 2026-09-30.endive, « payment_method_types » renvoie une erreur 400.
    expect(subscription).toContain('allowed_payment_method_types[1]=sepa_debit');
    expect(subscription).not.toMatch(/(^|&)payment_method_types/);
    expect(subscription).toContain('allow_promotion_codes=true');
    expect(subscription).toContain('automatic_tax[enabled]=true');
    expect(subscription).toContain('subscription_data[metadata][org_id]=o');
    await client.createCheckout({ ...request, mode: 'payment' });
    const pack = decodeURIComponent(calls[2]?.body ?? '');
    expect(pack).toContain('invoice_creation[enabled]=true');
    expect(pack).not.toContain('sepa_debit');
    expect(calls.every((call) => call.version === STRIPE_API_VERSION)).toBe(true);
  });

  it('mois offert (M15) : coupon d’un mois hors taxes, une fois, ajouté aux remises en place', async () => {
    const keys: (string | null)[] = [];
    const { client, calls } = stripe((url, init) => {
      keys.push(new Headers(init.headers).get('idempotency-key'));
      if (url.endsWith('/v1/coupons')) return json({ id: 'co_1' });
      return json({
        id: 'sub_1',
        items: { data: [{ quantity: 3, price: { unit_amount: 4_900, currency: 'eur', recurring: { interval: 'month' } } }] },
        discounts: [{ id: 'di_promo', source: { coupon: 'co_promo' } }],
      });
    });
    expect(await client.grantFreeMonth({ subscriptionId: 'sub_1', reference: 'parrainage-1-parrain' })).toBe('co_1');
    expect(calls[0]?.url).toContain('/v1/subscriptions/sub_1?expand[]=discounts');
    const coupon = decodeURIComponent(calls[1]?.body ?? '');
    expect(coupon).toContain('amount_off=14700');
    expect(coupon).toContain('duration=once');
    expect(coupon).toContain('max_redemptions=1');
    const update = decodeURIComponent(calls[2]?.body ?? '');
    expect(update).toContain('discounts[0][discount]=di_promo');
    expect(update).toContain('discounts[1][coupon]=co_1');
    expect(update).toContain('proration_behavior=none');
    expect(keys).toEqual([null, 'parrainage-1-parrain-coupon', 'parrainage-1-parrain-remise']);

    // Abonnement annuel : un douzième ; coupon déjà posé (reprise) : rien de plus.
    const yearly = stripe((url) =>
      url.endsWith('/v1/coupons')
        ? json({ id: 'co_2' })
        : json({ id: 'sub_2', items: { data: [{ quantity: 1, price: { unit_amount: 46_800, currency: 'eur', recurring: { interval: 'year' } } }] }, discounts: [{ id: 'di_2', coupon: { id: 'co_2' } }] }),
    );
    expect(await yearly.client.grantFreeMonth({ subscriptionId: 'sub_2', reference: 'r' })).toBe('co_2');
    expect(decodeURIComponent(yearly.calls[1]?.body ?? '')).toContain('amount_off=3900');
    expect(yearly.calls).toHaveLength(2);

    const tiered = stripe(() => json({ id: 'sub_3', items: { data: [{ quantity: 1, price: { unit_amount: null } }] } }));
    await expect(tiered.client.grantFreeMonth({ subscriptionId: 'sub_3', reference: 'r' })).rejects.toBeInstanceOf(BillingError);
  });

  it('abonnements ouverts d’un client : terminés écartés, toutes les pages lues', async () => {
    const { client, calls } = stripe((url) =>
      url.includes('starting_after=sub_2')
        ? json({ has_more: false, data: [{ id: 'sub_3', status: 'incomplete', items: { data: [{ current_period_end: 1_900_000_000 }] } }] })
        : json({
            has_more: true,
            data: [
              { id: 'sub_1', status: 'canceled' },
              { id: 'sub_0', status: 'incomplete_expired' },
              { id: 'sub_2', status: 'trialing', cancel_at_period_end: true, current_period_end: 1_800_000_000 },
            ],
          }),
    );
    expect(await client.openSubscriptions('cus_1')).toEqual([
      { id: 'sub_2', status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: new Date(1_800_000_000_000) },
      { id: 'sub_3', status: 'incomplete', cancelAtPeriodEnd: false, currentPeriodEnd: new Date(1_900_000_000_000) },
    ]);
    expect(calls[0]?.url).toContain('customer=cus_1');
    expect(calls[0]?.url).toContain('status=all');
  });

  it('annulation : immédiate, sans effet sur un abonnement déjà terminé ou inconnu, en échec si Stripe refuse', async () => {
    const methods: string[] = [];
    const running = stripe((_url, init) => {
      methods.push(String(init.method));
      return json({ id: 'sub_1', status: init.method === 'DELETE' ? 'canceled' : 'active' });
    });
    await running.client.cancelSubscription('sub_1');
    expect(methods).toEqual(['GET', 'DELETE']);
    expect(running.calls[1]?.url).toBe('https://api.stripe.com/v1/subscriptions/sub_1');

    for (const response of [() => json({ id: 'sub_1', status: 'canceled' }), () => json({ error: { message: 'No such subscription' } }, 404)]) {
      const done = stripe(response);
      await done.client.cancelSubscription('sub_1');
      expect(done.calls).toHaveLength(1);
    }

    const refused = stripe((_url, init) => (init.method === 'DELETE' ? json({ error: { message: 'Refus' } }, 402) : json({ id: 'sub_1', status: 'active' })));
    await expect(refused.client.cancelSubscription('sub_1')).rejects.toBeInstanceOf(BillingError);
    const down = stripe(() => json({ error: { message: 'Panne' } }, 500));
    await expect(down.client.cancelSubscription('sub_1')).rejects.toBeInstanceOf(BillingError);
  });

  it('portail, quantité au prorata ou non, refus et panne', async () => {
    const { client, calls } = stripe((url) =>
      url.includes('billing_portal') ? json({ url: 'https://portal.stripe.test' }) : url.includes('/v1/subscriptions/') ? json({ items: { data: [{ id: 'si_1' }] } }) : json({}),
    );
    expect(await client.createPortal({ customerId: 'cus_1', returnUrl: 'https://app' })).toEqual({ url: 'https://portal.stripe.test' });
    await client.updateQuantity({ subscriptionId: 'sub_1', quantity: 4, prorate: true });
    expect(decodeURIComponent(calls.at(-1)?.body ?? '')).toBe('quantity=4&proration_behavior=create_prorations');
    await client.updateQuantity({ subscriptionId: 'sub_1', quantity: 2, prorate: false });
    expect(decodeURIComponent(calls.at(-1)?.body ?? '')).toContain('proration_behavior=none');

    await client.updateCustomerEmail({ customerId: 'cus_1', email: 'nouvelle@exemple.test' });
    expect(calls.at(-1)?.url).toBe('https://api.stripe.com/v1/customers/cus_1');
    expect(decodeURIComponent(calls.at(-1)?.body ?? '')).toBe('email=nouvelle@exemple.test');

    const empty = stripe(() => json({ items: { data: [] } }));
    await expect(empty.client.updateQuantity({ subscriptionId: 's', quantity: 1, prorate: false })).rejects.toThrow(/sans ligne/);
    const noUrl = stripe(() => json({}));
    await expect(noUrl.client.createCheckout({ mode: 'payment', customerId: 'c', priceId: 'p', quantity: 1, successUrl: 'a', cancelUrl: 'b', metadata: {} })).rejects.toThrow(/adresse de paiement/);
    const refused = stripe(() => json({ error: { message: 'No such price' } }, 400));
    await expect(refused.client.createCustomer({ email: 'a', name: 'b', orgId: 'c' })).rejects.toThrow(/No such price/);
    const bare = stripe(() => new Response('oups', { status: 500 }));
    await expect(bare.client.createCustomer({ email: 'a', name: 'b', orgId: 'c' })).rejects.toThrow(/HTTP 500/);
    const offline = new StripeBilling({ secretKey: 'k', fetch: (async () => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch });
    await expect(offline.createPortal({ customerId: 'c', returnUrl: 'r' })).rejects.toBeInstanceOf(BillingError);
  });

  it('paiement simulé : adresses de l’application', async () => {
    const fake = new FakeBilling('https://app.test/');
    expect(await fake.createCustomer({ orgId: '12345678-aaaa' })).toBe('cus_sim_12345678aaaa');
    expect((await fake.createPortal({ customerId: 'cus', returnUrl: 'https://app.test/abonnement/x' })).url).toMatch(/^https:\/\/app\.test\/abonnement\/simulation\?mode=portail/);
  });
});

describe('événements Stripe', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const sub = (type: string, object: Record<string, unknown>) => parseStripeEvent({ id: 'evt', type, data: { object } });

  it('période sur l’abonnement ou sur sa ligne ; statuts traduits ; résiliation', () => {
    const base = { id: 'sub_1', customer: 'cus_1', metadata: { org_id: ORG }, items: { data: [{ price: { id: 'p' } }] } };
    expect(sub('customer.subscription.created', { ...base, status: 'active', current_period_start: 1, current_period_end: 2 })).toMatchObject({
      status: 'active',
      quantity: 1,
      interval: 'month',
      cancelAtPeriodEnd: false,
    });
    expect(sub('customer.subscription.updated', { ...base, status: 'past_due', current_period_start: 1, current_period_end: 2 })).toMatchObject({ status: 'past_due' });
    expect(sub('customer.subscription.updated', { ...base, status: 'paused', current_period_start: 1, current_period_end: 2 })).toMatchObject({ status: 'unpaid' });
    expect(sub('customer.subscription.updated', { ...base, status: 'inconnu', current_period_start: 1, current_period_end: 2 })).toMatchObject({ status: 'incomplete' });
    expect(sub('customer.subscription.deleted', { ...base, status: 'active', current_period_start: 1, current_period_end: 2 })).toMatchObject({ status: 'canceled' });
    expect(sub('customer.subscription.updated', { ...base, metadata: {}, status: 'active' })).toEqual({ kind: 'ignored', eventId: 'evt', type: 'customer.subscription.updated' });
    expect(sub('customer.subscription.updated', { status: 'active', current_period_start: 1, current_period_end: 2 })).toMatchObject({ orgId: null, priceId: '', customerId: '' });
  });

  it('factures : abonnement direct ou parent ; sans abonnement : ignorée', () => {
    expect(sub('invoice.paid', { subscription: 'sub_2' })).toEqual({ kind: 'payment_succeeded', eventId: 'evt', subscriptionId: 'sub_2' });
    expect(sub('invoice.payment_failed', {})).toMatchObject({ kind: 'ignored' });
  });

  it('pack payé seulement en paiement unique réglé, avec un espace valide', () => {
    const meta = { workspace_id: ORG, offer_key: 'pack-posts' };
    expect(sub('checkout.session.completed', { mode: 'payment', payment_status: 'unpaid', metadata: meta })).toMatchObject({ kind: 'ignored' });
    expect(sub('checkout.session.completed', { mode: 'subscription', metadata: meta })).toMatchObject({ kind: 'ignored' });
    expect(sub('checkout.session.completed', { mode: 'payment', metadata: { workspace_id: ORG } })).toMatchObject({ kind: 'ignored' });
    expect(sub('checkout.session.completed', { mode: 'payment', metadata: meta })).toMatchObject({ kind: 'pack_paid', ref: 'evt', userId: null });
    expect(parseStripeEvent({})).toEqual({ kind: 'ignored', eventId: '', type: '' });
  });
});
