<script lang="ts" setup>
	// What is left if the own membership key does not open after a recovery: to ask the
	// admins of this organisation again, or to give it up
	import { computed, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { fingerprint } from '@wirelock/core';
	import type { OrgDto } from '@wirelock/client';
	import { Button } from '@wirecore/wirelayer-vue';
	import ConfirmDialog from './ConfirmDialog.vue';
	import FingerprintLine from './FingerprintLine.vue';
	import OrgFailure from './OrgFailure.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useOrg } from '@@/composables/useOrg';
	import { useServer } from '@@/composables/useServer';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';
	import { notify } from '@@/utils/toast';

	const props = defineProps<{ org: OrgDto; onGone: () => void }>();

	const { t } = useI18n();
	const { userKey } = useAuth();
	const { status } = useServer();
	const { askAgain, giveUpKey } = useOrg();

	const isAsked = computed(() =>
		status.value.recovery?.requests.some(({ org }) => org === props.org.id)
	);
	// The admin sees that of the user key, which is the one of the open account
	const print = ref<string>();
	void fingerprint(userKey.value?.publicKey ?? '').then(
		(made) => (print.value = made),
		report
	);

	const busy = ref(false);
	const failure = shallowRef<Failure>();
	async function ask() {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await askAgain(props.org.id);
			notify({ title: t('access.askedAgain'), type: 'success' });
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
	const givingUp = ref(false);
	async function giveUp() {
		await giveUpKey(props.org.id);
		notify({ title: t('access.givenUp'), type: 'success' });
		props.onGone();
	}
</script>

<template>
	<template v-if="isAsked">
		<p class="text-pretty">{{ t('access.isAsked') }}</p>
		<FingerprintLine
			v-if="print"
			:label="t('access.userPrint')"
			:value="print"
		/>
	</template>
	<OrgFailure v-if="failure" :failure="failure" />
	<div class="flex flex-wrap gap-2">
		<Button
			v-if="!isAsked && org.recovery"
			size="sm"
			variant="outline"
			:loading="busy"
			:aria-label="t('access.askOf', { org: org.name })"
			@click="ask"
		>
			{{ t('access.ask') }}
		</Button>
		<Button
			size="sm"
			variant="text"
			class="text-danger"
			:aria-label="t('access.giveUpOf', { org: org.name })"
			@click="givingUp = true"
		>
			{{ t('access.giveUp') }}
		</Button>
	</div>
	<ConfirmDialog
		v-if="givingUp"
		v-model:open="givingUp"
		:title="t('access.giveUpTitle', { org: org.name })"
		:texts="[t('access.giveUpText'), t('access.giveUpLast')]"
		:submit="t('access.giveUp')"
		danger
		:task="giveUp"
	/>
</template>
