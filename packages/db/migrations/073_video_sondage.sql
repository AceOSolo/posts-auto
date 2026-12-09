-- M4 (docs/cadrage/02-ce-qui-manque.md) : vidéo fournie par le client et sondage.
-- Une vidéo MP4 est un média du post, seule (ni photo ni carrousel avec elle).
-- Un sondage (question, 2 à 4 réponses, durée) remplace tout média ; limites de LinkedIn.

ALTER TABLE media_assets DROP CONSTRAINT media_assets_mime_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_mime_check
  CHECK (mime IN ('image/png', 'image/jpeg', 'image/gif', 'application/pdf', 'video/mp4'));

ALTER TABLE posts ADD COLUMN poll jsonb CHECK (
  poll IS NULL OR (
    jsonb_typeof(poll -> 'options') = 'array'
    AND jsonb_array_length(poll -> 'options') BETWEEN 2 AND 4
    AND length(poll ->> 'question') BETWEEN 1 AND 140
    AND poll ->> 'duration' IN ('ONE_DAY', 'THREE_DAYS', 'SEVEN_DAYS', 'FOURTEEN_DAYS')
  )
);
