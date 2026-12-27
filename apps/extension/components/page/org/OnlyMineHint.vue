<script lang="ts" setup>
	import { computed, onMounted, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { report } from '@@/utils/report';

	// Before the keys go: the shared vaults which nobody else can manage
	const { t } = useI18n();
	const { vaults } = useItems();
	const { onlyMine } = useOrg();
	const found = shallowRef<Awaited<ReturnType<typeof onlyMine>>>();
	onMounted(async () => {
		found.value = (await onlyMine().catch(report)) ?? {
			ids: [],
			isAll: false,
		};
	});
	const names = computed(() =>
		vaults.value.flatMap(({ id, name }) =>
			found.value?.ids.includes(id) ? [name] : []
		)
	);
	const unnamed = computed(
		() => (found.value?.ids.length ?? 0) - names.value.length
	);
</script>

<template>
	<Alert
		v-if="found && (found.ids.length > 0 || !found.isAll)"
		status="warn"
		:title="t(found.ids.length > 0 ? 'onlyMine.title' : 'onlyMine.maybe')"
	>
		<ul v-if="found.ids.length > 0" class="list-disc pl-5">
			<li v-for="(name, i) in names" :key="i" class="wrap-anywhere">
				{{ name }}
			</li>
			<li v-if="unnamed > 0">
				{{ t('leaving.unnamed', { n: unnamed }, unnamed) }}
			</li>
		</ul>
		<p>{{ t('onlyMine.text') }}</p>
		<p v-if="found.ids.length > 0 && !found.isAll">
			{{ t('leaving.unchecked') }}
		</p>
	</Alert>
</template>
