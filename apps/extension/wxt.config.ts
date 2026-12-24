import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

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
	manifest: {
		name: 'WireLock',
		description:
			'Encrypted bookmark and note manager protected by a master password. Sync across devices or store locally — fully private.',
		version: '0.2.0',
		permissions: ['storage', 'tabs', 'alarms'],
		action: {
			default_title: 'WireLock',
		},
	},
	vite: () => ({
		plugins: [tailwindcss()],
	}),
});
