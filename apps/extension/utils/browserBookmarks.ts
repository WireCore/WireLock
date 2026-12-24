import type { Browser } from 'wxt/browser';
import type { ImportNode } from './bookmarksHtml';
import { report } from './report';

const PERMISSION = { permissions: ['bookmarks' as const] };

// Call first thing in a click, before any `await`: else the browser refuses
export const requestBookmarks = (): Promise<boolean> =>
	browser.permissions.request(PERMISSION);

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

// The top folders of the browser, without empty ones: it always has them all.
// Gives the permission back at once: what follows needs only the result.
export async function readBookmarks(): Promise<ImportNode[]> {
	try {
		const [root] = await browser.bookmarks.getTree();
		return (root.children ?? [])
			.flatMap(nodeOf)
			.filter((node) => node.children?.length !== 0);
	} finally {
		await browser.permissions.remove(PERMISSION).catch(report);
	}
}
