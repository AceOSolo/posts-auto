-- Jamais de suppression d'un client qui paie, et rappels avant l'échéance de la double authentification.

-- Paiement en cours (session de paiement ouverte, abonnement « incomplete ») : aucune suppression
-- avant cette date. La durée est bornée : un paiement abandonné ne retient pas les données indéfiniment.
ALTER TABLE organizations ADD COLUMN payment_pending_until timestamptz;

-- Date Stripe du dernier événement appliqué : un événement plus ancien, reçu en retard, ne
-- remplace pas un état plus récent (une résiliation ne s'efface pas toute seule).
ALTER TABLE subscriptions ADD COLUMN last_event_at timestamptz;

-- Rappels déjà envoyés avant l'échéance de la double authentification.
ALTER TABLE users ADD COLUMN mfa_reminders text[] NOT NULL DEFAULT '{}';
