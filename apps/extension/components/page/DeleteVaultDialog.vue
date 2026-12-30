<script lang="ts" setup>
	import { computed, inject, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError, Unreachable } from '@wirelock/client';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import { useApp } from '@@/composables/useApp';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { LossError } from '@@/composables/useServer';
	import { useSync } from '@@/composables/useSync';
	import { memberName } from '@@/utils/orgs';
	import { wayOf, type Closed } from '@@/utils/orgVaults';
	import { StorageError } from '@@/utils/records';
	import { report } from '@@/utils/report';
	import type { Vault } from '@@/types/items';

	// `closed`: it does not open here, and why
	const props = defineProps<{ vault: Vault; closed?: Closed }>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ deleted: [] }>();

	const { t } = useI18n();
	const { savingMethod } = useApp();
	const { lostVaults } = useSync();
	const isLost = computed(() => lostVaults.value.includes(props.vault.id));
	const toPage = inject<((view: 'conflicts') => void) | null>('toPage', null);
	const { vaults, trash, tags, load, deleteVault, hasVaultRecord } =
		useItems();
	// As stored now: another page may have renamed or filled it
	const vault = computed(
		() => vaults.value.find((v) => v.id === props.vault.id) ?? props.vault
	);

	const typed = ref('');
	const failed = ref('');
	// The count must be right before it can be confirmed
	const loaded = ref(false);
	const busy = ref(false);

	const { sharedWith } = useOrg();
	const isShared = computed(() => !!vault.value.shared && !isLost.value);
	// How many others lose it, as the server says it
	const people = ref<number>();
	// Of a shut one: who may still have it, by their own way
	const others = shallowRef<string[]>([]);
	async function count() {
		people.value = undefined;
		if (!isShared.value) return;
		const { org, grants, people: all } = await sharedWith(props.vault.id);
		// The way over the organisation is the one which opens nothing
		const ways = grants.filter(
			({ granteeType }) =>
				props.closed?.state !== 'shut' || granteeType !== 'org'
		);
		const left = all.filter(
			(one) => one.id !== org.memberId && ways.some(wayOf(org, one))
		);
		people.value = left.length;
		others.value = left.map((one) => memberName(one) ?? one.id);
	}
	// What only this device has. The next click deletes it too.
	const unsent = shallowRef<string[]>([]);

	async function prepare() {
		await load();
		const isHere = props.closed
			? await hasVaultRecord(props.vault.id)
			: vaults.value.some((v) => v.id === props.vault.id);
		if (isLost.value || isHere) loaded.value = true;
		else await finish();
	}
	// It is not in the list anymore: deleted elsewhere, or it does not open
	async function finish() {
		if (await hasVaultRecord(props.vault.id))
			throw new Error('Not deleted');
		open.value = false;
		emit('deleted');
	}

	watch(
		open,
		(value) => {
			if (!value) return;
			typed.value = failed.value = '';
			loaded.value = false;
			unsent.value = [];
			count().catch(report);
			prepare().catch(() => (failed.value = 'delete.failed'));
		},
		{ immediate: true }
	);

	const REASONS = {
		shut: 'orgVault.deleteShut',
		stranger: 'orgVault.deleteStranger',
		wrong: 'orgVault.deleteWrong',
	};
	const description = computed(() => {
		if (!loaded.value) return undefined;
		if (isLost.value)
			return [t('vault.deleteLost'), t('delete.final')].join(' ');
		if (props.closed)
			return [
				t(REASONS[props.closed.state]),
				people.value === undefined
					? t('orgVault.deleteOthers')
					: t(
							'orgVault.deleteShutPeople',
							{ names: others.value.join(', ') },
							people.value
						),
				t('delete.final'),
			].join(' ');
		const { size } = vault.value;
		// Part of `size`
		const trashed = trash.value.filter(
			(i) => i.vaultId === props.vault.id
		).length;
		const n = tags.value.filter((i) => i.vaultId === props.vault.id).length;
		return [
			(size || !n) && t('vault.deleteText', { n: size }, size),
			trashed && t('vault.deleteTrash', { n: trashed }, trashed),
			n &&
				t(size ? 'vault.deleteTags' : 'vault.deleteOnlyTags', { n }, n),
			isShared.value
				? people.value === undefined
					? t('orgVault.deleteOthers')
					: t(
							'orgVault.deletePeople',
							{ n: people.value },
							people.value
						)
				: savingMethod.value !== 'local' && t('reset.allDevices'),
			t('delete.final'),
		]
			.filter(Boolean)
			.join(' ');
	});

	// Spaces show as one
	const plain = (text: string) => text.trim().replace(/\s+/g, ' ');
	const confirmed = computed(
		() => loaded.value && plain(typed.value) === plain(vault.value.name)
	);

	function choose() {
		open.value = false;
		toPage?.('conflicts');
	}

	const isCode = (error: unknown, code: string) =>
		error instanceof StorageError && error.code === code;
	const FAILURES = new Map([
		['noServer', 'server.needed'],
		// The session has ended meanwhile
		['A-UA', 'server.needed'],
		['inUse', 'vault.last'],
		['unmerged', 'conflict.inVault'],
		['unsent', 'vault.unsent'],
		['moveFirst', 'vault.moveFirst'],
		['changed', 'vault.changed'],
		['right', 'orgVault.mayNot'],
	]);

	async function submit() {
		if (busy.value || !confirmed.value) return;
		failed.value = '';
		busy.value = true;
		try {
			await deleteVault(
				...([props.vault.id, unsent.value] as const),
				props.closed?.stamp
			).catch((error: unknown) => {
				// Deleted elsewhere meanwhile: as good as done
				if (!isCode(error, 'noVault')) throw error;
			});
			await finish();
		} catch (error) {
			if (error instanceof LossError) {
				unsent.value = error.losses.get('unsent') ?? [];
				return;
			}
			const code =
				error instanceof Unreachable
					? 'noServer'
					: error instanceof StorageError || error instanceof ApiError
						? error.code
						: '';
			failed.value = FAILURES.get(code) ?? 'delete.failed';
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
			:title="t('vault.deleteTitle', { name: vault.name })"
			:description="description"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
			class="wrap-anywhere"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field :label="t('reset.confirm', { word: vault.name })">
					<Input
						v-model="typed"
						data-autofocus
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<Alert
					v-if="unsent.length > 0"
					status="warn"
					role="alert"
					:title="
						t(
							'orgVault.unsent',
							{ n: unsent.length },
							unsent.length
						)
					"
				>
					{{ t('orgVault.unsentText', unsent.length) }}
				</Alert>
				<Alert v-if="failed" status="danger">
					{{ t(failed) }}
					<Button
						v-if="failed === 'conflict.inVault'"
						variant="link"
						@click="choose"
					>
						{{ t('conflict.compare') }}
					</Button>
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button
						type="submit"
						variant="danger"
						:loading="busy"
						:disabled="!confirmed"
					>
						{{
							t(
								unsent.length > 0
									? 'orgVault.deleteAnyway'
									: 'delete.submit'
							)
						}}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
