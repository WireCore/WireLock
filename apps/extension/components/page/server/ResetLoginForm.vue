<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Button, Field, Input } from '@wirecore/wirelayer-vue';
	import LoginPassword from './LoginPassword.vue';
	import { vFocus } from '@@/utils/focus';

	const email = defineModel<string>('email', { required: true });
	const props = defineProps<{
		busy: boolean;
		errors: { email?: string; password?: string; code?: string };
		// The server was asked to send a code
		sent: boolean;
		// The user has one already, or gets it from the admin
		hasCode: boolean;
	}>();
	const emit = defineEmits<{
		request: [];
		enter: [];
		save: [code: string, password: string];
		leave: [];
	}>();

	const { t } = useI18n();
	const code = ref('');
	const password = ref('');
	const repeat = ref('');
	const isDifferent = computed(
		() => !!repeat.value && repeat.value !== password.value
	);
	const takesCode = computed(() => props.sent || props.hasCode);
	const valid = computed(
		() =>
			(props.sent || email.value.includes('@')) &&
			(!takesCode.value ||
				(!!code.value.trim() &&
					password.value.length >= 8 &&
					password.value === repeat.value))
	);

	function submit() {
		if (!valid.value) return;
		if (takesCode.value) emit('save', code.value.trim(), password.value);
		else emit('request');
	}
</script>

<template>
	<form class="flex flex-col gap-4" novalidate @submit.prevent="submit">
		<Field
			v-if="!sent"
			key="email"
			:label="t('server.email')"
			:error="errors.email"
		>
			<Input
				v-model="email"
				v-focus
				type="email"
				autocomplete="username"
				spellcheck="false"
			/>
		</Field>
		<template v-if="takesCode">
			<Field
				:label="t(sent ? 'server.mailCode' : 'server.code')"
				:error="errors.code"
			>
				<Input
					v-model="code"
					v-focus="sent"
					class="font-mono"
					inputmode="numeric"
					autocomplete="one-time-code"
					spellcheck="false"
				/>
			</Field>
			<Field
				:label="t('server.newPassword')"
				:helper-text="t('password.minLength')"
				:error="errors.password"
			>
				<LoginPassword v-model="password" autocomplete="new-password" />
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="isDifferent ? t('password.mismatch') : undefined"
			>
				<LoginPassword v-model="repeat" autocomplete="new-password" />
			</Field>
		</template>
		<Button type="submit" :loading="busy" :disabled="!valid">
			{{ t(takesCode ? 'server.saveAndSignIn' : 'server.requestCode') }}
		</Button>
		<Button v-if="sent" variant="secondary" @click="emit('request')">
			{{ t('server.resend') }}
		</Button>
		<Button
			v-if="!takesCode"
			variant="text"
			:disabled="busy"
			@click="emit('enter')"
		>
			{{ t('server.haveCode') }}
		</Button>
		<Button variant="text" :disabled="busy" @click="emit('leave')">
			{{ t('setup.back') }}
		</Button>
	</form>
</template>
