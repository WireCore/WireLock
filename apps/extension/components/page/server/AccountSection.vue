<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { LogOut, RectangleEllipsis, ShieldCheck, Users } from '@lucide/vue';
	import { Badge, Button } from '@wirecore/wirelayer-vue';
	import LoginPasswordDialog from './LoginPasswordDialog.vue';
	import SignOutDialog from './SignOutDialog.vue';
	import TwoFactorDialog from './TwoFactorDialog.vue';
	import TwoFactorOffDialog from './TwoFactorOffDialog.vue';
	import SettingsRow from '@@/components/page/settings/SettingsRow.vue';
	import SettingsSection from '@@/components/page/settings/SettingsSection.vue';
	import { useServer } from '@@/composables/useServer';
	import { readUser, type User } from '@@/utils/account';
	import { report } from '@@/utils/report';

	const emit = defineEmits<{ invites: [] }>();

	const { t } = useI18n();
	const { login, state } = useServer();
	const isSignedOut = computed(() => state.value === 'signedOut');

	// Unknown until the server has answered, and if it does not
	const user = shallowRef<User>();
	async function read() {
		const token = login.value?.token;
		if (!token) {
			user.value = undefined;
			return;
		}
		if (state.value === 'offline') return;
		const found = await readUser().catch((error: unknown) => {
			report(error);
			return undefined;
		});
		// Meanwhile there may be another login
		if (found && login.value?.token === token) user.value = found;
	}
	// A new token comes with every change of the second factor
	watch([() => login.value?.token, state], () => void read(), {
		immediate: true,
	});

	const passwordOpen = ref(false);
	const twoFactorOpen = ref(false);
	const twoFactorOffOpen = ref(false);
	const signOutOpen = ref(false);
</script>

<template>
	<SettingsSection :title="t('account.title')" :text="login?.email">
		<SettingsRow
			:icon="ShieldCheck"
			:title="t('twoFactor.name')"
			:text="t('twoFactor.about')"
		>
			<Badge v-if="user?.hasTwoFactor" variant="success">
				{{ t('twoFactor.isOn') }}
			</Badge>
			<Button
				v-if="user?.hasTwoFactor"
				variant="outline"
				size="sm"
				:aria-label="t('twoFactor.turnOffLabel')"
				@click="twoFactorOffOpen = true"
			>
				{{ t('twoFactor.turnOff') }}
			</Button>
			<Button
				v-else
				variant="outline"
				size="sm"
				:aria-label="t('twoFactor.title')"
				:disabled="!user"
				@click="twoFactorOpen = true"
			>
				{{ t('twoFactor.setUp') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			:icon="RectangleEllipsis"
			:title="t('server.password')"
			:text="t('loginPassword.about')"
		>
			<Button
				variant="outline"
				size="sm"
				:aria-label="t('loginPassword.title')"
				:disabled="isSignedOut"
				@click="passwordOpen = true"
			>
				{{ t('settings.change') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			v-if="user?.isAdmin"
			:icon="Users"
			:title="t('invites.title')"
			:text="t('invites.about')"
		>
			<Button
				variant="outline"
				size="sm"
				:aria-label="t('invites.manageLabel')"
				@click="emit('invites')"
			>
				{{ t('invites.manage') }}
			</Button>
		</SettingsRow>
		<SettingsRow
			:icon="LogOut"
			:title="t('signOut.name')"
			:text="t('signOut.copy')"
		>
			<Button variant="outline" size="sm" @click="signOutOpen = true">
				{{ t('signOut.name') }}
			</Button>
		</SettingsRow>

		<LoginPasswordDialog v-if="passwordOpen" v-model:open="passwordOpen" />
		<TwoFactorDialog
			v-if="twoFactorOpen"
			v-model:open="twoFactorOpen"
			@changed="read"
		/>
		<TwoFactorOffDialog
			v-if="twoFactorOffOpen"
			v-model:open="twoFactorOffOpen"
			@changed="read"
		/>
		<SignOutDialog v-if="signOutOpen" v-model:open="signOutOpen" />
	</SettingsSection>
</template>
