// Single tool for the release version: `check [--tag <tag>]`, `set <version>` and
// `tags <version>` with the published versions on standard input.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Listed explicitly on purpose; version.test.mjs checks it against the real workspaces.
export const VERSION_FILES = [
	'apps/cli/package.json',
	'apps/extension/package.json',
	'apps/server/package.json',
	'packages/client/package.json',
	'packages/core/package.json',
];

// Same pattern as the release tag trigger (no "v").
const TAG_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+|)$/;
// The top-level version line of a tab-indented package.json.
const VERSION_LINE = /^(\t"version": ")([^"]*)(")/m;

export const isValidVersion = (v) => TAG_PATTERN.test(v);

export function readVersion(root, file) {
	return readFileSync(join(root, file), 'utf8').match(VERSION_LINE)?.[2];
}

// Returns the first file's version and every file that is missing or invalid, or differs from it (or from the tag).
export function checkVersions(root, tag) {
	const versions = VERSION_FILES.map((file) => ({
		file,
		version: readVersion(root, file),
	}));
	const version = versions[0].version;
	const want = tag ?? version;
	const diffs = versions.filter(
		(v) => v.version !== want || !isValidVersion(v.version)
	);
	if (tag !== undefined && !isValidVersion(tag))
		diffs.push({ file: '--tag', version: tag });
	return { version, diffs };
}

export function setVersion(root, version) {
	if (!isValidVersion(version))
		throw new Error(
			`invalid version "${version}", expected X.Y.Z or X.Y.Z-rc.N`
		);
	for (const file of VERSION_FILES) {
		const path = join(root, file);
		const text = readFileSync(path, 'utf8');
		if (!VERSION_LINE.test(text))
			throw new Error(`no version found in ${file}`);
		writeFileSync(path, text.replace(VERSION_LINE, `$1${version}$3`));
	}
}

// The tags of an image. `X.Y` and `latest` never go back to an older version.
export function imageTags(version, published) {
	if (version.includes('-')) return [version];
	const higher = published.filter(
		(v) =>
			isValidVersion(v) &&
			!v.includes('-') &&
			v.localeCompare(version, 'en', { numeric: true }) > 0
	);
	const minor = version.replace(/\.[0-9]+$/, '');
	return [
		version,
		...(higher.some((v) => v.startsWith(`${minor}.`)) ? [] : [minor]),
		...(higher.length ? [] : ['latest']),
	];
}

function main(args) {
	const root = join(dirname(fileURLToPath(import.meta.url)), '..');
	const [cmd, arg, extra] = args;
	if (cmd === 'check') {
		const tag = arg === '--tag' ? extra : undefined;
		if (arg === '--tag' && tag === undefined)
			throw new Error('--tag needs a value');
		const { version, diffs } = checkVersions(root, tag);
		if (diffs.length) {
			for (const d of diffs) {
				const expected = isValidVersion(d.version)
					? (tag ?? version)
					: 'X.Y.Z or X.Y.Z-rc.N';
				console.error(
					`${d.file}: ${d.version ?? 'no version'} (expected ${expected})`
				);
			}
			process.exit(1);
		}
		console.log(version);
	} else if (cmd === 'set') {
		setVersion(root, arg);
		execFileSync('npm', ['install', '--package-lock-only'], {
			cwd: root,
			stdio: 'inherit',
		});
		console.log(arg);
	} else if (cmd === 'tags' && isValidVersion(arg)) {
		console.log(
			imageTags(arg, readFileSync(0, 'utf8').split('\n')).join('\n')
		);
	} else {
		throw new Error(
			'usage: version.mjs check [--tag <tag>] | set <X.Y.Z[-rc.N]> | tags <X.Y.Z[-rc.N]>'
		);
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		main(process.argv.slice(2));
	} catch (e) {
		console.error(e.message);
		process.exit(1);
	}
}
