<script lang="ts" setup>
	// Opens what is still sealed to the user key from before a recovery
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
	} from 'vue';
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
	import { useServer } from '@@/composables/useServer';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import type { OldAnswer, OldQuestion } from '@@/utils/recovery';
	import { report } from '@@/utils/report';
	import { syncInUse } from '@@/utils/syncRunner';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{ opened: [] }>();

	const { t, locale } = useI18n();
	const { userKey } = useAuth();
	const { login } = useServer();
	const { lockedVaults, closedVaults } = useItems();
	const { orgs, warnings } = useOrg();
	const { start, restore, isTrusted, trust, isHeld, missing } = useRecovery();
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
		() =>
			lockedVaults.value.length > count.value &&
			count.value + missing.value.length === 0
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
	// This device has never had the old key: nothing is taken over before the answer
	const question = shallowRef<OldQuestion>();
	const heading = useTemplateRef<HTMLElement>('heading');
	const input = useTemplateRef<{ focus(): void }>('input');
	let answers: OldAnswer[] = [];
	function leaveQuestion() {
		question.value = undefined;
		answers = [];
	}
	function answer(isMine: boolean) {
		const { publicKey, seen } = question.value!;
		answers = [...answers, { publicKey, seen, isMine }];
		return submit();
	}
	async function submit() {
		if (busy.value || !secret.value.trim()) return;
		busy.value = true;
		wrong.value = '';
		failure.value = undefined;
		try {
			const result = await restore(secret.value, answers);
			if (typeof result === 'object') {
				question.value = result;
				await nextTick();
				heading.value?.focus();
				return;
			}
			leaveQuestion();
			if (result !== 'done' && result !== 'here') {
				wrong.value = new Map([
					['wrong', 'access.oldWrong'],
					['missing', 'access.oldMissing'],
					['refused', 'access.askRefused'],
					['nothing', 'access.oldNothing'],
					['more', 'access.oldMore'],
				]).get(result)!;
				await nextTick();
				input.value?.focus();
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
			leaveQuestion();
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
		v-if="count + missing.length + names.length > 0"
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
		<div v-else-if="question" class="flex flex-col gap-3" data-old-question>
			<h3
				ref="heading"
				tabindex="-1"
				class="font-semibold focus:outline-none"
			>
				{{ t('access.askTitle') }}
			</h3>
			<p class="text-pretty">{{ t('access.askText') }}</p>
			<ul class="list-disc ps-5">
				<li
					v-for="({ name, size, titles }, i) in question.vaults"
					:key="i"
					class="wrap-anywhere"
				>
					{{
						t(
							size > 0 ? 'access.askVault' : 'access.askEmpty',
							{ name: name || t('access.askNoName'), n: size },
							size
						)
					}}
					<ul v-if="titles.length > 0" class="text-muted">
						<li
							v-for="(title, n) in titles"
							:key="n"
							class="truncate"
						>
							{{ title }}
						</li>
					</ul>
				</li>
			</ul>
			<p class="text-pretty">{{ t('access.askWarning') }}</p>
			<div class="flex flex-wrap gap-2">
				<Button size="sm" :loading="busy" @click="answer(true)">
					{{ t('access.askYes') }}
				</Button>
				<Button
					size="sm"
					variant="text"
					:disabled="busy"
					@click="answer(false)"
				>
					{{ t('access.askNo') }}
				</Button>
			</div>
		</div>
		<form v-else class="flex flex-col gap-3" @submit.prevent="submit">
			<p v-if="count > 0" class="text-pretty">
				{{ t('access.oldText', { n: count }, count) }}
				{{ t('access.oldStays') }}
			</p>
			<p v-else-if="missing.length > 0" class="text-pretty">
				{{
					t(
						'access.missingText',
						{ n: missing.length },
						missing.length
					)
				}}
			</p>
			<p v-if="names.length > 0" class="text-pretty wrap-anywhere">
				{{ t('access.oldOrgs', { orgs: listOf(names) }) }}
			</p>
			<Field
				:label="t('access.oldSecret')"
				:helper-text="login?.cloud ? undefined : t('password.notLogin')"
				:error="wrong ? t(wrong) : undefined"
			>
				<PasswordInput
					ref="input"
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
