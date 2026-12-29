<script lang="ts" setup>
	// Unlocking with a passkey in the full page. The popup only leads here.
	import { onMounted, onUnmounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Fingerprint } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import { useAuth } from '@@/composables/useAuth';
	import { PasskeyError } from '@@/utils/passkey';
	import {
		endPasskeyWay,
		takePasskeyWay,
		type PasskeyWay,
	} from '@@/utils/quickSave';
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
	onUnmounted(() => {
		giveUp.abort();
		tellLater();
	});

	const busy = ref(false);
	const error = ref('');
	// Only if this tab was opened for it
	let way: PasskeyWay | null = null;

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
			if (props.isFromPopup)
				way ??= await takePasskeyWay().catch(() => null);
			if (byItself && (!way || props.isTyping)) return;
			if (await unlockWithPasskey(giveUp.signal)) {
				// Else the recovery key has to be seen first
				if (way && pendingRecoveryKey.value === null) {
					await endPasskeyWay(way);
					isHandedBack = true;
				}
			} else if (!userKey.value) error.value = 'passkey.opensNothing';
		} catch (reason) {
			error.value = textOf(reason);
		} finally {
			busy.value = false;
			// What waits to be saved goes with this attempt
			if (way?.waiting && !isHandedBack) {
				dropped.value =
					'tabs' in way.waiting
						? 'passkey.tabsDropped'
						: 'passkey.pageDropped';
				if (giveUp.signal.aborted) tellLater();
			}
			if (way) way = { windowId: way.windowId };
		}
	}

	onMounted(() => {
		if (!props.isFromPopup) return;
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
		<div role="status" :class="{ 'sr-only': !dropped }">
			<Alert v-if="dropped" status="info">{{ t(dropped) }}</Alert>
		</div>
	</div>
</template>
