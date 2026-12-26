<script lang="ts" setup>
	// What the server wants to know once more, at the end of a form: `useFresh`
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Field,
		Input,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import ServerFailure from './page/server/ServerFailure.vue';
	import type { Fresh } from '@@/composables/useFresh';
	import { vFocus } from '@@/utils/focus';
	import { hostOf } from '@@/utils/server';
	import type { LoginField } from '@@/utils/serverErrors';

	// `own`: the dialog has a field for the login password, and shows what is
	// wrong with it. `error`: what is wrong with the login password already.
	const props = defineProps<{
		fresh: Fresh;
		own?: boolean;
		error?: string;
	}>();

	const { t } = useI18n();
	const { origin, asks, password, code, failure, waits, stop } = props.fresh;

	const errorOf = (field: LoginField) =>
		failure.value?.field === field ? t(failure.value.text) : undefined;
	const passwordError = computed(() => props.error ?? errorOf('password'));
	const codeError = computed(() => errorOf('code'));
	const isAtField = computed(
		() =>
			failure.value?.field === 'password' ||
			(failure.value?.field === 'code' && asks.value === 'code')
	);

	// Filled once it is in the page: screen readers tell only of a change
	const cloudText = ref('');
	const tell = () =>
		(cloudText.value = waits.value
			? `${t('fresh.waiting')} ${t('cloud.stillOpen')}`
			: asks.value === 'cloud'
				? t('fresh.cloud', { host: hostOf(origin.value) })
				: '');
	onMounted(tell);
	watch([asks, origin, waits], tell);

	const status = useTemplateRef<HTMLElement>('status');
	function cancel() {
		stop();
		// The button goes
		status.value?.focus();
	}

	const root = useTemplateRef<HTMLElement>('root');
	watch(failure, async () => {
		if (!isAtField.value) return;
		await nextTick();
		root.value
			?.closest('form')
			?.querySelector<HTMLElement>('[aria-invalid="true"]')
			?.focus();
	});
</script>

<template>
	<div ref="root" class="contents">
		<p
			ref="status"
			class="text-pretty empty:sr-only focus:outline-none"
			role="status"
			tabindex="-1"
		>
			{{ cloudText }}
		</p>
		<Button v-if="waits" variant="link" class="self-start" @click="cancel">
			{{ t('fresh.stop') }}
		</Button>
		<Field
			v-if="asks && asks !== 'cloud' && !own"
			:label="t('server.password')"
			:helper-text="t('fresh.why', { host: hostOf(origin) })"
			:error="passwordError"
		>
			<PasswordInput
				v-model="password"
				v-focus="asks === 'password'"
				autocomplete="off"
				:invalid="!!passwordError"
			/>
		</Field>
		<Field
			v-if="asks === 'code'"
			:label="t('fresh.code')"
			:helper-text="t('fresh.codeHint')"
			:error="codeError"
		>
			<Input
				v-model="code"
				v-focus
				class="font-mono"
				autocomplete="one-time-code"
				spellcheck="false"
			/>
		</Field>
		<ServerFailure
			v-if="failure && !isAtField"
			:failure="{ ...failure, host: hostOf(origin) }"
		/>
	</div>
</template>
