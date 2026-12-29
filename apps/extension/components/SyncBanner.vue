<script lang="ts" setup>
	import { computed, nextTick, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { LogOut, WifiOff } from '@lucide/vue';
	import {
		Banner,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import { ApiError } from '@wirelock/client';
	import { useItems } from '@@/composables/useItems';
	import { useServer } from '@@/composables/useServer';
	import { useSyncNotice } from '@@/composables/useSyncNotice';
	import { titleOf } from '@@/utils/items';
	import { report } from '@@/utils/report';
	import { failureOf } from '@@/utils/serverErrors';
	import type { Vault } from '@@/types/items';

	// `popup`: little room, and being signed out has a view of its own there.
	// `settings`, `choosing`, `checking`, `links`: this is the way there, not shown in them.
	const props = defineProps<{
		popup?: boolean;
		settings?: boolean;
		choosing?: boolean;
		checking?: boolean;
		links?: boolean;
	}>();
	const emit = defineEmits<{
		signIn: [];
		settings: [];
		conflicts: [];
		keys: [];
		lock: [];
		page: [];
		deleteVault: [vault: Vault];
		// What was deleted on the server: keep it in this browser, or not
		keep: [];
		drop: [];
		// The button with the focus is gone
		left: [];
	}>();

	const { t } = useI18n();
	const {
		notice: first,
		isCutOff,
		isAboutKeys,
		alarm,
		asksAccess,
		putOffAccess,
		toCheck,
		vault,
		lostClosed,
		dismissReturned,
		uploadVaults,
		waiting,
		giveUp,
		seen,
		unmoved,
		unmovedText,
		conflicts,
		notKept,
		pendingCount,
		isWithoutLogin,
		goOn,
	} = useSyncNotice();
	const { login, allowServer } = useServer();
	// Not shown in the view of the keys, so it hides nothing there
	const notice = computed(() =>
		props.checking && first.value === 'keys' && isCutOff.value
			? 'noAccess'
			: first.value
	);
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

	const uploading = ref(false);
	const uploadFailed = ref<{ title: string; text: string }>();
	async function upload() {
		uploading.value = true;
		uploadFailed.value = undefined;
		try {
			await uploadVaults();
		} catch (error) {
			report(error);
			// Their ids belong to someone else there
			const isTaken = error instanceof ApiError && error.code === 'V-IP';
			const { title, text, n } = isTaken
				? { title: 'serverMove.taken', text: 'serverMove.takenText' }
				: { n: 0, title: 'sync.noVaults', ...failureOf(error) };
			uploadFailed.value = {
				title: t(title),
				text: t(text, { n }, n ?? 0),
			};
		} finally {
			uploading.value = false;
		}
	}

	const isAsking = ref(false);
	async function submitGiveUp() {
		try {
			await giveUp();
			isAsking.value = false;
			await nextTick();
			// The button which opened the dialog is gone
			emit('left');
		} catch (error) {
			report(error);
		}
	}

	const shown = computed(() => {
		const n = pendingCount.value;
		switch (notice.value) {
			case undefined:
				return undefined;
			case 'stopped':
				return {
					title: t('stopped.title'),
					text:
						conflicts.value.size > 0
							? t('stopped.decide')
							: notKept.value
								? `${t('stopped.text')} ${t('stopped.notKept')}`
								: t('stopped.text'),
				};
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
			// The check of the links shows it itself
			case 'noAccess':
				return props.links
					? undefined
					: {
							title: t('sync.noAccess'),
							text: t('sync.noAccessText'),
						};
			case 'otherAccount':
				return {
					title: t('sync.stopped'),
					text: t('server.otherAccount'),
				};
			case 'noVaults':
				return (
					uploadFailed.value ?? {
						title: t('sync.noVaults'),
						text: t('sync.noVaultsText', {
							email: login.value?.email ?? '',
						}),
					}
				);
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
			case 'lostAccess': {
				const { length } = waiting.value;
				return {
					// Without room for the text, the number goes here
					title:
						props.popup && length > 0
							? t('sync.lostAccessShort', { n: length }, length)
							: t('sync.lostAccess'),
					text: t('sync.lostAccessText', { n: length }, length),
				};
			}
			case 'noRight': {
				const { length } = waiting.value;
				return {
					title: t('sync.noRight', { n: length }, length),
					text: t('sync.noRightText'),
				};
			}
			case 'oldKey':
				if (props.checking) return undefined;
				return lostClosed.value.length > 0
					? {
							title: t('sync.lostSealed'),
							text: t('sync.lostSealedText'),
						}
					: { title: t('sync.oldKey'), text: t('sync.oldKeyText') };
			case 'recovered':
				return {
					title: t('access.recovered'),
					text: t('access.recoveredText'),
				};
			case 'undone':
				return { title: t('sync.undone'), text: t('sync.undoneText') };
			case 'unmoved': {
				const { length } = unmoved.value;
				return {
					title: t('sync.unmoved', { n: length }, length),
					text: t(unmovedText.value),
				};
			}
			case 'returned':
				return {
					title: t('sync.returned', { name: vaultName.value }),
					text: t('sync.returnedText'),
				};
			case 'lostVault':
				return {
					title: t('sync.lostVault', { name: vaultName.value }),
					text: t(
						isListed.value
							? 'sync.lostVaultText'
							: 'sync.lostClosedText'
					),
				};
			case 'conflict':
				return props.choosing
					? undefined
					: {
							title: conflictTitle.value,
							text: t('conflict.noticeText'),
						};
			case 'keys':
			case 'compare': {
				if (props.checking) return undefined;
				const { length } = toCheck.value[notice.value];
				const isAsk = notice.value === 'compare';
				return {
					title: t(
						isAsk ? 'keys.ask' : 'keys.notice',
						{ n: length },
						length
					),
					text: t(isAsk ? 'keys.askText' : 'keys.noticeText'),
				};
			}
			case 'released': {
				if (props.checking) return undefined;
				const { length } = toCheck.value.keys;
				return {
					title: t('keys.released', { n: length }, length),
					text: t('keys.releasedText'),
				};
			}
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
	const asked = computed(() => {
		if (!asksAccess.value || props.checking) return undefined;
		const isMine = alarm.value?.isOwn;
		return {
			title: t(isMine ? 'access.alarmMine' : 'access.alarm'),
			text: t(isMine ? 'access.alarmMineShort' : 'access.alarmShort'),
		};
	});
	watch([shown, asked], async () => {
		const hadFocus = !!document.activeElement?.closest('[data-notice]');
		await nextTick();
		if (hadFocus && document.activeElement === document.body) emit('left');
	});
	const isVault = computed(
		() => notice.value === 'returned' || notice.value === 'lostVault'
	);
	const isTold = computed(() =>
		['lostAccess', 'noRight', 'undone', 'unmoved'].includes(
			notice.value ?? ''
		)
	);
	const isPlain = computed(
		() => notice.value === 'offline' || notice.value === 'signedOut'
	);
</script>

<template>
	<!-- Stays, and says only what is new: neither the number of changes nor
	     another try is read out. The banner itself is silent. -->
	<p role="status" class="sr-only">{{ shown?.title }}</p>
	<p role="status" class="sr-only">{{ asked?.title }}</p>
	<Banner
		v-if="asked"
		variant="warn"
		class="shrink-0"
		:class="popup ? 'px-3.5 text-[13px]' : 'flex-wrap'"
		data-notice
	>
		<span aria-live="off">
			<span class="font-semibold">{{ asked.title }}</span>
			{{ ' ' }}
			<span v-if="!popup">{{ asked.text }}</span>
		</span>
		<template #actions>
			<Button size="sm" variant="soft" @click="emit('keys')">
				{{ t('access.see') }}
			</Button>
			<Button size="sm" variant="text" @click="putOffAccess">
				{{ t('sync.later') }}
			</Button>
		</template>
	</Banner>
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
				notice === 'stopped' ||
				notice === 'conflict' ||
				notice === 'noVaults' ||
				notice === 'noAccess' ||
				isVault ||
				isTold ||
				isAboutKeys ||
				notice === 'recovered' ||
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
				v-else-if="
					popup &&
					(isVault ||
						notice === 'noVaults' ||
						notice === 'noAccess' ||
						notice === 'stopped')
				"
				size="sm"
				variant="soft"
				@click="emit('page')"
			>
				{{ t('page.open') }}
			</Button>
			<template v-else-if="notice === 'stopped'">
				<Button
					v-if="conflicts.size === 0"
					size="sm"
					variant="soft"
					@click="emit('keep')"
				>
					{{ t('stopped.keep') }}
				</Button>
				<Button
					v-else-if="!choosing"
					size="sm"
					variant="soft"
					@click="emit('conflicts')"
				>
					{{ t('conflict.solve') }}
				</Button>
				<Button size="sm" variant="text" @click="emit('drop')">
					{{ t('stopped.delete') }}
				</Button>
			</template>
			<Button
				v-else-if="notice === 'noAccess'"
				size="sm"
				variant="soft"
				@click="allowServer().catch(report)"
			>
				{{ t('links.allowServer') }}
			</Button>
			<Button
				v-else-if="notice === 'noVaults'"
				size="sm"
				variant="soft"
				:loading="uploading"
				@click="upload"
			>
				{{ t('sync.uploadVaults') }}
			</Button>
			<template v-else-if="isTold">
				<Button
					v-if="waiting.length > 0 && popup"
					size="sm"
					variant="soft"
					@click="emit('page')"
				>
					{{ t('page.open') }}
				</Button>
				<Button
					v-else-if="waiting.length > 0"
					size="sm"
					variant="text"
					@click="isAsking = true"
				>
					{{ t('sync.discard') }}
				</Button>
				<Button
					size="sm"
					:variant="waiting.length > 0 ? 'text' : 'soft'"
					@click="seen().catch(report)"
				>
					{{ t(waiting.length > 0 ? 'sync.later' : 'sync.seen') }}
				</Button>
			</template>
			<Button
				v-else-if="notice === 'recovered'"
				size="sm"
				variant="soft"
				@click="emit('lock')"
			>
				{{ t('common.lock') }}
			</Button>
			<template v-else-if="isAboutKeys">
				<Button size="sm" variant="soft" @click="emit('keys')">
					{{
						t(
							notice === 'oldKey'
								? 'access.oldTitle'
								: 'keys.check'
						)
					}}
				</Button>
				<Button size="sm" variant="text" @click="seen().catch(report)">
					{{ t('sync.later') }}
				</Button>
			</template>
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
	<Dialog v-model:open="isAsking" role="alertdialog">
		<DialogContent
			:title="
				t('sync.discardTitle', { n: waiting.length }, waiting.length)
			"
			:description="
				t(
					notice === 'noRight'
						? 'sync.discardRight'
						: 'sync.discardAccess'
				)
			"
			:close-label="t('common.close')"
			size="sm"
		>
			<template #footer>
				<Button variant="text" data-autofocus @click="isAsking = false">
					{{ t('common.cancel') }}
				</Button>
				<Button variant="danger" @click="submitGiveUp">
					{{ t('sync.discard') }}
				</Button>
			</template>
		</DialogContent>
	</Dialog>
</template>
