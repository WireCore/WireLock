import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
	mkdtempSync,
	mkdirSync,
	readdirSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	VERSION_FILES,
	checkVersions,
	isValidVersion,
	readVersion,
	setVersion,
} from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// A dependency with its own "version" key: only the package's version line counts.
const packageJson = (version) =>
	`{\n\t"name": "x",\n\t"version": "${version}",\n\t"x": {\n\t\t"version": "9.0.0"\n\t}\n}\n`;

function fixture(version) {
	const dir = mkdtempSync(join(tmpdir(), 'version-'));
	for (const file of VERSION_FILES) {
		mkdirSync(dirname(join(dir, file)), { recursive: true });
		writeFileSync(join(dir, file), packageJson(version));
	}
	return dir;
}

test('check passes when the versions agree', () => {
	const { version, diffs } = checkVersions(fixture('0.1.0'));
	assert.equal(version, '0.1.0');
	assert.deepEqual(diffs, []);
});

test('check --tag names every file that differs from the tag', () => {
	const dir = fixture('0.1.0');
	assert.deepEqual(checkVersions(dir, '0.1.0').diffs, []);
	assert.deepEqual(
		checkVersions(dir, '9.9.9').diffs.map((d) => d.file),
		VERSION_FILES
	);
	assert.notEqual(checkVersions(dir, 'v0.1.0').diffs.length, 0);
});

test('the check command fails for a tag that differs', () => {
	assert.throws(
		() =>
			execFileSync(
				'node',
				[join(root, 'scripts/version.mjs'), 'check', '--tag', '9.9.9'],
				{ stdio: 'pipe' }
			),
		(e) => String(e.stderr).includes('apps/extension/package.json')
	);
});

test('set changes nothing but the version line', () => {
	const dir = fixture('0.1.0');
	setVersion(dir, '1.2.3-rc.4');
	for (const file of VERSION_FILES) {
		assert.equal(readVersion(dir, file), '1.2.3-rc.4');
		assert.equal(
			readFileSync(join(dir, file), 'utf8'),
			packageJson('1.2.3-rc.4')
		);
	}
});

test('set rejects v1.2.3, 1.2 and 1.2.3-beta', () => {
	for (const bad of ['v1.2.3', '1.2', '1.2.3-beta']) {
		assert.equal(isValidVersion(bad), false, bad);
		const dir = fixture('0.1.0');
		assert.throws(() => setVersion(dir, bad), /invalid version/);
		assert.equal(readVersion(dir, VERSION_FILES[0]), '0.1.0');
	}
});

test('the list of version files covers every workspace package.json', () => {
	const expected = ['apps', 'packages']
		.filter((dir) => existsSync(join(root, dir)))
		.flatMap((dir) =>
			readdirSync(join(root, dir)).map((d) => `${dir}/${d}/package.json`)
		);
	assert.deepEqual([...VERSION_FILES].sort(), expected.sort());
});

test('check reports a missing version', () => {
	const dir = fixture('0.1.0');
	writeFileSync(join(dir, VERSION_FILES[0]), '{\n\t"name": "x"\n}\n');
	assert.deepEqual(
		checkVersions(dir).diffs.map((d) => d.file),
		VERSION_FILES
	);
});

test('check reports an invalid version', () => {
	assert.deepEqual(
		checkVersions(fixture('1.2.3-beta')).diffs.map((d) => d.file),
		VERSION_FILES
	);
});
