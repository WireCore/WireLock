// The last key of each shared vault which this device has accepted: docs/format.md,
// "Lineage of a vault key". A server can name any key of its own, so no other one is
// used, to read or to seal, unless it came from that one or the user lets it pass.
import {
	hashVaultKey,
	openLineage,
	type Anchor,
	type Lineage,
	type openVaultKey,
} from '@wirelock/core';

type VaultKey = Awaited<ReturnType<typeof openVaultKey>> & { version: number };

// A key which waits for the user
export interface ShownKey {
	version: number;
	hash: string;
}

export interface KnownAnchors {
	// By vault. `null`: there was one, but it does not open any more
	now: Map<string, Anchor | null>;
	// Not stored yet, with what was there before
	moved: Map<string, Anchor | null | undefined>;
	// `isOlder`: one which this device has had before
	refused: Map<string, ShownKey & { isOlder: boolean }>;
}

const hashAt = (lineage: Lineage | undefined, version: number) =>
	lineage && Object.hasOwn(lineage, version)
		? Reflect.get<Lineage, string>(lineage, String(version))
		: undefined;

// Whether they say the same about the key and who may have it. The name does not count.
export const isSameAnchor = (a?: Anchor | null, b?: Anchor | null): boolean => {
	const keyOf = (one?: Anchor | null) =>
		one && [one.version, one.hash, one.lineage, one.withdrawn];
	return JSON.stringify(keyOf(a)) === JSON.stringify(keyOf(b));
};

export function moveAnchor(
	{ now, moved }: KnownAnchors,
	vault: string,
	next: Anchor
): void {
	if (!moved.has(vault)) moved.set(vault, now.get(vault));
	now.set(vault, next);
}

// What the vault is called, read with the accepted key
export function nameAnchor(
	anchors: KnownAnchors,
	vault: string,
	name: string
): void {
	const anchor = anchors.now.get(vault);
	if (anchor && anchor.name !== name)
		moveAnchor(anchors, vault, { ...anchor, name });
}

// Whether the key may be used. `sealed`: the lineage which came with it
export async function admit(
	anchors: KnownAnchors,
	vault: string,
	{ version, key, raw }: VaultKey,
	sealed = ''
): Promise<boolean> {
	const hash = await hashVaultKey(vault, version, raw);
	const lineage = await openLineage(vault, version, key, sealed).catch(
		() => undefined
	);
	const anchor = anchors.now.get(vault);
	const isSame = anchor?.version === version && anchor.hash === hash;
	const isNext =
		!!anchor &&
		version > anchor.version &&
		hashAt(lineage, anchor.version) === anchor.hash;
	if (anchor !== undefined && !isSame && !isNext) {
		const isOlder = hashAt(anchor?.lineage, version) === hash;
		anchors.refused.set(vault, { version, hash, isOlder });
		return false;
	}
	anchors.refused.delete(vault);
	const next = {
		...{ version, hash },
		lineage: { ...lineage, ...(isSame && anchor.lineage) },
		...(anchor?.name !== undefined && { name: anchor.name }),
		...(anchor?.withdrawn && { withdrawn: anchor.withdrawn }),
	};
	if (!isSameAnchor(anchor, next)) moveAnchor(anchors, vault, next);
	return true;
}
