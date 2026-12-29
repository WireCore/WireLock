<script lang="ts" setup>
	import { computed, onMounted, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft } from '@lucide/vue';
	import {
		Alert,
		Button,
		Checkbox,
		Field,
		IconButton,
		Input,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import { randomId } from '@wirelock/core';
	import StorageAlert from '@@/components/StorageAlert.vue';
	import { useItems } from '@@/composables/useItems';
	import { usePlace } from '@@/composables/usePlace';
	import {
		ClosedWindowError,
		useTabs,
		type OpenTab,
	} from '@@/composables/useTabs';
	import { vFocus } from '@@/utils/focus';
	import { domainOf, longDate } from '@@/utils/items';
	import { sourceWindow } from '@@/utils/quickSave';
	import { report } from '@@/utils/report';

	const props = defineProps<{
		vaultId: string;
		// It is not where the default folder is: nothing can be saved there any more
		isOther?: boolean;
	}>();
	const emit = defineEmits<{ back: []; saved: [count: number] }>();

	const { t, locale } = useI18n();
	const { vaults, writable } = useItems();
	const { readTabs, saveTabs } = useTabs();

	const start = t('tabs.name', { date: longDate(Date.now(), locale.value) });
	const name = ref(start);

	const { place, begin, chosen, refused, vaultName } = usePlace();
	begin(randomId(), { vaultId: props.vaultId, parentId: null });
	const vault = computed({
		get: () => place.value.vaultId,
		set: (id: string) => (place.value = { vaultId: id, parentId: null }),
	});
	// The chosen one shows in any case
	const choices = computed(() =>
		vaults.value.filter(
			(v) => v.id === vault.value || writable.value.includes(v)
		)
	);

	const tabs = shallowRef<OpenTab[]>();
	const unticked = ref(new Set<number>());
	const ticked = computed(() =>
		(tabs.value ?? []).filter(({ id }) => !unticked.value.has(id))
	);
	const unread = ref<'tabs.unread' | 'tabs.closedWindow'>();
	onMounted(async () => {
		try {
			tabs.value = await readTabs(sourceWindow());
		} catch (error) {
			report(error);
			unread.value =
				error instanceof ClosedWindowError
					? 'tabs.closedWindow'
					: 'tabs.unread';
		}
	});

	const target = computed(() =>
		vaults.value.find((v) => v.id === vault.value)
	);

	const busy = ref(false);
	const failed = shallowRef<unknown>(null);
	async function submit() {
		if (busy.value) return;
		failed.value = null;
		busy.value = true;
		try {
			const { vaultId } = chosen();
			emit('saved', await saveTabs(ticked.value, name.value, vaultId));
		} catch (error) {
			failed.value = await refused(error);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<header
		class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
	>
		<IconButton
			:icon="ArrowLeft"
			:label="t('common.back')"
			:disabled="busy"
			variant="text"
			size="sm"
			@click="emit('back')"
		/>
		<h1 class="text-[15px] font-semibold">{{ t('tabs.title') }}</h1>
	</header>
	<form class="flex min-h-0 flex-1 flex-col" @submit.prevent="submit">
		<div class="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-3.5">
			<Alert v-if="isOther && target" status="info">
				{{ t('tabs.missing', { name: target.name }) }}
			</Alert>
			<Field :label="t('folder.new')">
				<Input v-model="name" v-focus autocomplete="off" />
			</Field>
			<Field v-if="choices.length > 1" :label="t('vault.vault')">
				<NativeSelect
					v-model="vault"
					:items="
						choices.map((v) => ({ value: v.id, label: v.name }))
					"
				/>
			</Field>
			<!-- Always there: a new live region is not announced -->
			<div role="status" :class="{ 'sr-only': !target?.shared }">
				<Alert
					v-if="target?.shared"
					status="warn"
					:title="t('place.reachTitle')"
				>
					{{ t('tabs.reach', { name: target.name }) }}
				</Alert>
			</div>
			<!-- Else as wide as its longest title -->
			<fieldset class="min-w-0">
				<legend class="pb-1 text-[13px] font-medium">
					{{ t('tabs.inWindow') }}
				</legend>
				<Alert v-if="unread" status="danger">
					{{ t(unread) }}
				</Alert>
				<p v-else-if="tabs?.length === 0" class="text-muted">
					{{ t('tabs.none') }}
				</p>
				<Checkbox
					v-for="tab in tabs"
					:key="tab.id"
					:checked="!unticked.has(tab.id)"
					:disabled="busy"
					class="min-h-[50px] w-full"
					:classes="{
						label: 'flex min-w-0 flex-1 items-center gap-3',
					}"
					@update:checked="
						$event === true
							? unticked.delete(tab.id)
							: unticked.add(tab.id)
					"
				>
					<span class="flex min-w-0 flex-1 flex-col">
						<span class="text-fg truncate font-semibold">
							{{ tab.title }}
						</span>
						<span class="text-muted truncate text-xs">
							{{ domainOf(tab.url) }}
						</span>
					</span>
					<span
						v-if="tab.isSaved"
						class="text-muted shrink-0 text-xs"
					>
						{{ t('tabs.known') }}
					</span>
				</Checkbox>
			</fieldset>
			<StorageAlert
				v-if="failed"
				:error="failed"
				:dirty="name !== start || unticked.size > 0"
				:vault="vaultName"
			/>
		</div>
		<div class="border-line flex shrink-0 gap-2 border-t p-2.5">
			<Button
				type="submit"
				class="flex-1"
				:loading="busy"
				:disabled="ticked.length === 0 || !name.trim()"
			>
				{{ t('tabs.submit', { n: ticked.length }, ticked.length) }}
			</Button>
			<Button variant="text" :disabled="busy" @click="emit('back')">
				{{ t('common.cancel') }}
			</Button>
		</div>
	</form>
</template>
