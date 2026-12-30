<script lang="ts" setup>
	// app.html#help: for somebody who has lost the master password and the recovery key,
	// from the question to an admin until the way back. Nothing of the account here
	// changes before a new password opens what the server names then: `utils/recovery.ts`.
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Checkbox,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import RecoveryKeyPanel from '@@/components/RecoveryKeyPanel.vue';
	import ResetDialog from '@@/components/ResetDialog.vue';
	import FingerprintLine from '@@/components/page/org/FingerprintLine.vue';
	import ServerFailure from '@@/components/page/server/ServerFailure.vue';
	import ServerLogin from '@@/components/page/server/ServerLogin.vue';
	import SignOutDialog from '@@/components/page/server/SignOutDialog.vue';
	import { useFresh } from '@@/composables/useFresh';
	import { useRecovery, type Asked } from '@@/composables/useRecovery';
	import { useServer } from '@@/composables/useServer';
	import { orgFailureOf, type OrgFailure } from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { askForSync, syncInUse } from '@@/utils/syncRunner';

	// Back to the lock screen
	const emit = defineEmits<{ leave: [] }>();

	const { t } = useI18n();
	const { state, login } = useServer();
	const help = useRecovery();
	const { way, isOwnRelease, isMade, asked, helpers, unable } = help;
	const fresh = useFresh();

	const isReady = ref(false);
	// First what the server says by now, if it answers
	async function refresh() {
		isReady.value = false;
		await help.start();
		await syncInUse().catch(report);
		isReady.value = true;
	}
	onMounted(refresh);

	const chosen = ref<string[]>([]);
	watch(
		helpers,
		(now) => {
			const ids = now.map(({ id }) => id);
			chosen.value = chosen.value.filter((id) => ids.includes(id));
			// With one there is nothing to choose
			if (ids.length === 1) chosen.value = ids;
		},
		{ immediate: true }
	);
	const choose = (id: string, isIn: boolean) =>
		(chosen.value = isIn
			? [...chosen.value, id]
			: chosen.value.filter((other) => other !== id));

	const password = ref('');
	const repeat = ref('');
	const mismatch = computed(
		() => !!repeat.value && password.value !== repeat.value
	);
	// The server knows that one
	const isLoginPassword = computed(
		() => !!fresh.password.value && password.value === fresh.password.value
	);
	const valid = computed(
		() =>
			chosen.value.length > 0 &&
			password.value.length >= 8 &&
			password.value === repeat.value &&
			!isLoginPassword.value &&
			fresh.isFilled()
	);

	// Only on this page, until the key was written down
	const made = shallowRef<Awaited<ReturnType<typeof help.make>>>();
	const isStored = ref(false);
	const isAnew = ref(false);
	// By organisation: why a request has not arrived
	const failed = shallowRef<[string, OrgFailure][]>([]);

	type Step =
		| ('loading' | 'signIn' | 'released' | 'foreign' | 'waiting')
		| ('nobody' | 'form' | 'key' | 'send' | 'behind');
	const step = computed<Step>(() => {
		if (!isReady.value) return 'loading';
		if (made.value && !isStored.value) return 'key';
		if (state.value === 'signedOut') return 'signIn';
		if (way.value === 'behind') return 'behind';
		if (made.value) return 'send';
		const last = helpers.value.length > 0 ? 'form' : 'nobody';
		if (isAnew.value) return last;
		if (way.value === 'released') return 'released';
		if (way.value === 'foreign') return 'foreign';
		if (asked.value.length > 0) return 'waiting';
		// Its recovery key has been written down, but nobody was asked
		return last === 'form' && isMade.value ? 'send' : last;
	});
	const heading = useTemplateRef<HTMLElement>('heading');
	watch(step, async () => {
		failure.value = undefined;
		await nextTick();
		heading.value?.focus();
	});
	// The login password is asked for beforehand: the session has to be fresh, and only so
	// this page can tell that the new one is another. WireCloud has its window for that.
	watch(
		step,
		(now) => {
			if (now === 'form' && !login.value?.cloud) fresh.ask();
		},
		{ immediate: true }
	);

	const busy = ref(false);
	const failure = shallowRef<OrgFailure>();
	// After the question for the login it goes on with the same
	let last: (() => Promise<unknown>) | undefined;
	async function run(task = last) {
		if (!task || busy.value) return;
		last = task;
		busy.value = true;
		failure.value = undefined;
		try {
			if (await fresh.run(task)) last = undefined;
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}

	function submit() {
		if (!valid.value) return;
		const typed = password.value;
		void run(async () => (made.value = await help.make(typed)));
	}
	const nameOf = (id: string) =>
		helpers.value.find((org) => org.id === id)?.name ?? id.slice(0, 8);
	async function send() {
		if (!made.value) return;
		isWithdrawn.value = false;
		const { next } = made.value;
		const errors = await help.send(next, chosen.value);
		failed.value = [...errors].map(([org, error]) => [
			nameOf(org),
			orgFailureOf(error),
		]);
		// Else once more, with the same key
		if (errors.size === chosen.value.length && errors.size > 0) return;
		forget();
	}
	const store = async () => {
		isStored.value = true;
		// The panel is gone, and what fails shows in the next step
		await nextTick();
		void run(send);
	};
	function forget() {
		made.value = undefined;
		password.value = repeat.value = '';
		isStored.value = isAnew.value = false;
	}
	function startOver() {
		forget();
		failed.value = [];
		isAnew.value = true;
	}

	const isWaiting = computed(() =>
		asked.value.some(({ state }) => state === 'waiting')
	);
	const print = ref<string>();
	watch(
		[step, asked],
		async ([now]) => {
			const isShown = now === 'waiting' && isWaiting.value;
			const found = isShown ? await help.print() : undefined;
			print.value = found ?? undefined;
		},
		{ immediate: true }
	);
	// One which can help but was not asked, or whose request did not arrive
	const others = computed(() =>
		helpers.value.filter(
			({ id }) => !asked.value.some(({ org }) => org === id)
		)
	);
	const mayAgain = ({ state, org }: Asked) =>
		(state === 'denied' || state === 'expired') &&
		helpers.value.some(({ id }) => id === org);
	const askAgain = (org: string) =>
		run(async () => {
			await help.again(org);
			failed.value = [];
		});
	const isWithdrawn = ref(false);
	const withdraw = () =>
		run(async () => {
			await help.withdraw();
			failed.value = [];
			isWithdrawn.value = true;
		});

	const resetOpen = ref(false);
	const signOutOpen = ref(false);
</script>

<template>
	<p v-if="step === 'loading'" role="status" class="text-muted">
		{{ t('loading') }}
	</p>
	<RecoveryKeyPanel
		v-else-if="step === 'key'"
		:recovery-key="made!.recoveryKey"
		:submit="t('access.send')"
		:task="store"
	>
		<p class="text-pretty">{{ t('access.keyNote') }}</p>
	</RecoveryKeyPanel>
	<div v-else class="flex flex-col gap-6">
		<h1
			ref="heading"
			tabindex="-1"
			class="text-[26px] font-semibold tracking-tight text-balance focus:outline-none"
		>
			{{
				t(
					{
						signIn: 'access.signInTitle',
						released: isOwnRelease
							? 'access.readyTitle'
							: 'access.otherTitle',
						foreign: 'access.foreignTitle',
						waiting: isWaiting
							? 'access.waitTitle'
							: 'access.overTitle',
						nobody: 'access.nobodyTitle',
						form: 'access.title',
						send: 'access.sendTitle',
						behind: 'access.behindTitle',
					}[step]
				)
			}}
		</h1>

		<p v-if="isWithdrawn" role="status">{{ t('access.withdrawn') }}</p>
		<template v-if="step === 'signIn'">
			<p class="text-muted text-[15px] text-pretty">
				{{ t('access.signInText') }}
			</p>
			<ServerLogin again @signed-in="refresh" @leave="emit('leave')" />
		</template>

		<template v-else-if="step === 'released'">
			<p class="text-pretty">
				{{ t(isOwnRelease ? 'access.readyText' : 'access.otherText') }}
			</p>
			<div class="flex flex-wrap gap-2">
				<Button @click="emit('leave')">
					{{ t('access.toUnlock') }}
				</Button>
				<!-- The password for that one can be lost as well -->
				<Button variant="soft" @click="startOver">
					{{ t('access.mine') }}
				</Button>
			</div>
		</template>

		<template v-else-if="step === 'behind'">
			<p class="text-pretty">{{ t('access.behindText') }}</p>
			<p class="text-pretty">{{ t('access.behindTodo') }}</p>
			<Button class="self-start" @click="signOutOpen = true">
				{{ t('server.signOutHere') }}
			</Button>
			<SignOutDialog v-if="signOutOpen" v-model:open="signOutOpen" />
		</template>

		<template v-else-if="step === 'nobody'">
			<p v-if="unable.length === 0" class="text-pretty">
				{{ t('access.nobodyText') }}
			</p>
		</template>
		<!-- Said before the form, not after it -->
		<template v-if="step === 'nobody' || step === 'form'">
			<div
				v-for="{ id, name } in unable"
				:key="id"
				class="flex flex-col gap-1"
				data-unable
			>
				<p class="font-semibold wrap-anywhere">{{ name }}</p>
				<p class="text-pretty">{{ t('access.noWrap') }}</p>
			</div>
		</template>
		<p v-if="step === 'nobody' || step === 'form'" class="text-pretty">
			{{ t('reset.stillOpen') }}
		</p>
		<p v-if="step === 'nobody'" class="text-pretty">
			{{ t('access.nobodyLeft') }}
		</p>

		<form
			v-if="step === 'form'"
			class="flex flex-col gap-4"
			@submit.prevent="submit"
		>
			<p class="text-pretty">{{ t('access.text') }}</p>
			<p class="text-pretty">{{ t('access.gives') }}</p>
			<fieldset
				v-if="helpers.length > 1"
				class="flex min-w-0 flex-col gap-2"
			>
				<legend class="mb-1 font-semibold">
					{{ t('access.who') }}
				</legend>
				<p class="text-muted text-[13px]">{{ t('access.whoText') }}</p>
				<Checkbox
					v-for="{ id, name } in helpers"
					:key="id"
					:checked="chosen.includes(id)"
					@update:checked="choose(id, $event === true)"
				>
					{{ name }}
				</Checkbox>
			</fieldset>
			<Field
				:label="t('password.new')"
				:helper-text="
					login?.cloud
						? t('password.minLength')
						: `${t('password.minLength')} ${t('setup.notLogin')}`
				"
				:error="isLoginPassword ? t('setup.sameAsLogin') : undefined"
			>
				<PasswordInput v-model="password" autocomplete="off" />
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="mismatch ? t('password.mismatch') : undefined"
			>
				<PasswordInput v-model="repeat" autocomplete="off" />
			</Field>
			<FreshFields :fresh="fresh" :invalid="!valid" />
			<ServerFailure v-if="failure" :failure="failure" />
			<Button type="submit" :loading="busy" :disabled="!valid">
				{{ t('access.next') }}
			</Button>
		</form>

		<form
			v-else-if="['send', 'foreign', 'waiting'].includes(step)"
			class="flex flex-col gap-5"
			@submit.prevent="run()"
		>
			<template v-if="step === 'send' && made">
				<p class="text-pretty">{{ t('access.sendText') }}</p>
			</template>
			<template v-else-if="step === 'foreign'">
				<Alert status="warn">{{ t('access.foreignText') }}</Alert>
				<p class="text-pretty">{{ t('access.foreignTodo') }}</p>
			</template>
			<template v-else>
				<p v-if="step === 'send'" class="text-pretty">
					{{ t('access.madeText') }}
				</p>
				<template v-if="print">
					<p class="text-pretty">{{ t('access.waitText') }}</p>
					<FingerprintLine
						:label="t('access.print')"
						:value="print"
					/>
				</template>
				<ul class="flex flex-col gap-3">
					<li
						v-for="one in asked"
						:key="one.id"
						data-asked
						class="flex flex-wrap items-center justify-between gap-2"
					>
						<div class="min-w-0 flex-[1_1_220px] wrap-anywhere">
							<p class="font-semibold">{{ one.name }}</p>
							<p role="status" class="text-muted text-[13px]">
								{{
									t(
										{
											waiting: 'access.waiting',
											denied: 'access.denied',
											expired: 'access.expired',
											off: 'access.off',
											left: 'access.left',
										}[one.state]
									)
								}}
							</p>
						</div>
						<Button
							v-if="mayAgain(one)"
							size="sm"
							variant="soft"
							:disabled="busy"
							:aria-label="
								t('access.askAgainOf', { org: one.name })
							"
							@click="askAgain(one.org)"
						>
							{{ t('access.askAgain') }}
						</Button>
					</li>
					<li
						v-for="{ id, name } in others"
						:key="id"
						data-asked
						class="flex flex-wrap items-center justify-between gap-2"
					>
						<div class="min-w-0 flex-[1_1_220px] wrap-anywhere">
							<p class="font-semibold">{{ name }}</p>
							<p class="text-muted text-[13px]">
								{{ t('access.notAsked') }}
							</p>
						</div>
						<Button
							size="sm"
							variant="soft"
							:disabled="busy"
							:aria-label="t('access.askOf', { org: name })"
							@click="askAgain(id)"
						>
							{{ t('access.ask') }}
						</Button>
					</li>
				</ul>
				<p v-if="print" class="text-pretty">{{ t('access.close') }}</p>
			</template>
			<div
				v-for="[name, reason] in failed"
				:key="name"
				class="flex flex-col gap-1"
			>
				<p class="font-semibold wrap-anywhere">
					{{ t('access.notSent', { org: name }) }}
				</p>
				<ServerFailure :failure="reason" />
			</div>
			<FreshFields
				:fresh="fresh"
				:error="isLoginPassword ? t('setup.sameAsLogin') : undefined"
				:invalid="busy || isLoginPassword"
			/>
			<ServerFailure v-if="failure" :failure="failure" />
			<div class="flex flex-wrap gap-2">
				<Button
					v-if="step === 'send' && made"
					:loading="busy"
					:disabled="isLoginPassword || !fresh.isFilled()"
					@click="run(send)"
				>
					{{ t('access.send') }}
				</Button>
				<!-- The login is asked for once more -->
				<Button
					v-else-if="fresh.asks.value"
					type="submit"
					:loading="busy"
					:disabled="!fresh.isFilled()"
				>
					{{ t('access.next') }}
				</Button>
				<Button
					v-if="step === 'foreign'"
					variant="soft"
					:disabled="busy"
					@click="startOver"
				>
					{{ t('access.mine') }}
				</Button>
				<Button
					v-if="step === 'waiting'"
					variant="soft"
					:disabled="busy"
					@click="askForSync(true).catch(report)"
				>
					{{ t('access.look') }}
				</Button>
				<Button
					v-if="step !== 'send'"
					variant="text"
					:disabled="busy"
					@click="withdraw"
				>
					{{ t('access.withdraw') }}
				</Button>
				<Button
					v-if="step !== 'foreign'"
					variant="text"
					:disabled="busy"
					@click="startOver"
				>
					{{ t('access.startOver') }}
				</Button>
			</div>
		</form>

		<div class="border-line flex flex-wrap gap-3 border-t pt-4">
			<!-- WireCloud has its own way back -->
			<Button
				v-if="step !== 'signIn' || !login?.cloud"
				variant="link"
				@click="emit('leave')"
			>
				{{ t('common.back') }}
			</Button>
			<Button
				variant="link"
				class="text-danger"
				@click="resetOpen = true"
			>
				{{ t('access.reset') }}
			</Button>
			<ResetDialog v-model:open="resetOpen" />
		</div>
	</div>
</template>
