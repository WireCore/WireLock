import { fileURLToPath } from 'node:url';
import nunjucks from 'nunjucks';
import { env } from './env.js';
import { sendMail } from './mailer.js';

export type Language = 'de' | 'en';

const SUBJECTS = {
	'verify.de': 'WireLock: E-Mail-Adresse bestätigen',
	'verify.en': 'WireLock: confirm your e-mail address',
	'reset.de': 'WireLock: Login-Passwort zurücksetzen',
	'reset.en': 'WireLock: reset your login password',
	'recovery-asked.de': 'WireLock: Wiederherstellung angefragt',
	'recovery-asked.en': 'WireLock: recovery requested',
	'recovery-waits.de': 'WireLock: ein Mitglied braucht deine Hilfe',
	'recovery-waits.en': 'WireLock: a member needs your help',
	'recovery-done.de': 'WireLock: Zugang wiederhergestellt',
	'recovery-done.en': 'WireLock: access recovered',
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

export const sendCode = (
	kind: 'verify' | 'reset',
	to: string,
	code: string,
	language: Language
): Promise<void> => send(kind, to, { code }, language);

/// About the recovery of `email` in the organisation `org`: `asked` and `done` for them,
/// `waits` for who can help.
export const sendRecovery = (
	kind: 'asked' | 'waits' | 'done',
	to: string,
	about: { org: string; email: string },
	language: Language
): Promise<void> => send(`recovery-${kind}`, to, about, language);

async function send(
	kind: 'verify' | 'reset' | `recovery-${'asked' | 'waits' | 'done'}`,
	to: string,
	values: Record<string, string>,
	language: Language
): Promise<void> {
	const name = `${kind}.${language}` as const;
	const text = templates.render(`${name}.njk`, {
		...values,
		url: env.PUBLIC_URL,
	});
	// eslint-disable-next-line security/detect-object-injection -- closed union
	await sendMail(to, SUBJECTS[name], text);
}
