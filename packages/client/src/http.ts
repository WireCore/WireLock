// An answer other than 2xx, or one which is not what the protocol says
export class ApiError extends Error {
	readonly code: string;
	readonly status: number;
	// Seconds
	readonly retryAfter?: number;
	// Of the vaults or teams which it is about, with some codes
	readonly ids: string[];

	constructor(
		code: string,
		status: number,
		retryAfter?: number,
		ids: string[] = []
	) {
		super(code);
		this.name = 'ApiError';
		this.code = code;
		this.status = status;
		this.retryAfter = retryAfter;
		this.ids = ids;
	}
}

// The code of an answer which makes no sense: not one of the protocol
export const INVALID = 'invalid';

// No answer, or 502, 503, 504. Whether a change arrived is not known
export class Unreachable extends Error {
	constructor() {
		super('unreachable');
		this.name = 'Unreachable';
	}
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Call = <T>(
	method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
	path: string,
	body: unknown,
	check: (answer: unknown) => answer is T
) => Promise<T>;

// Longer than the server takes for its slowest answer: without an end, a
// connection which died would keep every later sync waiting
const TIMEOUT = 120_000;

export function createCall(
	origin: string,
	token: () => Promise<string | null>,
	fetch: Fetch = (url, init) => globalThis.fetch(url, init)
): Call {
	return async (method, path, body, check) => {
		const bearer = await token();
		let response: Response;
		let text: string;
		try {
			response = await fetch(new URL(path, origin).href, {
				method,
				headers: {
					...(bearer !== null && {
						authorization: `Bearer ${bearer}`,
					}),
					...(body !== undefined && {
						'content-type': 'application/json',
					}),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				credentials: 'omit',
				redirect: 'error',
				cache: 'no-store',
				signal: AbortSignal.timeout(TIMEOUT),
			});
			text = await response.text();
		} catch {
			throw new Unreachable();
		}
		const { status } = response;
		if (status === 502 || status === 503 || status === 504)
			throw new Unreachable();
		const answer = parse(text);
		if (!response.ok) {
			const wait = Number(response.headers.get('retry-after') ?? NaN);
			throw new ApiError(
				codeOf(answer),
				status,
				wait >= 0 ? wait : undefined,
				idsOf(answer)
			);
		}
		if (!check(answer)) throw new ApiError(INVALID, status);
		return answer;
	};
}

function parse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function codeOf(answer: unknown): string {
	const code: unknown =
		typeof answer === 'object' && answer !== null
			? Reflect.get(answer, 'code')
			: undefined;
	return typeof code === 'string' ? code : INVALID;
}

function idsOf(answer: unknown): string[] {
	const { vaultIds, teamIds }: { vaultIds?: unknown; teamIds?: unknown } =
		typeof answer === 'object' && answer !== null ? answer : {};
	const ids: unknown = vaultIds ?? teamIds;
	return Array.isArray(ids)
		? ids.filter((id): id is string => typeof id === 'string')
		: [];
}
