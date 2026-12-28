<script lang="ts" setup>
	import { computed, nextTick, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { OrgDto } from '@wirelock/client';
	import { Badge, Button } from '@wirecore/wirelayer-vue';
	import NewVaultDialog from './NewVaultDialog.vue';
	import ShareDialog from './ShareDialog.vue';
	import DeleteVaultDialog from '@@/components/page/DeleteVaultDialog.vue';
	import VaultActions from '@@/components/page/VaultActions.vue';
	import VaultDialog from '@@/components/page/VaultDialog.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg, type ClosedVault } from '@@/composables/useOrg';
	import { useSync } from '@@/composables/useSync';
	import type { Vault } from '@@/types/items';
	import { report } from '@@/utils/report';

	const props = defineProps<{ org: OrgDto }>();
	// The button with the focus is gone
	const emit = defineEmits<{ left: [] }>();

	const { t } = useI18n();
	const { vaults, load } = useItems();
	const { stale, warnings } = useSync();
	const { vaultsHere, closedVaults } = useOrg();

	const ids = shallowRef<string[]>();
	const details = shallowRef<ClosedVault[]>([]);
	watch(
		[() => props.org, vaults],
		async ([{ id }]) => {
			const found = await vaultsHere(id).catch(report);
			const shut = await closedVaults(id).catch(report);
			if (id !== props.org.id) return;
			details.value = shut ?? [];
			ids.value = found ?? [];
		},
		{ immediate: true }
	);
	const here = computed(() =>
		vaults.value.filter(({ id }) => ids.value?.includes(id))
	);
	const closed = computed(() =>
		(ids.value ?? [])
			.filter((id) => !here.value.some((vault) => vault.id === id))
			.map(
				(id): ClosedVault =>
					details.value.find((vault) => vault.id === id) ?? {
						...{ id, name: id.slice(0, 8) },
					}
			)
	);
	// A question about a key can be why one does not open
	const isAsked = computed(() =>
		warnings.value.some(
			({ org, reason }) =>
				org === props.org.id && reason !== 'closedVault'
		)
	);
	const isStale = (vault: string) =>
		stale.value.some(({ kind, id }) => kind === 'vault' && id === vault);
	const plan = computed(() => props.org.vaultPlan);

	const creating = ref(false);
	const chosen = shallowRef<{
		vault: Vault;
		action: string;
		closed?: ClosedVault['closed'];
	}>();
	const drop = ({ id, name, closed }: ClosedVault) =>
		(chosen.value = {
			vault: { id, name, size: 0, shared: true },
			...{ action: 'delete', closed },
		});
	const REASONS = {
		shut: 'orgVault.shut',
		stranger: 'orgVault.stranger',
		wrong: 'orgVault.wrong',
	};
	const isOpen = (action: string) => ({
		open: chosen.value?.action === action,
		'onUpdate:open': (value: boolean) => {
			if (!value) chosen.value = undefined;
		},
	});
	async function deleted() {
		await load().catch(report);
		await nextTick();
		emit('left');
	}

	const head = 'py-2 pr-4 font-medium';
	const cell = 'py-2.5 pr-4 wrap-anywhere';
</script>

<template>
	<div class="flex flex-col gap-4 pt-4">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-muted min-w-0 flex-[1_1_260px] text-pretty">
				{{ t('orgVault.text') }}
				<span v-if="plan" class="text-fg block font-semibold">
					{{ t('orgVault.used', { ...plan }) }}
				</span>
			</p>
			<Button @click="creating = true">{{ t('vault.create') }}</Button>
		</div>
		<p v-if="!ids" role="status" class="text-muted">{{ t('loading') }}</p>
		<p v-else-if="ids.length === 0" class="text-muted">
			{{ t('orgVault.none') }}
		</p>
		<div v-else class="relative overflow-x-auto">
			<table class="w-full min-w-[560px] text-left">
				<thead class="text-muted text-[13px]">
					<tr class="border-line border-b">
						<th scope="col" :class="head">
							{{ t('vault.vault') }}
						</th>
						<th scope="col" :class="head">
							{{ t('orgVault.right') }}
						</th>
						<th scope="col" :class="head">{{ t('member.key') }}</th>
						<th scope="col" class="py-2">
							<span class="sr-only">
								{{ t('member.actions') }}
							</span>
						</th>
					</tr>
				</thead>
				<tbody>
					<tr
						v-for="vault in here"
						:key="vault.id"
						data-vault
						class="border-line border-b"
					>
						<td :class="cell" class="font-semibold">
							{{ vault.name }}
						</td>
						<td :class="cell">
							{{ t(`right.${vault.right ?? 'read'}`) }}
						</td>
						<td :class="cell">
							<Badge
								:variant="
									isStale(vault.id) ? 'warn' : undefined
								"
							>
								{{
									t(
										isStale(vault.id)
											? 'orgVault.stale'
											: 'orgVault.current'
									)
								}}
							</Badge>
						</td>
						<td class="py-1.5">
							<VaultActions
								class="flex justify-end"
								:vault="vault"
								named
								@select="chosen = { vault, action: $event }"
							/>
						</td>
					</tr>
					<tr
						v-for="vault in closed"
						:key="vault.id"
						data-closed-vault
						class="border-line border-b"
					>
						<td
							:colspan="vault.closed?.mayDelete ? 3 : 4"
							:class="cell"
							class="text-muted"
						>
							{{
								t(
									vault.closed
										? REASONS[vault.closed.state]
										: 'orgVault.closed',
									{ name: vault.name }
								)
							}}
							{{
								!vault.closed && isAsked
									? t('orgVault.closedKeys')
									: ''
							}}
						</td>
						<td
							v-if="vault.closed?.mayDelete"
							class="py-1.5 text-right"
						>
							<Button
								size="sm"
								variant="outline"
								:aria-label="
									t('orgVault.deleteOf', { name: vault.name })
								"
								@click="drop(vault)"
							>
								{{ t('vault.delete') }}
							</Button>
						</td>
					</tr>
				</tbody>
			</table>
		</div>

		<NewVaultDialog v-if="creating" v-model:open="creating" :org="org" />
		<template v-if="chosen">
			<ShareDialog
				v-if="chosen.action === 'share'"
				v-bind="isOpen('share')"
				:vault="chosen.vault"
			/>
			<VaultDialog
				v-else-if="chosen.action === 'rename'"
				v-bind="isOpen('rename')"
				:vault="chosen.vault"
			/>
			<DeleteVaultDialog
				v-else
				v-bind="isOpen('delete')"
				:vault="chosen.vault"
				:closed="chosen.closed"
				@deleted="deleted"
			/>
		</template>
	</div>
</template>
