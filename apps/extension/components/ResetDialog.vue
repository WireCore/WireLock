<script lang="ts" setup>
	import { computed, ref, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import FreshFields from './FreshFields.vue';
	import LonelyHint from './page/org/LonelyHint.vue';
	import OnlyMineHint from './page/org/OnlyMineHint.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useApp } from '@@/composables/useApp';
	import { useFresh } from '@@/composables/useFresh';
	import { report } from '@@/utils/report';
	import { useStorageMove } from '@@/composables/useStorageMove';

	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { resetVault, accountId } = useAuth();
	const { savingMethod } = useApp();
	const { vaultElsewhere, openMove } = useStorageMove();
	// On the lock screen there is no open vault to compare with
	const fresh = useFresh(accountId.value ? 'fresh.isMaster' : undefined);
	const isServer = computed(() => savingMethod.value === 'server');

	const typed = ref('');
	const failed = ref(false);
	const busy = ref(false);
	// The other area holds a vault too, which stays
	const elsewhere = ref(false);
	watch(open, (value) => {
		typed.value = '';
		failed.value = false;
		// Always, however fresh the session is. Else no password stays behind.
		fresh.ask();
		if (!value) return;
		elsewhere.value = false;
		vaultElsewhere()
			.then((method) => (elsewhere.value = method !== null))
			.catch(report);
	});

	// With nothing open the reset cannot tell whose records it deletes
	const description = computed(() => {
		if (isServer.value)
			return [
				t('reset.text'),
				t('reset.allDevices'),
				t('reset.unsent'),
				t('reset.login'),
			].join(' ');
		const cloud = savingMethod.value === 'browsercloud';
		const text = accountId.value
			? [t('reset.text'), cloud && t('reset.allDevices')]
			: [t('reset.everything'), cloud && t('reset.everyDevice')];
		return text.filter(Boolean).join(' ');
	});

	const valid = computed(
		() =>
			typed.value === t('reset.word') &&
			(!isServer.value || fresh.isFilled())
	);
	async function reset() {
		if (!valid.value || busy.value) return;
		failed.value = false;
		busy.value = true;
		try {
			if (isServer.value)
				await fresh.confirm(
					undefined,
					(origin, password, code, signal, other) =>
						resetVault({ origin, password, code, signal, other })
				);
			else await resetVault();
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="!busy"
	>
		<DialogContent
			:title="t('reset.title')"
			:description="description"
			:close-label="t('common.close')"
			size="lg"
			title-position="header"
			:closable="!busy"
		>
			<form class="flex flex-col gap-5" @submit.prevent="reset">
				<!-- Who can still get in needs no reset -->
				<p v-if="!accountId" class="text-pretty">
					{{ t('reset.stillOpen') }}
				</p>
				<!-- Also what an unfinished move has on the server -->
				<p v-if="elsewhere || openMove" class="text-pretty">
					{{ t('reset.elsewhere') }}
				</p>
				<LonelyHint v-if="isServer" forever />
				<OnlyMineHint v-if="isServer" />
				<Field :label="t('reset.confirm', { word: t('reset.word') })">
					<Input
						v-model="typed"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<FreshFields v-if="isServer" :fresh="fresh" :invalid="!valid" />
				<Alert v-if="failed" status="danger">
					{{ t('reset.failed') }}
				</Alert>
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
						{{ t('reset.submit') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
