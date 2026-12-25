<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		onUnmounted,
		ref,
		useTemplateRef,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Cloud,
		Keyboard,
		KeyRound,
		LockKeyhole,
		Monitor,
		SquareMousePointer,
	} from '@lucide/vue';
	import {
		Alert,
		Button,
		Field,
		NativeSelect,
		Switch,
	} from '@wirecore/wirelayer-vue';
	import CloudUsage from '@@/components/CloudUsage.vue';
	import ResetDialog from '@@/components/ResetDialog.vue';
	import ChangePasswordDialog from '@@/components/page/ChangePasswordDialog.vue';
	import MoveStorageDialog from '@@/components/page/MoveStorageDialog.vue';
	import { report } from '@@/utils/report';
	import { useItems } from '@@/composables/useItems';
	import { useStorageMove } from '@@/composables/useStorageMove';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';
	import {
		colorMode,
		language,
		resolveLanguage,
		type ColorMode,
		type Language,
	} from '@@/utils/preferences';
	import { folderOptions, readable, vaultLabel } from '@@/utils/items';
	import {
		contextMenuItem,
		defaultPlace,
		defaultPlaceItem,
	} from '@@/utils/quickSave';
	import {
		LOCK_OPTIONS,
		normalizeTimeout,
		sessionTimeout,
	} from '@@/utils/session';
	import { isVaultData } from '@@/utils/vault';
	import type { Place, SavingMethod } from '@@/types/items';

	const props = defineProps<{
		savingMethod: SavingMethod;
		entries: number;
	}>();

	const { t } = useI18n();
	const { createRecoveryKey, setSessionTimeout } = useAuth();
	const { isCutOff } = useApp();
	const { items: stored, vaults } = useItems();
	const { vaultElsewhere, accountsBeside } = useStorageMove();

	const local = computed(() => props.savingMethod === 'local');

	// Not every browser can tell how full its cloud is
	const used = ref<number>();
	async function readUsage() {
		const sync = browser.storage.sync;
		if (local.value || typeof sync.getBytesInUse !== 'function') return;
		used.value = await sync.getBytesInUse(null).catch(() => undefined);
	}
	// A vault in the area not in use: an old copy after a move, for example
	const leftover = ref<Awaited<ReturnType<typeof vaultElsewhere>>>(null);
	const deleteOpen = ref(false);
	async function findLeftover() {
		const before = leftover.value;
		leftover.value = await vaultElsewhere();
		if (!before || leftover.value) return;
		// The notice left, and its button with the focus
		await nextTick();
		if (document.activeElement === document.body) heading.value?.focus();
	}
	// Vaults set up separately, in the area in use
	const beside = ref(false);
	function checkOthers() {
		findLeftover().catch(report);
		accountsBeside()
			.then((value) => (beside.value = value))
			.catch(report);
	}
	checkOthers();

	function onChanged(changes: object, changedArea: string) {
		if (changedArea === 'sync') void readUsage();
		if (
			['local', 'sync'].includes(changedArea) &&
			Object.keys(changes).some(isVaultData)
		)
			checkOthers();
	}
	browser.storage.onChanged.addListener(onChanged);
	onUnmounted(() => browser.storage.onChanged.removeListener(onChanged));
	void readUsage();

	// Which section shows that something failed
	const failed = ref<'unlock' | 'lock' | 'display'>();

	const creating = ref(false);
	// The page then shows the new key
	async function newRecoveryKey() {
		if (creating.value) return;
		failed.value = undefined;
		creating.value = true;
		try {
			await createRecoveryKey();
		} catch {
			failed.value = 'unlock';
		} finally {
			creating.value = false;
		}
	}

	// A stored setting, as it applies, also when another window changes it
	function setting<T>(
		item: {
			getValue(): Promise<T>;
			watch(callback: (value: T) => void): () => void;
		},
		fallback: T,
		section: 'lock' | 'display',
		write: (value: T) => Promise<void>,
		applied: (value: T) => T = (value) => value
	) {
		const value = ref(fallback) as { value: T };
		const read = () =>
			item
				.getValue()
				.catch(() => fallback)
				.then((stored) => (value.value = applied(stored)));
		void read();
		onUnmounted(item.watch((next) => (value.value = applied(next))));
		async function save(next: T) {
			value.value = next;
			failed.value = undefined;
			try {
				await write(next);
			} catch {
				failed.value = section;
				await read();
			}
		}
		return computed({
			get: () => value.value,
			set: (next: T) => void save(next),
		});
	}
	const timeout = setting(
		sessionTimeout,
		normalizeTimeout(NaN),
		'lock',
		setSessionTimeout,
		normalizeTimeout
	);
	const chosenLanguage = setting<Language>(
		language,
		'system',
		'display',
		(value) => language.setValue(value)
	);
	const chosenColors = setting<ColorMode>(
		colorMode,
		'system',
		'display',
		(value) => colorMode.setValue(value)
	);

	const inContextMenu = setting(contextMenuItem, true, 'lock', (value) =>
		contextMenuItem.setValue(value)
	);
	const storedPlace = setting<Place | null>(
		defaultPlaceItem,
		null,
		'lock',
		(value) => defaultPlaceItem.setValue(value)
	);
	// By the id of the folder, or of the vault for what has no folder
	const places = computed(() => {
		const items = readable(stored.value);
		return vaults.value.flatMap(({ id: vaultId }) =>
			[
				{ value: '', label: t('entry.noFolder') },
				...folderOptions(items.filter((i) => i.vaultId === vaultId)),
			].map(({ value, label }) => ({
				value: value || vaultId,
				label: [vaultLabel(vaults.value, vaultId), label]
					.filter(Boolean)
					.join(' / '),
				place: { vaultId, parentId: value || null },
			}))
		);
	});
	const chosenPlace = computed({
		get: () => {
			const { vaultId, parentId } = defaultPlace(
				vaults.value,
				readable(stored.value),
				storedPlace.value
			);
			return parentId ?? vaultId;
		},
		set: (value: string) =>
			(storedPlace.value =
				places.value.find((p) => p.value === value)?.place ?? null),
	});

	const shortcut = ref('');
	const readShortcut = () =>
		void browser.commands
			.getAll()
			.then((all) => {
				const command = all.find(({ name }) => name === 'save-page');
				shortcut.value = command?.shortcut ?? '';
			})
			.catch(report);
	readShortcut();
	// Back from the settings of the browser
	window.addEventListener('focus', readShortcut);
	onUnmounted(() => window.removeEventListener('focus', readShortcut));
	async function setShortcut() {
		failed.value = undefined;
		// Only Firefox has it
		const { commands } = browser as unknown as {
			commands: { openShortcutSettings?: () => Promise<void> };
		};
		try {
			if (commands.openShortcutSettings)
				await commands.openShortcutSettings();
			else
				await browser.tabs.create({
					url: 'chrome://extensions/shortcuts',
				});
		} catch {
			failed.value = 'lock';
		}
	}

	const timeoutLabels = new Map<number, string>([
		[5, 'settings.after5'],
		[15, 'settings.after15'],
		[60, 'settings.after60'],
		[-1, 'settings.untilClose'],
	]);
	const timeouts = computed(() =>
		LOCK_OPTIONS.map((value: number) => ({
			value,
			label: t(timeoutLabels.get(value)!),
		}))
	);
	const names = { de: 'settings.german', en: 'settings.english' };
	const languages = computed(() => [
		{
			value: 'system',
			label: t('settings.browserLanguage', {
				language: t(
					names[resolveLanguage('system', navigator.language)]
				),
			}),
		},
		{ value: 'de', label: t(names.de) },
		{ value: 'en', label: t(names.en) },
	]);
	const colors = computed(() =>
		(['system', 'light', 'dark'] as const).map((value) => ({
			value,
			label: t(`settings.${value}`),
		}))
	);

	const moveOpen = ref(false);
	const passwordOpen = ref(false);
	const resetOpen = ref(false);

	// After a move or a new recovery key this view is new and nothing has focus
	const heading = useTemplateRef<HTMLElement>('heading');
	onMounted(() => {
		if (document.activeElement === document.body) heading.value?.focus();
	});

	const section = 'border-line flex flex-col gap-4 border-t pt-7';
	const title = 'text-lg font-semibold tracking-tight';
	const row = 'flex min-h-12 flex-wrap items-center gap-x-4 gap-y-3';
	const rowText = 'flex min-w-0 flex-[1_1_260px] flex-col gap-0.5';
	const hint = 'text-muted text-[13px]';
</script>

<template>
	<div class="mx-auto flex w-full max-w-[760px] flex-col gap-7 px-8 py-10">
		<h1
			ref="heading"
			tabindex="-1"
			class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
		>
			{{ t('popup.settings') }}
		</h1>

		<section :class="section">
			<h2 :class="title">{{ t('setup.location') }}</h2>
			<div :class="row">
				<component
					:is="local ? Monitor : Cloud"
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">
						{{ t(local ? 'setup.local' : 'setup.browsercloud') }}
					</span>
					<span :class="hint">
						{{
							t(local ? 'setup.localText' : 'settings.cloudText')
						}}
					</span>
				</div>
				<Button variant="outline" size="sm" @click="moveOpen = true">
					{{ t('settings.move') }}
				</Button>
			</div>
			<div
				v-if="!local && used !== undefined"
				class="flex flex-col gap-2"
			>
				<CloudUsage :used="used" />
				<p :class="hint">{{ t('settings.itemLimit') }}</p>
			</div>
			<Alert v-if="beside" status="info">
				<div class="flex flex-col items-start gap-2">
					<span class="font-semibold">{{ t('beside.title') }}</span>
					<span>{{ t('beside.text') }}</span>
					<span>{{ t('beside.samePassword') }}</span>
				</div>
			</Alert>
			<Alert v-if="leftover" status="warn">
				<div class="flex flex-col items-start gap-2">
					<span class="font-semibold">
						{{ t(leftover.copy ? 'move.leftCopy' : 'move.left') }}
					</span>
					<span>
						{{
							t(
								leftover.copy
									? 'move.aboutLeftCopy'
									: leftover.method === 'local'
										? 'move.aboutLocal'
										: 'move.aboutCloud'
							)
						}}
					</span>
					<Button variant="link" @click="deleteOpen = true">
						{{
							t(
								leftover.copy
									? 'move.deleteCopy'
									: 'move.deleteOccupied'
							)
						}}
					</Button>
				</div>
			</Alert>
		</section>

		<section :class="section">
			<h2 :class="title">{{ t('unlock.submit') }}</h2>
			<div :class="row">
				<LockKeyhole
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">{{ t('password.label') }}</span>
					<span :class="hint">{{ t('settings.passwordText') }}</span>
				</div>
				<Button
					variant="outline"
					size="sm"
					:aria-label="t('changePassword.title')"
					@click="passwordOpen = true"
				>
					{{ t('settings.change') }}
				</Button>
			</div>
			<div :class="row">
				<KeyRound
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">{{ t('recover.key') }}</span>
					<span :class="hint">{{ t('settings.recoveryText') }}</span>
				</div>
				<Button
					variant="outline"
					size="sm"
					:loading="creating"
					:disabled="isCutOff"
					@click="newRecoveryKey"
				>
					{{ t('settings.newKey') }}
				</Button>
			</div>
			<Alert v-if="isCutOff" status="warn">
				{{ t('server.needed') }}
			</Alert>
			<Alert v-if="failed === 'unlock'" status="danger">
				{{ t('settings.failed') }}
			</Alert>
		</section>

		<section :class="section">
			<h2 :class="title">{{ t('settings.lockAndSave') }}</h2>
			<div
				class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3"
			>
				<Field :label="t('settings.autoLock')">
					<NativeSelect v-model="timeout" :items="timeouts" />
				</Field>
				<Field :label="t('settings.defaultFolder')">
					<NativeSelect v-model="chosenPlace" :items="places" />
				</Field>
			</div>
			<div :class="row">
				<SquareMousePointer
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<!-- Not `rowText`: the switch stays beside it in a narrow window -->
				<div class="flex min-w-0 flex-1 flex-col gap-0.5">
					<span class="font-semibold">
						{{ t('settings.contextMenu') }}
					</span>
					<span :class="hint">
						{{ t('settings.contextMenuText') }}
					</span>
				</div>
				<!-- On its own it would take a whole row -->
				<div class="shrink-0">
					<Switch
						v-model:checked="inContextMenu"
						:aria-label="t('settings.contextMenu')"
					/>
				</div>
			</div>
			<div :class="row">
				<Keyboard
					class="text-muted size-[18px] shrink-0"
					aria-hidden="true"
				/>
				<div :class="rowText">
					<span class="font-semibold">
						{{ t('settings.shortcut') }}
					</span>
					<span :class="hint">
						{{ shortcut || t('settings.noShortcut') }}
					</span>
				</div>
				<Button
					variant="outline"
					size="sm"
					:aria-label="t('settings.setShortcutLabel')"
					@click="setShortcut"
				>
					{{ t('settings.setShortcut') }}
				</Button>
			</div>
			<Alert v-if="failed === 'lock'" status="danger">
				{{ t('settings.failed') }}
			</Alert>
		</section>

		<section :class="section">
			<h2 :class="title">{{ t('settings.display') }}</h2>
			<div
				class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3"
			>
				<Field :label="t('settings.language')">
					<NativeSelect v-model="chosenLanguage" :items="languages" />
				</Field>
				<Field :label="t('settings.colors')">
					<NativeSelect v-model="chosenColors" :items="colors" />
				</Field>
			</div>
			<Alert v-if="failed === 'display'" status="danger">
				{{ t('settings.failed') }}
			</Alert>
		</section>

		<section :class="section">
			<div :class="row">
				<div :class="rowText">
					<h2 :class="title">{{ t('settings.resetTitle') }}</h2>
					<p :class="hint">
						{{ t('settings.resetText') }}
						<template v-if="!local">
							{{ t('reset.allDevices') }}
						</template>
					</p>
				</div>
				<Button
					variant="text"
					size="sm"
					class="text-danger"
					@click="resetOpen = true"
				>
					{{ t('settings.reset') }}
				</Button>
			</div>
		</section>

		<MoveStorageDialog
			v-if="moveOpen"
			v-model:open="moveOpen"
			:saving-method="savingMethod"
			:entries="entries"
		/>
		<MoveStorageDialog
			v-if="deleteOpen"
			v-model:open="deleteOpen"
			:saving-method="savingMethod"
			:entries="entries"
			delete-only
		/>
		<ChangePasswordDialog
			v-if="passwordOpen"
			v-model:open="passwordOpen"
			:saving-method="savingMethod"
		/>
		<ResetDialog v-model:open="resetOpen" />
	</div>
</template>
