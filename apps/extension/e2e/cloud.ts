// The server in the mode `wirecloud` and the WireCloud beside it, both made by
// `playwright.config.ts`, which reads the addresses here
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CLOUD_PORT = 8105;
export const CLOUD_ORIGIN = `http://localhost:${CLOUD_PORT}`;
export const CLOUD_URL = 'http://127.0.0.1:8106';

// Chrome makes the id of an extension from its path, and the server has to know the
// address with it. `first.setup.ts` puts it there.
export const CLOUD_EXTENSION = join(tmpdir(), 'wirelock-cloud-extension');
const id = createHash('sha256')
	.update(CLOUD_EXTENSION)
	.digest('hex')
	.slice(0, 32)
	.replace(/./g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
export const CLOUD_REDIRECT = `https://${id}.chromiumapp.org/`;
