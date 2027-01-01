<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Building2,
		ChevronRight,
		Cloud,
		Monitor,
		Server,
	} from '@lucide/vue';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
		NativeSelect,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import ConflictView from './ConflictView.vue';
	import LonelyHint from '@@/components/page/org/LonelyHint.vue';
	import MoveToServer from './server/MoveToServer.vue';
	import { nameOf, useConflicts } from '@@/composables/useConflicts';
	import { useFresh } from '@@/composables/useFresh';
	import {
		LossError,
		useServer,
		type Losses,
	} from '@@/composables/useServer';
	import { useItems } from '@@/composables/useItems';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import {
		useStorageMove,
		type CopySource,
	} from '@@/composables/useStorageMove';
	import { vFocus } from '@@/utils/focus';
	import { moveFailureOf, type MovePhase } from '@@/utils/moveFailures';
	import { StorageError } from '@@/utils/records';
	import { report } from '@@/utils/report';
	import { CLOUD_SERVER, hostOf } from '@@/utils/server';
	import { UNREACHABLE, type Failure } from '@@/utils/serverErrors';
	import type { Source } from '@@/utils/serverMove';
	import { notify } from '@@/utils/toast';
	import type { SavingMethod } from '@@/types/items';

	// `deleteOnly`: opened to delete the vault in that area, not to move.
	// `resume`: a move to the server which was interrupted.
	const props = defineProps<{
		savingMethod: SavingMethod;
		entries: number;
		deleteOnly?: Source;
		resume?: boolean;
	}>();
	const open = defineModel<boolean>('open', { required: true });

	const emit = defineEmits<{ undo: [] }>();

	const { t } = useI18n();
	const {
		changeMethod,
		copyConflicts,
		fromServer,
		keepHere,
		deleteVaultAt,
		hasCopyAt,
		accountsBeside,
		openMove,
	} = useStorageMove();
	const { login, status } = useServer();
	const { sharedCount: shared } = useItems();

	const PLACES = {
		hosted: { icon: Building2, label: 'setup.cloud' },
		server: { icon: Server, label: 'setup.server' },
		local: { icon: Monitor, label: 'setup.local' },
		browsercloud: { icon: Cloud, label: 'setup.browsercloud' },
	};
	const { notKept } = useSyncNotice();
	const isFromServer = props.savingMethod === 'server';
	// Deleted on the server: what is here can only stay in this browser
	const isStopped = computed(() => isFromServer && !!status.value.stopped);
	// `hosted`: the server of WireCloud, whose address is known
	type Target = SavingMethod | 'hosted';
	const target = ref<Target>(
		props.deleteOnly ??
			(props.savingMethod === 'browsercloud' || isStopped.value
				? 'local'
				: 'browsercloud')
	);
	watch(isStopped, (value) => value && (target.value = 'local'));
	const targets = computed(() =>
		(['hosted', 'server', 'local', 'browsercloud'] as const)
			.filter(
				(method) =>
					method !== props.savingMethod &&
					!(method === 'hosted' && isFromServer)
			)
			// eslint-disable-next-line security/detect-object-injection -- a name of the list above
			.map((value) => ({ value, label: t(PLACES[value].label) }))
	);
	const places = computed(() =>
		[
			isFromServer && login.value?.origin === CLOUD_SERVER
				? ('hosted' as const)
				: props.savingMethod,
			target.value,
		].map((method) => ({
			// eslint-disable-next-line security/detect-object-injection -- one of three names
			icon: PLACES[method].icon,
			// eslint-disable-next-line security/detect-object-injection -- one of three names
			label: t(PLACES[method].label),
		}))
	);
	const host = computed(() => hostOf(login.value?.origin ?? ''));

	// The move to the server has views of its own
	const phase = ref<MovePhase | undefined>(
		props.resume ? 'stopped' : undefined
	);
	// Not with the login which is there
	const isOther = ref(false);
	function toServer(other = false) {
		isOther.value =
			other ||
			(target.value === 'hosted' && login.value?.origin !== CLOUD_SERVER);
		phase.value = 'login';
	}
	const isBusy = computed(
		() =>
			busy.value ||
			phase.value === 'running' ||
			phase.value === 'cancelling'
	);
	const title = computed(() => {
		switch (phase.value) {
			case undefined:
				if (!deleting.value)
					return t(
						isStopped.value ? 'stopped.keepTitle' : 'move.title'
					);
				return t(
					copy.value ? 'move.deleteCopyTitle' : 'move.deleteTitle'
				);
			case 'running':
			case 'cancelling':
				return t('serverMove.title');
			case 'stopped':
				return t(
					openMove.value && openMove.value.step !== 'erase'
						? 'serverMove.stopped'
						: 'move.title'
				);
			default:
				return t('move.title');
		}
	});
	const beside = ref(false);
	accountsBeside()
		.then((value) => (beside.value = value))
		.catch(report);

	// The server deletes the account at the end, so it asks for the password
	const fresh = useFresh('fresh.isMaster');
	if (isFromServer) fresh.ask();

	// `deleting`: the separate step which removes the vault at the target
	const deleting = ref(!!props.deleteOnly);
	// Back from that step: its buttons are gone, so this one takes the focus
	const returned = ref(false);
	const occupied = ref(false);
	// What the target has in another version, by name, and what was chosen of it
	const source = shallowRef<CopySource>();
	const differing = ref<string[]>([]);
	const comparing = ref(false);
	const deleted = ref(false);
	const failed = ref(false);
	// Why the move failed, if known
	const reason = ref<Failure>();
	const busy = ref(false);
	// Changes in shared vaults which would be gone: shown, and given up with the next try
	const losses = shallowRef<Losses>();
	const lossCount = computed(() => losses.value?.get('unsent')?.length ?? 0);
	// Maybe for good, and then there is another way
	const isServerAway = computed(
		() =>
			isFromServer &&
			(fresh.failure.value === UNREACHABLE ||
				reason.value?.title === 'serverMove.offline')
	);
	const typed = ref('');
	watch(target, () => {
		source.value = undefined;
		differing.value = [];
		occupied.value = deleted.value = failed.value = false;
		reason.value = undefined;
	});

	// What the deletion removes, and what it says: a move only ever deletes the
	// copy of the open account. Opened from the settings, everything goes if
	// there is none.
	const copy = ref<boolean | undefined>(props.deleteOnly ? undefined : true);
	function check() {
		copy.value = undefined;
		hasCopyAt(target.value as Source).then(
			(value) => (copy.value = value),
			() => (failed.value = true)
		);
	}
	if (props.deleteOnly) check();

	// False: `fresh` says what is missing
	async function moveTo(method: Source): Promise<boolean> {
		if (!isFromServer) {
			await changeMethod(method, source.value);
			return true;
		}
		if (isStopped.value) {
			await keepHere(source.value, losses.value);
			notify({ title: t('serverMove.done'), type: 'success' });
			return true;
		}
		let result: 'done' | 'kept' = 'done';
		const isDone = await fresh.run(
			async () => (result = await fromServer(method, source.value))
		);
		// What is still on the server shows in the settings
		if (isDone && (result as string) === 'done')
			notify({ title: t('serverMove.done'), type: 'success' });
		return isDone;
	}
	async function move() {
		if (busy.value) return;
		if (target.value === 'server' || target.value === 'hosted')
			return toServer();
		occupied.value = deleted.value = failed.value = false;
		reason.value = undefined;
		differing.value = [];
		busy.value = true;
		const isConflict = (error: unknown) =>
			error instanceof StorageError && error.code === 'conflicts';
		const method = target.value;
		try {
			const isDone = await moveTo(method).catch(
				async (error: unknown) => {
					if (!isConflict(error)) throw error;
					source.value ??= copyConflicts(method);
					const { merges, refresh } = useConflicts(source.value);
					await refresh();
					differing.value = merges.value!.map(
						(merge) => nameOf(merge) || t('unreadable.title')
					);
					// Only sealed anew: nothing to ask
					return differing.value.length === 0 && moveTo(method);
				}
			);
			if (isDone) open.value = false;
		} catch (error) {
			const code = error instanceof StorageError ? error.code : '';
			if (code === 'occupied' || code === 'differs')
				occupied.value = true;
			else {
				const isLoss = isStopped.value && error instanceof LossError;
				if (isLoss && error.losses.has('unsent')) {
					// Nothing has failed: it asks, maybe with another number
					losses.value = error.losses;
					return;
				}
				if (isLoss) reason.value = { text: 'stopped.decide' };
				else if (
					isFromServer ||
					code === 'full' ||
					code === 'itemTooLarge'
				)
					reason.value = moveFailureOf(error);
				failed.value = true;
			}
		} finally {
			busy.value = false;
		}
	}

	function stopComparing() {
		comparing.value = false;
		returned.value = true;
	}
	// `some`: at least one was settled, so the move can go on
	async function compared(some: boolean) {
		stopComparing();
		differing.value = [];
		if (some) await move();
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
			await deleteVaultAt(target.value as Source, copy.value);
			occupied.value = false;
			differing.value = [];
			source.value = undefined;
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
		:close-on-escape="!isBusy"
		:close-on-interact-outside="
			!isBusy && !deleting && !phase && !comparing
		"
	>
		<DialogContent
			:title="title"
			:close-label="t('common.close')"
			:closable="!isBusy"
			:hide-title="phase === 'login'"
			size="md"
		>
			<MoveToServer
				v-if="phase"
				v-model:phase="phase"
				:from="savingMethod as Source"
				:resume="resume"
				:other="isOther"
				:hosted="target === 'hosted'"
				@close="open = false"
				@undo="emit('undo')"
			/>
			<form
				v-else-if="deleting"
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
						spellcheck="false"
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

			<ConflictView
				v-else-if="comparing"
				moving
				:source="source"
				:mine="places[0].label"
				:theirs="places[1].label"
				@settled="compared"
			>
				<template #actions="{ busy: isChoosing }">
					<Button
						variant="text"
						:disabled="isChoosing"
						@click="stopComparing"
					>
						{{ t('common.cancel') }}
					</Button>
				</template>
			</ConflictView>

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
				<Field v-if="!isStopped" :label="t('move.target')">
					<NativeSelect
						v-model="target"
						:items="targets"
						:disabled="busy"
					/>
				</Field>
				<p v-if="isStopped" class="text-pretty">
					{{ t('stopped.keepText') }}
					<template v-if="notKept">
						{{ t('stopped.notKept') }}
					</template>
				</p>
				<p v-else class="text-muted text-pretty">
					{{ t('move.text', { n: entries }, entries) }}
					<template v-if="target === 'browsercloud'">
						{{ t('settings.itemLimit') }}
					</template>
					<template v-else-if="target === 'local' && !isFromServer">
						{{ t('move.leaves') }}
					</template>
				</p>
				<template v-if="target === 'server' || target === 'hosted'">
					<Alert v-if="savingMethod === 'browsercloud'" status="info">
						{{ t('serverMove.devices') }}
					</Alert>
					<Alert v-if="beside" status="info">
						{{ t('serverMove.onlyOpen') }}
					</Alert>
					<p
						v-if="
							login?.token &&
							(target === 'server' ||
								login.origin === CLOUD_SERVER)
						"
						class="flex flex-wrap items-center gap-x-3 wrap-anywhere"
					>
						{{
							t('server.signedInAs', {
								email: login.email,
								host,
							})
						}}
						<Button variant="link" @click="toServer(true)">
							{{ t('server.otherLogin') }}
						</Button>
					</p>
				</template>
				<Alert v-if="shared > 0" status="info">
					{{ t('move.shared', { n: shared }, shared) }}
				</Alert>
				<template v-if="isFromServer && !isStopped">
					<Alert status="warn">
						{{ t('serverMove.erased', { host }) }}
						<template v-if="target === 'local'">
							{{ t('serverMove.onlyHere') }}
						</template>
					</Alert>
					<LonelyHint forever />
					<FreshFields :fresh="fresh" />
				</template>
				<Alert
					v-if="failed"
					status="danger"
					:title="reason?.title && t(reason.title)"
				>
					{{
						reason
							? t(reason.text, { n: reason.n }, reason.n ?? 1)
							: ''
					}}
					{{ t('move.failed') }}
				</Alert>
				<!-- As an alert it is announced by itself -->
				<Alert
					v-if="lossCount > 0"
					status="warn"
					:title="t('stopped.unsent', { n: lossCount }, lossCount)"
				>
					{{ t('stopped.sharedText', lossCount) }}
				</Alert>
				<Alert v-if="isServerAway" status="info">
					{{ t('serverMove.goneForGood') }}
				</Alert>
				<Alert v-if="differing.length > 0" status="warn">
					<div class="flex flex-col items-start gap-2 wrap-anywhere">
						<p>
							{{
								t(
									'move.conflicts',
									{
										names: differing.slice(0, 5).join(', '),
									},
									differing.length
								)
							}}
							<template v-if="differing.length > 5">
								{{
									t(
										'serverMove.more',
										{ n: differing.length - 5 },
										differing.length - 5
									)
								}}
							</template>
						</p>
						<Button size="sm" @click="comparing = true">
							{{ t('conflict.compare') }}
						</Button>
						<Button variant="link" @click="ask">
							{{ t('move.deleteCopy') }}
						</Button>
					</div>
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
					<Button
						v-focus="returned"
						type="submit"
						:loading="busy"
						:disabled="
							isFromServer && !isStopped && !fresh.isFilled()
						"
					>
						{{
							t(
								lossCount > 0
									? 'stopped.anyway'
									: isStopped
										? 'stopped.keep'
										: 'settings.move'
							)
						}}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
