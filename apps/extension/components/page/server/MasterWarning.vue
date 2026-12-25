<script lang="ts" setup>
	// The master password was typed as the login password. Both can be the same,
	// and then this one is needed to change that.
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';

	defineProps<{ busy: boolean }>();
	const emit = defineEmits<{ send: [] }>();
	const { t } = useI18n();
</script>

<template>
	<Alert
		v-focus
		status="warn"
		tabindex="-1"
		:title="t('masterWarning.title')"
	>
		{{ t('masterWarning.text') }}
		<template #actions>
			<Button
				size="sm"
				variant="secondary"
				:disabled="busy"
				@click="emit('send')"
			>
				{{ t('masterWarning.send') }}
			</Button>
		</template>
	</Alert>
</template>
