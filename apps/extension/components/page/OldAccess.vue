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
	import AccessCompare from '@@/components/AccessCompare.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { useRecovery } from '@@/composables/useRecovery';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { syncInUse } from '@@/utils/syncRunner';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{ opened: [] }>();

	const { t, locale } = useI18n();
	const { userKey } = useAuth();
	const { lockedVaults, closedVaults } = useItems();
	const { orgs, warnings } = useOrg();
	const { start, restore, isTrusted, trust, isHeld } = useRecovery();
	onMounted(start);

	const count = computed(() => closedVaults.value.length);
	const waiting = computed(() =>
		orgs.value.filter(({ key, resting }) => !resting && key?.userKeyId)
	);
	const names = computed(() =>
		waiting.value
			.filter(({ key }) => !isHeld(key!.userKeyId!))
			.map(({ name }) => name)
	);
	// Open here with the old key, and the server does not have them yet
	const isHere = computed(
		() => lockedVaults.value.length > count.value && count.value === 0
	);
	// Their keys keep the server from taking anything
	const asks = computed(() =>
		waiting.value
			.filter(({ id }) =>
				warnings.value.some(
					({ org, reason }) => org === id && reason === 'released'
				)
			)
			.map(({ name }) => name)
	);
	const listOf = (list: string[]) =>
		new Intl.ListFormat(locale.value).format(list);
	const isTrying = ref(false);
	// What comes back is tried after each sync
	async function tryAgain() {
		isTrying.value = true;
		await syncInUse().catch(report);
		isTrying.value = false;
	}

	const isRefused = ref(false);
	const accept = () => trust(userKey.value!.publicKey).catch(report);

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
			if (result === 'wrong' || result === 'missing') {
				wrong.value =
					result === 'wrong'
						? 'access.oldWrong'
						: 'access.oldMissing';
				return;
			}
			secret.value = '';
			notify({
				title: t(
					result === 'done' ? 'access.oldDone' : 'access.hereTitle'
				),
				type: result === 'done' ? 'success' : 'info',
			});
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
		v-if="isHere"
		status="info"
		:title="t('access.hereTitle')"
		data-old-here
	>
		<div class="flex flex-col gap-3">
			<p class="text-pretty">{{ t('access.hereText') }}</p>
			<p v-if="asks.length > 0" class="text-pretty wrap-anywhere">
				{{ t('access.hereAsk', { orgs: listOf(asks) }) }}
			</p>
			<Button
				size="sm"
				variant="soft"
				class="self-start"
				:loading="isTrying"
				@click="tryAgain"
			>
				{{ t('access.hereAgain') }}
			</Button>
		</div>
	</Alert>
	<Alert
		v-if="count > 0 || names.length > 0"
		status="info"
		:title="t('access.oldTitle')"
		data-old-access
	>
		<p v-if="isRefused" role="alert" class="text-pretty">
			{{ t('access.refusedOpen') }}
		</p>
		<AccessCompare
			v-else-if="!isTrusted && userKey"
			:key="userKey.publicKey"
			:public-key="userKey.publicKey"
			is-open
			@accept="accept"
			@refuse="isRefused = true"
		/>
		<form v-else class="flex flex-col gap-3" @submit.prevent="submit">
			<p v-if="count > 0" class="text-pretty">
				{{ t('access.oldText', { n: count }, count) }}
				{{ t('access.oldStays') }}
			</p>
			<p v-if="names.length > 0" class="text-pretty wrap-anywhere">
				{{ t('access.oldOrgs', { orgs: listOf(names) }) }}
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
