#!/bin/sh
# Container entry point.
#   PROCESS_TYPE=all (default)  migrations, then the background worker and the web/API server in one container
#   PROCESS_TYPE=web            migrations, then the web/API server only (run the worker as a separate service)
#   PROCESS_TYPE=worker         the background worker only
#   SEED_DEMO_DATA=true         after migrations, load baseline configuration and, outside production, the DEMO
#                               users and data (skipped when already present). Needs MOCK_AD_DEMO_PASSWORD.
set -e
TSX=node_modules/.bin/tsx
case "${PROCESS_TYPE:-all}" in
  worker) exec "$TSX" src/worker.ts ;;
  web|all) ;;
  *) echo "Unknown PROCESS_TYPE: $PROCESS_TYPE" >&2; exit 1 ;;
esac
"$TSX" src/db/migrate.ts
if [ "${SEED_DEMO_DATA:-false}" = "true" ]; then "$TSX" src/seed/seed.ts; fi
if [ "${PROCESS_TYPE:-all}" = "all" ]; then
  # Restart the worker if it ever exits; it stops with the container.
  ( while true; do "$TSX" src/worker.ts || true; sleep 5; done ) &
fi
exec "$TSX" src/server.ts
