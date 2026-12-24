import { fileURLToPath } from 'node:url';
import nunjucks from 'nunjucks';
import { env } from './env.js';
import { sendMail } from './mailer.js';

type Language = 'de' | 'en';

const SUBJECTS = {
	'verify.de': 'WireLock: E-Mail-Adresse bestätigen',
	'verify.en': 'WireLock: confirm your e-mail address',
	'reset.de': 'WireLock: Login-Passwort zurücksetzen',
	'reset.en': 'WireLock: reset your login password',
};

// Next to this file in src/ and in dist/, where the build copies them. The
// mails are plain text, so nothing is escaped.
const templates = nunjucks.configure(
	fileURLToPath(new URL('../templates', import.meta.url)),
	{ autoescape: false }
);

/// The first of our languages in an `Accept-Language` header; browsers sort it
/// by preference.
export function languageOf(header?: string | null): Language {
	const found = /(?:^|,)\s*(de|en)(?![a-z])/i.exec(header ?? '');
	return found?.[1]?.toLowerCase() === 'de' ? 'de' : 'en';
}

export async function sendCode(
	kind: 'verify' | 'reset',
	to: string,
	code: string,
	language: Language
): Promise<void> {
	const name = `${kind}.${language}` as const;
	const text = templates.render(`${name}.njk`, { code, url: env.PUBLIC_URL });
	// eslint-disable-next-line security/detect-object-injection -- closed union
	await sendMail(to, SUBJECTS[name], text);
}
