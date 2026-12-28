// What the provisioner keeps: its key file, which is written once, and the pins beside
// it. Whoever has the key file can open what the organisation can: docs/provisioner.md.
import { open, rename, rm, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Pins } from '@wirelock/core';

export interface KeyFile {
	// The origin of the server
	server: string;
	orgId: string;
	memberId: string;
	// User key and membership key at once
	publicKey: string;
	privateKey: string;
	// For its sessions
	token: string;
	// Of the first org key which it takes: `hashOrgKey`
	orgKeyHash: string;
}

const VERSION = 1;
const FIELDS = [
	'server',
	'orgId',
	'memberId',
	'publicKey',
	'privateKey',
	'token',
	'orgKeyHash',
] as const satisfies (keyof KeyFile)[];

// With a text for the operator
export class KeyFileError extends Error {}

const pinsOf = (path: string) => `${path}.pins`;

// Never into a file that is there
async function write(path: string, text: string) {
	const handle = await open(path, 'wx', 0o600);
	try {
		await handle.writeFile(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
}

// Else a file which was just written can be gone after a power failure
async function syncFolder(path: string) {
	const folder = await open(dirname(path));
	try {
		await folder.sync();
	} finally {
		await folder.close();
	}
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

// Never over one that is there
export async function createKeyFile(path: string, file: KeyFile) {
	const text = JSON.stringify({ v: VERSION, ...file }, null, '\t') + '\n';
	try {
		await write(pinsOf(path), '{}\n');
		await write(path, text).catch(async (error: unknown) => {
			await unlink(pinsOf(path));
			throw error;
		});
		await syncFolder(path);
	} catch (error) {
		throw new KeyFileError(
			codeOf(error) === 'EEXIST'
				? 'There is a key file or a list of pins already. It is not overwritten.'
				: `The key file cannot be written: ${codeOf(error)}`
		);
	}
}

export async function removeKeyFile(path: string) {
	await unlink(path);
	await unlink(pinsOf(path));
}

async function read(path: string, what: string): Promise<object> {
	let text: string;
	try {
		const handle = await open(path);
		try {
			if ((await handle.stat()).mode & 0o077)
				throw new KeyFileError(
					`Others can read or change the ${what}: allow it only to its owner (chmod 600).`
				);
			text = await handle.readFile('utf8');
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof KeyFileError) throw error;
		throw new KeyFileError(`The ${what} cannot be read: ${codeOf(error)}`);
	}
	try {
		const found: unknown = JSON.parse(text);
		if (typeof found === 'object' && found && !Array.isArray(found))
			return found;
	} catch {
		// Below: the message of the parser can hold a part of the file
	}
	throw new KeyFileError(`The ${what} is damaged.`);
}

export async function readKeyFile(path: string): Promise<KeyFile> {
	const found = await read(path, 'key file');
	const values = new Map(Object.entries(found));
	if (
		values.get('v') !== VERSION ||
		FIELDS.some((name) => typeof values.get(name) !== 'string')
	)
		throw new KeyFileError('The key file is damaged.');
	return found as KeyFile;
}

const isPin = (pin: unknown) =>
	typeof pin === 'object' &&
	pin !== null &&
	Number.isSafeInteger(Reflect.get(pin, 'keyId')) &&
	typeof Reflect.get(pin, 'publicKey') === 'string';

// Missing or damaged ones are an error: with an empty list every key would be new, also
// one which the server has swapped
export async function readPins(path: string): Promise<Pins> {
	const found = await read(pinsOf(path), 'list of pins');
	if (!Object.values(found).every(isPin))
		throw new KeyFileError('The list of pins is damaged.');
	return found as Pins;
}

// The old list or the new one, whenever it ends
export async function writePins(path: string, pins: Pins) {
	const next = `${pinsOf(path)}.new`;
	// Of one which was interrupted, with rights which nobody knows
	await rm(next, { force: true });
	await write(next, JSON.stringify(pins) + '\n');
	await rename(next, pinsOf(path));
	await syncFolder(path);
}
