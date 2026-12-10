-- M15 : le mois offert du parrainage est crédité tout seul dans Stripe (coupon d'un mois, une fois),
-- côté parrain et côté filleul, dès que chacun a un abonnement actif. Chaque côté garde la
-- référence du coupon appliqué : une reprise après erreur ne crédite jamais deux fois.
-- credited_at reste la date où les deux côtés sont crédités ; credited_by est nul quand c'est automatique.
ALTER TABLE referrals
  ADD COLUMN referrer_credit_ref text,
  ADD COLUMN referred_credit_ref text;
