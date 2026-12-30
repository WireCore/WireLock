// A browser keeps the fields of a tab readable on the disk, to restore them.
// `autocomplete="off"` keeps the fields of notes out of it, as e2e/profile.spec.ts shows on
// the disk. That the others need it is not shown: there it is a precaution
import { expect, it } from 'vitest';
import { parse } from 'vue/compiler-sfc';

const sources = import.meta.glob<string>(
	'../{components,entrypoints}/**/*.vue',
	{ query: '?raw', import: 'default', eager: true }
);

// The e-mail address and that of the server are on the device anyway, and these codes
// count only for minutes
const PLAIN = ['username', 'url', 'one-time-code'];
// These say `off` by themselves
const SAFE = ['PinInput', 'Combobox', 'TagsInput'];
const ELEMENT = 1;

interface Node {
	type: number;
	tag?: string;
	props?: { name: string; value?: { content: string } }[];
	children?: Node[];
}
function fields(node: Node): Node[] {
	const isField =
		node.type === ELEMENT &&
		/input$|textarea$|^SearchField$|^Combobox$/i.test(node.tag!) &&
		!SAFE.includes(node.tag!);
	return [
		...(isField ? [node] : []),
		...(node.children ?? []).flatMap(fields),
	];
}
const valueOf = (node: Node, name: string) =>
	node.props!.find((prop) => prop.name === name)?.value?.content;

it('lets the browser keep no field with something private', () => {
	const all = Object.entries(sources).flatMap(([path, source]) =>
		fields(parse(source).descriptor.template!.ast as unknown as Node).map(
			(node) => ({ path, node })
		)
	);
	expect(all.length).toBeGreaterThan(40);
	const open = all.filter(({ path, node }) => {
		// Says `off` as long as the password shows
		if (path.endsWith('/LoginPassword.vue')) return false;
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
