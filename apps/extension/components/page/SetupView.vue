<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Building2,
		Cloud,
		KeyRound,
		Monitor,
		Server,
		Sparkles,
	} from '@lucide/vue';
	import {
		Alert,
		Button,
		Field,
		RadioCard,
		RadioGroup,
	} from '@wirecore/wirelayer-vue';
	import SecretInput from '@@/components/SecretInput.vue';
	import ServerFailure from './server/ServerFailure.vue';
	import ServerLogin from './server/ServerLogin.vue';
	import SignOutDialog from './server/SignOutDialog.vue';
	import { useApp } from '@@/composables/useApp';
	import { useServer } from '@@/composables/useServer';
	import { vFocus } from '@@/utils/focus';
	import { report } from '@@/utils/report';
	import { hostOf, loginItem } from '@@/utils/server';
	import { copyAccountId } from '@@/utils/serverArea';
	import {
		failureOf,
		isSignedOut,
		type Failure,
	} from '@@/utils/serverErrors';
	import type { SavingMethod, SetupStep } from '@@/types/items';

	// Before `create`, nothing but the login at a server is stored
	const step = defineModel<SetupStep>('step', { required: true });
	const props = defineProps<{
		busy: boolean;
		failed?: 'full' | 'passwordUsed' | 'other' | Failure;
		// Where there are vaults already: only step 2, for another one there
		beside?: SavingMethod;
	}>();
	const emit = defineEmits<{
		create: [method: SavingMethod, password: string];
	}>();

	const { t } = useI18n();
	const method = ref(props.beside ?? null);
	const password = ref('');
	const repeat = ref('');
	// The server of WireCloud is a server whose address is known
	const hosted = ref(false);
	const choice = computed({
		get: () => (hosted.value ? 'hosted' : method.value),
		set: (value) => {
			hosted.value = value === 'hosted';
			method.value = value === 'hosted' ? 'server' : value;
		},
	});

	const match = computed(() => password.value === repeat.value);
	// The server knows the login password. Only if it was typed in this window.
	const loginPassword = ref('');
	const isLoginPassword = computed(
		() =>
			method.value === 'server' &&
			!!password.value &&
			password.value === loginPassword.value
	);
	const valid = computed(
		() =>
			password.value.length >= 8 && match.value && !isLoginPassword.value
	);
	const passwordError = computed(() => {
		if (isLoginPassword.value) return t('setup.sameAsLogin');
		return props.failed === 'passwordUsed'
			? t('setup.passwordUsed')
			: undefined;
	});

	const { openServer } = useApp();
	const { start, login, status, signOut } = useServer();
	const ready = ref(!!props.beside);
	const serverFailure = shallowRef<Failure>();
	const notice = ref<string>();
	const isSignedIn = computed(() => !!login.value?.token);
	// The popup can lead here past the choice of the place
	watch(
		step,
		(now) => {
			if (now === 'server') method.value = 'server';
		},
		{ immediate: true }
	);
	// Signed in: does the account have a vault?
	const opening = ref(false);

	async function open() {
		opening.value = true;
		serverFailure.value = undefined;
		try {
			// If there is one, the unlock screen replaces this one
			if ((await openServer()) === 'empty') {
				step.value = 'password';
				opening.value = false;
			}
		} catch (error) {
			if (!isSignedOut(error)) serverFailure.value = failureOf(error);
			else if (await loginItem.getValue()) signInAgain();
			// Not expired: signing out has just taken the login away
			else toStart();
		}
	}

	function signInAgain() {
		notice.value = 'server.expired';
		opening.value = false;
		step.value = 'server';
	}

	function toServer() {
		notice.value = undefined;
		opening.value = false;
		step.value = 'server';
		if (isSignedIn.value) void open();
	}

	function onSignedIn(typed: string) {
		loginPassword.value = typed;
		void open();
	}

	// Whether the focus moves to the step which appears
	const returned = ref(false);
	const path = ref<'new' | 'existing' | null>(null);
	function toStart() {
		returned.value = true;
		opening.value = false;
		step.value = 'start';
	}
	function begin() {
		if (!path.value) return;
		returned.value = true;
		// What is already used is on a server
		if (path.value === 'existing' && method.value !== 'server')
			method.value = null;
		step.value = 'place';
	}
	function toPlace() {
		returned.value = true;
		opening.value = false;
		step.value = 'place';
	}

	const signOutOpen = ref(false);
	function loggedOut() {
		loginPassword.value = '';
		notice.value = undefined;
		opening.value = false;
		step.value = 'server';
	}
	async function changeLogin() {
		try {
			// The dialog says that the copy goes, and what is lost with it
			if (await copyAccountId()) {
				signOutOpen.value = true;
				return;
			}
			await signOut();
			loggedOut();
		} catch (error) {
			serverFailure.value = failureOf(error);
		}
	}

	watch(isSignedIn, (now) => {
		if (now || step.value !== 'password' || method.value !== 'server')
			return;
		// Ended by the server, else here or in another window
		if (login.value) signInAgain();
		else toServer();
	});

	// A window which was closed goes on where the login is
	if (!props.beside)
		void start()
			.catch(report)
			.then(() => {
				ready.value = true;
				if (!login.value) return;
				method.value = 'server';
				toServer();
			});

	function choose() {
		if (method.value === 'server') toServer();
		else if (method.value) step.value = 'password';
	}

	function submit() {
		if (valid.value && method.value)
			emit('create', method.value, password.value);
	}
</script>

<template>
	<Alert
		v-if="ready && status.reset"
		status="info"
		:title="t('setup.deleted')"
	>
		{{ t('setup.deletedText') }}
	</Alert>
	<SignOutDialog
		v-if="signOutOpen"
		v-model:open="signOutOpen"
		@signed-out="loggedOut"
	/>

	<form
		v-if="ready && step === 'start'"
		v-focus="returned"
		class="flex flex-col gap-6"
		@submit.prevent="begin"
	>
		<h1 class="text-[26px] font-semibold tracking-tight text-balance">
			{{ t('setup.startTitle') }}
		</h1>
		<RadioGroup
			v-model="path"
			:aria-label="t('setup.startTitle')"
			:columns="1"
		>
			<RadioCard
				value="new"
				:icon="Sparkles"
				:title="t('setup.startNew')"
				:description="t('setup.startNewText')"
			/>
			<RadioCard
				value="existing"
				:icon="KeyRound"
				:title="t('setup.startExisting')"
				:description="t('setup.startExistingText')"
			/>
		</RadioGroup>
		<Button type="submit" class="self-start" :disabled="!path">
			{{ t('setup.next') }}
		</Button>
	</form>

	<form
		v-else-if="ready && step === 'place'"
		v-focus="returned"
		class="flex flex-col gap-6"
		@submit.prevent="choose"
	>
		<div class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{
					t(
						path === 'existing'
							? 'setup.locationExisting'
							: 'setup.locationTitle'
					)
				}}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('setup.locationText') }}
			</p>
		</div>
		<RadioGroup
			v-model="choice"
			:aria-label="t('setup.location')"
			:columns="1"
		>
			<RadioCard
				v-if="path !== 'existing'"
				value="local"
				:icon="Monitor"
				:title="t('setup.local')"
				:description="t('setup.localText')"
			/>
			<RadioCard
				v-if="path !== 'existing'"
				value="browsercloud"
				:icon="Cloud"
				:title="t('setup.browsercloud')"
				:description="t('setup.browsercloudText')"
			/>
			<RadioCard
				value="hosted"
				:icon="Building2"
				:title="t('setup.cloud')"
				:description="t('setup.cloudText')"
			/>
			<RadioCard
				value="server"
				:icon="Server"
				:title="t('setup.server')"
				:description="t('setup.serverText')"
			/>
		</RadioGroup>
		<div class="flex gap-2">
			<Button type="submit" :disabled="!method">
				{{ t('setup.next') }}
			</Button>
			<Button variant="text" @click="toStart">
				{{ t('setup.back') }}
			</Button>
		</div>
	</form>

	<template v-else-if="ready && step === 'server'">
		<ServerLogin
			v-if="!opening"
			:notice="notice"
			:hosted="hosted"
			@signed-in="onSignedIn"
			@leave="toPlace"
		/>
		<template v-else>
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ t('server.title') }}
			</h1>
			<p v-if="!serverFailure" class="text-muted" role="status">
				{{ t('server.opening') }}
			</p>
			<template v-else>
				<ServerFailure :failure="serverFailure" />
				<div class="flex flex-col gap-3">
					<Button @click="open">
						{{ t('server.retry') }}
					</Button>
					<Button variant="text" @click="changeLogin">
						{{ t('server.otherLogin') }}
					</Button>
					<Button variant="text" @click="toPlace">
						{{ t('server.otherPlace') }}
					</Button>
				</div>
			</template>
		</template>
	</template>

	<form
		v-else-if="ready"
		class="flex flex-col gap-6"
		@submit.prevent="submit"
	>
		<div class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ t(beside ? 'unlock.newVault' : 'setup.passwordTitle') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t(beside ? 'setup.besideText' : 'setup.passwordText') }}
			</p>
			<p
				v-if="method === 'server' && login"
				class="flex flex-wrap items-center gap-x-3 wrap-anywhere"
			>
				{{
					t('server.signedInAs', {
						email: login.email,
						host: hostOf(login.origin),
					})
				}}
				<Button variant="link" :disabled="busy" @click="changeLogin">
					{{ t('server.otherLogin') }}
				</Button>
			</p>
		</div>
		<div class="flex flex-col gap-4">
			<Field
				:label="t('password.label')"
				:helper-text="
					method === 'server' && !login?.cloud
						? `${t('password.minLength')} ${t('setup.notLogin')}`
						: t('password.minLength')
				"
				:error="passwordError"
			>
				<SecretInput
					v-model="password"
					v-focus
					:invalid="!!passwordError"
				/>
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="repeat && !match ? t('password.mismatch') : undefined"
				:success="repeat && match ? t('setup.match') : undefined"
			>
				<SecretInput v-model="repeat" />
			</Field>
		</div>
		<Alert status="warn">{{ t('setup.warning') }}</Alert>
		<Alert v-if="failed === 'full'" status="danger">
			<div class="flex flex-col items-start gap-2">
				<span class="font-semibold">{{ t('storage.full') }}</span>
				<span>{{ t('storage.fullText') }}</span>
			</div>
		</Alert>
		<Alert v-else-if="failed === 'other'" status="danger">
			{{ t('setup.failed') }}
		</Alert>
		<ServerFailure
			v-else-if="typeof failed === 'object' || serverFailure"
			:failure="typeof failed === 'object' ? failed : serverFailure!"
		/>
		<div class="flex gap-2">
			<Button type="submit" :loading="busy" :disabled="!valid">
				{{ t('setup.next') }}
			</Button>
			<Button variant="text" :disabled="busy" @click="toPlace">
				{{ t('setup.back') }}
			</Button>
		</div>
	</form>
</template>
