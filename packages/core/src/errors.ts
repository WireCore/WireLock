export type CoreErrorCode = 'format' | 'decrypt' | 'kdf' | 'key';

export class CoreError extends Error {
	readonly code: CoreErrorCode;

	// The message is the code alone, so that no secret can end up in a log
	constructor(code: CoreErrorCode) {
		super(code);
		this.name = 'CoreError';
		this.code = code;
	}
}
