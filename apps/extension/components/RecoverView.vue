<script lang="ts" setup>
	import { ref, computed } from 'vue';
	import {
		KeyIcon,
		ExclamationTriangleIcon,
		EyeIcon,
		EyeSlashIcon,
	} from '@heroicons/vue/24/outline';
	import { useAuth } from '@@/composables/useAuth';
	import type { SavingMethod } from '@@/types/items';

	const props = defineProps<{ savingMethod: SavingMethod }>();
	const emit = defineEmits<{ back: []; reset: [] }>();

	const { recover, resetVault } = useAuth();

	function area() {
		return props.savingMethod === 'browsercloud'
			? browser.storage.sync
			: browser.storage.local;
	}

	const recoveryKey = ref('');
	const password = ref('');
	const confirmPassword = ref('');
	const showPassword = ref(false);
	const error = ref('');
	const loading = ref(false);

	const showReset = ref(false);
	const resetConfirm = ref('');
	const resetting = ref(false);

	const mismatch = computed(
		() =>
			confirmPassword.value.length > 0 &&
			password.value !== confirmPassword.value
	);

	const canSubmit = computed(
		() =>
			!loading.value &&
			!!recoveryKey.value &&
			password.value.length >= 8 &&
			password.value === confirmPassword.value
	);

	async function submit() {
		if (!canSubmit.value) return;
		error.value = '';
		loading.value = true;
		try {
			const ok = await recover(recoveryKey.value, password.value, area());
			if (!ok) error.value = 'Wiederherstellungsschlüssel ungültig';
		} finally {
			loading.value = false;
		}
	}

	async function confirmReset() {
		if (resetConfirm.value !== 'LÖSCHEN' || resetting.value) return;
		resetting.value = true;
		try {
			await resetVault(area());
			emit('reset');
		} finally {
			resetting.value = false;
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
					Passwort wiederherstellen
				</p>
				<p class="mt-0.5 text-xs text-gray-400 dark:text-neutral-400">
					Gib deinen Wiederherstellungsschlüssel und ein neues
					Passwort ein.
				</p>
			</div>
		</div>

		<form class="flex w-full flex-col gap-3" @submit.prevent="submit">
			<input
				v-model="recoveryKey"
				type="text"
				placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
				autocomplete="off"
				spellcheck="false"
				autofocus
				class="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 font-mono text-xs uppercase text-gray-900 outline-none placeholder:text-gray-400 focus:border-black focus:ring-1 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400 dark:focus:border-white dark:focus:ring-white/10"
			/>

			<div class="relative">
				<input
					v-model="password"
					:type="showPassword ? 'text' : 'password'"
					placeholder="Neues Passwort (min. 8 Zeichen)"
					autocomplete="new-password"
					class="w-full rounded-lg border border-gray-200 bg-white py-2 pl-3 pr-9 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus:border-black focus:ring-1 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400 dark:focus:border-white dark:focus:ring-white/10"
				/>
				<button
					type="button"
					:aria-label="
						showPassword
							? 'Passwort verbergen'
							: 'Passwort anzeigen'
					"
					class="absolute inset-y-0 right-0 flex items-center px-2.5 text-gray-400 transition-colors hover:text-gray-700 dark:text-neutral-400 dark:hover:text-gray-100"
					@click="showPassword = !showPassword"
				>
					<EyeSlashIcon v-if="showPassword" class="h-4 w-4" />
					<EyeIcon v-else class="h-4 w-4" />
				</button>
			</div>

			<input
				v-model="confirmPassword"
				:type="showPassword ? 'text' : 'password'"
				placeholder="Passwort bestätigen"
				autocomplete="new-password"
				class="w-full rounded-lg border px-3 py-2 text-sm outline-none placeholder:text-gray-400 focus:ring-1 dark:placeholder:text-neutral-400"
				:class="
					mismatch
						? 'border-red-400 bg-red-50 text-red-900 focus:border-red-400 focus:ring-red-400 dark:border-red-600 dark:bg-red-950 dark:text-red-100'
						: 'border-gray-200 bg-white text-gray-900 focus:border-black focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:focus:border-white dark:focus:ring-white/10'
				"
			/>

			<p v-if="error" class="text-center text-xs text-red-500">
				{{ error }}
			</p>

			<button
				type="submit"
				:disabled="!canSubmit"
				class="w-full rounded-lg bg-black px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
			>
				{{ loading ? '…' : 'Passwort zurücksetzen' }}
			</button>

			<button
				type="button"
				class="text-center text-xs text-gray-400 transition-colors hover:text-gray-700 dark:text-neutral-400 dark:hover:text-gray-100"
				@click="emit('back')"
			>
				Zurück
			</button>
		</form>

		<div
			class="w-full border-t border-gray-100 pt-4 dark:border-neutral-800"
		>
			<button
				v-if="!showReset"
				type="button"
				class="w-full text-center text-xs text-red-500 transition-colors hover:text-red-700 dark:hover:text-red-400"
				@click="showReset = true"
			>
				Schlüssel auch verloren? Tresor zurücksetzen
			</button>

			<form
				v-else
				class="flex flex-col gap-3"
				@submit.prevent="confirmReset"
			>
				<div
					class="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 dark:border-red-800 dark:bg-red-950"
				>
					<ExclamationTriangleIcon
						class="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-500"
					/>
					<p class="text-xs text-red-700 dark:text-red-300">
						Alle Einträge werden unwiderruflich gelöscht. Danach
						legst du ein neues Masterpasswort fest. Tippe
						<span class="font-mono font-semibold">LÖSCHEN</span>
						zur Bestätigung.
					</p>
				</div>
				<input
					v-model="resetConfirm"
					type="text"
					placeholder="LÖSCHEN"
					autocomplete="off"
					class="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus:border-red-400 focus:ring-1 focus:ring-red-400 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400"
				/>
				<div class="flex gap-2">
					<button
						type="button"
						class="flex-1 rounded-lg border border-gray-200 px-4 py-2 text-sm text-gray-700 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-gray-200 dark:hover:bg-neutral-800"
						@click="
							showReset = false;
							resetConfirm = '';
						"
					>
						Abbrechen
					</button>
					<button
						type="submit"
						:disabled="resetConfirm !== 'LÖSCHEN' || resetting"
						class="flex-1 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-40"
					>
						{{ resetting ? '…' : 'Tresor löschen' }}
					</button>
				</div>
			</form>
		</div>
	</div>
</template>
