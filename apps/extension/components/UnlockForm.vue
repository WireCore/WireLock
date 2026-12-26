<script lang="ts" setup>
	import { onMounted, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { useServer } from '@@/composables/useServer';
	import { shortUrl } from '@@/utils/items';

	// `page` waits to be saved. `welcome`: the first time on this device.
	defineProps<{
		notice?: string;
		welcome?: boolean;
		page?: { title: string; url: string };
	}>();
	const emit = defineEmits<{ recover: []; create: [] }>();

	const { t } = useI18n();
	const { unlock } = useAuth();
	const { savingMethod } = useApp();
	const { login } = useServer();

	const password = ref('');
	const error = ref('');
	const busy = ref(false);

	// `autofocus` only works on page load, not when the form appears later
	const input = useTemplateRef<{ focus(): void }>('input');
	onMounted(() => input.value?.focus());

	async function submit() {
		if (!password.value || busy.value) return;
		error.value = '';
		busy.value = true;
		try {
			if (!(await unlock(password.value))) error.value = 'unlock.wrong';
		} catch {
			error.value = 'unlock.failed';
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<div class="flex flex-col gap-6">
		<template v-if="page">
			<div class="bg-bg-2 flex flex-col rounded-xl p-3.5">
				<span class="truncate font-semibold">{{ page.title }}</span>
				<span class="text-muted truncate text-xs">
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
		<form class="flex flex-col gap-3" @submit.prevent="submit">
			<Field
				:label="t('password.label')"
				:helper-text="
					savingMethod === 'server' && !login?.cloud
						? t('password.notLogin')
						: undefined
				"
				:error="error ? t(error) : undefined"
			>
				<PasswordInput
					ref="input"
					v-model="password"
					autocomplete="off"
					:invalid="!!error"
				/>
			</Field>
			<Button type="submit" block :loading="busy">
				{{ t(page ? 'quickSave.unlockSubmit' : 'unlock.submit') }}
			</Button>
		</form>
		<div class="flex flex-col items-center gap-3">
			<Button variant="link" @click="emit('recover')">
				{{ t('unlock.useRecoveryKey') }}
			</Button>
			<!-- A login at a server has one account -->
			<Button
				v-if="savingMethod !== 'server'"
				variant="link"
				@click="emit('create')"
			>
				{{ t('unlock.newVault') }}
			</Button>
		</div>
	</div>
</template>
