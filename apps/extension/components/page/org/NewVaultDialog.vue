<script lang="ts" setup>
	import { computed, ref, shallowRef } from 'vue';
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
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ org: OrgDto }>();
	const emit = defineEmits<{ created: [] }>();

	const { t } = useI18n();
	const { load } = useItems();
	const { startVault } = useOrg();
	// One for the whole dialog: a second try makes no second vault
	let make: ((name: string) => Promise<string>) | undefined;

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
			await make(name.value.trim());
			await load().catch(report);
			notify({ title: t('orgVault.created'), type: 'success' });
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
							org.adminsSeeAll
								? 'orgVault.withAdmins'
								: 'orgVault.alone'
						)
					}}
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
