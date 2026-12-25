<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Button, Field, Input } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';

	const address = defineModel<string>('address', { required: true });
	// `again`: the vault is there, and its place not to choose
	defineProps<{
		busy: boolean;
		error?: string;
		retry: boolean;
		again?: boolean;
	}>();
	// `submit` is emitted in the click itself: the browser asks only then
	const emit = defineEmits<{ submit: []; leave: [] }>();

	const { t } = useI18n();
</script>

<template>
	<form
		class="flex flex-col gap-3"
		novalidate
		@submit.prevent="address.trim() && emit('submit')"
	>
		<Field
			:label="t('server.address')"
			:helper-text="t('server.addressHint')"
			:error="error"
		>
			<Input
				v-model="address"
				v-focus
				inputmode="url"
				autocomplete="url"
				autocapitalize="off"
				spellcheck="false"
			/>
		</Field>
		<Button type="submit" :loading="busy" :disabled="!address.trim()">
			{{ t(retry ? 'server.retry' : 'setup.next') }}
		</Button>
		<Button
			v-if="!again"
			variant="text"
			:disabled="busy"
			@click="emit('leave')"
		>
			{{ t('server.otherPlace') }}
		</Button>
	</form>
</template>
