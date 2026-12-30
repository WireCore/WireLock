<script lang="ts" setup>
	// What the server wants to know once more, at the end of a form: `useFresh`
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		useTemplateRef,
		watch,
		type ComponentPublicInstance,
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
	import { hostOf, readInstance } from '@@/utils/server';
	import {
		NO_SECOND_FACTOR,
		OTHER_CLOUD_ACCOUNT,
		type LoginField,
	} from '@@/utils/serverErrors';

	// `own`: the dialog has a field for the login password, and shows what is
	// wrong with it. `error`: what is wrong with the login password already.
	// `invalid`: the rest of the form is not ready to go on.
	const props = defineProps<{
		fresh: Fresh;
		own?: boolean;
		error?: string;
		invalid?: boolean;
	}>();

	const { t } = useI18n();
	const {
		origin,
		asks,
		password,
		code,
		failure,
		checks,
		waits,
		stop,
		useOther,
	} = props.fresh;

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
			? [
					t('fresh.waiting'),
					t('cloud.stillOpen'),
					t('fresh.timedOut'),
				].join(' ')
			: asks.value === 'cloud' && !checks.value
				? t('fresh.cloud', { host: hostOf(origin.value) })
				: '');
	onMounted(tell);
	watch([asks, origin, checks, waits], tell);

	const status = useTemplateRef<HTMLElement>('status');
	const stopButton = useTemplateRef<ComponentPublicInstance>('stopButton');
	// The button is still there, and goes now
	watch(waits, () => {
		if (stopButton.value?.$el === document.activeElement)
			status.value?.focus();
	});

	// Where to go on after a refusal, if the server names it
	const cloudUrl = ref<string>();
	watch(failure, async (now) => {
		cloudUrl.value = undefined;
		if (now !== NO_SECOND_FACTOR) return;
		const instance = await readInstance(origin.value).catch(
			() => undefined
		);
		if (failure.value === now) cloudUrl.value = instance?.wirecloudUrl;
	});

	const root = useTemplateRef<HTMLElement>('root');
	const goOn = () => root.value?.closest('form')?.requestSubmit();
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
		<Button
			v-if="waits"
			ref="stopButton"
			variant="link"
			class="self-start"
			@click="stop"
		>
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
				spellcheck="false"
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
		>
			<Button v-if="cloudUrl" as-child size="sm" variant="secondary">
				<a :href="cloudUrl" target="_blank" rel="noopener noreferrer">
					{{ t('cloud.setUp') }}
				</a>
			</Button>
			<Button
				v-if="failure === OTHER_CLOUD_ACCOUNT"
				size="sm"
				variant="secondary"
				:disabled="invalid"
				@click="useOther(goOn)"
			>
				{{ t('cloud.other') }}
			</Button>
		</ServerFailure>
	</div>
</template>
