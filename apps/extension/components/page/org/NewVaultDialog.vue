<script lang="ts" setup>
	import { computed, inject, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { OrgDto } from '@wirelock/client';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { MAX_VAULT_NAME } from '@@/utils/items';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { ORG } from '@@/utils/pins';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ org: OrgDto }>();
	const emit = defineEmits<{ created: [] }>();

	const { t } = useI18n();
	const { load } = useItems();
	const { startVault, look, warnings } = useOrg();
	const toPage = inject<((view: 'keys') => void) | null>('toPage', null);
	// Whether the vault goes to the owners and admins by itself
	const isCompared = ref(false);
	watch(
		() => props.org,
		async ({ id, orgKey }) => {
			const state =
				orgKey && (await look(id).catch(report))?.stateOf(ORG, orgKey);
			if (id === props.org.id) isCompared.value = state === 'compared';
		},
		{ immediate: true }
	);
	const toCompare = computed(() =>
		warnings.value.some((w) => w.org === props.org.id && !w.member && w.key)
	);
	function compare() {
		open.value = false;
		toPage?.('keys');
	}
	// One for the whole dialog: a second try makes no second vault
	let make: ReturnType<typeof startVault> | undefined;

	const name = ref('');
	const valid = computed(() => !!name.value.trim());
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	async function submit() {
		if (busy.value || !valid.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			make ??= startVault(props.org.id);
			const typed = name.value.trim();
			const made = await make(typed);
			await load().catch(report);
			notify(
				made.name === typed
					? { title: t('orgVault.created'), type: 'success' }
					: {
							title: t('orgVault.created'),
							description: t('orgVault.oldName', {
								name: made.name,
							}),
							type: 'warning',
						}
			);
			open.value = false;
			emit('created');
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, 'create');
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy"
	>
		<DialogContent
			:title="t('orgVault.new', { org: org.name })"
			:close-label="t('common.close')"
			:closable="!busy"
			size="sm"
			class="wrap-anywhere"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field :label="t('folder.name')">
					<Input
						v-model="name"
						data-autofocus
						autocomplete="off"
						:maxlength="MAX_VAULT_NAME"
					/>
				</Field>
				<p class="text-muted text-[13px] text-pretty">
					{{
						t(
							!org.adminsSeeAll
								? 'orgVault.alone'
								: isCompared
									? 'orgVault.withAdmins'
									: 'orgVault.laterAdmins'
						)
					}}
					<Button
						v-if="
							org.adminsSeeAll &&
							!isCompared &&
							toCompare &&
							toPage
						"
						variant="link"
						type="button"
						:disabled="busy"
						@click="compare"
					>
						{{ t('orgVault.compare') }}
					</Button>
				</p>
				<OrgFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button type="submit" :loading="busy" :disabled="!valid">
						{{ t('vault.create') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
