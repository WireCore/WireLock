import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { env } from '../src/lib/env.js';
import { sendMail } from '../src/lib/mailer.js';

const original = { ...env };
afterEach(() => Object.assign(env, original));

it('hands a mail to the SMTP server', async () => {
	const received: string[] = [];
	let data = false;
	const server = createServer((socket) => {
		socket.write('220 test\r\n');
		socket.on('data', (chunk) => {
			for (const line of chunk.toString().split('\r\n').slice(0, -1)) {
				received.push(line);
				if (line === 'DATA') data = true;
				else if (line === '.') data = false;
				else if (data) continue;
				socket.write(data ? '354 go\r\n' : '250 ok\r\n');
			}
		});
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	Object.assign(env, {
		SMTP_HOST: '127.0.0.1',
		SMTP_PORT: (server.address() as AddressInfo).port,
		SMTP_FROM: 'WireLock <noreply@example.com>',
	});
	await sendMail('a@example.com', 'Subject', 'Line 1\nLine 2');
	server.close();
	expect(received).toContain('MAIL FROM:<noreply@example.com>');
	expect(received).toContain('RCPT TO:<a@example.com>');
	expect(received).toContain('From: WireLock <noreply@example.com>');
	expect(received).toContain('Subject: Subject');
	expect(received).toContain('Line 2');
});
