<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Field, Input, PinInput } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';

	const isBackup = defineModel<boolean>('backup', { required: true });
	const props = defineProps<{ busy: boolean; error?: string }>();
	const emit = defineEmits<{ submit: [code: string]; leave: [] }>();

	const { t } = useI18n();
	const code = ref('');
	const valid = computed(() =>
		isBackup.value ? !!code.value.trim() : code.value.length === 6
	);
	// A wrong one is of no more use
	watch(
		() => props.error,
		(error) => error && (code.value = '')
	);

	function change() {
		code.value = '';
		isBackup.value = !isBackup.value;
	}
</script>

<template>
	<form
		class="flex flex-col gap-6"
		novalidate
		@submit.prevent="valid && emit('submit', code)"
	>
		<Field
			v-if="isBackup"
			key="backup"
			:label="t('server.backupCode')"
			:error="error"
		>
			<Input
				v-model="code"
				v-focus
				class="font-mono"
				autocomplete="off"
				spellcheck="false"
			/>
		</Field>
		<Field v-else key="app" :label="t('server.code')" :error="error">
			<PinInput v-model="code" v-focus :invalid="!!error" />
		</Field>
		<div class="flex flex-wrap gap-2">
			<Button type="submit" :loading="busy" :disabled="!valid">
				{{ t('server.signIn') }}
			</Button>
			<Button variant="text" :disabled="busy" @click="emit('leave')">
				{{ t('setup.back') }}
			</Button>
		</div>
		<Button
			variant="link"
			class="self-start"
			:disabled="busy"
			@click="change"
		>
			{{ t(isBackup ? 'server.useApp' : 'server.useBackup') }}
		</Button>
	</form>
</template>
