<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button, Field } from '@wirecore/wirelayer-vue';
	import SecretInput from '@@/components/SecretInput.vue';
	import AccessCompare from './AccessCompare.vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth, type Compared } from '@@/composables/useAuth';
	import { useRecovery } from '@@/composables/useRecovery';
	import { useServer } from '@@/composables/useServer';
	import { shortUrl } from '@@/utils/items';
	import { CompareError } from '@@/utils/records';

	// `page` waits to be saved; without an address it is all tabs. `welcome`: the first
	// time on this device.
	defineProps<{
		notice?: string;
		welcome?: boolean;
		page?: { title: string; url?: string };
	}>();
	const emit = defineEmits<{ recover: []; create: []; help: [] }>();

	const { t } = useI18n();
	const { unlock } = useAuth();
	const { savingMethod } = useApp();
	const { login, state } = useServer();
	const { start, way, isOwnRelease, asked } = useRecovery();
	const isServer = computed(() => savingMethod.value === 'server');
	// An admin has released a new access: the password for it opens it here
	const isReleased = computed(
		() => isServer.value && way.value === 'released'
	);
	const hasAsked = computed(
		() => isServer.value && !isReleased.value && asked.value.length > 0
	);

	const password = ref('');
	const error = ref('');
	const busy = ref(false);

	// `autofocus` only works on page load, not when the form appears later
	const input = useTemplateRef<{ focus(): void }>('input');
	onMounted(() => {
		input.value?.focus();
		if (isServer.value) void start();
	});

	// The public key of a new access which the password opens and another device has made
	const toCompare = ref<string>();
	// It counts as not there from then on
	const refused = shallowRef<Compared>();
	async function submit() {
		return open(refused.value);
	}
	async function open(compared?: Compared) {
		if (!password.value || busy.value) return;
		error.value = '';
		busy.value = true;
		try {
			if (!(await unlock(password.value, compared)))
				error.value = 'unlock.wrong';
			toCompare.value = undefined;
		} catch (reason) {
			if (reason instanceof CompareError)
				toCompare.value = reason.publicKey;
			else {
				toCompare.value = undefined;
				error.value = 'unlock.failed';
			}
		} finally {
			busy.value = false;
		}
	}
	const take = () => open({ publicKey: toCompare.value!, isMine: true });
	async function refuse() {
		refused.value = { publicKey: toCompare.value!, isMine: false };
		toCompare.value = undefined;
		password.value = '';
		await nextTick();
		input.value?.focus();
	}
</script>

<template>
	<AccessCompare
		v-if="toCompare"
		:key="toCompare"
		:public-key="toCompare"
		:busy="busy"
		@accept="take"
		@refuse="refuse"
	/>
	<div v-else class="flex flex-col gap-6">
		<template v-if="page">
			<div class="bg-bg-2 flex flex-col rounded-xl p-3.5">
				<span class="truncate font-semibold">{{ page.title }}</span>
				<span v-if="page.url" class="text-muted truncate text-xs">
					{{ shortUrl(page.url) }}
				</span>
			</div>
			<div class="flex flex-col gap-1.5">
				<h1 class="text-[22px] font-semibold tracking-tight">
					{{ t('quickSave.unlockTitle') }}
				</h1>
				<p class="text-muted text-pretty">
					{{ t('quickSave.unlockText') }}
				</p>
			</div>
		</template>
		<div v-else-if="welcome" class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ t('unlock.welcome') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('unlock.welcomeText') }}
			</p>
		</div>
		<div v-else class="flex flex-col items-center gap-3.5 text-center">
			<img src="/icon/128.png" alt="" class="size-[88px]" />
			<h1 class="text-[22px] font-semibold tracking-tight">
				{{ t('unlock.title') }}
			</h1>
		</div>
		<Alert v-if="notice" status="info">{{ notice }}</Alert>
		<Alert
			v-if="refused"
			status="warn"
			role="alert"
			:title="t('access.refused')"
		>
			{{ t('access.refusedText') }}
			<template #actions>
				<Button size="sm" variant="soft" @click="emit('help')">
					{{ t('access.mine') }}
				</Button>
			</template>
		</Alert>
		<Alert
			v-else-if="isReleased"
			status="info"
			:title="t(isOwnRelease ? 'access.readyTitle' : 'access.otherTitle')"
		>
			{{ t(isOwnRelease ? 'access.readyText' : 'access.otherText') }}
			<template #actions>
				<Button size="sm" variant="soft" @click="emit('help')">
					{{ t('access.newLost') }}
				</Button>
			</template>
		</Alert>
		<form class="flex flex-col gap-3" @submit.prevent="submit">
			<Field
				:label="t('password.label')"
				:helper-text="
					isServer && !login?.cloud
						? t('password.notLogin')
						: undefined
				"
				:error="error ? t(error) : undefined"
			>
				<SecretInput
					ref="input"
					v-model="password"
					:invalid="!!error"
				/>
			</Field>
			<Button type="submit" block :loading="busy">
				{{ t(page ? 'quickSave.unlockSubmit' : 'unlock.submit') }}
			</Button>
		</form>
		<!-- The way with a passkey, which differs in the popup -->
		<slot :is-typing="!!password" />
		<!-- Signed out, this device cannot know of a new access -->
		<Alert v-if="error && isServer && state === 'signedOut'" status="info">
			{{ t('access.maybeNew') }}
			<template #actions>
				<Button size="sm" variant="soft" @click="emit('help')">
					{{ t('server.signIn') }}
				</Button>
			</template>
		</Alert>
		<div class="flex flex-col items-center gap-3">
			<Button v-if="hasAsked" variant="link" @click="emit('help')">
				{{ t('access.toRequest') }}
			</Button>
			<Button variant="link" @click="emit('recover')">
				{{ t('unlock.useRecoveryKey') }}
			</Button>
			<!-- A login at a server has one account -->
			<Button v-if="!isServer" variant="link" @click="emit('create')">
				{{ t('unlock.newVault') }}
			</Button>
		</div>
	</div>
</template>
