// A browser keeps the fields of a tab readable on the disk, to restore them.
// `autocomplete="off"` keeps the fields of notes out of it, as e2e/profile.spec.ts shows on
// the disk. That the others need it is not shown: there it is a precaution
import { afterEach, expect, it, vi } from 'vitest';
import { createSSRApp } from 'vue';
import { parse } from 'vue/compiler-sfc';
import { renderToString } from 'vue/server-renderer';
import SecretInput from './SecretInput.vue';

const sources = import.meta.glob<string>(
	'../{components,entrypoints}/**/*.vue',
	{ query: '?raw', import: 'default', eager: true }
);

// The e-mail address and that of the server are on the device anyway, and these codes
// count only for minutes
const PLAIN = ['username', 'url', 'one-time-code'];
// These say `off` by themselves
const SAFE = ['PinInput', 'Combobox', 'TagsInput'];
// The login password, which a password manager may save, and how many fields. Every other
// password belongs into `SecretInput`: the master password, and those of files
const LOGIN = {
	'./FreshFields.vue': 1,
	'./page/server/LoginPassword.vue': 1,
	'./page/server/LoginPasswordDialog.vue': 3,
	'./page/server/TwoFactorDialog.vue': 1,
	'./page/server/TwoFactorOffDialog.vue': 1,
};
const ELEMENT = 1;

interface Node {
	type: number;
	tag?: string;
	props?: {
		name: string;
		value?: { content: string };
		arg?: { content: string };
	}[];
	children?: Node[];
}
function fields(node: Node, without = SAFE): Node[] {
	const isField =
		node.type === ELEMENT &&
		/input$|textarea$|^SearchField$|^Combobox$/i.test(node.tag!) &&
		!without.includes(node.tag!);
	return [
		...(isField ? [node] : []),
		...(node.children ?? []).flatMap((child) => fields(child, without)),
	];
}
const valueOf = (node: Node, name: string) =>
	node.props!.find((prop) => prop.name === name)?.value?.content;

const all = Object.entries(sources).flatMap(([path, source]) =>
	fields(parse(source).descriptor.template!.ast as unknown as Node).map(
		(node) => ({ path, node })
	)
);
afterEach(() => void vi.unstubAllEnvs());

it('lets the browser keep no field with something private', () => {
	expect(all.length).toBeGreaterThan(40);
	const open = all.filter(({ path, node }) => {
		// Says `off` as long as the password shows
		if (path.endsWith('/LoginPassword.vue')) return false;
		// Tested below
		if (path.endsWith('/SecretInput.vue') || node.tag === 'SecretInput')
			return false;
		const value = valueOf(node, 'autocomplete') ?? '';
		// It hands the attribute to its form, a `div` could do nothing with it
		if (node.tag === 'SearchField' && valueOf(node, 'as') === 'div')
			return true;
		return (
			value !== 'off' && !(node.tag === 'Input' && PLAIN.includes(value))
		);
	});
	expect(open.map(({ path, node }) => `${path}: ${node.tag}`)).toEqual([]);
});

it('has a password field for login passwords only', () => {
	const count: Record<string, number> = {};
	for (const { path, node } of all)
		if (node.tag === 'PasswordInput') count[path] = (count[path] ?? 0) + 1;
	expect(count).toEqual(LOGIN);
	// Neither written nor bound
	expect(
		all
			.filter(
				({ node }) =>
					valueOf(node, 'type') === 'password' ||
					node.props!.some(({ arg }) => arg?.content === 'type')
			)
			.map(({ path }) => path)
	).toEqual([]);
	expect(
		all.filter(({ node }) => node.tag === 'SecretInput').length
	).toBeGreaterThan(10);
});

it.each([
	['', 'off'],
	// There a field with `off` before a login password is taken as its user name
	['true', 'one-time-code'],
])('keeps a secret out of the browser (Firefox: "%s")', async (env, value) => {
	vi.stubEnv('FIREFOX', env);
	const html = await renderToString(
		createSSRApp(SecretInput, { modelValue: 'secret' })
	);
	const [input] = /<input[^>]*>/.exec(html)!;
	expect(input).toContain('type="text"');
	expect(input).toContain(`autocomplete="${value}"`);
	expect(input).toContain('spellcheck="false"');
	expect(input).toContain('writingsuggestions="false"');
	expect(input).toContain('[-webkit-text-security:disc]');
});

// The enhanced spell check of Chrome would send what is typed. A field does not inherit the
// attribute there, so each has its own
it('has no spell check in any field', () => {
	const checked = Object.entries(sources).flatMap(([path, source]) =>
		fields(
			parse(source).descriptor.template!.ast as unknown as Node,
			// Digits
			['PinInput', 'SecretInput']
		)
			.filter((node) =>
				node.tag === 'SearchField'
					? !node.props!.some(({ name }) => name === 'no-spellcheck')
					: valueOf(node, 'spellcheck') !== 'false'
			)
			.map((node) => `${path}: ${node.tag}`)
	);
	expect(checked).toEqual([]);
});

// The text prediction of Edge would send it too. This one is inherited, as
// e2e/orgs.spec.ts shows
it('has no writing suggestions in any page', () => {
	const pages = import.meta.glob<string>('../entrypoints/*/index.html', {
		query: '?raw',
		import: 'default',
		eager: true,
	});
	expect(Object.keys(pages)).toHaveLength(2);
	for (const page of Object.values(pages))
		expect(page).toMatch(/<html[^>]* writingsuggestions="false"/);
	for (const [path, source] of Object.entries(sources))
		expect(source, path).not.toMatch(/writingsuggestions(?!="false")/i);
});
