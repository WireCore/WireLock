<script lang="ts" setup>
	import { ref, computed } from 'vue';
	import {
		LockClosedIcon,
		ExclamationTriangleIcon,
		EyeIcon,
		EyeSlashIcon,
	} from '@heroicons/vue/24/outline';
	import { useAuth } from '@@/composables/useAuth';
	import type { SavingMethod } from '@@/types/items';

	const props = defineProps<{
		mode: 'setup' | 'unlock';
		savingMethod: SavingMethod;
	}>();
	const emit = defineEmits<{ forgot: [] }>();

	const { setup, unlock } = useAuth();

	function area() {
		return props.savingMethod === 'browsercloud'
			? browser.storage.sync
			: browser.storage.local;
	}

	const password = ref('');
	const confirmPassword = ref('');
	const showPassword = ref(false);
	const error = ref('');
	const loading = ref(false);

	const mismatch = computed(
		() =>
			props.mode === 'setup' &&
			confirmPassword.value.length > 0 &&
			password.value !== confirmPassword.value
	);

	const canSubmit = computed(() => {
		if (loading.value || !password.value) return false;
		if (props.mode === 'setup')
			return (
				password.value.length >= 8 &&
				password.value === confirmPassword.value
			);
		return true;
	});

	async function submit() {
		if (!canSubmit.value) return;
		error.value = '';
		loading.value = true;
		try {
			if (props.mode === 'setup') {
				await setup(password.value, area());
			} else {
				const ok = await unlock(password.value, area());
				if (!ok) error.value = 'Falsches Passwort';
			}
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
				<LockClosedIcon class="h-6 w-6 text-black dark:text-white" />
			</div>
			<div class="text-center">
				<p class="font-semibold text-gray-900 dark:text-gray-100">
					{{
						mode === 'setup'
							? 'Masterpasswort festlegen'
							: 'WireLock entsperren'
					}}
				</p>
				<p class="mt-0.5 text-xs text-gray-400 dark:text-neutral-400">
					{{
						mode === 'setup'
							? 'Deine Daten werden lokal verschlüsselt.'
							: 'Gib dein Masterpasswort ein.'
					}}
				</p>
			</div>
		</div>

		<form class="flex w-full flex-col gap-3" @submit.prevent="submit">
			<div class="relative">
				<input
					v-model="password"
					:type="showPassword ? 'text' : 'password'"
					:placeholder="
						mode === 'setup'
							? 'Neues Passwort (min. 8 Zeichen)'
							: 'Masterpasswort'
					"
					autocomplete="current-password"
					autofocus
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

			<template v-if="mode === 'setup'">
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

				<div
					class="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-800 dark:bg-amber-950"
				>
					<ExclamationTriangleIcon
						class="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500"
					/>
					<p class="text-xs text-amber-700 dark:text-amber-300">
						Bewahre den Wiederherstellungsschlüssel, der gleich
						angezeigt wird, sicher auf. Ohne Passwort und Schlüssel
						gehen deine Daten verloren.
					</p>
				</div>
			</template>

			<p v-if="error" class="text-center text-xs text-red-500">
				{{ error }}
			</p>

			<button
				type="submit"
				:disabled="!canSubmit"
				class="w-full rounded-lg bg-black px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
			>
				{{
					loading
						? '…'
						: mode === 'setup'
							? 'Passwort festlegen'
							: 'Entsperren'
				}}
			</button>

			<button
				v-if="mode === 'unlock'"
				type="button"
				class="text-center text-xs text-gray-400 transition-colors hover:text-gray-700 dark:text-neutral-400 dark:hover:text-gray-100"
				@click="emit('forgot')"
			>
				Passwort vergessen?
			</button>
		</form>
	</div>
</template>
