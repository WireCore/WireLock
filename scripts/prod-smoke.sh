#!/bin/sh
# Builds the production images and checks them with docker-compose.prod.yml, first with
# accounts of its own and a provisioner, then with those of WireCloud, which it does not
# reach. Under the project name wirelock-smoke, on a free port and with random secrets.
# Removes that project with its volumes and images at the end, also on failure. The images
# get the tag `smoke`, which no release has, and are never pulled.
#   sh scripts/prod-smoke.sh
set -eu
cd "$(dirname "$0")/.."

envfile=$(mktemp)
cat >"$envfile" <<EOF
WIRELOCK_VERSION=smoke
PUBLIC_URL=https://lock.example.com
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
DB_PASSWORD=$(openssl rand -hex 32)
WIRELOCK_PORT=0
EOF

# The server has no address with TLS here, and http is only for localhost.
override=$(mktemp)
cat >"$override" <<EOF
services:
    wirelock:
        pull_policy: never
    provisioner:
        pull_policy: never
        network_mode: service:wirelock
EOF

limit=
dc() { ${limit:+timeout -k 10 "$limit"} docker compose -p wirelock-smoke -f docker-compose.prod.yml -f "$override" --env-file "$envfile" "$@"; }
remove() {
	dc --profile provisioner down -v --remove-orphans >/dev/null 2>&1 || true
	docker image rm wirecore/wirelock:smoke wirecore/wirelock-cli:smoke >/dev/null 2>&1 || true
}
cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then dc --profile provisioner logs --tail 60 >&2 || true; fi
	remove
	rm -f "$envfile" "$override"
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
docker build -t wirecore/wirelock:smoke -f .docker/prod/Dockerfile .
docker build -t wirecore/wirelock-cli:smoke -f apps/cli/Dockerfile .
for image in wirelock wirelock-cli; do
	echo "image size: $(docker image inspect -f '{{.Size}}' "wirecore/$image:smoke" | awk '{printf "%.0f MB", $1 / 1e6}') ($image)"
done

start=$(date +%s)
dc up -d --wait --wait-timeout 180
echo "ok: healthy after $(($(date +%s) - start))s, with an empty database"

check 'health' "$(get /health)" '{"status":"ok"}'
check 'instance, no account yet' "$(get /api/v1/instance)" '"registration":"setup"'
check 'without a session' "$(get /api/v1/keys/me)" '{"code":"A-UA"}'
check 'nothing of WireCloud' "$(get /.well-known/wirecloud-tool.json)" '{"code":"NF"}'
check 'runs as node' "$(dc exec -T wirelock id -un)" node

state=$(dc exec -T wirelock node --input-type=module <scripts/prod-smoke-client.mjs) || fail 'write and read'
echo 'ok: account, entry written and read'
check 'the first account closes the setup' "$(get /api/v1/instance)" '"registration":"invite"'

# A new member of a team gets its key from the provisioner, with no extension open.
team() { dc run --rm -T -e STEP="$1" -e STATE="$2" --entrypoint node provisioner --input-type=module <scripts/prod-smoke-team.mjs; }
org=$(team start "$state") || fail 'an organisation with a team'
access=$(printf '%s' "$org" | sed 's/.*"access":"\([^"]*\)".*/\1/')
check 'the provisioner takes its access' \
	"$(printf '%s\n' "$access" | dc run --rm -T provisioner provision init --server http://localhost:8100 --key-file /data/provisioner.json)" \
	'The provisioner is set up'
dc up -d provisioner
team 'hand over' "$org" >/dev/null || fail 'the org key for the provisioner'
check 'a new member opens a vault of the team' "$(team join "$org")" 'the vault of the team is open'
check 'the provisioner has given the key' "$(dc logs provisioner)" 'Gave member'
check 'it runs as node' "$(dc exec -T provisioner id -un)" node
check 'its files cannot be changed' "$(dc exec -T provisioner touch /app/x 2>&1 || true)" 'Read-only file system'
check 'nobody else can read its key' "$(dc exec -T provisioner stat -c %a /data/provisioner.json)" 600
dc stop provisioner
code=$(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -aq provisioner)")
[ "$code" = 0 ] || fail "stop of the provisioner: exit code $code"
echo 'ok: the provisioner stops with exit code 0'

# SIGTERM must end the server cleanly, well before Docker kills it after 10 s.
start=$(date +%s)
dc stop wirelock
took=$(($(date +%s) - start))
code=$(docker inspect -f '{{.State.ExitCode}}' "$(dc ps -aq wirelock)")
[ "$code" = 0 ] && [ "$took" -lt 8 ] || fail "stop: exit code $code after ${took}s"
echo "ok: stopped after ${took}s with exit code 0"

dc --profile provisioner down # keeps the volumes
dc up -d --wait --wait-timeout 180
check 'the entry is there after a restart' \
	"$(dc exec -T -e STATE="$state" wirelock node --input-type=module <scripts/prod-smoke-client.mjs)" 'read again'

# What must not start. One that does runs on, so not without a limit.
refused() {
	status=0
	out=$(
		limit=60
		dc run --rm -T "$@" wirelock 2>&1 </dev/null
	) || status=$?
	case $status in
	0 | 124 | 137) fail "started with: $*" ;;
	esac
}
refused -e DATABASE_URL=mysql://wirelock:wrong@mariadb:3306/wirelock
check 'a failed migration stops the start' "$out" 'migration failed, the server does not start'
refused -e BETTER_AUTH_SECRET=dev-only-secret-wirelock-0123456789abcdef
check 'the secret of the development setup is refused' "$out" 'missing or invalid: BETTER_AUTH_SECRET'

# With WireCloud, on an empty database. Without its settings nothing starts.
refused -e AUTH_MODE=wirecloud
check 'the settings for WireCloud are required' "$out" 'missing or invalid: WIRECLOUD_ISSUER, WIRECLOUD_CLIENT_ID, WIRECLOUD_CLIENT_SECRET, WIRECLOUD_TOOL_ISSUER'
dc down -v
cat >>"$envfile" <<EOF
AUTH_MODE=wirecloud
WIRECLOUD_ISSUER=https://wirecloud.invalid/api/auth
WIRECLOUD_TOOL_ISSUER=https://wirecloud.invalid
WIRECLOUD_CLIENT_ID=later
WIRECLOUD_CLIENT_SECRET=later
EOF
dc up -d --wait --wait-timeout 180
check 'instance with WireCloud' "$(get /api/v1/instance)" '"authMode":"wirecloud","registration":"closed"'
check 'what it tells WireCloud' "$(get /.well-known/wirecloud-tool.json)" '"tool":"wirelock","audience":"https://lock.example.com"'
post() { curl -sS "http://$(dc port wirelock 8100)$1" -H 'content-type: application/json' -d "$2"; }
account='{"email":"a@example.com","password":"a long login password"}'
for route in sign-up/email sign-in/email; do
	check "no $route" "$(post "/api/auth/$route" "$account")" '{"code":"NF"}'
done
check 'no invitations' "$(get /api/v1/invites)" '{"code":"NF"}'
check 'events need a token' "$(post /wc/v1/events '{"events":[]}')" '{"code":"A-UA"}'
start="/api/v1/auth/wirecloud/start?challenge=$(printf '%43s' '' | tr ' ' a)&state=smoke-test&redirect_uri="
check 'a sign-in leads only to an extension' "$(get "${start}https://example.com/")" '{"code":"V-IP"}'
check 'a sign-in without WireCloud leads back' \
	"$(curl -sS -o /dev/null -w '%{redirect_url}' "http://$(dc port wirelock 8100)${start}https://kbfhfaiogldnljcdnbfbahdmadnckfob.chromiumapp.org/")" \
	'chromiumapp.org/?error=failed&state=smoke-test'
