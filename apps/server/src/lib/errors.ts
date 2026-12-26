/// An answer other than 2xx; `code` is one of docs/protocol.md.
export class ApiError extends Error {
	constructor(
		readonly statusCode: number,
		readonly code: string,
		/// More fields of the answer, only ids
		readonly details: { vaultIds?: string[]; teamIds?: string[] } = {}
	) {
		super(code);
	}
}
