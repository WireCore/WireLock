<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ArrowLeft, Fingerprint } from '@lucide/vue';
	import { Alert, Button, IconButton } from '@wirecore/wirelayer-vue';
	import StartState from '@@/components/StartState.vue';
	import StartView from '@@/components/popup/StartView.vue';
	import UnlockForm from '@@/components/UnlockForm.vue';
	import RecoverForm from '@@/components/RecoverForm.vue';
	import EntriesView from '@@/components/popup/EntriesView.vue';
	import { useApp, type AppState } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { useServer } from '@@/composables/useServer';
	import { report } from '@@/utils/report';
	import { openPage } from '@@/utils/pages';
	import {
		openPasskeyTab,
		takeQuickSave,
		type Waiting,
	} from '@@/utils/quickSave';

	const { t } = useI18n();
	const { state, savingMethod, lock } = useApp();
	const { enteredHere, passkeys } = useAuth();
	const { login, start: startServer } = useServer();

	// What the context menu or the shortcut wants saved. Unlocking in this window
	// goes on with it. Anything else drops it, also before it has arrived: this
	// window may stay open, and nothing is saved without a click in it.
	const quickSave = ref<Waiting | null>(null);
	let dropped = false;
	const taken = takeQuickSave().then((page) => {
		if (!dropped) quickSave.value = page;
	});
	function dropPage() {
		dropped = true;
		quickSave.value = null;
	}
	// Named above the password
	const waitingPage = computed(() =>
		quickSave.value && 'tabs' in quickSave.value
			? { title: t('contextMenu.allTabs') }
			: (quickSave.value ?? undefined)
	);
	const keepsPage = (value: AppState, before: AppState) =>
		value === 'locked'
			? before === 'loading'
			: value === 'open' && (before === 'loading' || enteredHere.value);

	const recovering = ref(false);
	watch(state, (value, before) => {
		if (value !== 'locked') recovering.value = false;
		if (!keepsPage(value, before)) dropPage();
	});

	// It may need the window of WireCloud, which closes the popup
	async function recover() {
		// This view shows before the login is read
		await startServer().catch(report);
		if (login.value?.cloud) void openPage('recover');
		else recovering.value = true;
	}
	// Its prompt would close the popup, which comes back after it
	const openingTab = ref(false);
	const tabFailed = ref(false);
	async function unlockWithPasskey() {
		if (openingTab.value) return;
		openingTab.value = true;
		tabFailed.value = false;
		try {
			await taken;
			await openPasskeyTab(quickSave.value ?? undefined);
			window.close();
		} catch (error) {
			report(error);
			tabFailed.value = true;
		} finally {
			openingTab.value = false;
		}
	}
	function createVault() {
		dropPage();
		void openPage('setup');
	}
</script>

<template>
	<div class="bg-bg text-fg flex h-[600px] w-[380px] flex-col">
		<StartState v-if="state === 'loading'" />

		<EntriesView
			v-else-if="state === 'open'"
			:saving-method="savingMethod!"
			:quick-save="quickSave"
			@lock="lock().catch(report)"
		/>

		<StartView v-else-if="state === 'setup'" />

		<main
			v-else-if="state === 'recoveryKey'"
			class="flex flex-1 flex-col justify-center gap-6 px-7 text-center"
		>
			<h1 class="text-[22px] font-semibold tracking-tight text-balance">
				{{ t('recoveryKey.pending') }}
			</h1>
			<Button block @click="openPage()">{{ t('page.open') }}</Button>
		</main>

		<template v-else-if="recovering">
			<header
				class="border-line flex h-[52px] shrink-0 items-center gap-2 border-b px-2.5"
			>
				<IconButton
					:icon="ArrowLeft"
					:label="t('setup.back')"
					variant="text"
					size="sm"
					@click="recovering = false"
				/>
				<h1 class="text-[15px] font-semibold">
					{{ t('recover.key') }}
				</h1>
			</header>
			<main class="flex flex-col gap-4 overflow-y-auto p-3.5">
				<p class="text-muted text-pretty">
					{{ t('recover.popupText') }}
				</p>
				<RecoverForm @help="openPage('help')" />
			</main>
		</template>

		<!-- With a notice of the server it can be higher than the popup -->
		<main
			v-else
			class="flex flex-1 flex-col justify-center-safe overflow-y-auto px-7 py-3"
		>
			<UnlockForm
				:page="waitingPage"
				@recover="recover"
				@help="openPage('help')"
				@create="createVault"
			>
				<Button
					v-if="passkeys.length > 0"
					variant="outline"
					block
					:loading="openingTab"
					@click="unlockWithPasskey"
				>
					<Fingerprint class="size-4" aria-hidden="true" />
					{{ t('passkey.unlock') }}
				</Button>
				<Alert v-if="tabFailed" status="danger">
					{{ t('passkey.tabFailed') }}
				</Alert>
			</UnlockForm>
		</main>
	</div>
</template>
