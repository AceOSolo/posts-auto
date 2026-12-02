-- Un ordre de publication manuelle a un destinataire. Quand son issue est inconnue, seule cette
-- personne sait si elle l'a reçu et si elle s'apprête à publier depuis cet e-mail : un renvoi est
-- sa décision.
ALTER TABLE publish_attempts ADD COLUMN recipient_user_id uuid REFERENCES users ON DELETE SET NULL;

-- Les ordres déjà inscrits retrouvent leur destinataire par l'identifiant de leur départ.
UPDATE publish_attempts a
SET recipient_user_id = n.user_id
FROM notifications n
WHERE a.idempotency_key LIKE 'manuel:%'
  AND n.kind = 'publication_manuelle'
  AND n.channel = 'email'
  AND n.payload ->> 'sendId' = split_part(a.idempotency_key, ':', 2);
