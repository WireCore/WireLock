<script lang="ts" setup>
	import { computed, onUnmounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Building2, Cloud, Monitor, Server } from '@lucide/vue';
	import { Alert, Badge, Button } from '@wirecore/wirelayer-vue';
	import SettingsRow from './SettingsRow.vue';
	import SettingsSection from './SettingsSection.vue';
	import CloudUsage from '@@/components/CloudUsage.vue';
	import MoveStorageDialog from '@@/components/page/MoveStorageDialog.vue';
	import SignOutDialog from '@@/components/page/server/SignOutDialog.vue';
	import TidyServerDialog from '@@/components/page/server/TidyServerDialog.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useServer } from '@@/composables/useServer';
	import { useStorageMove } from '@@/composables/useStorageMove';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { report } from '@@/utils/report';
	import { CLOUD_SERVER, hostOf } from '@@/utils/server';
	import { MOVE, readBefore } from '@@/utils/serverArea';
	import type { Source } from '@@/utils/serverMove';
	import { isVaultData } from '@@/utils/vault';
	import type { SavingMethod } from '@@/types/items';

	const props = defineProps<{
		savingMethod: SavingMethod;
		entries: number;
	}>();
	const emit = defineEmits<{
		signIn: [];
		// What had the focus is gone
		left: [];
	}>();

	const { t } = useI18n();
	const { vaultElsewhere, accountsBeside, openMove, isMoving, forgetServer } =
		useStorageMove();
	const { accountId } = useAuth();
	const { login, isServerCut } = useServer();
	const { notice, isAboutKeys, unsentCount, isInSync } = useSyncNotice();

	const isCloud = computed(() => props.savingMethod === 'browsercloud');
	const place = computed(
		() =>
			({
				local: {
					icon: Monitor,
					title: t('setup.local'),
					text: t('setup.localText'),
				},
				browsercloud: {
					icon: Cloud,
					title: t('setup.browsercloud'),
					text: t('settings.cloudText'),
				},
				server: {
					...(login.value?.origin === CLOUD_SERVER
						? { icon: Building2, title: t('setup.cloud') }
						: { icon: Server, title: t('setup.server') }),
					text: hostOf(login.value?.origin ?? ''),
				},
			})[props.savingMethod]
	);

	// Not every browser can tell how full its cloud is
	const used = ref<number>();
	async function readUsage() {
		const sync = browser.storage.sync;
		if (!isCloud.value || typeof sync.getBytesInUse !== 'function') return;
		used.value = await sync.getBytesInUse(null).catch(() => undefined);
	}
	// A vault in the area not in use: an old copy after a move, for example
	const leftover = ref<Awaited<ReturnType<typeof vaultElsewhere>>>(null);
	const deleteOpen = ref(false);
	async function findLeftover() {
		const before = leftover.value;
		leftover.value = await vaultElsewhere();
		// The notice left, and its button with the focus
		if (before && !leftover.value) emit('left');
	}
	// Keys of the server which have opened nothing here yet
	const isBehind = ref(false);
	// Vaults set up separately, in the area in use
	const beside = ref(false);
	function checkOthers() {
		findLeftover().catch(report);
		accountsBeside()
			.then((value) => (beside.value = value))
			.catch(report);
		readBefore(accountId.value ?? '')
			.then((before) => (isBehind.value = !!before))
			.catch(report);
	}
	checkOthers();

	function onChanged(changes: object, changedArea: string) {
		if (changedArea === 'sync') void readUsage();
		if (
			['local', 'sync'].includes(changedArea) &&
			Object.keys(changes).some(
				(key) =>
					isVaultData(key) ||
					key === MOVE ||
					key === 'srv:session' ||
					key.startsWith('srv:before:')
			)
		)
			checkOthers();
	}
	browser.storage.onChanged.addListener(onChanged);
	onUnmounted(() => browser.storage.onChanged.removeListener(onChanged));
	void readUsage();

	const moveOpen = ref(false);
	const resumeOpen = ref(false);
	const tidyOpen = ref(false);
	const signOutOpen = ref(false);
	const forget = () => void forgetServer().catch(report);
	function tidy() {
		moveOpen.value = resumeOpen.value = false;
		tidyOpen.value = true;
	}
	function goOn() {
		if (openMove.value?.step === 'send') resumeOpen.value = true;
		else tidyOpen.value = true;
	}
</script>

<template>
	<SettingsSection :title="t('setup.location')">
		<SettingsRow :icon="place.icon" :title="place.title" :text="place.text">
			<template v-if="savingMethod === 'server'">
				<Badge v-if="notice === 'signedOut'" variant="warn">
					{{ t('sync.signedOut') }}
				</Badge>
				<Badge v-else-if="notice === 'offline'" variant="info">
					{{ t('sync.offline') }}
				</Badge>
				<Badge
					v-else-if="
						isServerCut ||
						(notice &&
							notice !== 'conflict' &&
							notice !== 'lostAccess' &&
							!isAboutKeys)
					"
					variant="warn"
				>
					{{ t('sync.problem') }}
				</Badge>
				<Badge v-else-if="!isInSync" variant="info">
					{{ t('sync.pending', { n: unsentCount }, unsentCount) }}
				</Badge>
				<Badge v-else variant="success">
					{{ t('sync.connected') }}
				</Badge>
				<Button
					v-if="notice === 'signedOut'"
					variant="outline"
					size="sm"
					@click="emit('signIn')"
				>
					{{ t('server.signIn') }}
				</Button>
			</template>
			<Button
				v-if="!openMove || openMove.step === 'erase'"
				variant="outline"
				size="sm"
				@click="moveOpen = true"
			>
				{{ t('settings.move') }}
			</Button>
		</SettingsRow>
		<div v-if="isCloud && used !== undefined" class="flex flex-col gap-2">
			<CloudUsage :used="used" />
			<p class="text-muted text-[13px]">{{ t('settings.itemLimit') }}</p>
		</div>
		<Alert v-if="beside" status="info">
			<div class="flex flex-col items-start gap-2">
				<span class="font-semibold">{{ t('beside.title') }}</span>
				<span>{{ t('beside.text') }}</span>
				<span>{{ t('beside.samePassword') }}</span>
			</div>
		</Alert>
		<Alert v-if="openMove && !isMoving && !moveOpen" status="warn">
			<div class="flex flex-col items-start gap-2">
				<span class="font-semibold">{{ t('serverMove.open') }}</span>
				<span class="wrap-anywhere">
					{{
						t(
							openMove.step === 'send'
								? 'serverMove.sendOpen'
								: openMove.step === 'undo'
									? 'serverMove.undoOpen'
									: 'serverMove.eraseOpen',
							{ host: hostOf(openMove.origin) }
						)
					}}
				</span>
				<Button variant="link" @click="goOn">
					{{
						t(
							openMove.step === 'send'
								? 'serverMove.goOnOrCancel'
								: 'serverMove.tidy'
						)
					}}
				</Button>
			</div>
		</Alert>
		<Alert v-if="isBehind" status="warn" :title="t('serverMove.before')">
			{{ t('serverMove.beforeText') }}
		</Alert>
		<Alert v-if="leftover?.signedOut" status="info">
			<div class="flex flex-col items-start gap-2">
				<span class="font-semibold">
					{{ t('serverMove.leftAddress') }}
				</span>
				<span class="wrap-anywhere">
					{{
						t('serverMove.leftAddressText', {
							host: hostOf(login?.origin ?? ''),
						})
					}}
				</span>
				<Button variant="link" @click="forget">
					{{ t('serverMove.forget') }}
				</Button>
			</div>
		</Alert>
		<Alert v-else-if="leftover?.method === 'server'" status="warn">
			<div class="flex flex-col items-start gap-2">
				<span class="font-semibold">
					{{
						t(
							leftover.copy
								? 'serverMove.leftCopy'
								: 'serverMove.leftLogin'
						)
					}}
				</span>
				<span>
					{{
						t(
							leftover.copy
								? 'serverMove.leftCopyText'
								: 'serverMove.leftLoginText'
						)
					}}
				</span>
				<Button variant="link" @click="signOutOpen = true">
					{{ t('signOut.name') }}
				</Button>
			</div>
		</Alert>
		<Alert v-else-if="leftover" status="warn">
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

		<MoveStorageDialog
			v-if="moveOpen"
			v-model:open="moveOpen"
			:saving-method="savingMethod"
			:entries="entries"
			@undo="tidy"
		/>
		<MoveStorageDialog
			v-if="resumeOpen"
			v-model:open="resumeOpen"
			:saving-method="savingMethod"
			:entries="entries"
			resume
			@undo="tidy"
		/>
		<MoveStorageDialog
			v-if="deleteOpen && leftover"
			v-model:open="deleteOpen"
			:saving-method="savingMethod"
			:entries="entries"
			:delete-only="leftover.method as Source"
		/>
		<TidyServerDialog v-if="tidyOpen" v-model:open="tidyOpen" />
		<SignOutDialog v-if="signOutOpen" v-model:open="signOutOpen" />
	</SettingsSection>
</template>
