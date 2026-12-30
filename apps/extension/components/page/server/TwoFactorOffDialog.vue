<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import { useFresh } from '@@/composables/useFresh';
	import { stopTwoFactor } from '@@/utils/account';
	import { failureOf } from '@@/utils/serverErrors';
	import { notify } from '@@/utils/toast';

	// Exists only while open: no password stays behind
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ changed: [] }>();

	const { t } = useI18n();
	const fresh = useFresh('fresh.isMaster');
	const { failure } = fresh;

	const password = ref('');
	const busy = ref(false);
	const valid = computed(
		() => !!password.value && fresh.isFilled(password.value)
	);

	async function submit() {
		if (!valid.value || busy.value) return;
		const sent = password.value;
		busy.value = true;
		try {
			// Does no harm if an earlier one has arrived
			const isDone = await fresh.run(
				() => stopTwoFactor(fresh.origin.value, sent),
				sent
			);
			if (!isDone) return;
			open.value = false;
			emit('changed');
			notify({ title: t('twoFactor.off'), type: 'success' });
		} catch (error) {
			failure.value = failureOf(error);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('twoFactor.offTitle')"
			:description="t('twoFactor.offText')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<form class="flex flex-col gap-4" @submit.prevent="submit">
				<Field
					:label="t('server.password')"
					:error="
						failure?.field === 'password'
							? t(failure.text)
							: undefined
					"
				>
					<PasswordInput
						v-model="password"
						autocomplete="off"
						spellcheck="false"
						:invalid="failure?.field === 'password'"
						data-autofocus
					/>
				</Field>
				<FreshFields :fresh="fresh" own />
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button
						type="submit"
						variant="danger"
						:loading="busy"
						:disabled="!valid"
					>
						{{ t('twoFactor.turnOff') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
