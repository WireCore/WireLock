<script lang="ts" setup>
	// app.html#exposed: what to change after somebody has lost the access to a vault
	import {
		inject,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './org/ConfirmDialog.vue';
	import ExposedEntries from './org/ExposedEntries.vue';
	import {
		useExposed,
		type ExposedEntry,
		type ExposedVault,
	} from '@@/composables/useExposed';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{ show: [item: ExposedEntry['item']] }>();

	const { t } = useI18n();
	const { start, vaults } = useExposed();
	const toPage = inject<((view: 'org') => void) | null>('toPage', null);

	const isReady = ref(false);
	onMounted(async () => {
		await start().catch(report);
		isReady.value = true;
	});

	// As it showed at the click: another try clears no exit which has come since
	const clearing = shallowRef<ExposedVault>();
	const heading = useTemplateRef<HTMLElement>('heading');
	async function cleared() {
		notify({ title: t('exit.cleared'), type: 'success' });
		await nextTick();
		heading.value?.focus();
	}
</script>

<template>
	<section
		:aria-label="t('exit.title')"
		class="mx-auto flex w-full max-w-[760px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-col gap-1.5">
			<h1
				ref="heading"
				tabindex="-1"
				class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
			>
				{{ t('exit.title') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('exit.text') }}
			</p>
		</div>
		<p v-if="!isReady" role="status" class="text-muted">
			{{ t('loading') }}
		</p>
		<p v-else-if="vaults.length === 0" role="status" class="text-muted">
			{{ t('exit.nothing') }}
		</p>
		<template v-else>
			<ul
				class="text-muted flex list-disc flex-col gap-1.5 pl-5 text-[13px] text-pretty"
			>
				<li>{{ t('exit.unknown') }}</li>
				<li>{{ t('exit.missing') }}</li>
				<li>{{ t('exit.device') }}</li>
			</ul>
			<ExposedEntries
				v-for="vault in vaults"
				:key="vault.id"
				:vault="vault"
				@show="emit('show', $event)"
				@clear="clearing = vault"
			/>
		</template>
		<Button
			variant="text"
			size="sm"
			class="self-start"
			@click="toPage?.('org')"
		>
			{{ t('exit.back') }}
		</Button>
		<ConfirmDialog
			v-if="clearing"
			open
			:title="t('exit.clearTitle', { name: clearing.name })"
			:texts="[
				t('exit.stillOpen', { n: clearing.open }, clearing.open),
				t('exit.clearText'),
			]"
			:submit="t('exit.clear')"
			:task="clearing.clear"
			@update:open="!$event && (clearing = undefined)"
			@done="cleared"
		/>
	</section>
</template>
