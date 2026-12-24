<script lang="ts" setup>
	import { ref } from 'vue';
	import {
		KeyIcon,
		ClipboardDocumentIcon,
		ArrowDownTrayIcon,
		CheckIcon,
	} from '@heroicons/vue/24/outline';
	import { useAuth } from '@@/composables/useAuth';
	import type { SavingMethod } from '@@/types/items';

	const props = defineProps<{
		recoveryKey: string;
		savingMethod: SavingMethod;
	}>();

	const { acknowledgeRecoveryKey } = useAuth();

	function area() {
		return props.savingMethod === 'browsercloud'
			? browser.storage.sync
			: browser.storage.local;
	}

	const copied = ref(false);
	const saved = ref(false);
	const loading = ref(false);

	async function copy() {
		await navigator.clipboard.writeText(props.recoveryKey);
		copied.value = true;
		setTimeout(() => (copied.value = false), 2000);
	}

	function download() {
		const date = new Date().toLocaleDateString('de-DE');
		const text = [
			'WireLock – Wiederherstellungsschlüssel',
			'',
			props.recoveryKey,
			'',
			`Erstellt am ${date}.`,
			'',
			'Mit diesem Schlüssel kannst du ein neues Masterpasswort festlegen,',
			'falls du deines vergessen hast („Passwort vergessen?" beim Entsperren).',
			'Bewahre ihn sicher und getrennt vom Gerät auf. Wer ihn kennt, hat',
			'Zugriff auf deinen Tresor.',
			'',
		].join('\n');
		const url = URL.createObjectURL(
			new Blob([text], { type: 'text/plain' })
		);
		const a = document.createElement('a');
		a.href = url;
		a.download = 'WireLock-Wiederherstellungsschluessel.txt';
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	async function proceed() {
		if (!saved.value || loading.value) return;
		loading.value = true;
		try {
			await acknowledgeRecoveryKey(area());
		} finally {
			loading.value = false;
		}
	}
</script>

<template>
	<div class="flex flex-col items-center gap-5 py-4">
		<div class="flex flex-col items-center gap-2">
			<div
				class="flex h-12 w-12 items-center justify-center rounded-full bg-gray-100 dark:bg-neutral-800"
			>
				<KeyIcon class="h-6 w-6 text-black dark:text-white" />
			</div>
			<div class="text-center">
				<p class="font-semibold text-gray-900 dark:text-gray-100">
					Dein Wiederherstellungsschlüssel
				</p>
				<p class="mt-0.5 text-xs text-gray-400 dark:text-neutral-400">
					Damit kannst du ein neues Passwort festlegen, falls du
					deines vergisst. Bewahre ihn sicher auf.
				</p>
			</div>
		</div>

		<div class="flex w-full flex-col gap-3">
			<p
				class="select-all break-all rounded-lg border border-gray-200 bg-gray-50 px-3 py-3 text-center font-mono text-sm tracking-wide text-gray-900 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100"
			>
				{{ recoveryKey }}
			</p>

			<div class="flex gap-2">
				<button
					type="button"
					class="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-gray-200 dark:hover:bg-neutral-800"
					@click="copy"
				>
					<CheckIcon v-if="copied" class="h-4 w-4" />
					<ClipboardDocumentIcon v-else class="h-4 w-4" />
					{{ copied ? 'Kopiert' : 'Kopieren' }}
				</button>
				<button
					type="button"
					class="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-700 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-gray-200 dark:hover:bg-neutral-800"
					@click="download"
				>
					<ArrowDownTrayIcon class="h-4 w-4" />
					Als .txt speichern
				</button>
			</div>

			<label
				class="flex cursor-pointer items-start gap-2 text-xs text-gray-600 dark:text-neutral-300"
			>
				<input v-model="saved" type="checkbox" class="mt-0.5" />
				Ich habe den Schlüssel sicher aufbewahrt.
			</label>

			<button
				type="button"
				:disabled="!saved || loading"
				class="w-full rounded-lg bg-black px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
				@click="proceed"
			>
				{{ loading ? '…' : 'Weiter' }}
			</button>
		</div>
	</div>
</template>
