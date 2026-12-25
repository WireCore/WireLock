<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Field,
		Input,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import { vFocus } from '@@/utils/focus';

	const email = defineModel<string>('email', { required: true });
	const props = defineProps<{
		busy: boolean;
		errors: { email?: string; password?: string; code?: string };
		// Whether the server can send a code
		mail: boolean;
		// It was asked for one
		sent: boolean;
	}>();
	const emit = defineEmits<{
		request: [];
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
	const valid = computed(() =>
		props.sent
			? !!code.value.trim() &&
				password.value.length >= 8 &&
				password.value === repeat.value
			: email.value.includes('@')
	);

	function submit() {
		if (!valid.value) return;
		if (props.sent) emit('save', code.value.trim(), password.value);
		else emit('request');
	}
</script>

<template>
	<form
		v-if="mail"
		class="flex flex-col gap-4"
		novalidate
		@submit.prevent="submit"
	>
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
			/>
		</Field>
		<template v-else>
			<Field :label="t('server.mailCode')" :error="errors.code">
				<Input
					v-model="code"
					v-focus
					class="font-mono"
					inputmode="numeric"
					autocomplete="one-time-code"
				/>
			</Field>
			<Field
				:label="t('server.newPassword')"
				:helper-text="t('password.minLength')"
				:error="errors.password"
			>
				<PasswordInput v-model="password" autocomplete="new-password" />
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="isDifferent ? t('password.mismatch') : undefined"
			>
				<PasswordInput v-model="repeat" autocomplete="new-password" />
			</Field>
		</template>
		<Button type="submit" :loading="busy" :disabled="!valid">
			{{ t(sent ? 'server.saveAndSignIn' : 'server.requestCode') }}
		</Button>
		<Button v-if="sent" variant="secondary" @click="emit('request')">
			{{ t('server.resend') }}
		</Button>
		<Button variant="text" :disabled="busy" @click="emit('leave')">
			{{ t('setup.back') }}
		</Button>
	</form>
	<Button v-else v-focus class="self-start" @click="emit('leave')">
		{{ t('setup.back') }}
	</Button>
</template>
