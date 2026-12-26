// A device of somebody in an organisation, and what a page of it does
import type { BookmarkContent } from '@wirelock/core';
import { ACCOUNT, ITEM, VAULT } from '../src/draft.ts';
import { createApi, syncOnce, type SyncResult } from '../src/index.ts';
import type { Change, ChangesRequest, StoredRecord } from '../src/types.ts';
import {
	ACCOUNT_ID,
	accountRecord,
	contentOf,
	Device,
	insideOf,
	keyIn,
	seal,
	sealName,
	sealShared,
} from './device.ts';
import type { FakeOrg } from './fakeOrg.ts';
import { FakeServer } from './fakeServer.ts';

export interface Request {
	path: string;
	body: unknown;
	send: () => Promise<Response>;
}

export class Person extends Device {
	server = new FakeServer();
	requests: Omit<Request, 'send'>[] = [];
	network: (request: Request) => Promise<Response> = ({ send }) => send();
	api = createApi(
		'https://sync.example.com',
		async () => 'token',
		async (url, init) => {
			const path = url.split('/api/v1/')[1]!;
			const body = JSON.parse(init.body as string) as unknown;
			this.requests.push({ path, body });
			const send = () => this.server.fetch(url, init);
			return this.network({ path, body, send });
		}
	);

	constructor(name: string, org: FakeOrg) {
		super();
		this.server.org = org;
		this.server.person = name;
		this.server.data.keys = {
			accountId: ACCOUNT_ID,
			record: accountRecord,
			revision: 1,
		};
		this.records.set(ACCOUNT + ACCOUNT_ID, accountRecord as object);
	}

	sync = (): Promise<SyncResult> => syncOnce(this.api, this);

	get sent(): Change[] {
		return this.requests
			.filter(({ path }) => path === 'changes')
			.flatMap(({ body }) => (body as ChangesRequest).changes);
	}

	seal(
		item: string,
		v: string,
		content: BookmarkContent,
		t?: number | null
	): StoredRecord {
		const vault = this.vault(v)!;
		if (vault.org === undefined) return seal(item, v, vault, content, t);
		const key = { key: keyIn(vault.key!), version: vault.version! };
		return sealShared(item, v, key, content, t);
	}

	write(item: string, title: string, v?: string): void {
		const old = this.records.get(ITEM + item);
		const content = old && contentOf(old.d!);
		this.save(
			ITEM + item,
			this.seal(
				item,
				(v ?? old?.v)!,
				{ ...content, title } as BookmarkContent,
				old?.t
			)
		);
	}

	trash(item: string, t = 5): void {
		this.save(ITEM + item, { ...this.records.get(ITEM + item), t });
	}

	remove = (item: string) => this.save(ITEM + item, null);

	rename(v: string, name: string): void {
		const vault = this.vault(v)!;
		const sealed = sealName(name, keyIn(vault.key!));
		this.save(VAULT + v, { ...vault, name: sealed });
	}

	title(item: string): string | undefined {
		const record = this.records.get(ITEM + item);
		return record
			? (contentOf(record.d!) as BookmarkContent).title
			: undefined;
	}

	// The key of an entry's vault as this device has it for that version
	keyFor({ v, kv }: StoredRecord): string | undefined {
		const { theirs, base } = this.marks.get(VAULT + v) ?? {};
		// Also of a vault that was removed here
		const vault = this.vault(v!) ?? theirs?.record ?? base;
		if (vault?.version === kv && vault?.key) return keyIn(vault.key);
		const old = this.kept.get(v!)?.grants.find((g) => g.kv === kv);
		return old && keyIn(old.key);
	}

	canOpen = (item: string, record: StoredRecord): boolean => {
		const inside = insideOf(record.k!);
		return inside.itemId === item && inside.key === this.keyFor(record);
	};
}
