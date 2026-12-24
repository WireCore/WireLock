import type { Browser } from 'wxt/browser';
import type { ImportNode } from './bookmarksHtml';
import { report } from './report';

const PERMISSION = { permissions: ['bookmarks' as const] };

// Held by every page from its question until the permission is given back; a
// closed page lets go of it. Nothing else is locked inside.
const LOCK = 'wirelock-bookmarks';

function nodeOf(node: Browser.bookmarks.BookmarkTreeNode): ImportNode[] {
	// Only Firefox has separators, which also have an address
	if ((node as { type?: string }).type === 'separator') return [];
	const { title, dateAdded: createdAt, url } = node;
	if (url === undefined)
		return [
			{
				type: 'folder',
				title,
				createdAt,
				children: (node.children ?? []).flatMap(nodeOf),
			},
		];
	// The queries of Firefox
	if (url.startsWith('place:')) return [];
	return [{ type: 'bookmark', title, url, createdAt }];
}

async function readTree(): Promise<ImportNode[]> {
	try {
		const [root] = await browser.bookmarks.getTree();
		return (root.children ?? [])
			.flatMap(nodeOf)
			.filter((node) => node.children?.length !== 0);
	} finally {
		await browser.permissions.remove(PERMISSION).catch(report);
	}
}

// The top folders of the browser, without empty ones: it always has them all.
// `undefined` if the user refuses. Call first thing in a click, before any
// `await`: else the browser does not ask. Gives the permission back at once,
// also when nobody waits for the result any more.
export function askBookmarks(): Promise<ImportNode[] | undefined> {
	const asked = browser.permissions.request(PERMISSION);
	const nodes = navigator.locks.request(LOCK, { mode: 'shared' }, async () =>
		(await asked) ? readTree() : undefined
	);
	// A failure which nobody waits for is none
	nodes.catch(() => {});
	return nodes;
}

// For the background: a page closed before it gave the permission back leaves
// it behind. Does nothing while a page still needs it.
export async function dropBookmarks(): Promise<void> {
	await navigator.locks.request(LOCK, { ifAvailable: true }, async (lock) => {
		if (lock) await browser.permissions.remove(PERMISSION);
	});
}
