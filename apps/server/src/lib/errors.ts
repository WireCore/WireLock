/// An answer other than 2xx; `code` is one of docs/protocol.md.
export class ApiError extends Error {
	constructor(
		readonly statusCode: number,
		readonly code: string
	) {
		super(code);
	}
}
