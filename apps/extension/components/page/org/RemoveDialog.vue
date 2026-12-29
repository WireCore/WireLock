<script lang="ts" setup>
	import { computed, onMounted, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import {
		Button,
		Checkbox,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import VaultsConcerned from './VaultsConcerned.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { useRowLimit } from '@@/composables/useRowLimit';
	import { readable, titleOf } from '@@/utils/items';
	import { vFocus } from '@@/utils/focus';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { memberName } from '@@/utils/orgs';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ org: OrgDto; member: MemberDto }>();
	const emit = defineEmits<{ removed: [] }>();

	const { t } = useI18n();
	const { items, trash } = useItems();
	const { vaultsOf, remove, provisioner } = useOrg();
	// Who it was, also once they are gone from the list
	const { id, role } = props.member;
	const name = memberName(props.member) ?? '';

	const found = shallowRef<{ ids: string[]; isAll: boolean }>();
	onMounted(async () => {
		found.value = await vaultsOf(props.org.id, { id, role }).catch(
			(error: unknown) => {
				report(error);
				return { ids: [], isAll: false };
			}
		);
	});

	const hasProvisioner = ref(false);
	onMounted(async () => {
		if (role === 'member') return;
		const running = await provisioner(props.org.id).catch(report);
		hasProvisioner.value = running?.expiresAt === null;
	});

	const showsEntries = ref(false);
	// After it is done. What they could see is what this device can read there.
	const isDone = ref(false);
	const entries = computed(() =>
		readable([...items.value, ...trash.value]).filter(
			({ type, vaultId }) =>
				type !== 'folder' && found.value?.ids.includes(vaultId)
		)
	);
	const { limit, more } = useRowLimit([isDone]);

	const busy = ref(false);
	const failure = shallowRef<Failure>();
	async function submit() {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await remove(props.org.id, id);
			notify({
				title: t('leaving.removed', { name }),
				type: 'success',
			});
			if (showsEntries.value) isDone.value = true;
			else end();
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
	function end() {
		open.value = false;
		emit('removed');
	}
	function close() {
		if (isDone.value) end();
		else if (!busy.value) open.value = false;
	}
</script>

<template>
	<Dialog
		:open="open"
		role="alertdialog"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
		@update:open="!$event && close()"
	>
		<DialogContent
			:title="
				t(isDone ? 'leaving.removed' : 'leaving.removeTitle', { name })
			"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<div v-if="isDone" class="flex flex-col gap-4">
				<p v-focus tabindex="-1" class="text-pretty focus:outline-none">
					{{
						t(
							entries.length > 0
								? 'leaving.entries'
								: 'leaving.noEntries'
						)
					}}
				</p>
				<ul
					v-if="entries.length > 0"
					class="flex max-h-[40vh] list-disc flex-col gap-1 overflow-y-auto pl-5"
				>
					<li
						v-for="entry in entries.slice(0, limit)"
						:key="entry.id"
						class="wrap-anywhere"
					>
						{{ titleOf(entry) }}
					</li>
				</ul>
				<Button
					v-if="entries.length > limit"
					variant="outline"
					size="sm"
					class="self-start"
					@click="more"
				>
					{{ t('member.more') }}
				</Button>
				<Button class="self-end" @click="close">
					{{ t('common.close') }}
				</Button>
			</div>
			<div v-else class="flex flex-col gap-4">
				<VaultsConcerned :ids="found?.ids" :is-all="found?.isAll" />
				<p class="text-pretty">{{ t('leaving.seen') }}</p>
				<p class="text-pretty">{{ t('leaving.renew') }}</p>
				<p v-if="role !== 'member'" class="text-pretty">
					{{ t('leaving.invites') }}
				</p>
				<p v-if="hasProvisioner" class="text-pretty">
					{{ t('leaving.provisioner') }}
				</p>
				<Checkbox v-model:checked="showsEntries">
					{{ t('leaving.showEntries') }}
				</Checkbox>
				<OrgFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" data-autofocus @click="close">
						{{ t('common.cancel') }}
					</Button>
					<Button
						variant="danger"
						:loading="busy"
						:disabled="!found"
						@click="submit"
					>
						{{ t('leaving.remove') }}
					</Button>
				</div>
			</div>
		</DialogContent>
	</Dialog>
</template>
