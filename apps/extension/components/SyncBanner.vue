<script lang="ts" setup>
	import { computed, nextTick, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { LogOut, WifiOff } from '@lucide/vue';
	import { Banner, Button } from '@wirecore/wirelayer-vue';
	import { useItems } from '@@/composables/useItems';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { titleOf } from '@@/utils/items';
	import { report } from '@@/utils/report';
	import type { Vault } from '@@/types/items';

	// `popup`: little room, and being signed out has a view of its own there.
	// `settings`, `choosing`: this is the way there, not shown in them.
	const props = defineProps<{
		popup?: boolean;
		settings?: boolean;
		choosing?: boolean;
	}>();
	const emit = defineEmits<{
		signIn: [];
		settings: [];
		conflicts: [];
		page: [];
		deleteVault: [vault: Vault];
		// The button with the focus is gone
		left: [];
	}>();

	const { t } = useI18n();
	const {
		notice,
		vault,
		dismissReturned,
		conflicts,
		pendingCount,
		isWithoutLogin,
		goOn,
	} = useSyncNotice();
	const { items, trash, tags, vaults } = useItems();

	// One which does not open has no name
	const shownVault = computed(
		(): Vault =>
			vaults.value.find(({ id }) => id === vault.value) ?? {
				id: vault.value ?? '',
				name: t('vault.unreadable'),
				size: 0,
			}
	);
	const vaultName = computed(() => shownVault.value.name);
	const isListed = computed(() => vaults.value.includes(shownVault.value));

	const conflictTitle = computed(() => {
		const [key, ...more] = conflicts.value;
		if (more.length > 0)
			return t('conflict.noticeMany', { n: more.length + 1 });
		const id = key?.split(':').at(-1);
		const found = [
			...items.value,
			...trash.value,
			...tags.value,
			...vaults.value,
		].find((i) => i.id === id);
		const name =
			found && 'name' in found
				? found.name
				: found && 'createdAt' in found
					? titleOf(found)
					: t('unreadable.title');
		return t('conflict.notice', { name });
	});

	const shown = computed(() => {
		const n = pendingCount.value;
		switch (notice.value) {
			case undefined:
				return undefined;
			case 'signedOut':
				return isWithoutLogin.value || props.popup
					? undefined
					: {
							title: t('sync.signInAgain'),
							text: t('sync.stillHere'),
						};
			case 'offline':
				return {
					title: t('sync.offlineTitle'),
					text: t('sync.offlineText', { n }, n),
				};
			case 'otherAccount':
				return {
					title: t('sync.stopped'),
					text: t('server.otherAccount'),
				};
			case 'older':
				return { title: t('older.title'), text: t('older.short') };
			case 'deviceFull':
				return {
					title: t('sync.stopped'),
					text: t('storage.deviceFull'),
				};
			case 'accountFull':
				return {
					title: t('sync.accountFull'),
					text: t('sync.accountFullText'),
				};
			case 'refused':
				return {
					title: t('sync.refused'),
					text: t('sync.refusedText'),
				};
			case 'returned':
				return {
					title: t('sync.returned', { name: vaultName.value }),
					text: t('sync.returnedText'),
				};
			case 'lostVault':
				return {
					title: t('sync.lostVault', { name: vaultName.value }),
					text: t('sync.lostVaultText'),
				};
			case 'conflict':
				return props.choosing
					? undefined
					: {
							title: conflictTitle.value,
							text: t('conflict.noticeText'),
						};
			// The settings show it themselves
			case 'move':
				return props.settings
					? undefined
					: {
							title: t('serverMove.open'),
							text: t('serverMove.inSettings'),
						};
			default:
				return {
					title: t('sync.failing'),
					text: t('sync.failingText'),
				};
		}
	});
	watch(shown, async () => {
		const hadFocus = !!document.activeElement?.closest('[data-notice]');
		await nextTick();
		if (hadFocus && document.activeElement === document.body) emit('left');
	});
	const isVault = computed(
		() => notice.value === 'returned' || notice.value === 'lostVault'
	);
	const isPlain = computed(
		() => notice.value === 'offline' || notice.value === 'signedOut'
	);
</script>

<template>
	<!-- Stays, and says only what is new: neither the number of changes nor
	     another try is read out. The banner itself is silent. -->
	<p role="status" class="sr-only">{{ shown?.title }}</p>
	<Banner
		v-if="shown"
		:variant="notice === 'offline' ? 'info' : 'warn'"
		:icon="
			notice === 'offline'
				? WifiOff
				: notice === 'signedOut'
					? LogOut
					: undefined
		"
		class="shrink-0"
		:class="popup ? 'px-3.5 text-[13px]' : 'flex-wrap'"
		data-notice
	>
		<span aria-live="off">
			<template v-if="popup && notice === 'offline'">
				{{ t('sync.offlineShort', { n: pendingCount }, pendingCount) }}
			</template>
			<template v-else>
				<span class="font-semibold">{{ shown.title }}</span>
				{{ ' ' }}
				<span v-if="!popup">{{ shown.text }}</span>
			</template>
		</span>
		<template
			v-if="
				notice === 'signedOut' ||
				notice === 'conflict' ||
				isVault ||
				(!isPlain && !settings)
			"
			#actions
		>
			<template v-if="notice === 'signedOut'">
				<Button size="sm" @click="emit('signIn')">
					{{ t('server.signIn') }}
				</Button>
				<Button size="sm" variant="text" @click="goOn().catch(report)">
					{{ t('sync.goOn') }}
				</Button>
			</template>
			<Button
				v-else-if="isVault && popup"
				size="sm"
				variant="soft"
				@click="emit('page')"
			>
				{{ t('page.open') }}
			</Button>
			<template v-else-if="isVault">
				<Button
					v-if="notice === 'returned'"
					size="sm"
					variant="soft"
					@click="dismissReturned(vault!).catch(report)"
				>
					{{ t('sync.keepVault') }}
				</Button>
				<Button
					v-if="isListed || notice === 'lostVault'"
					size="sm"
					variant="text"
					@click="emit('deleteVault', shownVault)"
				>
					{{ t('vault.delete') }}
				</Button>
			</template>
			<Button
				v-else-if="notice === 'conflict'"
				size="sm"
				variant="soft"
				@click="emit('conflicts')"
			>
				{{ t('conflict.solve') }}
			</Button>
			<Button
				v-else
				size="sm"
				variant="outline"
				@click="emit('settings')"
			>
				{{ t('popup.settings') }}
			</Button>
		</template>
	</Banner>
</template>
