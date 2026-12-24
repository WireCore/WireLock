import type { ItemContent } from '@wirelock/core';

export type SavingMethod = 'browsercloud' | 'local' | 'custom';

interface Stored {
	id: string;
	vaultId: string;
}
type Content<T extends ItemContent['type']> = Extract<ItemContent, { type: T }>;

export type Bookmark = Stored & Content<'bookmark'>;
export type Folder = Stored & Content<'folder'>;
export type Note = Stored & Content<'note'>;
export type ReadableItem = Bookmark | Folder | Note;

// An entry which does not open, or whose vault is not there (yet)
export interface Unreadable extends Stored {
	type: 'unreadable';
	parentId: null;
	// In the trash: its vault is not there (yet), so emptying leaves it
	noVault?: boolean;
}

export type Item = ReadableItem | Unreadable;

export type Trashed = Item & { deletedAt: number };

export interface Vault {
	id: string;
	name: string;
	// All entries which name it, also those which no list shows
	size: number;
}

// Where an entry lies, or a form puts it
export type Place = Pick<ReadableItem, 'vaultId' | 'parentId'>;

// What the sidebar of the full page filters by
export type Kind = 'all' | 'bookmark' | 'note';
