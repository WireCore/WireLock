#!/bin/sh
# Builds the production image and checks it with docker-compose.prod.yml, under
# the project name wirelock-smoke, on a free port and with random secrets. Removes
# that project with its volume and image at the end, also on failure.
#   sh scripts/prod-smoke.sh
set -eu
cd "$(dirname "$0")/.."

envfile=$(mktemp)
cat >"$envfile" <<EOF
PUBLIC_URL=https://lock.example.com
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
DB_PASSWORD=$(openssl rand -hex 32)
WIRELOCK_PORT=0
EOF

dc() { docker compose -p wirelock-smoke -f docker-compose.prod.yml --env-file "$envfile" "$@"; }
remove() { dc down -v --rmi local --remove-orphans >/dev/null 2>&1 || true; }
cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then dc logs --tail 60 >&2 || true; fi
	remove
	rm -f "$envfile"
	echo "prod smoke: $([ "$status" -eq 0 ] && echo PASS || echo FAIL)"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

fail() {
	echo "FAIL: $*" >&2
	exit 1
}
# check <name> <output> <expected part>
check() {
	case "$2" in
	*"$3"*) echo "ok: $1" ;;
	*) fail "$1: expected '$3' in: $(printf '%s' "$2" | head -c 300)" ;;
	esac
}
# Docker chooses the port, a new one at every start.
get() { curl -sS "http://$(dc port wirelock 8100)$1"; }

remove # what an interrupted run has left
dc build
echo "image size: $(docker image inspect -f '{{.Size}}' wirelock-smoke-wirelock | awk '{printf "%.0f MB", $1 / 1e6}')"

start=$(date +%s)
dc up -d --wait --wait-timeout 180
echo "ok: healthy after $(($(date +%s) - start))s, with an empty database"

check 'health' "$(get /health)" '{"status":"ok"}'
check 'instance, no account yet' "$(get /api/v1/instance)" '"registration":"setup"'
check 'without a session' "$(get /api/v1/keys/me)" '{"code":"A-UA"}'
check 'runs as node' "$(dc exec -T wirelock id -un)" node

state=$(dc exec -T wirelock node --input-type=module <scripts/prod-smoke-client.mjs) || fail 'write and read'
echo 'ok: account, entry written and read'
check 'the first account closes the setup' "$(get /api/v1/instance)" '"registration":"invite"'

# SIGTERM must end the server cleanly, well before Docker kills it after 10 s.
start=$(date +%s)
dc stop wirelock
took=$(($(date +%s) - start))
code=$(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -aq wirelock)")
[ "$code" = 0 ] && [ "$took" -lt 8 ] || fail "stop: exit code $code after ${took}s"
echo "ok: stopped after ${took}s with exit code 0"

dc down # keeps the volume
dc up -d --wait --wait-timeout 180
check 'the entry is there after a restart' \
	"$(dc exec -T -e STATE="$state" wirelock node --input-type=module <scripts/prod-smoke-client.mjs)" 'read again'

# What must not start.
refused() { if out=$(dc run --rm -T "$@" wirelock 2>&1); then fail "started with: $*"; fi; }
refused -e DATABASE_URL=mysql://wirelock:wrong@mariadb:3306/wirelock
check 'a failed migration stops the start' "$out" 'migration failed, the server does not start'
refused -e BETTER_AUTH_SECRET=dev-only-secret-wirelock-0123456789abcdef
check 'the secret of the development setup is refused' "$out" 'missing or invalid: BETTER_AUTH_SECRET'
