import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { wirelayer } from '@wirecore/wirelayer-recipes/vite';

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
