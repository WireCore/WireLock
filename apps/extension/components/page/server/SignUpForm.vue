<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Field, Input } from '@wirecore/wirelayer-vue';
	import LoginPassword from './LoginPassword.vue';
	import { vFocus } from '@@/utils/focus';
	import type { Instance } from '@@/utils/server';

	const email = defineModel<string>('email', { required: true });
	const password = defineModel<string>('password', { required: true });
	const props = defineProps<{
		busy: boolean;
		errors: { email?: string; password?: string; invite?: string };
		// `setup`: it is the first account, of the admin
		registration: Instance['registration'];
		// The vault is here already, with its master password
		again?: boolean;
	}>();
	const emit = defineEmits<{ submit: [inviteCode?: string]; signIn: [] }>();

	const { t } = useI18n();
	const inviteCode = ref('');
	const repeat = ref('');
	const isFirst = computed(() => props.registration === 'setup');
	const isInvited = computed(() => props.registration === 'invite');
	const isOpen = computed(() => props.registration === 'open');
	const isDifferent = computed(
		() => isFirst.value && !!repeat.value && repeat.value !== password.value
	);
	const valid = computed(
		() =>
			email.value.includes('@') &&
			password.value.length >= 8 &&
			(!isInvited.value || !!inviteCode.value.trim()) &&
			(!isFirst.value || repeat.value === password.value)
	);

	function submit() {
		if (valid.value) emit('submit', inviteCode.value.trim() || undefined);
	}
</script>

<template>
	<form class="flex flex-col gap-4" novalidate @submit.prevent="submit">
		<Field
			v-if="isInvited"
			:label="t('server.invite')"
			:error="errors.invite"
		>
			<Input
				v-model="inviteCode"
				v-focus
				class="font-mono"
				autocomplete="off"
				spellcheck="false"
			/>
		</Field>
		<Field :label="t('server.email')" :error="errors.email">
			<Input
				v-model="email"
				v-focus="!isInvited"
				type="email"
				autocomplete="username"
				spellcheck="false"
			/>
		</Field>
		<Field
			:label="t('server.password')"
			:helper-text="`${t('password.minLength')} ${t(again ? 'server.passwordHint' : 'server.newPasswordHint')}`"
			:error="errors.password"
		>
			<LoginPassword v-model="password" autocomplete="new-password" />
		</Field>
		<!-- Of an organisation. The server does not need one for the account. -->
		<Field v-if="isOpen && !again" :label="t('joining.optional')">
			<Input
				v-model="inviteCode"
				class="font-mono"
				autocomplete="off"
				spellcheck="false"
			/>
		</Field>
		<Field
			v-if="isFirst"
			:label="t('password.repeat')"
			:error="isDifferent ? t('password.mismatch') : undefined"
		>
			<LoginPassword v-model="repeat" autocomplete="new-password" />
		</Field>
		<Button type="submit" :loading="busy" :disabled="!valid">
			{{ t(isFirst ? 'server.createAdmin' : 'server.create') }}
		</Button>
		<Button
			v-if="!isFirst"
			variant="text"
			:disabled="busy"
			@click="emit('signIn')"
		>
			{{ t('server.haveAccount') }}
		</Button>
	</form>
</template>
