// Checks a build of the extension before it is packed: `extension-check.mjs <dir>`.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Written down a second time on purpose, apart from wxt.config.ts: a new permission
// has to be changed here as well. The test compares the list with CLAUDE.md.
const firefox = {
	permissions: [
		'storage',
		'tabs',
		'alarms',
		'contextMenus',
		'unlimitedStorage',
		'identity',
	],
	optional_permissions: ['bookmarks'],
	optional_host_permissions: ['http://*/*', 'https://*/*'],
	content_security_policy: {
		extension_pages:
			"script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
	},
};
export const EXPECTED = {
	chrome: {
		...firefox,
		permissions: [...firefox.permissions, 'favicon'],
	},
	firefox,
};

const FOREIGN_SCRIPT = [
	/<script\b[^>]*\ssrc\s*=\s*["']?(?:[a-z-]+:|\/\/)/i,
	/\b(?:import|from|importScripts)\s*\(?\s*["'`](?:http:|https:)?\/\//,
];

// `files`: the text of each file by its path in the build.
export function findProblems(files) {
	const problems = [];
	const text = files['manifest.json'];
	const manifest = JSON.parse(text);
	for (const field of ['host_permissions', 'key'])
		if (field in manifest)
			problems.push(`manifest.json: ${field} is not allowed`);
	const expected =
		EXPECTED[manifest.browser_specific_settings ? 'firefox' : 'chrome'];
	for (const [field, value] of Object.entries(expected)) {
		// eslint-disable-next-line security/detect-object-injection -- a field of the list above
		const is = JSON.stringify(manifest[field]);
		const want = JSON.stringify(value);
		if (is !== want)
			problems.push(`manifest.json: ${field} is ${is}, expected ${want}`);
	}
	if (text.includes('localhost'))
		problems.push('manifest.json: names localhost');
	if (!files['licences.txt'])
		problems.push('licences.txt: is missing or empty');

	for (const [name, content] of Object.entries(files)) {
		if (name.endsWith('.map')) problems.push(`${name}: is a source map`);
		if (/\.(js|css)$/.test(name) && content.includes('sourceMappingURL='))
			problems.push(`${name}: has a source map`);
		if (
			/\.(html|js)$/.test(name) &&
			FOREIGN_SCRIPT.some((script) => script.test(content))
		)
			problems.push(`${name}: loads a script from another origin`);
	}
	return problems;
}

export function checkBuild(dir) {
	const files = readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
	return findProblems(
		Object.fromEntries(
			files.map((file) => [
				file.slice(join(dir, '/').length),
				readFileSync(file, 'utf8'),
			])
		)
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		if (!process.argv[2])
			throw new Error('usage: extension-check.mjs <dir>');
		const problems = checkBuild(process.argv[2]);
		if (problems.length) throw new Error(problems.join('\n'));
	} catch (e) {
		console.error(e.message);
		process.exit(1);
	}
}
