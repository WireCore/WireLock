#!/bin/sh
# Migrates the database, then starts the server. Any other command (a script for
# the operator) runs as it is.
set -eu

[ $# -eq 0 ] || exec "$@"

npx prisma migrate deploy || {
	echo 'wirelock: migration failed, the server does not start' >&2
	exit 1
}

exec node dist/index.js
