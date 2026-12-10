-- Revue du 10/12 : un jeton de renouvellement déjà remplacé qui revient signale une fuite
-- (RFC 9700, 4.14.2) : l'accès de l'assistant est retiré. On garde l'empreinte du jeton
-- précédent et l'heure du dernier renouvellement (un double envoi immédiat n'est pas une fuite).

ALTER TABLE mcp_grants ADD COLUMN previous_refresh_hash text UNIQUE CHECK (length(previous_refresh_hash) = 64);
ALTER TABLE mcp_grants ADD COLUMN refreshed_at timestamptz;
