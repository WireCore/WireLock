#!/usr/bin/env node
// `provision init` and `provision`: docs/provisioner.md
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { ApiError, createCall } from '@wirelock/client';
import {
	createOrgKey,
	exportUserKey,
	fingerprint,
	provisionerTag,
	readAccess,
	toBase64Url,
	wrapMembershipKey,
	type Access,
} from '@wirelock/core';
import {
	KeyFileError,
	createKeyFile,
	readKeyFile,
	readPins,
	removeKeyFile,
	writePins,
	type KeyFile,
} from './keyfile.ts';
import {
	Removed,
	anything,
	createProvisioner,
	repeat,
	startSession,
} from './provision.ts';

const USAGE = `Usage:
  provision init --server <url> --key-file <path>
  provision --key-file <path> [--interval <seconds>]
How to call it, with Docker or without: docs/provisioner.md`;

// What the operator can do something about
class Failure extends Error {}

const tell = (line: string) => void process.stdout.write(`${line}\n`);

function originOf(server: string): string {
	const url = URL.parse(server);
	const isLocal = ['localhost', '127.0.0.1'].includes(url?.hostname ?? '');
	if (
		!url ||
		url.href !== `${url.origin}/` ||
		(url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal))
	)
		throw new Failure(
			'--server takes the address of the server, like https://lock.example.com. http is only for localhost.'
		);
	return url.origin;
}

// Not an argument: others could see it in the list of processes. Typed in, it is not
// shown.
async function askForAccess(): Promise<Access> {
	const { stdin, stderr } = process;
	let given: string;
	if (stdin.isTTY) {
		stderr.write('The access from the extension: ');
		const nowhere = new Writable({ write: (_, _encoding, done) => done() });
		const lines = createInterface({
			...{ input: stdin, output: nowhere, terminal: true },
		});
		lines.once('SIGINT', () => process.exit(130));
		given = await lines.question('');
		lines.close();
		stderr.write('\n');
	} else given = await text(stdin);
	return readAccess(given).catch(() => {
		throw new Failure(
			'This is no access of a provisioner, or not all of it. Copy it again.'
		);
	});
}

// With a code of the protocol, which a proxy does not have
const isRefusal = ({ code, status }: ApiError) =>
	status >= 400 &&
	status < 500 &&
	/^([A-Z]{1,2}|[A-Z]{1,2}-[A-Z]{1,4})$/.test(code);

async function init(server: string, path: string) {
	const origin = originOf(server);
	const { orgId, memberId, token, secret, orgKeyHash } = await askForAccess();
	const key = await createOrgKey();
	const { publicKey } = key;
	const newToken = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	const { wrap } = await wrapMembershipKey(memberId, orgId, 1, key, key);
	const file: KeyFile = {
		...{ server: origin, orgId, memberId, publicKey, orgKeyHash },
		...{ privateKey: await exportUserKey(key), token: newToken },
	};
	// Before the setup, so that no answer which gets lost can lose the key
	await createKeyFile(path, file);
	const call = createCall(origin, async () => null);
	const setup = {
		...{ token, newToken, key: { publicKey, wrap } },
		tag: await provisionerTag(secret, orgId, memberId, publicKey),
	};
	try {
		await call('POST', '/api/v1/service/setup', setup, anything);
	} catch (error) {
		// Only the server itself says for sure that it has not taken the access
		if (error instanceof ApiError && isRefusal(error)) {
			await removeKeyFile(path);
			throw new Failure(
				error.code === 'PV-IV'
					? 'The access does not work: it was used already, withdrawn, replaced by a newer one, or is older than 24 hours. If you have not used it, somebody else may have: remove the provisioner in the extension at once. Then make a new access.'
					: error.status === 429
						? 'The server has had too many requests (429). Try again later with the same access.'
						: `The server refuses the setup (${error.status}).`
			);
		}
		// It may have arrived
		await startSession(file).catch(() => {
			throw new Failure(
				'It is not known whether the setup has worked: the server may have used the access. The key file stays. Start the command `provision` with it. If that ends with code 3, remove the provisioner in the extension, delete the key file and its list of pins, and make a new access.'
			);
		});
	}
	tell('The provisioner is set up. Its key has the fingerprint');
	tell(`  ${await fingerprint(publicKey)}`);
	tell('Start it with the command `provision`.');
}

async function provision(path: string, interval: number) {
	const file = await readKeyFile(path);
	const pass = await createProvisioner({
		...{ file, pins: await readPins(path), tell },
		savePins: (pins) => writePins(path, pins),
	}).catch((error: unknown) => {
		if (error instanceof KeyFileError) throw error;
		throw new KeyFileError('The key file is damaged.');
	});
	tell('Started.');
	await repeat(pass, interval, tell, (seconds) => sleep(seconds * 1000));
	throw new Removed();
}

// `docker stop`. Whatever it is doing can end anywhere: nothing is half done then.
for (const signal of ['SIGTERM', 'SIGINT'] as const)
	process.on(signal, () => process.exit(0));

try {
	let args;
	try {
		args = parseArgs({
			allowPositionals: true,
			options: {
				server: { type: 'string' },
				'key-file': { type: 'string' },
				interval: { type: 'string' },
			},
		});
	} catch {
		throw new Failure(USAGE);
	}
	const { server, 'key-file': path, interval = '10' } = args.values;
	const command = args.positionals.join(' ');
	const isInit = command === 'provision init';
	if (
		(!isInit && command !== 'provision') ||
		!path ||
		isInit !== (server !== undefined) ||
		!/^[1-9]\d{0,3}$/.test(interval)
	)
		throw new Failure(USAGE);
	if (isInit) await init(server!, path);
	else await provision(path, Number(interval));
} catch (error) {
	const isKnown = error instanceof Failure || error instanceof KeyFileError;
	// An unexpected error can hold anything, so only its kind is told
	process.stderr.write(
		error instanceof Removed
			? 'The organisation has removed this provisioner, or it was never set up. Delete its key file.\n'
			: isKnown
				? `${error.message}\n`
				: `Unexpected error: ${(error as Error).name}\n`
	);
	process.exitCode =
		error instanceof KeyFileError ? 2 : error instanceof Removed ? 3 : 1;
}
