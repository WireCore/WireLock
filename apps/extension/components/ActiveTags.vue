<script lang="ts" setup>
	import { computed, nextTick, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Chip } from '@wirecore/wirelayer-vue';
	import { tagCss } from '@@/utils/tags';

	// The tags of the filter, each to be taken out again
	const props = defineProps<{
		choices: { key: string; name: string; color: string }[];
		disabled?: boolean;
	}>();
	const chosen = defineModel<string[]>({ required: true });
	// Where the focus goes when the button which had it is gone
	const emit = defineEmits<{ cleared: []; emptied: [] }>();

	const root = useTemplateRef<HTMLElement>('root');
	async function remove(key: string, at: number) {
		chosen.value = chosen.value.filter((k) => k !== key);
		await nextTick();
		const next = root.value
			?.querySelectorAll<HTMLElement>(':scope > span button')
			.item(at);
		if (next) next.focus();
		else emit('emptied');
	}
	function clearAll() {
		chosen.value = [];
		emit('cleared');
	}

	const { t } = useI18n();
	const active = computed(() =>
		props.choices.filter((c) => chosen.value.includes(c.key))
	);
</script>

<template>
	<div
		v-if="active.length > 0"
		ref="root"
		class="flex flex-wrap items-center gap-1.5"
	>
		<span class="text-muted text-xs">{{ t('search.withAll') }}</span>
		<Chip
			v-for="({ key, name, color }, at) in active"
			:key="key"
			size="sm"
			removable
			:disabled="disabled"
			:label="name"
			:remove-label="t('search.removeTag', { name })"
			class="max-w-full"
			@remove="remove(key, at)"
		>
			<span
				class="mr-1.5 inline-block size-2 shrink-0 rounded-full"
				:style="{ background: tagCss(color) }"
				aria-hidden="true"
			/>
			<span class="truncate">{{ name }}</span>
		</Chip>
		<Button variant="text" size="sm" :disabled="disabled" @click="clearAll">
			{{ t('search.clearFilter') }}
		</Button>
	</div>
</template>
