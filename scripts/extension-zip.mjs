// Builds, packs and checks the extension for Chrome and Firefox, into
// apps/extension/.output. A build with a problem leaves no zip.
import { execFileSync } from 'node:child_process';
import { rmSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBuild } from './extension-check.mjs';
import { readVersion } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cwd = join(root, 'apps/extension');
const version = readVersion(root, 'apps/extension/package.json');

const zip = (browser) =>
	join(cwd, `.output/wirelock-extension-${version}-${browser}.zip`);
const browsers = ['chrome', 'firefox'];

for (const browser of browsers) rmSync(zip(browser), { force: true });
for (const browser of browsers) {
	execFileSync('npx', ['wxt', 'zip', '-b', browser, '--mv3'], {
		cwd,
		stdio: 'inherit',
	});
	const problems = checkBuild(join(cwd, `.output/${browser}-mv3`), browser);
	if (problems.length) {
		rmSync(zip(browser), { force: true });
		console.error(`${browser}:\n${problems.join('\n')}`);
		process.exit(1);
	}
	// Throws if WXT has given it another name.
	statSync(zip(browser));
}
