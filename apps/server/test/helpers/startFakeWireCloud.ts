// The WireCloud of the browser tests, in a process of its own
import { start } from './fakeWireCloud.js';

await start({ port: 8106, toolUrl: 'http://localhost:8105' });
