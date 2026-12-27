<script lang="ts" setup>
	import { computed, inject, onMounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import OrgFailure from './OrgFailure.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { vFocus } from '@@/utils/focus';
	import {
		orgFailureOf,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import type { Offer } from '@@/utils/orgs';
	import { report } from '@@/utils/report';

	// `code`: typed before, at the sign-up. It stays in this dialog only.
	const open = defineModel<boolean>('open', { required: true });
	const props = defineProps<{ code?: string }>();
	const emit = defineEmits<{ joined: [] }>();

	const { t } = useI18n();
	const { readOffer, join, look, orgs, warnings } = useOrg();
	const toPage = inject<((view: 'keys') => void) | null>('toPage', null);

	const code = ref(props.code ?? '');
	const offer = shallowRef<Offer>();
	const joined = ref<string>();
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	async function run(task: () => Promise<void>) {
		if (busy.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			await task();
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, 'join');
		} finally {
			busy.value = false;
		}
	}
	const read = () =>
		run(async () => {
			if (code.value.trim()) offer.value = await readOffer(code.value);
		});
	onMounted(() => {
		if (code.value) void read();
	});

	const submit = () =>
		run(async () => {
			joined.value = await join(code.value);
			code.value = '';
		});
	// To read out, for whoever compares it. The key is made after the sync.
	const own = ref<string>();
	watch([joined, orgs], async ([id]) => {
		if (id) own.value ??= (await look(id).catch(report))?.own;
	});

	// The offer says it, also if no sync has come since
	const isWaiting = computed(
		() => offer.value?.role === 'admin' || !!offer.value?.teamName
	);
	const hasWarning = computed(() =>
		warnings.value.some(({ org }) => org === joined.value)
	);
	const title = computed(() =>
		joined.value
			? t(isWaiting.value ? 'joining.soon' : 'joining.ready')
			: offer.value
				? t('joining.invites', { name: offer.value.orgName })
				: t('org.enterCode')
	);
	function done() {
		open.value = false;
		emit('joined');
	}
	function check() {
		open.value = false;
		toPage?.('keys');
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="title"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
		>
			<div v-if="joined" class="flex flex-col gap-4">
				<template v-if="isWaiting">
					<p v-if="offer?.role === 'admin'" class="text-pretty">
						{{ t('joining.forAdmin') }}
					</p>
					<p v-if="offer?.teamName" class="text-pretty">
						{{ t('joining.forTeam', { team: offer.teamName }) }}
					</p>
				</template>
				<p v-else class="text-pretty">{{ t('joining.forMember') }}</p>
				<FingerprintLine
					v-if="own"
					:label="t('keys.own')"
					:value="own"
				/>
				<p class="text-muted text-pretty">
					{{ t('joining.private') }}
				</p>
				<div
					v-if="hasWarning"
					class="flex flex-wrap items-center gap-3"
				>
					<p class="min-w-0 flex-1">{{ t('joining.check') }}</p>
					<Button size="sm" variant="soft" @click="check">
						{{ t('keys.check') }}
					</Button>
				</div>
				<Button v-focus class="self-end" @click="done">
					{{ t('joining.done') }}
				</Button>
			</div>
			<div v-else-if="offer" class="flex flex-col gap-4">
				<p v-focus tabindex="-1" class="focus:outline-none">
					{{
						t(
							offer.role === 'admin'
								? 'joining.asAdmin'
								: 'joining.asMember'
						)
					}}
				</p>
				<p v-if="offer.teamName" class="text-pretty">
					{{ t('joining.team', { team: offer.teamName }) }}
				</p>
				<div v-if="offer.recovery" class="flex flex-col gap-1">
					<p class="font-semibold">{{ t('joining.recovery') }}</p>
					<p class="text-muted text-pretty">
						{{ t('joining.recoveryText') }}
					</p>
				</div>
				<p v-else class="text-pretty">{{ t('joining.noRecovery') }}</p>
				<p class="text-muted text-pretty">
					{{ t('joining.declineText') }}
				</p>
				<OrgFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:disabled="busy"
						@click="open = false"
					>
						{{ t('joining.decline') }}
					</Button>
					<Button :loading="busy" @click="submit">
						{{ t('joining.accept') }}
					</Button>
				</div>
			</div>
			<form
				v-else
				class="flex flex-col gap-4"
				novalidate
				@submit.prevent="read"
			>
				<p class="text-pretty">{{ t('org.codeText') }}</p>
				<Field
					:label="t('org.code')"
					:error="
						failure?.field === 'invite'
							? t(failure.text)
							: undefined
					"
				>
					<Input
						v-model="code"
						data-autofocus
						class="font-mono"
						autocomplete="off"
						spellcheck="false"
						:invalid="failure?.field === 'invite'"
					/>
				</Field>
				<OrgFailure
					v-if="failure && failure.field !== 'invite'"
					:failure="failure"
				/>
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
						:loading="busy"
						:disabled="!code.trim()"
					>
						{{ t('joining.next') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
