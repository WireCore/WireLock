import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseNotes } from './release-notes.mjs';

const changelog = `# Changelog

## [Unreleased]

## [0.3.0] - 2027-01-09

### Added

- The final one, see [the guide](docs/self-hosting.md#updates) and
  [elsewhere](https://example.com/docs/x.md).

## [0.3.0-rc.10] - 2027-01-08

- The tenth candidate.

## [0.3.0-rc.1] - 2027-01-02

- The first candidate.

## [0.2.0] - 2026-12-01

### Added

## [0.1.0] - 2026-11-01

- The oldest.
`;

test('a final version gets its section only, without the heading', () => {
	const notes = releaseNotes(changelog, '0.3.0');
	assert.match(notes, /^### Added\n\n- The final one/);
	assert.doesNotMatch(notes, /candidate|## \[/);
});

test('links into the repository lead to the files of this version', () => {
	const notes = releaseNotes(changelog, '0.3.0');
	assert.match(
		notes,
		/\(https:\/\/github\.com\/WireCore\/WireLock\/blob\/0\.3\.0\/docs\/self-hosting\.md#updates\)/
	);
	assert.match(notes, /\(https:\/\/example\.com\/docs\/x\.md\)/);
});

test('a candidate gets its own section', () => {
	assert.equal(
		releaseNotes(changelog, '0.3.0-rc.1'),
		'- The first candidate.\n'
	);
});

test('the last section ends with the file', () => {
	assert.equal(releaseNotes(changelog, '0.1.0'), '- The oldest.\n');
});

test('a version which is only the start of another one has no section', () => {
	const later = changelog.replace('## [0.3.0] ', '## [0.4.0] ');
	assert.equal(releaseNotes(later, '0.3.0'), undefined);
	assert.equal(releaseNotes(later, '0.3.0-rc'), undefined);
});

test('a missing section gives nothing', () => {
	assert.equal(releaseNotes(changelog, '9.9.9'), undefined);
});

test('an empty section gives nothing, nor does one with headings only', () => {
	assert.equal(releaseNotes(changelog, 'Unreleased'), undefined);
	assert.equal(releaseNotes(changelog, '0.2.0'), undefined);
});

for (const [name, text] of [
	['a comment', '<!-- to be\nwritten -->'],
	['a definition of a link', '[0.4.0]: https://example.com/0.4.0'],
])
	test(`a section with only ${name} gives nothing`, () => {
		assert.equal(
			releaseNotes(`# Changelog\n\n## [0.4.0]\n\n${text}\n`, '0.4.0'),
			undefined
		);
	});

test('the command fails without a section or a version', () => {
	const script = join(
		dirname(fileURLToPath(import.meta.url)),
		'release-notes.mjs'
	);
	for (const args of [['9.9.9'], []]) {
		const run = spawnSync('node', [script, ...args], { encoding: 'utf8' });
		assert.equal(run.status, 1);
		assert.equal(run.stdout, '');
		assert.match(run.stderr, /no section/);
	}
});
