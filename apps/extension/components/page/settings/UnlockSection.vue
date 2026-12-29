<script lang="ts" setup>
	import { ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Fingerprint, KeyRound, LockKeyhole } from '@lucide/vue';
	import { Alert, Badge, Button } from '@wirecore/wirelayer-vue';
	import SettingsRow from './SettingsRow.vue';
	import SettingsSection from './SettingsSection.vue';
	import ChangePasswordDialog from '@@/components/page/ChangePasswordDialog.vue';
	import PasskeyDialog from '@@/components/page/PasskeyDialog.vue';
	import NewKeyDialog from '@@/components/page/server/NewKeyDialog.vue';
	import { useApp } from '@@/composables/useApp';
	import { useAuth } from '@@/composables/useAuth';
	import { needsLogin } from '@@/composables/useFresh';
	import { useServer } from '@@/composables/useServer';
	import { canUsePasskeys } from '@@/utils/passkey';
	import type { SavingMethod } from '@@/types/items';

	defineProps<{ savingMethod: SavingMethod }>();

	const { t } = useI18n();
	const { createRecoveryKey, passkeys } = useAuth();
	const { isCutOff } = useApp();
	const { status } = useServer();

	const passwordOpen = ref(false);
	const passkeyOpen = ref(false);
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
			v-if="canUsePasskeys()"
			:icon="Fingerprint"
			:title="t('passkey.title')"
			:text="t('passkey.rowText')"
		>
			<Badge v-if="passkeys.length > 0" variant="success">
				{{ t('passkey.isSetUp') }}
			</Badge>
			<Button
				variant="outline"
				size="sm"
				:aria-label="
					t(
						passkeys.length > 0
							? 'passkey.manageLabel'
							: 'passkey.setUpLabel'
					)
				"
				@click="passkeyOpen = true"
			>
				{{
					t(passkeys.length > 0 ? 'passkey.manage' : 'passkey.setUp')
				}}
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
		<PasskeyDialog v-if="passkeyOpen" v-model:open="passkeyOpen" />
		<NewKeyDialog v-if="keyOpen" v-model:open="keyOpen" />
	</SettingsSection>
</template>
