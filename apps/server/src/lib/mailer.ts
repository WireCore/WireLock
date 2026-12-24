import nodemailer from 'nodemailer';
import { env } from './env.js';

/// Sends a plain-text mail.
export async function sendMail(
	to: string,
	subject: string,
	text: string
): Promise<void> {
	const transport = nodemailer.createTransport({
		host: env.SMTP_HOST,
		port: env.SMTP_PORT,
		// On 465 TLS starts at once, elsewhere with STARTTLS if offered.
		secure: env.SMTP_PORT === 465,
		auth: env.SMTP_USER
			? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD }
			: undefined,
		// The defaults are minutes.
		connectionTimeout: 10_000,
		greetingTimeout: 10_000,
		socketTimeout: 10_000,
	});
	await transport.sendMail({ from: env.SMTP_FROM, to, subject, text });
}
