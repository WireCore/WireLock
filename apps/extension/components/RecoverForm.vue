<script lang="ts" setup>
	import { computed, onMounted, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Field,
		PasswordInput,
		Textarea,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from './FreshFields.vue';
	import ResetDialog from './ResetDialog.vue';
	import SignOutDialog from './page/server/SignOutDialog.vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { useFresh } from '@@/composables/useFresh';
	import { useRecovery } from '@@/composables/useRecovery';
	import { useServer } from '@@/composables/useServer';

	// To the view with what an admin can do
	const emit = defineEmits<{ help: [] }>();

	const { t } = useI18n();
	const { recover } = useAuth();
	const { isCutOff, savingMethod } = useApp();
	const { login } = useServer();
	const { start, hasWay } = useRecovery();
	onMounted(start);
	const fresh = useFresh();

	const recoveryKey = ref('');
	const password = ref('');
	const repeat = ref('');
	const wrongKey = ref(false);
	const failed = ref(false);
	const busy = ref(false);
	const resetOpen = ref(false);
	const signOutOpen = ref(false);

	const mismatch = computed(
		() => !!repeat.value && password.value !== repeat.value
	);
	// The server knows that one
	const isLoginPassword = computed(
		() => !!fresh.password.value && password.value === fresh.password.value
	);
	const valid = computed(
		() =>
			!isCutOff.value &&
			!!recoveryKey.value.trim() &&
			password.value.length >= 8 &&
			password.value === repeat.value &&
			!isLoginPassword.value &&
			fresh.isFilled()
	);

	function lost() {
		if (savingMethod.value === 'server' && hasWay.value) emit('help');
		else resetOpen.value = true;
	}

	async function submit() {
		if (!valid.value || busy.value) return;
		wrongKey.value = failed.value = false;
		busy.value = true;
		try {
			const [key, next] = [recoveryKey.value, password.value];
			await fresh.run(async () => {
				wrongKey.value = !(await recover(key, next));
			});
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<div class="flex flex-col gap-4">
		<form class="flex flex-col gap-4" @submit.prevent="submit">
			<Field
				:label="t('recover.key')"
				:error="wrongKey ? t('recover.wrong') : undefined"
			>
				<Textarea
					v-model="recoveryKey"
					:rows="3"
					class="font-mono uppercase"
					autocomplete="off"
					spellcheck="false"
				/>
			</Field>
			<Field
				:label="t('password.new')"
				:helper-text="
					savingMethod === 'server' && !login?.cloud
						? `${t('password.minLength')} ${t('setup.notLogin')}`
						: t('password.minLength')
				"
				:error="isLoginPassword ? t('setup.sameAsLogin') : undefined"
			>
				<PasswordInput v-model="password" autocomplete="off" />
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="mismatch ? t('password.mismatch') : undefined"
			>
				<PasswordInput v-model="repeat" autocomplete="off" />
			</Field>
			<FreshFields :fresh="fresh" :invalid="!valid" />
			<Alert v-if="isCutOff" status="warn">
				{{ t('server.needed') }}
			</Alert>
			<Alert v-if="failed" status="danger">
				{{ t('recover.failed') }}
			</Alert>
			<Button type="submit" block :loading="busy" :disabled="!valid">
				{{ t('recover.submit') }}
			</Button>
		</form>
		<Button variant="link" class="self-center" @click="lost">
			{{ t('recover.lostKey') }}
		</Button>
		<ResetDialog v-model:open="resetOpen" />
		<!-- The reset needs the server, this does not -->
		<template v-if="savingMethod === 'server'">
			<Button
				variant="link"
				class="self-center"
				@click="signOutOpen = true"
			>
				{{ t('recover.signOut') }}
			</Button>
			<SignOutDialog v-if="signOutOpen" v-model:open="signOutOpen" />
		</template>
	</div>
</template>
