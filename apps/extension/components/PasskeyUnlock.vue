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
	import { report } from '@@/utils/report';

	// `isTyping`: there is a master password in the form
	const props = defineProps<{ isFromPopup?: boolean; isTyping?: boolean }>();

	const { t } = useI18n();
	const { passkeys, userKey, pendingRecoveryKey, unlockWithPasskey } =
		useAuth();

	// Also when the page is unlocked in another way: the lock screen goes then
	const giveUp = new AbortController();
	onUnmounted(() => giveUp.abort());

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
		try {
			if (props.isFromPopup)
				way ??= await takePasskeyWay().catch(() => null);
			if (byItself && (!way || props.isTyping)) return;
			if (await unlockWithPasskey(giveUp.signal)) {
				// Else the recovery key has to be seen first
				if (way && pendingRecoveryKey.value === null)
					await endPasskeyWay(way).catch(report);
			} else if (!userKey.value) error.value = 'passkey.opensNothing';
		} catch (reason) {
			error.value = textOf(reason);
		} finally {
			busy.value = false;
			// What waits to be saved goes with this attempt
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
	<div v-if="passkeys.length > 0" class="flex flex-col gap-3">
		<Button variant="outline" block :loading="busy" @click="unlock()">
			<Fingerprint class="size-4" aria-hidden="true" />
			{{ t('passkey.unlock') }}
		</Button>
		<Alert v-if="error" status="danger">{{ t(error) }}</Alert>
	</div>
</template>
