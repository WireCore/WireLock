// Import it before anything of the server: the settings are read once.
import { CLIENT_ID, CLIENT_SECRET, start } from './fakeWireCloud.js';

/// The WireCloud of this test file, which has to stop it.
export const cloud = await start();
export const ISSUER = `${cloud.url}/api/auth`;
export const OTHER_REDIRECT = 'http://localhost:9999/dev';

Object.assign(process.env, {
	AUTH_MODE: 'wirecloud',
	WIRECLOUD_ISSUER: ISSUER,
	WIRECLOUD_CLIENT_ID: CLIENT_ID,
	WIRECLOUD_CLIENT_SECRET: CLIENT_SECRET,
	WIRECLOUD_TOOL_ISSUER: cloud.url,
	EXTENSION_REDIRECT_URIS: OTHER_REDIRECT,
});
