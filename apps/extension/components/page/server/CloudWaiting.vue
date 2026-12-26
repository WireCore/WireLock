<script lang="ts" setup>
	// While the window of WireCloud is open, or about to
	import { useI18n } from 'vue-i18n';
	import { Button, StatusDot } from '@wirecore/wirelayer-vue';

	const emit = defineEmits<{ again: []; leave: [] }>();

	const { t } = useI18n();
</script>

<template>
	<div class="flex flex-col gap-2">
		<p role="status">
			<StatusDot status="info" class="font-semibold">
				{{ t('cloud.waiting') }}
			</StatusDot>
		</p>
		<p class="text-muted text-[13px] text-pretty">
			{{ t('cloud.stillOpen') }} {{ t('cloud.timedOut') }}
		</p>
	</div>
	<div class="flex flex-wrap gap-2">
		<Button variant="soft" @click="emit('again')">
			{{ t('cloud.again') }}
		</Button>
		<Button variant="text" @click="emit('leave')">
			{{ t('common.cancel') }}
		</Button>
	</div>
</template>
