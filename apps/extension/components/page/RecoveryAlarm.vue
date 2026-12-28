<script lang="ts" setup>
	// Somebody has asked for a new access to this account. Whoever is here knows the old
	// master password, and can stop it.
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import OrgFailure from './org/OrgFailure.vue';
	import { useRecovery } from '@@/composables/useRecovery';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';

	const { t, locale } = useI18n();
	const { start, alarm, stop } = useRecovery();
	onMounted(start);

	const texts = computed(() => {
		if (!alarm.value) return undefined;
		const { since, isOwn, orgs } = alarm.value;
		const date = new Date(since).toLocaleString(locale.value, {
			dateStyle: 'long',
			timeStyle: 'short',
		});
		const names = new Intl.ListFormat(locale.value).format(orgs);
		return {
			title: t(isOwn ? 'access.alarmMine' : 'access.alarm'),
			when:
				orgs.length > 0
					? t('access.alarmWhen', { date, orgs: names })
					: t('access.alarmNoOne', { date }),
			text: t(isOwn ? 'access.alarmMineText' : 'access.alarmText'),
			stop: t(isOwn ? 'access.stopMine' : 'access.stop'),
		};
	});

	const busy = ref(false);
	const failure = shallowRef<Failure>();
	// Whether it was another's, for what to do next
	const stopped = ref<'own' | 'other'>();
	const done = useTemplateRef<HTMLElement>('done');
	async function submit() {
		if (busy.value || !alarm.value) return;
		const { isOwn } = alarm.value;
		busy.value = true;
		failure.value = undefined;
		try {
			await stop();
			stopped.value = isOwn ? 'own' : 'other';
			await nextTick();
			done.value?.focus();
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error);
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Alert v-if="texts" status="warn" :title="texts.title" data-alarm>
		<div class="flex flex-col gap-3">
			<p class="text-pretty wrap-anywhere">{{ texts.when }}</p>
			<p class="text-pretty">{{ texts.text }}</p>
			<OrgFailure v-if="failure" :failure="failure" />
			<Button
				size="sm"
				class="self-start"
				:loading="busy"
				@click="submit"
			>
				{{ texts.stop }}
			</Button>
		</div>
	</Alert>
	<Alert v-else-if="stopped" status="success">
		<div
			ref="done"
			tabindex="-1"
			class="flex flex-col gap-2 focus:outline-none"
		>
			<p>{{ t('access.stopped') }}</p>
			<p v-if="stopped === 'other'" class="text-pretty">
				{{ t('access.stoppedTodo') }}
			</p>
		</div>
	</Alert>
</template>
