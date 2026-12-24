import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import background from '../entrypoints/background';
import { askBookmarks } from './browserBookmarks';

let granted: boolean;
let answer: (granted: boolean) => void;
const getTree = vi.fn();

beforeEach(() => {
	granted = false;
	getTree.mockReset().mockImplementation(async () => {
		if (!granted) throw new Error('no permission');
		return [{ children: [{ title: 'Bar', children: [] }] }];
	});
	Object.assign(fakeBrowser, { bookmarks: { getTree } });
	Object.assign(fakeBrowser.permissions, {
		request: () =>
			new Promise((done) => {
				answer = (value) => {
					granted = value;
					done(value);
				};
			}),
		remove: async () => {
			granted = false;
			return true;
		},
	});
});
afterEach(() => vi.restoreAllMocks());

// Until the locks which are asked for now were given
const settled = () => new Promise((done) => setTimeout(done, 20));

it('the background gives back a permission which is left over', async () => {
	granted = true;
	background.main();
	await vi.waitFor(() => expect(granted).toBe(false));
});

it('the background does not disturb a page which is reading', async () => {
	let read = () => {};
	getTree.mockImplementation(
		() => new Promise((done) => (read = () => done([{ children: [] }])))
	);
	const nodes = askBookmarks();
	background.main();
	await settled();
	answer(true);
	await vi.waitFor(() => expect(getTree).toHaveBeenCalled());
	background.main();
	await settled();
	expect(granted).toBe(true);
	read();
	expect(await nodes).toEqual([]);
	expect(granted).toBe(false);
});

it('gives the permission back though nobody uses the answer', async () => {
	getTree.mockRejectedValue(new Error('broken'));
	void askBookmarks();
	await settled();
	answer(true);
	await vi.waitFor(() => expect(getTree).toHaveBeenCalled());
	await vi.waitFor(() => expect(granted).toBe(false));
});

it('reads nothing when refused', async () => {
	const nodes = askBookmarks();
	answer(false);
	expect(await nodes).toBeUndefined();
	expect(getTree).not.toHaveBeenCalled();
});
