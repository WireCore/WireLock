// The bookmark file which every browser reads and writes ("Netscape" format)
import type { ReadableItem, Tag, Vault } from '../types/items';
import { groupByParent, normalizeUrl, tagsOf } from './items';

export interface ImportNode {
	type: 'folder' | 'bookmark';
	title: string;
	url?: string;
	note?: string;
	tags?: string[];
	createdAt?: number;
	children?: ImportNode[];
}

// Other browsers split `TAGS` at every comma. Names with one are written there
// without it, and all names of the entry as JSON in this attribute of our own.
const OWN_TAGS = 'WIRELOCK_TAGS';

function tagsIn(link: Element): string[] | undefined {
	let names: unknown;
	try {
		names = JSON.parse(link.getAttribute(OWN_TAGS) ?? '');
	} catch {
		// None, or not ours
	}
	const all =
		Array.isArray(names) && names.every((n) => typeof n === 'string')
			? names
			: (link.getAttribute('TAGS') ?? '').split(',');
	const tags = all.map((name) => name.trim()).filter(Boolean);
	return tags.length > 0 ? tags : undefined;
}

// Without the list of a folder: it is inside of a description, and of a heading
// which is not closed
function textOf(el: Element): string {
	let text = '';
	for (const node of el.childNodes) {
		if (node.nodeName === 'DL') break;
		text += node.textContent;
	}
	return text.trim();
}

function dateIn(el: Element): number | undefined {
	const seconds = Number(el.getAttribute('ADD_DATE'));
	return seconds > 0 ? seconds * 1000 : undefined;
}

// The file is not trusted: its document is never shown, so nothing in it loads
// or runs. Tolerates what browsers repair; no bookmarks at all if it is
// another kind of file.
export function parseBookmarksHtml(html: string): ImportNode[] {
	const page = new DOMParser().parseFromString(html, 'text/html');
	const root: ImportNode[] = [];
	const lists = new Map<Element, ImportNode[]>();
	// The last heading, until its list begins
	let folder: ImportNode | undefined;
	// The last bookmark, which a description belongs to
	let bookmark: ImportNode | undefined;
	for (const el of page.querySelectorAll('dl, h3, a, dd')) {
		const outer = el.parentElement?.closest('dl');
		const list = (outer && lists.get(outer)) ?? root;
		const name = el.nodeName;
		if (name === 'DL') {
			lists.set(el, folder?.children ?? list);
			folder = bookmark = undefined;
			continue;
		}
		// A link of an ordinary page
		if (!el.closest('dl, dt')) continue;
		if (name === 'DD') {
			if (bookmark) bookmark.note ??= textOf(el) || undefined;
		} else if (name === 'H3') {
			folder = {
				type: 'folder',
				title: textOf(el),
				createdAt: dateIn(el),
				children: [],
			};
			bookmark = undefined;
			list.push(folder);
		} else {
			const url = el.getAttribute('HREF') ?? '';
			// The browser repeats a link which is not closed around the blanks
			// and the description that follow
			if (
				url === bookmark?.url &&
				(/^\s+$/.test(el.textContent) ||
					el.closest('dd, dl')?.matches('dd'))
			)
				continue;
			folder = undefined;
			bookmark = {
				type: 'bookmark',
				title: textOf(el),
				url,
				tags: tagsIn(el),
				createdAt: dateIn(el),
			};
			list.push(bookmark);
		}
	}
	return root;
}

const ENTITIES = new Map([
	['&', '&amp;'],
	['<', '&lt;'],
	['>', '&gt;'],
	['"', '&quot;'],
]);
const escape = (text: string) =>
	text.replace(/[&<>"]/g, (char) => ENTITIES.get(char)!);

function tagAttributes(names: string[]): string {
	if (names.length === 0) return '';
	const plain = names.map((n) => n.replace(/\s*,\s*/g, ' ').trim());
	const own = names.some((name) => name.includes(','))
		? ` ${OWN_TAGS}="${escape(JSON.stringify(names))}"`
		: '';
	return ` TAGS="${escape(plain.filter(Boolean).join(','))}"${own}`;
}

// Bookmarks and folders of all `vaults`, not encrypted. The format has no place for
// notes, and an address which WireLock would not open, for example of a script, must
// not get into a browser this way: the caller says how many are missing.
export function toBookmarksHtml(
	vaults: Vault[],
	items: ReadableItem[],
	tags: Tag[]
): string {
	const lines = [
		'<!DOCTYPE NETSCAPE-Bookmark-file-1>',
		'<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
		'<TITLE>Bookmarks</TITLE>',
		'<H1>Bookmarks</H1>',
		'<DL><p>',
	];
	const date = (createdAt: number) =>
		` ADD_DATE="${Math.floor(createdAt / 1000)}"`;
	const folder = (name: string, attributes: string, write: () => void) => {
		lines.push(`<DT><H3${attributes}>${escape(name)}</H3>`, '<DL><p>');
		write();
		lines.push('</DL><p>');
	};
	for (const vault of vaults) {
		const children = groupByParent(
			items.filter((i) => i.vaultId === vault.id)
		);
		const write = (parentId: string | null) => {
			for (const item of children.get(parentId) ?? []) {
				if (item.type === 'folder')
					folder(item.name, date(item.createdAt), () =>
						write(item.id)
					);
				else if (item.type === 'bookmark') {
					const url = normalizeUrl(item.url);
					if (!url) continue;
					const names = tagsOf(item, tags).map(({ name }) => name);
					lines.push(
						`<DT><A HREF="${escape(url)}"${date(item.createdAt)}${tagAttributes(names)}>${escape(item.title)}</A>`
					);
					if (item.note) lines.push(`<DD>${escape(item.note)}`);
				}
			}
		};
		if (vaults.length > 1) folder(vault.name, '', () => write(null));
		else write(null);
	}
	return [...lines, '</DL><p>', ''].join('\n');
}
