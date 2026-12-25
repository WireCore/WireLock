<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { KeyRound, LockKeyhole } from '@lucide/vue';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import SettingsRow from './SettingsRow.vue';
	import SettingsSection from './SettingsSection.vue';
	import ChangePasswordDialog from '@@/components/page/ChangePasswordDialog.vue';
	import NewKeyDialog from '@@/components/page/server/NewKeyDialog.vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { needsLogin } from '@@/composables/useFresh';
	import { useServer } from '@@/composables/useServer';
	import type { SavingMethod } from '@@/types/items';

	defineProps<{ savingMethod: SavingMethod }>();

	const { t } = useI18n();
	const { createRecoveryKey } = useAuth();
	const { isCutOff } = useApp();
	const { status } = useServer();

	const passwordOpen = ref(false);
	// The server wants the login password before
	const keyOpen = ref(false);
	const creating = ref(false);
	const failed = ref(false);
	// The page then shows the new key
	async function newRecoveryKey() {
		if (creating.value) return;
		failed.value = false;
		creating.value = true;
		try {
			await createRecoveryKey();
		} catch (error) {
			if (needsLogin(error)) keyOpen.value = true;
			else failed.value = true;
		} finally {
			creating.value = false;
		}
	}
</script>

<template>
	<SettingsSection :title="t('unlock.submit')">
		<Alert
			v-if="savingMethod === 'server' && status.keys === 'older'"
			status="warn"
			:title="t('older.title')"
		>
			<div class="flex flex-col gap-2">
				<p>{{ t('older.text') }}</p>
				<p>{{ t('older.way') }}</p>
			</div>
		</Alert>
		<SettingsRow
			:icon="LockKeyhole"
			:title="t('password.label')"
			:text="t('settings.passwordText')"
		>
			<Button
				variant="outline"
				size="sm"
				:aria-label="t('changePassword.title')"
				@click="passwordOpen = true"
			>
				{{ t('settings.change') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			:icon="KeyRound"
			:title="t('recover.key')"
			:text="t('settings.recoveryText')"
		>
			<Button
				variant="outline"
				size="sm"
				:loading="creating"
				:disabled="isCutOff"
				@click="newRecoveryKey"
			>
				{{ t('settings.newKey') }}
			</Button>
		</SettingsRow>
		<Alert v-if="isCutOff" status="warn">{{ t('server.needed') }}</Alert>
		<Alert v-if="failed" status="danger">{{ t('settings.failed') }}</Alert>

		<ChangePasswordDialog
			v-if="passwordOpen"
			v-model:open="passwordOpen"
			:saving-method="savingMethod"
		/>
		<NewKeyDialog v-if="keyOpen" v-model:open="keyOpen" />
	</SettingsSection>
</template>
