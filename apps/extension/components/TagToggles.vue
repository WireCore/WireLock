<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Check } from '@lucide/vue';
	import { Chip, ChipGroup } from '@wirecore/wirelayer-vue';
	import { tagCss } from '@@/utils/tags';

	defineProps<{
		choices: { key: string; name: string; color: string }[];
		disabled?: boolean;
	}>();
	const chosen = defineModel<string[]>({ required: true });

	const { t } = useI18n();
</script>

<template>
	<ChipGroup
		v-model="chosen"
		:label="t('search.byTags')"
		:disabled="disabled"
		class="flex-wrap"
	>
		<Chip
			v-for="{ key, name, color } in choices"
			:key="key"
			:value="key"
			class="max-w-full"
		>
			<span
				class="mr-1.5 inline-block size-2 shrink-0 rounded-full"
				:style="{ background: tagCss(color) }"
				aria-hidden="true"
			/>
			<span class="truncate">{{ name }}</span>
			<Check
				v-if="chosen.includes(key)"
				class="ml-1 size-3 shrink-0"
				aria-hidden="true"
			/>
		</Chip>
	</ChipGroup>
</template>
