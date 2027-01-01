<script lang="ts" setup>
	import { computed, nextTick, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Lock, Menu, Plus } from '@lucide/vue';
	import {
		Button,
		Drawer,
		DrawerContent,
		IconButton,
	} from '@wirecore/wirelayer-vue';
	import MoveStorageDialog from './MoveStorageDialog.vue';
	import SignOutDialog from './server/SignOutDialog.vue';
	import SyncBanner from '@@/components/SyncBanner.vue';
	import { knownLosses, type Losses } from '@@/composables/useServer';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { useMedia } from '@@/utils/media';
	import { report } from '@@/utils/report';
	import type { SavingMethod, Vault } from '@@/types/items';

	// Own layout: the breakpoints of AppShell are not those of the design
	// `settings`, `choosing`, `checking`, `links`: these, the conflicts, the keys or the
	// check of the links show
	const props = defineProps<{
		savingMethod: SavingMethod;
		settings?: boolean;
		choosing?: boolean;
		checking?: boolean;
		links?: boolean;
	}>();
	const drawer = defineModel<boolean>('drawer', { required: true });
	const emit = defineEmits<{
		lock: [];
		new: [];
		signIn: [];
		settings: [];
		conflicts: [];
		keys: [];
		deleteVault: [vault: Vault];
		left: [];
	}>();

	const { t } = useI18n();
	const { notice, isAboutKeys, asksAccess, unsentCount, isInSync } =
		useSyncNotice();
	const place = computed(() => {
		const n = unsentCount.value;
		if (props.savingMethod === 'local')
			return { color: 'bg-muted', text: t('setup.local') };
		if (props.savingMethod === 'browsercloud')
			return { color: 'bg-success', text: t('setup.browsercloud') };
		if (isAboutKeys.value || (asksAccess.value && !notice.value))
			return { color: 'bg-warn', text: t('keys.title') };
		switch (notice.value) {
			// The others work too, and only want to be known
			case undefined:
			case 'returned':
			case 'lostAccess':
				return isInSync.value
					? { color: 'bg-success', text: t('sync.upToDate') }
					: { color: 'bg-info', text: t('sync.pending', { n }, n) };
			case 'signedOut':
				return { color: 'bg-warn', text: t('sync.signedOut') };
			case 'offline':
				return {
					color: 'bg-info',
					text: t('sync.waiting', { n }, n),
				};
			// The sync itself works
			case 'conflict':
				return { color: 'bg-warn', text: t('conflict.heading') };
			default:
				return { color: 'bg-warn', text: t('sync.problem') };
		}
	});
	// What becomes of a copy which the server has no more
	const keeping = ref(false);
	const dropping = ref(false);
	const losses = shallowRef<Losses>();
	async function askToDrop() {
		losses.value = await knownLosses();
		dropping.value = true;
	}
	watch(keeping, async (value) => {
		if (value || notice.value === 'stopped') return;
		// The button which has opened it is gone
		await nextTick();
		emit('left');
	});
	const small = useMedia('(max-width: 760px)');
	// Else it opens by itself when the window shrinks again
	watch(small, () => (drawer.value = false));
</script>

<template>
	<div class="bg-bg text-fg flex h-screen">
		<Drawer v-if="small" v-model:open="drawer">
			<DrawerContent
				:title="t('page.menu')"
				hide-title
				placement="left"
				size="sm"
				closable
				:close-label="t('common.close')"
			>
				<slot name="sidebar" />
			</DrawerContent>
		</Drawer>
		<div v-else class="border-line bg-card w-64 shrink-0 border-r">
			<slot name="sidebar" />
		</div>

		<div class="flex min-w-0 flex-1 flex-col">
			<header
				class="border-line bg-card flex h-14 shrink-0 items-center gap-3 border-b px-4 max-[460px]:gap-2"
			>
				<IconButton
					v-if="small"
					:icon="Menu"
					:label="t('page.menu')"
					variant="text"
					size="sm"
					:aria-expanded="drawer"
					data-menu
					@click="drawer = true"
				/>
				<!-- The search in the middle, what is right of it keeps its width -->
				<span v-if="!small" class="flex-1 basis-0" />
				<div v-if="!small" class="w-full max-w-[420px] min-w-0">
					<slot name="search" />
				</div>
				<span class="flex-1 basis-0" />
				<span
					class="flex items-center gap-2 text-[13px] whitespace-nowrap"
				>
					<span
						class="size-2 shrink-0 rounded-full"
						:class="place.color"
						aria-hidden="true"
					/>
					{{ place.text }}
				</span>
				<Button
					variant="text"
					size="sm"
					:leading-icon="Lock"
					@click="emit('lock')"
				>
					<!-- Beside the place there is no room for it on a phone -->
					<span class="max-[460px]:sr-only">
						{{ t('common.lock') }}
					</span>
				</Button>
				<Button
					size="sm"
					:leading-icon="Plus"
					data-new
					@click="emit('new')"
				>
					{{ t('page.new') }}
				</Button>
			</header>
			<!-- Beside the buttons there is no room for it -->
			<div
				v-if="small"
				class="border-line bg-card shrink-0 border-b px-4 py-2"
			>
				<slot name="search" />
			</div>
			<SyncBanner
				:settings="settings"
				:choosing="choosing"
				:checking="checking"
				:links="links"
				@sign-in="emit('signIn')"
				@settings="emit('settings')"
				@conflicts="emit('conflicts')"
				@keys="emit('keys')"
				@lock="emit('lock')"
				@delete-vault="emit('deleteVault', $event)"
				@keep="keeping = true"
				@drop="askToDrop().catch(report)"
				@left="emit('left')"
			/>
			<MoveStorageDialog
				v-if="keeping"
				v-model:open="keeping"
				:saving-method="savingMethod"
				:entries="0"
			/>
			<SignOutDialog
				v-if="dropping"
				v-model:open="dropping"
				:losses="losses"
			/>
			<div class="flex min-h-0 flex-1">
				<!-- `relative`: hidden text for screen readers would else make the page scroll -->
				<main class="relative min-w-0 flex-1 overflow-y-auto">
					<slot />
				</main>
				<slot name="aside" />
			</div>
		</div>
	</div>
</template>
