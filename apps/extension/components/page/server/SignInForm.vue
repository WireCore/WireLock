<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Divider, Field, Input } from '@wirecore/wirelayer-vue';
	import LoginPassword from './LoginPassword.vue';
	import { vFocus } from '@@/utils/focus';

	const email = defineModel<string>('email', { required: true });
	const password = defineModel<string>('password', { required: true });
	defineProps<{
		busy: boolean;
		errors: { email?: string; password?: string };
		// An account needs an invitation
		invited: boolean;
	}>();
	const emit = defineEmits<{ submit: []; signUp: []; forgot: [] }>();

	const { t } = useI18n();
	const valid = computed(() => email.value.includes('@') && !!password.value);
</script>

<template>
	<form
		class="flex flex-col gap-4"
		novalidate
		@submit.prevent="valid && emit('submit')"
	>
		<Field :label="t('server.email')" :error="errors.email">
			<Input
				v-model="email"
				v-focus="!email"
				type="email"
				autocomplete="username"
				spellcheck="false"
			/>
		</Field>
		<Field
			:label="t('server.password')"
			:helper-text="t('server.passwordHint')"
			:error="errors.password"
		>
			<LoginPassword
				v-model="password"
				v-focus="!!email"
				autocomplete="current-password"
			/>
		</Field>
		<Button type="submit" :loading="busy" :disabled="!valid">
			{{ t('server.signIn') }}
		</Button>
	</form>
	<Divider :label="t('server.or')" />
	<div class="flex flex-col gap-2">
		<Button variant="text" :disabled="busy" @click="emit('signUp')">
			{{ t(invited ? 'server.createInvited' : 'server.create') }}
		</Button>
		<Button
			variant="link"
			class="self-center"
			:disabled="busy"
			@click="emit('forgot')"
		>
			{{ t('server.forgot') }}
		</Button>
	</div>
</template>
