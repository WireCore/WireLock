// Checks a build of the extension before it is packed: `extension-check.mjs <dir>`.
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Written down a second time on purpose, apart from wxt.config.ts: a new permission
// has to be changed here as well. The test compares the list with CLAUDE.md.
const both = {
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
		...both,
		permissions: [...both.permissions, 'favicon'],
	},
	firefox: {
		...both,
		// With another id the browser would take it for another extension: the vaults
		// of everybody who has it would stay with the old one.
		browser_specific_settings: {
			gecko: {
				id: 'wirelock@wirecore.net',
				strict_min_version: '153.0',
			},
		},
	},
};

// What else a manifest may have. Any other key is refused: `content_scripts`, for
// example, would reach websites without a permission.
const OTHER_KEYS = [
	'manifest_version',
	'name',
	'description',
	'version',
	'icons',
	'default_locale',
	'action',
	'commands',
	'background',
];
const KEYS = {
	chrome: [...OTHER_KEYS, 'version_name', 'minimum_chrome_version'],
	firefox: OTHER_KEYS,
};

// Finds what is written out, not an address put together at run time, in a variable, after
// a `)` within the same call, or in `setAttribute("src", "https://…")`. The policy checked
// above blocks such scripts in the browser, but not frames: it has no `frame-src`.
const FOREIGN_SCRIPT = [
	// eslint-disable-next-line security/detect-unsafe-regex -- only our own build
	/<(?:script|i?frame|embed)\b(?:"[^"]*"|'[^']*'|[^"'>])*?[\s"'/]src\s*=\s*["']?\s*(?:[a-z-]+:|\/\/)/i,
	/\b(?:import|importScripts|Worker)\s*\([^)]*["'`](?:http:|https:)?\/\//,
	/\bSharedWorker\s*\([^)]*["'`](?:http:|https:)?\/\//,
	/\bimport\s*["'](?:http:|https:)?\/\//,
	/\b(?:import|export)[\w\s{},*$]*\bfrom\s*["'](?:http:|https:)?\/\//,
];
// Could be that of a picture, so it counts only if some file makes one of these elements.
const FOREIGN_SRC = /\.src\s*=\s*["'`](?:http:|https:)?\/\//;
const LOADING_ELEMENT =
	// eslint-disable-next-line security/detect-unsafe-regex -- only our own build
	/\bcreateElement(?:NS)?\s*\([^)]*["'`](?:\w+:)?(?:script|i?frame|embed)["'`]/i;

// `files`: the text of each file by its path in the build.
export function findProblems(files, browser) {
	const problems = [];
	const text = files['manifest.json'];
	const manifest = JSON.parse(text);
	const [expected, keys] =
		browser === 'firefox'
			? [EXPECTED.firefox, KEYS.firefox]
			: [EXPECTED.chrome, KEYS.chrome];
	for (const key of Object.keys(manifest))
		if (!keys.includes(key) && !Object.hasOwn(expected, key))
			problems.push(`manifest.json: ${key} is not allowed`);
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

	const foreign = Object.values(files).some((c) => LOADING_ELEMENT.test(c))
		? [...FOREIGN_SCRIPT, FOREIGN_SRC]
		: FOREIGN_SCRIPT;
	for (const [name, content] of Object.entries(files)) {
		if (name.endsWith('.map')) problems.push(`${name}: is a source map`);
		if (/\.(m?js|css)$/.test(name) && content.includes('sourceMappingURL='))
			problems.push(`${name}: has a source map`);
		if (
			/\.(html|m?js)$/.test(name) &&
			foreign.some((script) => script.test(content))
		)
			problems.push(`${name}: loads a script from another origin`);
	}
	return problems;
}

export function checkBuild(dir, browser) {
	const files = readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name));
	return findProblems(
		Object.fromEntries(
			files.map((file) => [
				file.slice(join(dir, '/').length),
				readFileSync(file, 'utf8'),
			])
		),
		browser
	);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		const dir = process.argv[2];
		if (!dir) throw new Error('usage: extension-check.mjs <dir>');
		// As WXT names its folders: chrome-mv3, firefox-mv3
		const [browser] = basename(dir).split('-');
		if (!Object.hasOwn(EXPECTED, browser))
			throw new Error(`${dir}: expected a folder chrome-… or firefox-…`);
		const problems = checkBuild(dir, browser);
		if (problems.length) throw new Error(problems.join('\n'));
	} catch (e) {
		console.error(e.message);
		process.exit(1);
	}
}
