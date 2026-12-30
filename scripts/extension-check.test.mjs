import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPECTED, findProblems } from './extension-check.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const chrome = {
	manifest_version: 3,
	name: 'WireLock',
	...EXPECTED.chrome,
};
const firefox = {
	manifest_version: 3,
	name: 'WireLock',
	...EXPECTED.firefox,
};

// The files of a good build, changed by `files`.
const build = (manifest, files = {}) => ({
	'manifest.json': JSON.stringify(manifest),
	'licences.txt': 'WireLock contains the following work of others.',
	'app.html': '<script type="module" crossorigin src="/chunks/app.js">',
	'chunks/app.js': 'import{a}from"./b.js";open("https://example.com")',
	...files,
});

test('a good build of each browser has no problems', () => {
	assert.deepEqual(findProblems(build(chrome), 'chrome'), []);
	assert.deepEqual(findProblems(build(firefox), 'firefox'), []);
});

test('text which only looks like loading a script is fine', () => {
	const text = [
		'/* adapted from "https://example.com/x.js" */',
		'export const a="https://example.com"',
		'import{b}from"./b.js";const c="https://example.com"',
		'new Worker("/worker.js");d("https://example.com")',
	].join('\n');
	assert.deepEqual(
		findProblems(build(chrome, { 'chunks/app.js': text }), 'chrome'),
		[]
	);
});

test('pictures from elsewhere are fine, also beside a script', () => {
	const page = [
		'<script type="module" src="/app.js"></script>',
		'<img src="data:image/png;base64,x"><img alt=">" src="blob:x">',
		'<img src="https://example.com/x.png">',
	].join('');
	const text = 'const img=new Image();img.src="https://example.com/x.png"';
	assert.deepEqual(
		findProblems(
			build(chrome, { 'app.html': page, 'chunks/app.js': text }),
			'chrome'
		),
		[]
	);
});

test('refuses a build of the other browser', () => {
	assert.notDeepEqual(findProblems(build(chrome), 'firefox'), []);
	assert.notDeepEqual(findProblems(build(firefox), 'chrome'), []);
});

// name, manifest, further files, the only problem
const bad = [
	[
		'host_permissions, even an empty list',
		{ ...chrome, host_permissions: [] },
		{},
		/^manifest\.json: host_permissions is not allowed$/,
	],
	...[
		['id', 'other@wirecore.net'],
		['strict_min_version', '128.0'],
	].map(([name, value]) => [
		`another ${name} in Firefox`,
		{
			...firefox,
			browser_specific_settings: {
				gecko: {
					...firefox.browser_specific_settings.gecko,
					[name]: value,
				},
			},
		},
		{},
		/^manifest\.json: browser_specific_settings is /,
	]),
	[
		'a key',
		{ ...chrome, key: 'MIIB' },
		{},
		/^manifest\.json: key is not allowed$/,
	],
	...['content_scripts', 'externally_connectable', 'update_url'].map(
		(key) => [
			`the unexpected key ${key}`,
			{ ...chrome, [key]: [] },
			{},
			/^manifest\.json: [a-z_]+ is not allowed$/,
		]
	),
	[
		'a permission too many',
		{ ...chrome, permissions: [...chrome.permissions, 'cookies'] },
		{},
		/^manifest\.json: permissions is .*cookies.*, expected /,
	],
	[
		'a missing permission',
		{ ...chrome, permissions: chrome.permissions.slice(1) },
		{},
		/^manifest\.json: permissions is /,
	],
	[
		'the permission of Chrome in Firefox',
		{ ...firefox, permissions: chrome.permissions },
		{},
		/^manifest\.json: permissions is .*favicon/,
	],
	[
		'another optional permission',
		{ ...chrome, optional_permissions: ['bookmarks', 'history'] },
		{},
		/^manifest\.json: optional_permissions is .*history/,
	],
	[
		'other optional hosts',
		{ ...chrome, optional_host_permissions: ['<all_urls>'] },
		{},
		/^manifest\.json: optional_host_permissions is .*<all_urls>/,
	],
	[
		'a weaker policy for scripts',
		{
			...chrome,
			content_security_policy: {
				extension_pages: "script-src 'self' 'unsafe-eval'",
			},
		},
		{},
		/^manifest\.json: content_security_policy is .*unsafe-eval/,
	],
	[
		'localhost in the manifest',
		{ ...chrome, description: 'http://localhost:8103' },
		{},
		/^manifest\.json: names localhost$/,
	],
	[
		'a source map',
		chrome,
		{ 'chunks/app.js.map': '{}' },
		/^chunks\/app\.js\.map: is a source map$/,
	],
	[
		'a source map inside of a script',
		chrome,
		{ 'chunks/app.js': 'x\n//# sourceMappingURL=data:application/json,x' },
		/^chunks\/app\.js: has a source map$/,
	],
	[
		'a page with a script from another origin',
		chrome,
		{ 'app.html': '<script\n async src="https://example.com/x.js">' },
		/^app\.html: loads a script from another origin$/,
	],
	[
		'a page with a script from another origin, without a scheme',
		chrome,
		{ 'app.html': "<script src='//example.com/x.js'>" },
		/^app\.html: loads a script from another origin$/,
	],
	[
		'an import from another origin',
		chrome,
		{ 'chunks/app.js': 'import{a}from"https://example.com/x.js"' },
		/^chunks\/app\.js: loads a script from another origin$/,
	],
	[
		'a dynamic import from another origin',
		chrome,
		{ 'chunks/app.js': 'await import(`https://example.com/x.js`)' },
		/^chunks\/app\.js: loads a script from another origin$/,
	],
	[
		'importScripts from another origin',
		chrome,
		{ 'background.js': 'importScripts("https://example.com/x.js")' },
		/^background\.js: loads a script from another origin$/,
	],
	...[
		[
			'a page with a slash before src',
			'app.html',
			'<script/src=https://e.com/x>',
		],
		[
			'a page with a > in an earlier attribute',
			'app.html',
			'<script data-a=">" src="https://e.com/x.js">',
		],
		[
			'a page with a < in an earlier attribute',
			'app.html',
			`<script data-a="<" data-b='>' src="https://e.com/x.js">`,
		],
		['a page with a frame', 'app.html', '<iframe src="https://e.com/">'],
		['an import without names', 'a.js', 'import"https://e.com/x.js"'],
		[
			'an import with a comment',
			'a.js',
			'import(/* x */ "https://e.com/x")',
		],
		['an export', 'a.js', 'export*from"https://e.com/x.js"'],
		['a worker', 'a.js', 'new Worker("https://e.com/x.js")'],
		['a shared worker', 'a.js', "new SharedWorker('//e.com/x.js')"],
		['a second script', 'a.js', 'importScripts("/a.js","https://e.com/x")'],
		[
			'a script element',
			'a.js',
			's=document.createElement("script");s.src = "https://e.com/x.js"',
		],
		[
			'a frame element',
			'a.js',
			'f=document.createElement("iframe");f.src="https://e.com/"',
		],
		['a module file', 'a.mjs', 'import{a}from"https://e.com/x.js"'],
	].map(([name, file, content]) => [
		`${name}, with a script from another origin`,
		chrome,
		{ [file]: content },
		/^[a-z.]+: loads a script from another origin$/,
	]),
	[
		'an empty licence file',
		chrome,
		{ 'licences.txt': '' },
		/^licences\.txt: is missing or empty$/,
	],
];
for (const [name, manifest, files, problem] of bad)
	test(`refuses ${name}`, () => {
		const problems = findProblems(
			build(manifest, files),
			manifest.browser_specific_settings ? 'firefox' : 'chrome'
		);
		assert.equal(problems.length, 1, problems.join('\n'));
		assert.match(problems[0], problem);
	});

test('refuses the address of a script element made in another file', () => {
	const files = build(chrome, {
		'a.js': 'export const make=()=>document.createElement(`script`)',
		'b.js': 's.src="https://example.com/x.js"',
	});
	assert.deepEqual(findProblems(files, 'chrome'), [
		'b.js: loads a script from another origin',
	]);
});

test('refuses a missing licence file', () => {
	const files = build(chrome);
	delete files['licences.txt'];
	assert.deepEqual(findProblems(files, 'chrome'), [
		'licences.txt: is missing or empty',
	]);
});

test('the list is that of CLAUDE.md', () => {
	const rule = /^- Manifest permissions are exactly[\s\S]*?(?=\n- )/m.exec(
		readFileSync(join(root, 'CLAUDE.md'), 'utf8')
	)[0];
	const [always, chromeOnly] = rule.split('plus `favicon` in Chrome only');
	assert.notEqual(chromeOnly, undefined);
	const names = (text) =>
		[...text.matchAll(/`([^`]+)`/g)].map(([, name]) => name);
	assert.deepEqual(names(always), EXPECTED.firefox.permissions);
	assert.deepEqual(
		[...EXPECTED.firefox.permissions, 'favicon'],
		EXPECTED.chrome.permissions
	);
	for (const list of Object.values(EXPECTED))
		assert.deepEqual(names(chromeOnly), [
			...list.optional_permissions,
			'host_permissions',
			'optional_host_permissions',
			...list.optional_host_permissions,
			'key',
		]);
});

test('the command prints the problems of a folder and fails', () => {
	const dir = join(mkdtempSync(join(tmpdir(), 'extension-')), 'chrome-mv3');
	mkdirSync(dir);
	const run = () =>
		spawnSync('node', [join(root, 'scripts/extension-check.mjs'), dir], {
			encoding: 'utf8',
		});
	writeFileSync(join(dir, 'manifest.json'), JSON.stringify(chrome));
	writeFileSync(join(dir, 'licences.txt'), 'x');
	assert.equal(run().status, 0);
	writeFileSync(join(dir, 'app.js.map'), '{}');
	const failed = run();
	assert.equal(failed.status, 1);
	assert.equal(failed.stderr, 'app.js.map: is a source map\n');
});
