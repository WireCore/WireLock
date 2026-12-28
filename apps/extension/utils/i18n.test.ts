import { describe, expect, it } from 'vitest';
import { parse } from 'vue/compiler-sfc';
import de from '../locales/de.json';
import en from '../locales/en.json';
import messagesDe from '../public/_locales/de/messages.json';
import messagesEn from '../public/_locales/en/messages.json';
import { GROUPS, LOGGED } from './orgLog';
import { TAG_COLORS } from './tags';

// Every text with its key path, e.g. `description.message`
function texts(value: object, prefix = ''): [string, unknown][] {
	return Object.entries(value).flatMap(([key, child]) =>
		typeof child === 'object' && child !== null
			? texts(child as object, `${prefix}${key}.`)
			: [[`${prefix}${key}`, child]]
	);
}

describe.each([
	['locales', de, en],
	['_locales messages', messagesDe, messagesEn],
])('%s', (_name, german, english) => {
	it('has the same keys in German and English, none empty', () => {
		const keys = (value: object) =>
			texts(value)
				.map(([key]) => key)
				.sort();
		expect(keys(german)).toEqual(keys(english));

		for (const [key, text] of [...texts(german), ...texts(english)]) {
			expect(String(text).trim(), key).not.toBe('');
		}
	});
});

// Voice control finds a button by what it shows
it('names the buttons of the trash with the text they show', () => {
	for (const {
		trash,
		delete: { submit },
	} of [de, en]) {
		const lower = (text: string) => text.toLowerCase();
		expect(lower(trash.removeOf)).toContain(lower(submit));
		expect(lower(trash.restoreOf)).toContain(lower(trash.restore));
	}
});

// Every file which may use a key, as text
const sources = import.meta.glob<string>(
	[
		'../{components,composables,entrypoints,utils}/**/*.{ts,vue}',
		'!**/*.test.ts',
	],
	{ query: '?raw', import: 'default', eager: true }
);

// Keys built in the code, e.g. t(`openMenu.${value}`), with every value
const templates: Record<string, string[]> = {
	openMenu: ['tab', 'window', 'private'],
	org: ['owner', 'admin', 'member'],
	right: ['read', 'write', 'manage'],
	share: ['read', 'write', 'manage'],
	log: [...LOGGED.keys()],
	logGroup: GROUPS,
	warning: [
		...['changedMember', 'changedOrg', 'confirmMember', 'confirmOrg'],
		'confirmService',
		...['own', 'ownGone', 'pins', 'vaultKey', 'vaultOlder', 'released'],
	]
		.flatMap((name) => [name, `${name}.result`])
		.concat('twoKeys', 'orgGone', 'sender', 'closed', 'sealed', 'forged')
		.concat('unusableMember', 'unusableOrg', 'unusableService', 'failed')
		.concat('closedVault', 'strangerVault.result', 'strangerTeam.result')
		.concat('strangerVault', 'strangerTeam')
		.flatMap((name) =>
			name.endsWith('.result')
				? [name]
				: ['title', 'text', 'todo'].map((part) => `${name}.${part}`)
		),
	renewal: [
		...['confirm', 'changed', 'unusable', 'items', 'closed'],
		...[
			'stranger',
			'right',
			'unproven',
			'withdrawn',
			'order',
			'limit',
			'failed',
		],
		'refused',
	],
	settings: ['system', 'light', 'dark'],
	tagColor: TAG_COLORS.map(({ name }) => name),
};

const keys = texts(de).map(([key]) => key);

describe('texts in the code', () => {
	const code = Object.values(sources).join('\n');

	it('lists every key template of the code', () => {
		const built = [...code.matchAll(/[^a-z]t\(\s*`([^`$]*)\.\$\{/g)].map(
			(match) => match[1]
		);
		expect([...new Set(built)].sort()).toEqual(
			Object.keys(templates).sort()
		);
	});

	it('uses every key', () => {
		const built = Object.entries(templates).flatMap(([prefix, values]) =>
			values.map((value) => `${prefix}.${value}`)
		);
		// The background reads its texts without vue-i18n
		for (const name of Object.keys(de.contextMenu))
			if (code.includes(`text.${name}`))
				built.push(`contextMenu.${name}`);
		const unused = keys.filter(
			(key) =>
				!built.includes(key) &&
				![`'${key}'`, `"${key}"`].some((quoted) =>
					code.includes(quoted)
				)
		);
		expect(unused).toEqual([]);
	});

	// Attributes whose value a user sees or hears
	const VISIBLE = [
		'alt',
		'aria-description',
		'aria-label',
		'close-label',
		'description',
		'error',
		'helper-text',
		'label',
		'placeholder',
		'success',
		'title',
		'value-text',
	];
	const ELEMENT = 1;
	const TEXT = 2;
	const INTERPOLATION = 5;
	const ATTRIBUTE = 6;
	const DIRECTIVE = 7;
	const letters = /\p{L}/u;

	// String literals in an expression which are neither a key nor compared
	const literals = (expression: string) =>
		[
			...expression
				.replace(/[!=]==?\s*('[^']*'|"[^"]*")/g, '')
				.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g),
		]
			.map((match) =>
				(match[1] ?? match[2] ?? match[3]).replace(/\$\{[^}]*\}/g, '')
			)
			.filter((text) => letters.test(text) && !keys.includes(text))
			// The prefix of a template listed above
			.filter((text) => !(text.slice(0, -1) in templates));

	// The parts of the compiler's AST which are read here
	interface Prop {
		type: number;
		name: string;
		value?: { content: string };
		arg?: { content: string };
		exp?: { content: string };
	}
	interface Node {
		type: number;
		// Of a text node; an interpolation holds an expression
		content: string & { content: string };
		props?: Prop[];
		children?: Node[];
	}

	function fixedTexts(node: Node): string[] {
		const found: string[] = [];
		if (node.type === TEXT && letters.test(node.content))
			found.push(node.content);
		if (node.type === INTERPOLATION)
			found.push(...literals(node.content.content));
		for (const prop of (node.type === ELEMENT && node.props) || []) {
			if (
				prop.type === ATTRIBUTE &&
				VISIBLE.includes(prop.name) &&
				letters.test(prop.value?.content ?? '')
			)
				found.push(`${prop.name}="${prop.value!.content}"`);
			if (
				prop.type === DIRECTIVE &&
				(prop.name === 'text' ||
					(prop.name === 'bind' &&
						VISIBLE.includes(prop.arg?.content ?? '')))
			)
				found.push(...literals(prop.exp?.content ?? ''));
		}
		return [...found, ...(node.children ?? []).flatMap(fixedTexts)];
	}

	const views = Object.entries(sources).filter(([path]) =>
		path.endsWith('.vue')
	);

	it('has no fixed visible text in any template', () => {
		expect(views.length).toBeGreaterThan(20);
		const found = views.flatMap(([path, source]) =>
			fixedTexts(
				parse(source).descriptor.template!.ast as unknown as Node
			).map((text) => `${path}: ${text.trim()}`)
		);
		expect(found).toEqual([]);
	});
});
