<script lang="ts" setup>
	import { useI18n } from 'vue-i18n';
	import { Button, EmptyState } from '@wirecore/wirelayer-vue';

	const emit = defineEmits<{ clear: [] }>();

	const { t } = useI18n();
</script>

<template>
	<EmptyState
		:title="t('search.none')"
		:description="t('search.local')"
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
