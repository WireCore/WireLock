<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ChevronRight, Cloud, Monitor } from '@lucide/vue';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import { useStorageMove } from '@@/composables/useStorageMove';
	import { StorageError } from '@@/utils/records';
	import { vFocus } from '@@/utils/focus';
	import type { SavingMethod } from '@@/types/items';

	// `deleteOnly`: opened to delete the vault in the other area, not to move
	const props = defineProps<{
		savingMethod: SavingMethod;
		entries: number;
		deleteOnly?: boolean;
	}>();
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { changeMethod, deleteVaultAt, hasCopyAt } = useStorageMove();

	const target = computed<SavingMethod>(() =>
		props.savingMethod === 'local' ? 'browsercloud' : 'local'
	);
	const places = computed(() =>
		[props.savingMethod, target.value].map((method) =>
			method === 'local'
				? { icon: Monitor, label: t('setup.local') }
				: { icon: Cloud, label: t('setup.browsercloud') }
		)
	);

	// `deleting`: the separate step which removes the vault at the target
	const deleting = ref(props.deleteOnly);
	// Back from that step: its buttons are gone, so this one takes the focus
	const returned = ref(false);
	const occupied = ref(false);
	const deleted = ref(false);
	const failed = ref(false);
	// Why the move failed, if known
	const reason = ref('');
	const busy = ref(false);
	const typed = ref('');

	// What the deletion removes, and what it says: a move only ever deletes the
	// copy of the open account. Opened from the settings, everything goes if
	// there is none.
	const copy = ref(props.deleteOnly ? undefined : true);
	function check() {
		copy.value = undefined;
		hasCopyAt(target.value).then(
			(value) => (copy.value = value),
			() => (failed.value = true)
		);
	}
	if (props.deleteOnly) check();

	async function move() {
		if (busy.value) return;
		occupied.value = deleted.value = failed.value = false;
		reason.value = '';
		busy.value = true;
		try {
			await changeMethod(target.value);
			open.value = false;
		} catch (error) {
			const code = error instanceof StorageError ? error.code : '';
			if (code === 'occupied' || code === 'differs')
				occupied.value = true;
			else {
				if (code === 'full') reason.value = 'move.full';
				if (code === 'itemTooLarge')
					reason.value = 'settings.itemLimit';
				failed.value = true;
			}
		} finally {
			busy.value = false;
		}
	}

	function ask() {
		typed.value = '';
		failed.value = false;
		deleting.value = true;
	}
	function back() {
		if (props.deleteOnly) return (open.value = false);
		failed.value = false;
		deleting.value = false;
		returned.value = true;
	}

	async function remove() {
		if (busy.value || typed.value !== t('move.word')) return;
		if (copy.value === undefined) return;
		failed.value = false;
		busy.value = true;
		try {
			await deleteVaultAt(target.value, copy.value);
			occupied.value = false;
			deleted.value = true;
			back();
		} catch (error) {
			failed.value = true;
			// A copy has arrived: what was confirmed no longer holds
			if (error instanceof StorageError && error.code === 'differs') {
				typed.value = '';
				check();
			}
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy && !deleting"
	>
		<DialogContent
			:title="
				t(
					!deleting
						? 'move.title'
						: copy
							? 'move.deleteCopyTitle'
							: 'move.deleteTitle'
				)
			"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<form
				v-if="deleting"
				class="flex flex-col gap-4"
				@submit.prevent="remove"
			>
				<template v-if="copy !== undefined">
					<p class="text-pretty">
						{{
							t(
								copy
									? 'move.aboutCopy'
									: target === 'local'
										? 'move.aboutLocal'
										: 'move.aboutCloud'
							)
						}}
						<template v-if="copy && target !== 'local'">
							{{ t('move.copyDevices') }}
						</template>
					</p>
					<p class="text-pretty">
						{{
							t(copy ? 'move.deleteCopyText' : 'move.deleteText')
						}}
					</p>
				</template>
				<Field :label="t('reset.confirm', { word: t('move.word') })">
					<Input
						v-model="typed"
						v-focus="!deleteOnly"
						data-autofocus
						autocomplete="off"
					/>
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t('delete.failed') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button variant="text" :disabled="busy" @click="back">
						{{ t('common.cancel') }}
					</Button>
					<Button
						type="submit"
						variant="danger"
						:loading="busy"
						:disabled="
							copy === undefined || typed !== t('move.word')
						"
					>
						{{ t('delete.submit') }}
					</Button>
				</div>
			</form>

			<form v-else class="flex flex-col gap-4" @submit.prevent="move">
				<div
					class="bg-bg-2 flex items-center gap-4 rounded-xl p-4 font-semibold"
				>
					<template v-for="(place, index) in places" :key="index">
						<ChevronRight
							v-if="index"
							class="text-muted size-[18px] shrink-0"
							aria-hidden="true"
						/>
						<span class="flex min-w-0 flex-1 items-center gap-2.5">
							<component
								:is="place.icon"
								class="size-5 shrink-0"
								aria-hidden="true"
							/>
							<span v-if="index" class="sr-only">
								{{ t('move.target') }}:
							</span>
							{{ place.label }}
						</span>
					</template>
				</div>
				<p class="text-muted text-pretty">
					{{ t('move.text', { n: entries }, entries) }}
					<template v-if="target === 'local'">
						{{ t('move.leaves') }}
					</template>
					<template v-else>{{ t('settings.itemLimit') }}</template>
				</p>
				<Alert v-if="failed" status="danger">
					{{ reason ? t(reason) : '' }}
					{{ t('move.failed') }}
				</Alert>
				<Alert v-if="occupied" status="danger">
					{{ t('move.occupied') }}
					<Button variant="link" @click="ask">
						{{ t('move.deleteCopy') }}
					</Button>
				</Alert>
				<Alert v-if="deleted" status="success">
					{{ t('move.deleted') }}
				</Alert>
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button v-focus="returned" type="submit" :loading="busy">
						{{ t('settings.move') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
