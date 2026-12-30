<script lang="ts" setup>
	import { computed, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import type { MemberDto, OrgDto } from '@wirelock/client';
	import { fingerprint } from '@wirelock/core';
	import { Alert, Button, Combobox, Field } from '@wirecore/wirelayer-vue';
	import FingerprintLine from './FingerprintLine.vue';
	import { useOrg } from '@@/composables/useOrg';
	import { memberName } from '@@/utils/orgs';
	import type { PublicKey } from '@@/utils/sharedKeys';

	// Chooses a person for a team, and shows their key before
	const props = defineProps<{
		org: OrgDto;
		known: Awaited<ReturnType<ReturnType<typeof useOrg>['look']>>;
		// Whom one can choose
		people: MemberDto[];
		disabled: boolean;
	}>();
	const emit = defineEmits<{
		// With the key which was shown
		add: [person: { id: string; key?: PublicKey }];
		// Another key than the one which is known
		compare: [];
	}>();

	const { t } = useI18n();
	const { warnings } = useOrg();

	const choice = ref<string | null>(null);
	const choices = computed(() =>
		props.people.map((person) => ({
			value: person.id,
			label: memberName(person)!,
			keywords: person.email,
		}))
	);
	// What is shown, and nothing else is what a click means
	const shown = shallowRef<{ id: string; key?: PublicKey; print?: string }>();
	watch(
		[choice, () => props.people],
		async ([id]) => {
			if (shown.value?.id !== id) shown.value = undefined;
			const person = props.people.find((one) => one.id === id);
			if (!person) return;
			if (!person.key) {
				shown.value = { id: person.id };
				return;
			}
			const { keyId, publicKey } = person.key;
			const print = await fingerprint(publicKey);
			if (choice.value === id)
				shown.value = {
					...{ id: person.id, key: { keyId, publicKey }, print },
				};
		},
		{ flush: 'sync' }
	);
	const state = computed(() => {
		if (!shown.value) return undefined;
		const { id, key } = shown.value;
		if (!key) return 'none';
		const isAsked = warnings.value.some(
			(w) =>
				w.org === props.org.id &&
				w.member === id &&
				w.reason === 'changed'
		);
		if (isAsked) return 'changed';
		// Nobody has a pin for themselves
		if (id === props.org.memberId) return 'me';
		return props.known?.stateOf(id, key) ?? 'new';
	});
	const stateText = computed(
		() =>
			({
				none: t('member.stateNone'),
				compared: t('member.stateCompared'),
				seen: t('member.stateSeen'),
				new: t('member.stateNew'),
				me: t('keys.own'),
				changed: '',
			})[state.value ?? 'changed']
	);
	function add() {
		if (!shown.value || state.value === 'changed') return;
		const { id, key } = shown.value;
		choice.value = null;
		emit('add', { id, key });
	}
</script>

<template>
	<div class="flex flex-col gap-3">
		<div class="flex flex-wrap items-end gap-3">
			<Field
				data-who
				class="min-w-0 flex-[1_1_240px]"
				:label="t('team.add')"
			>
				<Combobox
					v-model="choice"
					spellcheck="false"
					:items="choices"
					:empty-text="t('share.nobody')"
					:disabled="disabled"
				/>
			</Field>
			<Button
				type="button"
				variant="outline"
				:disabled="disabled || !shown || state === 'changed'"
				@click="add"
			>
				{{ t('team.addButton') }}
			</Button>
		</div>
		<div v-if="shown" class="flex flex-col gap-2" data-shown>
			<FingerprintLine
				v-if="shown.print"
				:label="t('keys.only')"
				:value="shown.print"
			/>
			<Alert v-if="state === 'changed'" status="warn" role="status">
				{{ t('member.stateChanged') }}
				<template #actions>
					<Button
						size="sm"
						variant="soft"
						type="button"
						@click="emit('compare')"
					>
						{{ t('keys.check') }}
					</Button>
				</template>
			</Alert>
			<p v-else role="status" class="text-muted text-[13px] text-pretty">
				{{ stateText }}
			</p>
		</div>
	</div>
</template>
