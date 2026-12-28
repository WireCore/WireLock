import {
	chmod,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	KeyFileError,
	createKeyFile,
	readKeyFile,
	readPins,
	writePins,
	type KeyFile,
} from '../src/keyfile.ts';

const { rename } = vi.hoisted(() => ({ rename: vi.fn() }));
vi.mock('node:fs/promises', async (original) => {
	const real = await original<typeof import('node:fs/promises')>();
	rename.mockImplementation(real.rename);
	return { ...real, rename };
});

const file: KeyFile = {
	...{ server: 'https://lock.example.com', orgId: 'o', memberId: 'm' },
	...{ publicKey: 'p', privateKey: 'k', token: 't', orgKeyHash: 'h' },
};
const pins = { org: { keyId: 1, publicKey: 'p' } };

let folder: string;
let path: string;
beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), 'wirelock-'));
	path = join(folder, 'key.json');
});
afterEach(() => rm(folder, { recursive: true }));

describe('the key file', () => {
	it('is only for its owner, from the start', async () => {
		const before = process.umask(0);
		try {
			await createKeyFile(path, file);
			await writePins(path, pins);
		} finally {
			process.umask(before);
		}
		for (const name of await readdir(folder))
			expect((await stat(join(folder, name))).mode & 0o777).toBe(0o600);
		expect(await readKeyFile(path)).toMatchObject(file);
		expect(await readPins(path)).toEqual(pins);
	});

	it('is never overwritten', async () => {
		await writeFile(path, 'mine');
		await expect(createKeyFile(path, file)).rejects.toThrow(KeyFileError);
		expect(await readFile(path, 'utf8')).toBe('mine');
		expect(await readdir(folder)).toEqual(['key.json']);
		// Nor are its pins
		await rm(path);
		await createKeyFile(path, file);
		await writePins(path, pins);
		await rm(path);
		await expect(createKeyFile(path, file)).rejects.toThrow(KeyFileError);
		expect(await readPins(path)).toEqual(pins);
		expect(await readdir(folder)).toEqual(['key.json.pins']);
	});

	it.each([0o640, 0o604, 0o620, 0o601])(
		'is refused if others can get at it: %o',
		async (mode) => {
			await createKeyFile(path, file);
			await chmod(path, mode);
			await expect(readKeyFile(path)).rejects.toThrow(/chmod 600/);
			await chmod(`${path}.pins`, mode);
			await expect(readPins(path)).rejects.toThrow(/chmod 600/);
		}
	);

	it('is refused if it is missing or damaged, without its content', async () => {
		await expect(readKeyFile(path)).rejects.toThrow('ENOENT');
		await createKeyFile(path, file);
		for (const text of ['secret', '[]', 'null', '{"v":1}', '{"v":2}']) {
			await writeFile(path, text);
			await expect(readKeyFile(path)).rejects.toThrow(
				'The key file is damaged.'
			);
		}
	});
});

describe('the pins', () => {
	it('never begin again on their own', async () => {
		await createKeyFile(path, file);
		await writeFile(`${path}.pins`, '{"org":1}');
		await expect(readPins(path)).rejects.toThrow(KeyFileError);
		await rm(`${path}.pins`);
		await expect(readPins(path)).rejects.toThrow(KeyFileError);
	});

	it('are the old ones while new ones are being written', async () => {
		await createKeyFile(path, file);
		await writePins(path, pins);
		// What an interrupted one leaves
		await writeFile(`${path}.pins.new`, '{"or', { mode: 0o600 });
		expect(await readPins(path)).toEqual(pins);
		await writePins(path, {});
		expect(await readPins(path)).toEqual({});
	});

	it('are the old ones, whole, if new ones cannot be written', async () => {
		await createKeyFile(path, file);
		await writePins(path, pins);
		rename.mockRejectedValueOnce(new Error('no'));
		await expect(writePins(path, {})).rejects.toThrow('no');
		expect(await readPins(path)).toEqual(pins);
		await writePins(path, {});
		expect(await readPins(path)).toEqual({});
	});

	it('do not take over the rights of what was left behind', async () => {
		await createKeyFile(path, file);
		await writeFile(`${path}.pins.new`, 'x');
		await chmod(`${path}.pins.new`, 0o644);
		await writePins(path, pins);
		expect(await readPins(path)).toEqual(pins);
	});
});
