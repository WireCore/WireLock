<script lang="ts" setup>
	// From the address of a server to a login there. Nothing typed here is
	// stored: a closed window goes on with what `useServer` keeps, the address.
	import {
		computed,
		nextTick,
		onUnmounted,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError, Unreachable } from '@wirelock/client';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import AddressForm from './AddressForm.vue';
	import CloudRefused from './CloudRefused.vue';
	import CloudSignIn from './CloudSignIn.vue';
	import CloudWaiting from './CloudWaiting.vue';
	import EmailCodeForm from './EmailCodeForm.vue';
	import MasterWarning from './MasterWarning.vue';
	import ResetLoginForm from './ResetLoginForm.vue';
	import ServerFailure from './ServerFailure.vue';
	import SignOutDialog from './SignOutDialog.vue';
	import SignInForm from './SignInForm.vue';
	import SignUpForm from './SignUpForm.vue';
	import TotpForm from './TotpForm.vue';
	import {
		knownLosses,
		useServer,
		type Losses,
	} from '@@/composables/useServer';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { useOrg } from '@@/composables/useOrg';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { vFocus } from '@@/utils/focus';
	import { StorageError } from '@@/utils/records';
	import { report } from '@@/utils/report';
	import {
		CLOUD_SERVER,
		hostOf,
		loginItem,
		normalizeAddress,
		readInstance,
		type Instance,
	} from '@@/utils/server';
	import { copyAccountId } from '@@/utils/serverArea';
	import {
		OTHER_CLOUD_ACCOUNT,
		failureOf,
		type Failure,
		type LoginField,
	} from '@@/utils/serverErrors';
	import { CloudError, type CloudReason } from '@@/utils/wirecloud';

	type View =
		| 'address'
		| 'signIn'
		| 'signUp'
		| 'totp'
		| 'emailCode'
		| 'reset'
		// Through WireCloud
		| 'cloud'
		| 'waiting'
		| 'refused';

	// `useServer().start()` has to be done. `notice`: why it is shown.
	// `again`: in a dialog, for the vault which is here.
	// `notMaster`: its master password must not get to this server, which has never
	// had it.
	const props = defineProps<{
		notice?: string;
		again?: boolean;
		notMaster?: boolean;
		// At `CLOUD_SERVER`: no address to type
		hosted?: boolean;
	}>();
	const emit = defineEmits<{
		// With the login password, for the comparison with the master password. Empty
		// after WireCloud, which has its own.
		signedIn: [password: string];
		leave: [];
	}>();

	const { t } = useI18n();
	const { checkPassword } = useAuth();
	const {
		login,
		connect,
		signIn,
		signInWithCloud,
		verifyTotp,
		signUp,
		sendCode,
		verifyEmail,
		requestReset,
		resetPassword,
	} = useServer();
	const { typedCode } = useOrg();

	// None while the server is asked who may sign up
	const view = ref<View>();
	const instance = shallowRef<Instance>();
	// As shown, and the only one which gets what is typed here. Another window
	// may connect elsewhere, see `follow`.
	const origin = ref<string>();
	const address = ref('');
	const email = ref('');
	const password = ref('');
	const resetSent = ref(false);
	// For a new login password, without asking the server for it
	const hasCode = ref(false);
	// Instead of a code of the app
	const isBackup = ref(false);
	const notice = ref(props.notice);
	const failure = shallowRef<Failure>();
	// The master password was typed to sign in, and nothing was sent
	const warns = ref(false);
	watch(password, () => (warns.value = false));
	const busy = ref(false);

	const registration = computed(
		() => instance.value?.registration ?? 'invite'
	);
	const host = computed(() => hostOf(origin.value ?? ''));
	// Without mails, codes come from the admin
	const sendsMail = computed(() => instance.value?.mail ?? false);

	const FIELDS: Record<View, LoginField[]> = {
		address: ['address'],
		signIn: ['email', 'password'],
		signUp: ['email', 'password', 'invite'],
		totp: ['code'],
		emailCode: ['code'],
		reset: ['email', 'password', 'code'],
		cloud: [],
		waiting: [],
		refused: [],
	};
	const errors = computed<Partial<Record<LoginField, string>>>(() => {
		const { field, text } = failure.value ?? {};
		if (!field || !view.value || !FIELDS[view.value].includes(field))
			return {};
		const isAdminCode = text === 'server.wrongMailCode' && !sendsMail.value;
		return { [field]: t(isAdminCode ? 'server.wrongAdminCode' : text!) };
	});
	const isAtField = computed(() => Object.keys(errors.value).length > 0);

	const heading = computed<{ title: string; text?: string }>(() => {
		const named = { host: host.value, email: email.value };
		switch (view.value) {
			case 'signUp':
				return registration.value === 'setup'
					? {
							title: t('server.firstTitle'),
							text: t('server.firstText', named),
						}
					: { title: t('server.create') };
			case 'totp':
				return {
					title: t('server.codeTitle'),
					text: t(
						isBackup.value
							? 'server.backupText'
							: 'server.codeText',
						named
					),
				};
			case 'emailCode':
				return {
					title: t('server.mailTitle'),
					text: t('server.mailText', named),
				};
			case 'reset':
				if (!sendsMail.value)
					return {
						title: t('server.resetTitle'),
						text: t('server.noMail'),
					};
				return resetSent.value
					? {
							title: t('server.newPassword'),
							text: t('server.resetSent', named),
						}
					: {
							title: t('server.resetTitle'),
							text: t(
								hasCode.value
									? 'server.haveCodeText'
									: 'server.resetText'
							),
						};
			case 'waiting':
				return {
					title: t('cloud.waitTitle'),
					text: t('cloud.waitText'),
				};
			case 'refused':
				return { title: t('cloud.refused') };
			default:
				return { title: t('server.title') };
		}
	});

	function show(next: View, why?: string) {
		failure.value = undefined;
		warns.value = false;
		notice.value = why;
		view.value = next;
	}

	// The user goes there: a password belongs to the form it was typed in
	function go(next: View) {
		password.value = '';
		resetSent.value = hasCode.value = false;
		show(next);
	}

	function fail(error: unknown) {
		failure.value = {
			...failureOf(error),
			host: view.value === 'address' ? hostOf(address.value) : host.value,
		};
	}

	// `task` begins at once: `connect` has to, in the click
	async function run(task: () => Promise<void>) {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		warns.value = false;
		try {
			await task();
		} catch (error) {
			fail(error);
			// No such page: its accounts may be of WireCloud by now
			if (error instanceof ApiError && error.code === 'NF')
				await arriveAnew();
		} finally {
			busy.value = false;
		}
		await follow();
	}

	const root = useTemplateRef<HTMLElement>('root');
	watch(failure, async () => {
		if (!isAtField.value) return;
		await nextTick();
		root.value
			?.querySelector<HTMLElement>('[aria-invalid="true"]')
			?.focus();
	});

	function arrive(now: Instance) {
		instance.value = now;
		// It takes no password, and no form here is for it
		if (now.authMode === 'wirecloud') return show('cloud', notice.value);
		show(now.registration === 'setup' ? 'signUp' : 'signIn', notice.value);
	}

	// If the server has changed between own accounts and WireCloud since this view
	// is open. Unless the user has gone on meanwhile, or it does not answer.
	async function arriveAnew() {
		const [shown, at] = [view.value, origin.value];
		if (!at) return;
		const now = await readInstance(at).catch(() => undefined);
		if (!now || now.authMode === instance.value?.authMode) return;
		if (view.value !== shown || origin.value !== at) return;
		notice.value = undefined;
		password.value = '';
		arrive(now);
	}

	// The attempt which this view waits for. What comes of an earlier one is of no
	// interest any more, however late.
	let attempt: AbortController | undefined;
	function stopWaiting() {
		attempt?.abort();
		attempt = undefined;
	}
	onUnmounted(stopWaiting);

	const { savingMethod } = useApp();
	const { goOn } = useSyncNotice();
	const refusal = shallowRef<{
		reason?: CloudReason | 'otherAccount';
		failure: Failure;
		hasCopy: boolean;
	}>();

	// Of the attempt: WireCloud asks which account
	let wantsOther = false;
	async function enterCloud(other = false) {
		wantsOther = other;
		const mine = (attempt = new AbortController());
		show('waiting');
		// The window has the focus meanwhile. Back here the title says where one is.
		void nextTick(() => title.value?.focus());
		try {
			await signInWithCloud(origin.value!, {
				signal: mine.signal,
				other,
			});
			if (attempt !== mine) return;
			attempt = undefined;
			show('cloud');
			emit('signedIn', '');
		} catch (error) {
			const hasCopy =
				savingMethod.value === 'server' &&
				!!(await copyAccountId().catch(report));
			if (attempt !== mine) return;
			attempt = undefined;
			refuse(error, hasCopy);
			const reason = error instanceof CloudError ? error.code : '';
			if (reason === 'cancelled' || reason === 'failed')
				await arriveAnew();
		}
		await follow();
	}
	function refuse(error: unknown, hasCopy: boolean) {
		const isOther =
			error instanceof StorageError && error.code === 'otherAccount';
		const reason = error instanceof CloudError ? error.code : undefined;
		// The user has closed the window
		if (reason === 'cancelled') return show('cloud', 'cloud.cancelled');
		refusal.value = isOther
			? {
					reason: 'otherAccount',
					failure: OTHER_CLOUD_ACCOUNT,
					hasCopy,
				}
			: { reason, failure: failureOf(error), hasCopy };
		show('refused');
	}
	function leaveCloud() {
		stopWaiting();
		show('cloud');
	}
	async function goOnWithout() {
		await goOn().catch(report);
		emit('leave');
	}

	const title = useTemplateRef<HTMLElement>('title');

	// Goes on where the login is now
	async function resume(now: string | undefined) {
		stopWaiting();
		origin.value = now;
		password.value = '';
		resetSent.value = hasCode.value = false;
		address.value = now ?? address.value;
		email.value ||= login.value?.email ?? '';
		view.value = undefined;
		if (now) await run(async () => arrive(await readInstance(now)));
		// Not reached: from the click on it also asks for the permission
		view.value ??= 'address';
	}

	// The stored login decides: `login` hears of a change a little later
	async function follow() {
		const now = (await loginItem.getValue())?.origin;
		if (busy.value || now === origin.value) return;
		// A login elsewhere is none for the hosted server
		if (props.hosted && now !== CLOUD_SERVER && !origin.value) return;
		notice.value = now ? 'server.changed' : 'server.signedOut';
		await resume(now);
	}
	watch(
		() => login.value?.origin,
		() => void follow().catch(report)
	);
	if (props.hosted && login.value?.origin !== CLOUD_SERVER)
		view.value = 'cloud';
	else void resume(login.value?.origin);

	// The fields stay open while the server is asked. So every task reads them
	// once, before its first `await`, and puts back what it has sent.
	const submitAddress = () => {
		const sent = address.value;
		return run(async () => {
			const found = connect(sent);
			notice.value = undefined;
			try {
				const now = await found;
				origin.value = normalizeAddress(sent);
				arrive(now);
			} finally {
				address.value = sent;
			}
		});
	};

	// The hosted server is connected in the click on "sign in"
	async function signInHere(other = false) {
		if (!origin.value) {
			address.value = CLOUD_SERVER;
			await submitAddress();
			if (!origin.value || view.value !== 'cloud') return;
		}
		await enterCloud(other);
	}

	interface Sent {
		origin: string;
		email: string;
		password: string;
	}
	const read = (): Sent => ({
		origin: origin.value!,
		email: email.value.trim(),
		password: password.value,
	});
	const runWith = (task: (sent: Sent) => Promise<void>) => {
		const sent = read();
		return run(async () => {
			try {
				await task(sent);
			} finally {
				email.value = sent.email;
				password.value = sent.password;
			}
		});
	};

	// The same for a login password which was typed just now. The vault which is
	// open may have the same one: then a new one is refused, and one which exists
	// is sent only if the user says so.
	const isMaster = async (typed: string) =>
		props.again && (await checkPassword(typed));
	const runWithPassword = (task: (sent: Sent) => Promise<void>) =>
		runWith(async (sent) => {
			if (await isMaster(sent.password))
				failure.value = {
					text: props.notMaster
						? 'serverMove.isMaster'
						: 'loginPassword.isMaster',
					field: 'password',
				};
			else await task(sent);
		});
	const submitSignIn = (anyway = false) =>
		props.notMaster
			? runWithPassword(enter)
			: runWith(async (sent) => {
					if (!anyway && (await isMaster(sent.password)))
						warns.value = true;
					else await enter(sent);
				});

	async function enter(sent: Sent) {
		try {
			const result = await signIn(sent.origin, sent.email, sent.password);
			if (result === 'code') {
				isBackup.value = false;
				show('totp');
			} else emit('signedIn', sent.password);
		} catch (error) {
			if (
				!(error instanceof ApiError) ||
				error.code !== 'EMAIL_NOT_VERIFIED'
			)
				throw error;
			// The first code may be too old, or there was none
			show('emailCode');
			await sendCode(sent.origin, sent.email).catch(fail);
		}
	}
	// What came before is done, and its code used up
	async function enterAfter(done: string, sent: Sent) {
		try {
			await enter(sent);
		} catch (error) {
			show('signIn', done);
			throw error;
		}
	}

	const submitSignUp = (inviteCode?: string) =>
		runWithPassword(async (sent) => {
			// One for the account, or only for an organisation: that comes once
			// WireLock is open
			const isNeeded = registration.value === 'invite';
			typedCode.value = inviteCode
				? {
						code: inviteCode,
						isOfOrg: !isNeeded,
						origin: sent.origin,
					}
				: undefined;
			try {
				const result = await signUp(
					sent.origin,
					sent.email,
					sent.password,
					isNeeded ? inviteCode : undefined
				);
				if (result === 'verify') show('emailCode');
				else emit('signedIn', sent.password);
			} catch (error) {
				typedCode.value = undefined;
				// Somebody else was first, or the server has changed
				if (error instanceof ApiError && error.code === 'I-RQ')
					instance.value = {
						...instance.value!,
						registration: 'invite',
					};
				throw error;
			}
		});

	const submitCode = (code: string) =>
		runWith(async (sent) => {
			try {
				await verifyTotp(code);
			} catch (error) {
				const { field } = failureOf(error);
				const known = error instanceof ApiError ? error.code : '';
				if (field === 'code' || known === 'RL') throw error;
				// The first step is over in any case
				if (known === 'INVALID_TWO_FACTOR_COOKIE')
					return show('signIn', 'server.expired');
				if (failureOf(error).text === 'server.otherAccount') {
					show('signIn');
					throw error;
				}
				return show('signIn', 'server.codeUsed');
			}
			emit('signedIn', sent.password);
		});

	const submitEmailCode = (code: string) =>
		runWith(async (sent) => {
			await verifyEmail(sent.origin, sent.email, code);
			await enterAfter('server.verified', sent);
		});
	const resend = () =>
		runWith(async (sent) => {
			notice.value = undefined;
			await sendCode(sent.origin, sent.email);
			notice.value = 'server.resent';
		});

	const askForReset = () =>
		runWith(async (sent) => {
			notice.value = undefined;
			await requestReset(sent.origin, sent.email);
			if (resetSent.value) notice.value = 'server.resent';
			resetSent.value = true;
		});
	function enterCode() {
		hasCode.value = true;
		show('reset');
	}
	const savePassword = (code: string, next: string) => {
		password.value = next;
		return runWithPassword(async (sent) => {
			try {
				await resetPassword(sent.origin, sent.email, code, next);
			} catch (error) {
				// It may count already, and the code is used up then
				if (error instanceof Unreachable)
					return show(
						'signIn',
						sendsMail.value
							? 'server.resetUnknown'
							: 'server.resetUnknownAdmin'
					);
				throw error;
			}
			await enterAfter('server.resetDone', sent);
		});
	};

	const losses = shallowRef<Losses>();
	const signOutOpen = ref(false);
	function ended() {
		origin.value = undefined;
		password.value = '';
		show('address', 'server.signedOut');
	}
	// The copy here is of another account, as `failure` says. That stays, with
	// the button to which the dialog returns the focus.
	async function endLogin() {
		losses.value = new Map([
			['otherAccount', []],
			...(await knownLosses()),
		]);
		signOutOpen.value = true;
	}
</script>

<template>
	<p v-if="!view" class="text-muted" role="status">{{ t('loading') }}</p>
	<div v-else ref="root" class="flex flex-col gap-6">
		<div class="flex flex-col gap-1.5">
			<component
				:is="again ? 'h2' : 'h1'"
				ref="title"
				:tabindex="view === 'waiting' ? -1 : undefined"
				class="text-[26px] font-semibold tracking-tight text-balance focus:outline-none"
			>
				{{ heading.title }}
			</component>
			<p
				v-if="heading.text"
				class="text-muted text-[15px] text-pretty wrap-anywhere"
			>
				{{ heading.text }}
			</p>
			<p
				v-if="
					(view === 'signIn' ||
						view === 'signUp' ||
						view === 'cloud') &&
					!hosted
				"
				class="flex flex-wrap items-center gap-x-3 text-[15px] wrap-anywhere"
			>
				<template v-if="!heading.text">
					{{ t('server.at', { host }) }}
				</template>
				<Button variant="link" :disabled="busy" @click="go('address')">
					{{ t('server.changeAddress') }}
				</Button>
			</p>
		</div>
		<Alert
			v-if="notice"
			:key="notice"
			v-focus="view === 'cloud'"
			status="info"
			:tabindex="view === 'cloud' ? -1 : undefined"
		>
			{{ t(notice) }}
		</Alert>
		<ServerFailure v-if="failure && !isAtField" :failure="failure">
			<Button
				v-if="failure.text === 'server.otherAccount'"
				:disabled="busy"
				size="sm"
				variant="secondary"
				@click="endLogin"
			>
				{{ t('server.signOutHere') }}
			</Button>
		</ServerFailure>
		<MasterWarning v-if="warns" :busy="busy" @send="submitSignIn(true)" />

		<AddressForm
			v-if="view === 'address'"
			v-model:address="address"
			:busy="busy"
			:error="errors.address"
			:retry="!!failure"
			:again="again"
			@submit="submitAddress"
			@leave="emit('leave')"
		/>
		<CloudSignIn
			v-else-if="view === 'cloud'"
			:focus="!notice"
			:again="again"
			@submit="signInHere()"
			@other="signInHere(true)"
			@leave="emit('leave')"
		/>
		<CloudWaiting
			v-else-if="view === 'waiting'"
			@again="enterCloud(wantsOther)"
			@leave="leaveCloud"
		/>
		<CloudRefused
			v-else-if="view === 'refused' && refusal"
			v-bind="refusal"
			:host="host"
			:link="instance?.wirecloudUrl"
			@again="enterCloud()"
			@other="enterCloud(true)"
			@address="go('address')"
			@sign-out="endLogin().catch(report)"
			@go-on="goOnWithout"
			@leave="leaveCloud"
		/>
		<SignInForm
			v-else-if="view === 'signIn'"
			v-model:email="email"
			v-model:password="password"
			:busy="busy"
			:errors="errors"
			:invited="registration === 'invite'"
			@submit="submitSignIn()"
			@sign-up="go('signUp')"
			@forgot="go('reset')"
		/>
		<SignUpForm
			v-else-if="view === 'signUp'"
			v-model:email="email"
			v-model:password="password"
			:busy="busy"
			:errors="errors"
			:registration="registration"
			:again="again"
			@submit="submitSignUp"
			@sign-in="go('signIn')"
		/>
		<TotpForm
			v-else-if="view === 'totp'"
			v-model:backup="isBackup"
			:busy="busy"
			:error="errors.code"
			@update:backup="failure = undefined"
			@submit="submitCode"
			@leave="go('signIn')"
		/>
		<EmailCodeForm
			v-else-if="view === 'emailCode'"
			:busy="busy"
			:error="errors.code"
			@submit="submitEmailCode"
			@resend="resend"
			@sign-in="go('signIn')"
		/>
		<ResetLoginForm
			v-else
			:key="String(hasCode)"
			v-model:email="email"
			:busy="busy"
			:errors="errors"
			:sent="resetSent"
			:has-code="hasCode || !sendsMail"
			@request="askForReset"
			@enter="enterCode"
			@save="savePassword"
			@leave="go('signIn')"
		/>

		<SignOutDialog
			v-if="signOutOpen"
			v-model:open="signOutOpen"
			:losses="losses"
			@signed-out="ended"
		/>
	</div>
</template>
