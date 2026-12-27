<script lang="ts" setup>
	import { nextTick, onMounted, ref, shallowRef, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { OrgDto } from '@wirelock/client';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import LonelyHint from './LonelyHint.vue';
	import OrgFailure from './OrgFailure.vue';
	import VaultsConcerned from './VaultsConcerned.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { LossError } from '@@/composables/useServer';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ org: OrgDto }>();
	const emit = defineEmits<{ left: [] }>();

	const { t } = useI18n();
	const { load } = useItems();
	const { leave, vaultsHere } = useOrg();
	// Also once it is gone from the list
	const { id, name, role } = props.org;

	const ids = shallowRef<string[]>();
	onMounted(async () => {
		ids.value = (await vaultsHere(id).catch(report)) ?? [];
	});

	// `wl1:` keys of what was never sent: exactly that is given up with the second step
	const unsent = shallowRef<string[]>([]);
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	const root = useTemplateRef<HTMLElement>('root');
	async function submit() {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await leave(id, unsent.value);
			await load().catch(report);
			notify({ title: t('leaving.left', { name }), type: 'success' });
			open.value = false;
			emit('left');
		} catch (error) {
			if (error instanceof LossError)
				unsent.value = error.losses.get('unsent') ?? [];
			else {
				report(error);
				failure.value = orgFailureOf(error);
				return;
			}
			await nextTick();
			root.value
				?.querySelector<HTMLElement>('button[data-autofocus]')
				?.focus();
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		role="alertdialog"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('leaving.leaveTitle', { name })"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<div ref="root" class="flex flex-col gap-4">
				<Alert
					v-if="unsent.length > 0"
					status="warn"
					:title="
						t('leaving.unsent', { n: unsent.length }, unsent.length)
					"
				>
					{{ t('leaving.unsentText', unsent.length) }}
				</Alert>
				<LonelyHint forever :only="id" />
				<p class="text-pretty">{{ t('leaving.leaveText') }}</p>
				<VaultsConcerned :ids="ids" is-all />
				<p v-if="role !== 'member'" class="text-pretty">
					{{ t('leaving.ownInvites') }}
				</p>
				<OrgFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<!-- Not disabled meanwhile: it has the focus then -->
					<Button
						variant="text"
						data-autofocus
						@click="!busy && (open = false)"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button variant="danger" :loading="busy" @click="submit">
						{{
							t(
								unsent.length > 0
									? 'leaving.anyway'
									: 'leaving.leave'
							)
						}}
					</Button>
				</div>
			</div>
		</DialogContent>
	</Dialog>
</template>
