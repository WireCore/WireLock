<script lang="ts" setup>
	import { ref, onMounted, watch } from 'vue';
	import {
		ArrowLeftIcon,
		CircleStackIcon,
		CheckIcon,
		KeyIcon,
		ArrowPathIcon,
		ClockIcon,
	} from '@heroicons/vue/24/outline';
	import type { SavingMethod } from '@@/types/items';
	import { useAuth } from '@@/composables/useAuth';
	import { sessionTimeout } from '@@/utils/session';

	const props = defineProps<{ savingMethod: SavingMethod }>();
	const emit = defineEmits<{
		close: [];
		methodChanged: [method: SavingMethod];
	}>();

	const { changePassword, createRecoveryKey, setSessionTimeout } = useAuth();

	const SYNC_ITEM_LIMIT = 412;

	const userItemCount = ref(0);

	async function loadItemCount() {
		const data = await area(props.savingMethod).get(null);
		userItemCount.value = Object.keys(data).filter((k) =>
			k.startsWith('item:')
		).length;
	}

	onMounted(loadItemCount);

	const sessionMinutes = ref(0);

	onMounted(async () => {
		sessionMinutes.value = await sessionTimeout.getValue();
	});

	async function saveSessionTimeout() {
		const minutes = Math.max(
			0,
			Math.floor(Number(sessionMinutes.value) || 0)
		);
		sessionMinutes.value = minutes;
		await setSessionTimeout(minutes);
	}
	watch(() => props.savingMethod, loadItemCount);

	const migrating = ref(false);

	const showPasswordForm = ref(false);
	const oldPassword = ref('');
	const newPassword = ref('');
	const confirmNewPassword = ref('');
	const passwordError = ref('');
	const passwordSuccess = ref(false);
	const changingPassword = ref(false);

	const methods: { value: SavingMethod; label: string; desc: string }[] = [
		{
			value: 'browsercloud',
			label: 'Browsercloud',
			desc: 'Geräteübergreifend synchronisiert',
		},
		{
			value: 'local',
			label: 'Lokal',
			desc: 'Nur auf diesem Gerät',
		},
	];

	function area(method: SavingMethod) {
		return method === 'browsercloud'
			? browser.storage.sync
			: browser.storage.local;
	}

	async function changeMethod(newMethod: SavingMethod) {
		if (newMethod === props.savingMethod || migrating.value) return;

		migrating.value = true;
		try {
			const sourceArea = area(props.savingMethod);
			const targetArea = area(newMethod);

			const allData = await sourceArea.get<Record<string, unknown>>(null);

			const toMigrate: Record<string, unknown> = {};
			const keysToDelete: string[] = [];

			for (const [key, value] of Object.entries(allData)) {
				if (
					key === 'items:index' ||
					key.startsWith('item:') ||
					key.startsWith('auth:')
				) {
					toMigrate[key] = value;
					keysToDelete.push(key);
				}
			}

			if (keysToDelete.length > 0) {
				await targetArea.set(toMigrate);
				await sourceArea.remove(keysToDelete);
			}

			emit('methodChanged', newMethod);
		} finally {
			migrating.value = false;
		}
	}

	function openPasswordForm() {
		showPasswordForm.value = true;
		passwordError.value = '';
		passwordSuccess.value = false;
		oldPassword.value = '';
		newPassword.value = '';
		confirmNewPassword.value = '';
	}

	function closePasswordForm() {
		showPasswordForm.value = false;
	}

	async function submitPasswordChange() {
		if (changingPassword.value) return;
		passwordError.value = '';

		if (newPassword.value.length < 8) {
			passwordError.value =
				'Neues Passwort muss mindestens 8 Zeichen haben.';
			return;
		}
		if (newPassword.value !== confirmNewPassword.value) {
			passwordError.value = 'Passwörter stimmen nicht überein.';
			return;
		}

		changingPassword.value = true;
		try {
			const ok = await changePassword(
				oldPassword.value,
				newPassword.value,
				area(props.savingMethod)
			);
			if (ok) {
				passwordSuccess.value = true;
				showPasswordForm.value = false;
			} else {
				passwordError.value = 'Altes Passwort falsch.';
			}
		} finally {
			changingPassword.value = false;
		}
	}

	const creatingRecoveryKey = ref(false);

	// Replaces the current key; App.vue then shows the new one
	async function regenerateRecoveryKey() {
		if (creatingRecoveryKey.value) return;
		creatingRecoveryKey.value = true;
		try {
			await createRecoveryKey(area(props.savingMethod));
		} finally {
			creatingRecoveryKey.value = false;
		}
	}

	async function logStorageData() {
		const data = await area(props.savingMethod).get(null);
		// eslint-disable-next-line no-console -- the diagnostics button exists to print to the console
		console.log('[WireLock] Storage contents:', data);
	}
</script>

<template>
	<div class="flex flex-col gap-4">
		<!-- Header -->
		<div class="flex items-center gap-2">
			<button
				class="flex h-7 w-7 items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-gray-100 dark:text-neutral-300 dark:hover:bg-neutral-800"
				@click="emit('close')"
			>
				<ArrowLeftIcon class="h-4 w-4" />
			</button>
			<span class="text-sm font-medium">Einstellungen</span>
		</div>

		<hr class="border-gray-100 dark:border-neutral-800" />

		<!-- Change saving method -->
		<div class="flex flex-col gap-2">
			<span
				class="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-neutral-400"
			>
				Speichermethode
			</span>

			<div
				class="flex items-center justify-between rounded-lg bg-gray-50 px-3 py-2 text-xs dark:bg-neutral-800/60"
			>
				<span class="text-gray-400 dark:text-neutral-500"
					>Kapazität</span
				>
				<span
					class="font-medium"
					:class="
						savingMethod === 'browsercloud' &&
						userItemCount >= SYNC_ITEM_LIMIT
							? 'text-red-500'
							: 'text-gray-600 dark:text-neutral-300'
					"
				>
					<template v-if="savingMethod === 'browsercloud'">
						{{ userItemCount }} / {{ SYNC_ITEM_LIMIT }} Einträge
					</template>
					<template v-else> Unbegrenzt </template>
				</span>
			</div>

			<div class="flex flex-col gap-1.5">
				<button
					v-for="method in methods"
					:key="method.value"
					class="flex w-full items-center justify-between rounded-lg border px-3 py-2.5 text-left text-sm transition-colors"
					:class="
						method.value === savingMethod
							? 'border-black bg-gray-50 text-black dark:border-white dark:bg-neutral-800 dark:text-white'
							: 'border-gray-200 text-gray-700 hover:bg-gray-50 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800'
					"
					:disabled="migrating"
					@click="changeMethod(method.value)"
				>
					<div class="flex flex-col">
						<span class="font-medium">{{ method.label }}</span>
						<span class="text-xs opacity-60">{{
							method.desc
						}}</span>
					</div>
					<CheckIcon
						v-if="method.value === savingMethod"
						class="h-4 w-4 shrink-0"
					/>
					<span
						v-else-if="migrating"
						class="text-xs text-gray-400 dark:text-neutral-400"
						>…</span
					>
				</button>
			</div>
		</div>

		<hr class="border-gray-100 dark:border-neutral-800" />

		<!-- Change password -->
		<div class="flex flex-col gap-2">
			<span
				class="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-neutral-400"
			>
				Sicherheit
			</span>

			<label
				class="flex w-full items-center gap-2.5 rounded-lg border border-gray-200 px-3 py-2.5 text-sm text-gray-700 dark:border-neutral-700 dark:text-neutral-200"
			>
				<ClockIcon class="h-4 w-4 shrink-0 text-gray-400" />
				<div class="flex flex-1 flex-col">
					<span>Entsperrt bleiben (Minuten)</span>
					<span class="text-xs opacity-60"
						>Nach dem Schließen; 0 = Passwort bei jedem Öffnen</span
					>
				</div>
				<input
					v-model.number="sessionMinutes"
					type="number"
					min="0"
					step="1"
					class="w-16 rounded-lg border border-gray-200 bg-white px-2 py-1 text-right text-sm text-gray-900 outline-none focus:border-black focus:ring-1 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:focus:border-white dark:focus:ring-white/10"
					@change="saveSessionTimeout"
				/>
			</label>

			<div v-if="!showPasswordForm" class="flex flex-col gap-1.5">
				<button
					class="flex w-full items-center gap-2.5 rounded-lg border border-gray-200 px-3 py-2.5 text-left text-sm text-gray-700 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
					@click="openPasswordForm"
				>
					<KeyIcon class="h-4 w-4 shrink-0 text-gray-400" />
					Masterpasswort ändern
				</button>
				<button
					class="flex w-full items-center gap-2.5 rounded-lg border border-gray-200 px-3 py-2.5 text-left text-sm text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-40 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
					:disabled="creatingRecoveryKey"
					@click="regenerateRecoveryKey"
				>
					<ArrowPathIcon class="h-4 w-4 shrink-0 text-gray-400" />
					<div class="flex flex-col">
						<span>Neuen Wiederherstellungsschlüssel erzeugen</span>
						<span class="text-xs opacity-60"
							>Der bisherige Schlüssel wird ungültig</span
						>
					</div>
				</button>
				<p
					v-if="passwordSuccess"
					class="text-xs text-green-600 dark:text-green-400"
				>
					Passwort erfolgreich geändert.
				</p>
			</div>

			<form
				v-else
				class="flex flex-col gap-2"
				@submit.prevent="submitPasswordChange"
			>
				<input
					v-model="oldPassword"
					type="password"
					placeholder="Aktuelles Passwort"
					autocomplete="current-password"
					class="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus:border-black focus:ring-1 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400 dark:focus:border-white dark:focus:ring-white/10"
				/>
				<input
					v-model="newPassword"
					type="password"
					placeholder="Neues Passwort (min. 8 Zeichen)"
					autocomplete="new-password"
					class="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus:border-black focus:ring-1 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400 dark:focus:border-white dark:focus:ring-white/10"
				/>
				<input
					v-model="confirmNewPassword"
					type="password"
					placeholder="Neues Passwort bestätigen"
					autocomplete="new-password"
					class="w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none placeholder:text-gray-400 focus:border-black focus:ring-1 focus:ring-black/10 dark:border-neutral-700 dark:bg-neutral-800 dark:text-gray-100 dark:placeholder:text-neutral-400 dark:focus:border-white dark:focus:ring-white/10"
				/>
				<p v-if="passwordError" class="text-xs text-red-500">
					{{ passwordError }}
				</p>
				<div class="flex gap-2">
					<button
						type="button"
						class="flex-1 rounded-lg border border-gray-200 px-3 py-2 text-sm text-gray-600 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-neutral-300 dark:hover:bg-neutral-800"
						@click="closePasswordForm"
					>
						Abbrechen
					</button>
					<button
						type="submit"
						:disabled="changingPassword"
						class="flex-1 rounded-lg bg-black px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-neutral-800 disabled:opacity-40 dark:bg-white dark:text-black dark:hover:bg-neutral-100"
					>
						{{ changingPassword ? '…' : 'Ändern' }}
					</button>
				</div>
			</form>
		</div>

		<hr class="border-gray-100 dark:border-neutral-800" />

		<!-- Diagnostics -->
		<div class="flex flex-col gap-2">
			<span
				class="text-xs font-medium uppercase tracking-wide text-gray-400 dark:text-neutral-400"
			>
				Diagnose
			</span>
			<button
				class="flex w-full items-center gap-2.5 rounded-lg border border-gray-200 px-3 py-2.5 text-left text-sm text-gray-700 transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:text-neutral-200 dark:hover:bg-neutral-800"
				@click="logStorageData"
			>
				<CircleStackIcon class="h-4 w-4 shrink-0 text-gray-400" />
				Alle Storage-Daten ausgeben
			</button>
		</div>
	</div>
</template>
