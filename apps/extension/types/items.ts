export type SavingMethod = 'browsercloud' | 'local' | 'custom';

export interface Bookmark {
	id: string;
	type: 'bookmark';
	title: string;
	url: string;
	parentId: string | null;
	createdAt: number;
}

export interface Folder {
	id: string;
	type: 'folder';
	name: string;
	parentId: string | null;
	createdAt: number;
}

export interface Note {
	id: string;
	type: 'note';
	content: string;
	parentId: string | null;
	createdAt: number;
}

export type Item = Bookmark | Folder | Note;

export type AddType = 'url' | 'folder' | 'note';

// What the sidebar of the full page filters by
export type Kind = 'all' | 'bookmark' | 'note';
