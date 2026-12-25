<script lang="ts" setup>
	// What another device or window has saved in a field which is changed here
	import { onMounted, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';

	defineProps<{ value: string }>();
	const emit = defineEmits<{ take: [] }>();
	const { t } = useI18n();

	// The forms scroll, and the button to save is at their end
	const box = useTemplateRef<{ $el: HTMLElement }>('box');
	onMounted(() => box.value?.$el.scrollIntoView({ block: 'nearest' }));
</script>

<template>
	<Alert ref="box" status="warn" :title="t('changed.title')">
		<div class="flex flex-col gap-1.5">
			<div
				class="max-h-40 overflow-y-auto wrap-anywhere whitespace-pre-wrap"
				tabindex="0"
				role="group"
				:aria-label="t('changed.other')"
			>
				<slot>{{ value || t('changed.empty') }}</slot>
			</div>
			<span>{{ t('changed.text') }}</span>
		</div>
		<template #actions>
			<Button size="sm" variant="secondary" @click="emit('take')">
				{{ t('changed.take') }}
			</Button>
		</template>
	</Alert>
</template>
