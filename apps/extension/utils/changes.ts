import { StorageError } from './records';

// What the forms change
const FIELDS = ['title', 'url', 'content', 'note', 'name', 'color'];

// Something else is stored by now in fields which a form changed too
export class ChangedError extends StorageError {
	readonly theirs: Record<string, string>;

	constructor(theirs: Record<string, string>) {
		super('changed');
		this.theirs = theirs;
	}
}

const text = (from: object, name: string) =>
	(Reflect.get(from, name) as string | undefined) ?? '';

// `mine` with what is stored now in every field which is still as in `known`,
// which the form began with
export function onlyChanged<T extends object>(
	mine: T,
	known: object,
	stored: object
): T {
	const result = { ...mine };
	const theirs: Record<string, string> = {};
	for (const name of FIELDS) {
		const [own, start, now] = [mine, known, stored].map((from) =>
			text(from, name)
		);
		if (own === start) Reflect.set(result, name, Reflect.get(stored, name));
		else if (now !== start && now !== own) Reflect.set(theirs, name, now);
	}
	if (Object.keys(theirs).length > 0) throw new ChangedError(theirs);
	return result;
}
