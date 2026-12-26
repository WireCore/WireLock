/// The JSON that WireCloud answers. Not from another address than `url`.
export async function fetchJson(
	url: string,
	init?: RequestInit
): Promise<unknown> {
	const response = await fetch(url, {
		...init,
		redirect: 'error',
		signal: AbortSignal.timeout(5_000),
	});
	if (!response.ok) throw new HttpError(response.status);
	return response.json();
}

class HttpError extends Error {
	constructor(status: number) {
		super();
		this.name = `HTTP ${status}`;
	}
}

/// Such as `ECONNREFUSED`, which `fetch` hides in the cause.
export function codeOf(error: unknown): string {
	const { name, code, cause } = error as Error & { code?: unknown };
	const inner = (cause as { code?: unknown } | undefined)?.code;
	return [inner, code].find((c) => typeof c === 'string') ?? name;
}
