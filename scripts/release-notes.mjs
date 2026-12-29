// Prints the section of a version in CHANGELOG.md: `release-notes.mjs <version>`.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The section without its heading, or undefined if it is missing or has no text
// besides headings, comments and definitions of links.
export function releaseNotes(changelog, version) {
	const section = changelog
		.split(/^## /m)
		.find((part) => part.startsWith(`[${version}]`))
		?.replace(/^.*\n?/, '')
		.trim();
	const text = section
		?.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/^\[[^\]]+\]:.*$/gm, '');
	if (!text || !/^[^#\s]/m.test(text)) return undefined;
	// A link relative to the repository leads nowhere on the page of a release.
	return `${section}\n`.replaceAll(
		/\]\((?![a-z]+:|#)/g,
		`](https://github.com/WireCore/WireLock/blob/${version}/`
	);
}

// A final version needs the day of its release in the heading, a candidate does not.
const hasDate = (changelog, version) =>
	version.includes('-rc') ||
	/^\d{4}-\d{2}-\d{2}\s*\n/.test(changelog.split(`\n## [${version}] - `)[1]);

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const version = process.argv[2];
	const root = join(dirname(fileURLToPath(import.meta.url)), '..');
	const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
	const notes = releaseNotes(changelog, version);
	if (!notes) {
		console.error(`CHANGELOG.md has no section for "${version ?? ''}"`);
		process.exit(1);
	}
	if (!hasDate(changelog, version)) {
		console.error(
			`CHANGELOG.md has no date for ${version}: write its heading as "## [${version}] - YYYY-MM-DD", with the day of the release`
		);
		process.exit(1);
	}
	process.stdout.write(notes);
}
