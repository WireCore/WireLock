<script lang="ts" setup>
	import { ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Field, PinInput } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';

	const props = defineProps<{ busy: boolean; error?: string }>();
	const emit = defineEmits<{
		submit: [code: string];
		resend: [];
		signIn: [];
	}>();

	const { t } = useI18n();
	const code = ref('');
	watch(
		() => props.error,
		(error) => error && (code.value = '')
	);
</script>

<template>
	<form
		class="flex flex-col gap-6"
		novalidate
		@submit.prevent="code.length === 6 && emit('submit', code)"
	>
		<Field :label="t('server.code')" :error="error">
			<PinInput v-model="code" v-focus :invalid="!!error" />
		</Field>
		<div class="flex flex-wrap gap-2">
			<Button type="submit" :loading="busy" :disabled="code.length !== 6">
				{{ t('server.confirm') }}
			</Button>
			<Button variant="secondary" @click="emit('resend')">
				{{ t('server.resend') }}
			</Button>
			<Button variant="text" :disabled="busy" @click="emit('signIn')">
				{{ t('server.toSignIn') }}
			</Button>
		</div>
	</form>
</template>
