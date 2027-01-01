import type { ItemContent } from '@wirelock/core';
import type { Rights } from '../utils/rights';

export type SavingMethod = 'browsercloud' | 'local' | 'server';

// Of `SetupView`; the recovery key follows
export type SetupStep = 'start' | 'place' | 'server' | 'password';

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

// Its `color` may be one of a later version
export interface Tag {
	id: string;
	vaultId: string;
	name: string;
	color: string;
	createdAt: number;
}
export type NewTag = Pick<Tag, 'name' | 'color'>;

// With what the person may do in it: `utils/rights.ts`
export interface Vault extends Rights {
	id: string;
	name: string;
	// All entries which name it, also those which no list shows, but no tags
	size: number;
	// Of an organisation
	shared?: true;
	// A private one from before a recovery, open with the old key: only for reading until
	// the server has it with the new one
	sealed?: true;
}

// Where an entry lies, or a form puts it
export type Place = Pick<ReadableItem, 'vaultId' | 'parentId'>;

// What the sidebar of the full page filters by
export type Kind = 'all' | 'bookmark' | 'note';
