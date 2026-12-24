<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, EmptyState } from '@wirecore/wirelayer-vue';

	import type { Kind } from '@@/types/items';

	// A chosen kind narrows what is searched
	const props = defineProps<{ kind?: Kind }>();
	const emit = defineEmits<{ clear: [] }>();

	const { t } = useI18n();
	const description = computed(() => {
		if (!props.kind || props.kind === 'all') return t('search.local');
		const only =
			props.kind === 'note' ? 'search.onlyNotes' : 'search.onlyBookmarks';
		return `${t('search.local')} ${t(only)}`;
	});
</script>

<template>
	<EmptyState
		:title="t('search.none')"
		:description="description"
		:heading-level="2"
		class="py-12"
	>
		<template #actions>
			<Button variant="soft" @click="emit('clear')">
				{{ t('search.clear') }}
			</Button>
		</template>
	</EmptyState>
</template>
