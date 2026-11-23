#!/bin/sh
# Sauvegarde quotidienne (heure BACKUP_HOUR, UTC) : base PostgreSQL (format custom, restaurable
# avec pg_restore) et médias (archive tar), BACKUP_KEEP_DAYS jours gardés dans /backups.
# Lancer une sauvegarde tout de suite : docker compose -f compose.prod.yaml exec backup sh /usr/local/bin/sauvegarde.sh now
#
# Chaque étape est contrôlée explicitement : appelée à gauche de « || », une fonction ignore
# « set -e ». Un échec n'écrit aucune copie définitive et ne purge jamais les anciennes.
set -eu

run_backup() {
  stamp=$(date -u +%Y%m%d-%H%M%S)
  base="/backups/base-$stamp.dump"
  medias="/backups/medias-$stamp.tar.gz"

  if ! pg_dump --format=custom --no-owner --file="$base.tmp"; then
    rm -f "$base.tmp"
    return 1
  fi
  if ! pg_restore --list "$base.tmp" >/dev/null; then
    rm -f "$base.tmp"
    return 1
  fi
  if ! tar -czf "$medias.tmp" -C /data media; then
    rm -f "$base.tmp" "$medias.tmp"
    return 1
  fi
  if ! mv "$base.tmp" "$base"; then
    rm -f "$base.tmp" "$medias.tmp"
    return 1
  fi
  if ! mv "$medias.tmp" "$medias"; then
    rm -f "$medias.tmp"
    return 1
  fi

  find /backups -type f -mtime "+${BACKUP_KEEP_DAYS:-14}" -delete || return 1
  echo "{\"event\":\"sauvegarde\",\"at\":\"$stamp\",\"base\":\"base-$stamp.dump\",\"medias\":\"medias-$stamp.tar.gz\"}"
}

if [ "${1:-}" = "now" ]; then
  if ! run_backup; then
    echo '{"event":"sauvegarde_en_echec"}'
    exit 1
  fi
  exit 0
fi

while true; do
  if [ "$(date -u +%H)" = "$(printf '%02d' "${BACKUP_HOUR:-3}")" ]; then
    run_backup || echo '{"event":"sauvegarde_en_echec"}'
    sleep 3600
  fi
  sleep 300
done
