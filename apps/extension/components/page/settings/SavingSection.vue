<script lang="ts" setup>
	import { computed, onUnmounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Keyboard, SquareMousePointer } from '@lucide/vue';
	import {
		Alert,
		Button,
		Field,
		NativeSelect,
		Switch,
	} from '@wirecore/wirelayer-vue';
	import SettingsRow from './SettingsRow.vue';
	import SettingsSection from './SettingsSection.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useItems } from '@@/composables/useItems';
	import { useSettings } from '@@/composables/useSettings';
	import { folderOptions, readable, vaultLabel } from '@@/utils/items';
	import {
		contextMenuItem,
		defaultPlace,
		defaultPlaceItem,
		isOtherPlace,
		type DefaultPlace,
	} from '@@/utils/quickSave';
	import { report } from '@@/utils/report';
	import {
		LOCK_OPTIONS,
		normalizeTimeout,
		sessionTimeout,
	} from '@@/utils/session';

	const { t } = useI18n();
	const { setSessionTimeout } = useAuth();
	const { items: stored, writable } = useItems();
	const { failed, setting } = useSettings();

	const timeout = setting(
		sessionTimeout,
		normalizeTimeout(NaN),
		setSessionTimeout,
		normalizeTimeout
	);
	const inContextMenu = setting(contextMenuItem, true, (value) =>
		contextMenuItem.setValue(value)
	);
	const storedPlace = setting<DefaultPlace | null>(
		defaultPlaceItem,
		null,
		(value) => defaultPlaceItem.setValue(value)
	);
	// By the id of the folder, or of the vault for what has no folder
	const places = computed(() => {
		const items = readable(stored.value);
		return writable.value.flatMap(({ id: vaultId, shared }) =>
			[
				{ value: '', label: t('entry.noFolder') },
				...folderOptions(items.filter((i) => i.vaultId === vaultId)),
			].map(({ value, label }) => ({
				value: value || vaultId,
				label: [vaultLabel(writable.value, vaultId), label]
					.filter(Boolean)
					.join(' / '),
				place: {
					...{ vaultId, parentId: value || null },
					...(shared && { shared }),
				},
			}))
		);
	});
	const chosenPlace = computed({
		get: () => {
			const { vaultId, parentId } = defaultPlace(
				writable.value,
				readable(stored.value),
				storedPlace.value
			);
			return parentId ?? vaultId;
		},
		set: (value: string) =>
			(storedPlace.value =
				places.value.find((p) => p.value === value)?.place ?? null),
	});

	const isDefaultGone = computed(() => {
		const place = defaultPlace(
			writable.value,
			readable(stored.value),
			storedPlace.value
		);
		return isOtherPlace(place, storedPlace.value);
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
		failed.value = false;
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
			failed.value = true;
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
</script>

<template>
	<SettingsSection :title="t('settings.lockAndSave')">
		<div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
			<Field
				:label="t('settings.autoLock')"
				:helper-text="
					timeout === -1 ? t('settings.untilCloseText') : undefined
				"
			>
				<NativeSelect v-model="timeout" :items="timeouts" />
			</Field>
			<Field :label="t('settings.defaultFolder')">
				<NativeSelect v-model="chosenPlace" :items="places" />
			</Field>
		</div>
		<p v-if="isDefaultGone" class="text-muted text-[13px]">
			{{ t('settings.defaultGone') }}
		</p>
		<SettingsRow
			:icon="SquareMousePointer"
			:title="t('settings.contextMenu')"
			:text="t('settings.contextMenuText')"
			beside
		>
			<!-- On its own it would take a whole row -->
			<div class="shrink-0">
				<Switch
					v-model:checked="inContextMenu"
					:aria-label="t('settings.contextMenu')"
				/>
			</div>
		</SettingsRow>
		<SettingsRow
			:icon="Keyboard"
			:title="t('settings.shortcut')"
			:text="shortcut || t('settings.noShortcut')"
		>
			<Button
				variant="outline"
				size="sm"
				:aria-label="t('settings.setShortcutLabel')"
				@click="setShortcut"
			>
				{{ t('settings.setShortcut') }}
			</Button>
		</SettingsRow>
		<Alert v-if="failed" status="danger">{{ t('settings.failed') }}</Alert>
	</SettingsSection>
</template>
