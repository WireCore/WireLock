<script lang="ts" setup>
	// Unlocking with a passkey in the full page. The popup only leads here.
	import { onMounted, onUnmounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Fingerprint } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useAuth } from '@@/composables/useAuth';
	import { PasskeyError } from '@@/utils/passkey';
	import {
		EXPIRES_MS,
		endPasskeyWay,
		isFresh,
		takePasskeyWay,
		withoutWaiting,
		type PasskeyWay,
	} from '@@/utils/quickSave';
	import { SESSION_KEY } from '@@/utils/session';
	import { notify } from '@@/utils/toast';

	// `isTyping`: there is a master password in the form
	const props = defineProps<{ isFromPopup?: boolean; isTyping?: boolean }>();

	const { t } = useI18n();
	const { passkeys, userKey, pendingRecoveryKey, unlockWithPasskey } =
		useAuth();

	// What waited to be saved and does not any more
	const dropped = ref<'passkey.pageDropped' | 'passkey.tabsDropped'>();
	// Shown with the entries, once they are open
	const tellLater = () =>
		dropped.value && notify({ title: t(dropped.value), type: 'info' });

	// Also when the page is unlocked in another way: the lock screen goes then
	const giveUp = new AbortController();
	onUnmounted(async () => {
		giveUp.abort();
		// Unlocked elsewhere, before the prompt
		if (userKey.value && !busy.value) {
			await taking;
			drop();
		}
		tellLater();
		clearTimeout(timer);
		// Not after a prompt which has opened WireLock: that hands it back
		if (!busy.value) way = null;
		browser.storage.onChanged.removeListener(onSession);
	});

	const busy = ref(false);
	const error = ref('');
	// Only if this tab was opened for it. The background gives it away once, and may
	// have forgotten it by the time the tab gets the focus: so it is asked at once.
	let way: PasskeyWay | null = null;
	let taking: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let isLocked = false;
	// Before the prompt nothing waits longer than it would there
	const expire = () => {
		if (way && !busy.value) way = withoutWaiting(way);
	};
	async function take() {
		const taken = await takePasskeyWay().catch(() => null);
		// Locked meanwhile
		if (isLocked) return;
		way = taken;
		const left = EXPIRES_MS - (Date.now() - (taken?.at ?? 0));
		timer = setTimeout(expire, Math.max(left, 0));
	}
	// Locking ends it, as in the background, also if another page was the open one
	const onSession: Parameters<
		typeof browser.storage.onChanged.addListener
	>[0] = (changes, area) => {
		// eslint-disable-next-line security/detect-object-injection -- a constant key
		const session = area === 'session' && changes[SESSION_KEY];
		if (!session || session.newValue != null) return;
		isLocked = true;
		way = null;
	};
	// Whether something has gone now
	function drop(): boolean {
		const what = way && withoutWaiting(way).dropped;
		if (way) way = { windowId: way.windowId };
		if (!what) return false;
		dropped.value =
			what === 'tabs' ? 'passkey.tabsDropped' : 'passkey.pageDropped';
		return true;
	}

	const textOf = (reason: unknown) => {
		if (!(reason instanceof PasskeyError)) return 'unlock.failed';
		if (reason.reason === 'cancelled') return '';
		return reason.reason === 'noPrf' ? 'passkey.noPrf' : 'unlock.failed';
	};

	async function unlock(byItself = false) {
		if (busy.value) return;
		busy.value = true;
		error.value = '';
		let isHandedBack = false;
		try {
			await taking;
			if (way && !isFresh(way)) way = withoutWaiting(way);
			if (byItself && (!way || props.isTyping)) return;
			if (await unlockWithPasskey(giveUp.signal)) {
				// Else the recovery key has to be seen first, or what is gone
				if (
					way &&
					!way.dropped &&
					userKey.value &&
					pendingRecoveryKey.value === null
				) {
					await endPasskeyWay(way);
					isHandedBack = true;
				}
			} else if (!userKey.value) error.value = 'passkey.opensNothing';
		} catch (reason) {
			error.value = textOf(reason);
		} finally {
			busy.value = false;
			// What waits to be saved goes with this attempt
			if (!isHandedBack && drop() && giveUp.signal.aborted) tellLater();
		}
	}

	onMounted(() => {
		if (!props.isFromPopup) return;
		browser.storage.onChanged.addListener(onSession);
		taking = take();
		// The browser refuses a page without the focus
		if (document.hasFocus()) void unlock(true);
		else
			window.addEventListener('focus', () => void unlock(true), {
				once: true,
				signal: giveUp.signal,
			});
	});
</script>

<template>
	<div
		v-if="passkeys.length > 0 || error || dropped"
		class="flex flex-col gap-3"
	>
		<Button
			v-if="passkeys.length > 0"
			variant="outline"
			block
			:loading="busy"
			@click="unlock()"
		>
			<Fingerprint class="size-4" aria-hidden="true" />
			{{ t('passkey.unlock') }}
		</Button>
		<Alert v-if="error" status="danger">{{ t(error) }}</Alert>
		<!-- Always there: a new live region is not announced -->
		<p role="status" class="text-pretty empty:sr-only">
			{{ dropped && t(dropped) }}
		</p>
	</div>
</template>
