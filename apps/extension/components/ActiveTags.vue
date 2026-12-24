<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Chip } from '@wirecore/wirelayer-vue';
	import { tagCss } from '@@/utils/tags';

	// The tags of the filter, each to be taken out again
	const props = defineProps<{
		choices: { key: string; name: string; color: string }[];
	}>();
	const chosen = defineModel<string[]>({ required: true });

	const { t } = useI18n();
	const active = computed(() =>
		props.choices.filter((c) => chosen.value.includes(c.key))
	);
</script>

<template>
	<div v-if="active.length > 0" class="flex flex-wrap items-center gap-1.5">
		<span class="text-muted text-xs">{{ t('search.withAll') }}</span>
		<Chip
			v-for="{ key, name, color } in active"
			:key="key"
			size="sm"
			removable
			:label="name"
			:remove-label="t('search.removeTag', { name })"
			class="max-w-full"
			@remove="chosen = chosen.filter((k) => k !== key)"
		>
			<span
				class="mr-1.5 inline-block size-2 shrink-0 rounded-full"
				:style="{ background: tagCss(color) }"
				aria-hidden="true"
			/>
			<span class="truncate">{{ name }}</span>
		</Chip>
		<Button variant="text" size="sm" @click="chosen = []">
			{{ t('search.clearFilter') }}
		</Button>
	</div>
</template>
