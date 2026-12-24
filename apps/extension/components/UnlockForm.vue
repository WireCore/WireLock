<script lang="ts" setup>
	import { onMounted, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';

	defineProps<{ notice?: string }>();
	const emit = defineEmits<{ recover: [] }>();

	const { t } = useI18n();
	const { unlock } = useAuth();
	const { area } = useApp();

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
			if (!(await unlock(password.value, area())))
				error.value = 'unlock.wrong';
		} catch {
			error.value = 'unlock.failed';
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<div class="flex flex-col gap-6">
		<div class="flex flex-col items-center gap-3.5 text-center">
			<img src="/icon/128.png" alt="" class="size-[88px]" />
			<h1 class="text-[22px] font-semibold tracking-tight">
				{{ t('unlock.title') }}
			</h1>
		</div>
		<Alert v-if="notice" status="info">{{ notice }}</Alert>
		<form class="flex flex-col gap-3" @submit.prevent="submit">
			<Field
				:label="t('password.label')"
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
				{{ t('unlock.submit') }}
			</Button>
		</form>
		<Button variant="link" class="self-center" @click="emit('recover')">
			{{ t('unlock.useRecoveryKey') }}
		</Button>
	</div>
</template>
