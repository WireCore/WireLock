import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineConfig, type BuildOutput, type Wxt } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { wirelayer } from '@wirecore/wirelayer-recipes/vite';

// Only the stylesheet has them, so they are no modules of the build
const STYLES = {
	'@fontsource-variable/jetbrains-mono': 'JetBrains Mono',
	'@fontsource-variable/schibsted-grotesk': 'Schibsted Grotesk',
	'@wirecore/wirelayer-tokens': '',
	tailwindcss: '',
};
// They name their licence, but bring no text
const WITHOUT_TEXT = new Map(
	['wxt', '@wxt-dev/browser'].map((name) => [
		name,
		'This package has no licence file. The text of the same repository is at @wxt-dev/storage.',
	])
);

// Whose small helpers can be in the build, by the start of their module names
const TOOLS = [
	['\0vite/', 'vite'],
	['\0rolldown/', 'rolldown'],
	// For the first scoped style
	['\0plugin-vue:', '@vitejs/plugin-vue'],
];

// Not `build.license` of Vite: pages and background are two builds, of which the
// second would overwrite the file of the first, and it knows no fonts or styles.
async function writeLicences(wxt: Wxt, output: BuildOutput) {
	const installed = join(wxt.config.root, '../../node_modules');
	const names = new Map(
		Object.entries(STYLES).map(([name, font]) => [
			join(installed, name),
			font,
		])
	);
	for (const { chunks } of output.steps) {
		for (const chunk of chunks) {
			if (chunk.type !== 'chunk') continue;
			for (const id of chunk.moduleIds) {
				const dir =
					// eslint-disable-next-line security/detect-unsafe-regex -- only paths of the build
					/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/.exec(id)?.[0] ??
					TOOLS.filter(([start]) => id.startsWith(start)).map(
						([, name]) => join(installed, name)
					)[0];
				if (dir && !names.has(dir)) names.set(dir, '');
				if (
					!dir &&
					id.startsWith('\0') &&
					!id.startsWith('\0virtual:wxt-')
				)
					throw new Error(
						`The licence of the module ${id.slice(1)} is not known. See "licences" in CONTRIBUTING.md.`
					);
			}
		}
	}

	/* eslint-disable security/detect-non-literal-fs-filename -- installed packages and the build */
	const line = '='.repeat(72);
	const entries = await Promise.all(
		[...names].map(async ([dir, font]) => {
			const { name, version, license, repository } = JSON.parse(
				await readFile(join(dir, 'package.json'), 'utf8')
			) as {
				name: string;
				version: string;
				license: string;
				repository: string | { url: string };
			};
			const source =
				typeof repository === 'string' ? repository : repository.url;
			const files = (await readdir(dir)).filter((file) =>
				/^(licen[cs]e|copying|notice)/i.test(file)
			);
			const texts = await Promise.all(
				files.map((file) => readFile(join(dir, file), 'utf8'))
			);
			const found = texts
				.join('\n\n')
				// Vite adds those of its own tools, which are not in the extension
				.split('# Licenses of bundled dependencies')[0]
				.trim();
			const text = found || WITHOUT_TEXT.get(name);
			if (!text)
				throw new Error(
					`${name} has no licence file. See "licences" in CONTRIBUTING.md.`
				);
			const title = `${font && `${font}, `}${name} ${version} (${license})`;
			return `${line}\n${title}\n${source}\n${line}\n\n${text}\n`;
		})
	);
	const byHand = await readFile(join(wxt.config.root, 'notices.txt'), 'utf8');

	const fileName = 'licences.txt';
	await writeFile(
		join(wxt.config.outDir, fileName),
		// The mark at the start makes browsers read it as UTF-8
		`\uFEFFWireLock contains the following work of others.\n\n${[...entries.sort(), byHand].join('\n')}`
	);
	/* eslint-enable security/detect-non-literal-fs-filename */
	output.publicAssets.push({ type: 'asset', fileName });
}

// See https://wxt.dev/api/config.html
export default defineConfig({
	modules: ['@wxt-dev/module-vue'],
	// Runs in the dev container: reachable from the host, and there is no browser to start.
	dev: {
		server: {
			port: 8103,
			host: '0.0.0.0',
			origin: 'http://localhost:8103',
		},
	},
	webExt: { disabled: true },
	hooks: { 'build:done': writeLicences },
	zip: { name: 'wirelock-extension', zipSources: false },
	manifest: ({ browser }) => ({
		name: 'WireLock',
		description: '__MSG_description__',
		default_locale: 'en',
		// `favicon` exists in Chrome only
		permissions: [
			'storage',
			'tabs',
			'alarms',
			'contextMenus',
			// Chrome stops at 10 MB otherwise, less than a full account needs
			'unlimitedStorage',
			// The sign-in window of WireCloud
			'identity',
			...(browser === 'firefox' ? [] : ['favicon']),
		],
		// Asked for only when importing from the browser
		optional_permissions: ['bookmarks'],
		// Asked for when connecting: only the address of the user's own server. All of
		// them only when the check of the links is switched on.
		optional_host_permissions: ['http://*/*', 'https://*/*'],
		action: {
			default_title: 'WireLock',
		},
		commands: {
			'save-page': {
				suggested_key: { default: 'Alt+Shift+L' },
				description: '__MSG_savePage__',
			},
		},
		// Argon2id is WebAssembly
		content_security_policy: {
			extension_pages:
				"script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
		},
		...(browser === 'firefox'
			? {
					browser_specific_settings: {
						gecko: {
							id: 'wirelock@wirecore.net',
							strict_min_version: '153.0',
						},
					},
				}
			: // The first one with X25519 in WebCrypto
				{ minimum_chrome_version: '133' }),
	}),
	vite: () => ({
		plugins: [wirelayer(), tailwindcss()],
		// The extension CSP blocks `data:` fonts
		build: { assetsInlineLimit: 0 },
	}),
});
