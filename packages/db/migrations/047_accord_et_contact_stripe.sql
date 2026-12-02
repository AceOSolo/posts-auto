-- L'accord de sous-traitance (RGPD, article 28) est accepté et tracé à la souscription, comme les CGV.
ALTER TABLE terms_acceptances DROP CONSTRAINT terms_acceptances_document_check;
ALTER TABLE terms_acceptances ADD CONSTRAINT terms_acceptances_document_check CHECK (document IN ('cgu', 'cgv', 'dpa'));

-- Adresse à transmettre à Stripe après un changement d'e-mail ou de propriétaire.
-- Écrite dans la transaction du changement, effacée une fois Stripe à jour : une panne ne la perd pas.
ALTER TABLE organizations ADD COLUMN stripe_email_pending text;
CREATE INDEX organizations_stripe_email_pending_idx ON organizations (id) WHERE stripe_email_pending IS NOT NULL;
