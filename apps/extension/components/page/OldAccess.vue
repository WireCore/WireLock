<script lang="ts" setup>
	// Opens what is still sealed to the user key from before a recovery
	import { computed, nextTick, onMounted, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Field,
		PasswordInput,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './org/OrgFailure.vue';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { useRecovery } from '@@/composables/useRecovery';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{ opened: [] }>();

	const { t, locale } = useI18n();
	const { lockedVaults } = useItems();
	const { orgs } = useOrg();
	const { start, restore } = useRecovery();
	onMounted(start);

	const count = computed(() => lockedVaults.value.length);
	const names = computed(() =>
		orgs.value
			.filter(({ key, resting }) => !resting && key?.userKeyId)
			.map(({ name }) => name)
	);

	const secret = ref('');
	const busy = ref(false);
	const wrong = ref('');
	const failure = shallowRef<Failure>();
	async function submit() {
		if (busy.value || !secret.value.trim()) return;
		busy.value = true;
		wrong.value = '';
		failure.value = undefined;
		try {
			const result = await restore(secret.value);
			if (result !== 'done') {
				wrong.value =
					result === 'wrong'
						? 'access.oldWrong'
						: 'access.oldMissing';
				return;
			}
			secret.value = '';
			notify({ title: t('access.oldDone'), type: 'success' });
			await nextTick();
			emit('opened');
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Alert
		v-if="count > 0 || names.length > 0"
		status="info"
		:title="t('access.oldTitle')"
		data-old-access
	>
		<form class="flex flex-col gap-3" @submit.prevent="submit">
			<p v-if="count > 0" class="text-pretty">
				{{ t('access.oldText', { n: count }, count) }}
				{{ t('access.oldStays') }}
			</p>
			<p v-if="names.length > 0" class="text-pretty wrap-anywhere">
				{{
					t('access.oldOrgs', {
						orgs: new Intl.ListFormat(locale).format(names),
					})
				}}
			</p>
			<Field
				:label="t('access.oldSecret')"
				:error="wrong ? t(wrong) : undefined"
			>
				<PasswordInput
					v-model="secret"
					autocomplete="off"
					:invalid="!!wrong"
				/>
			</Field>
			<OrgFailure v-if="failure" :failure="failure" />
			<Button
				type="submit"
				size="sm"
				class="self-start"
				:loading="busy"
				:disabled="!secret.trim()"
			>
				{{ t('access.open') }}
			</Button>
		</form>
	</Alert>
</template>
