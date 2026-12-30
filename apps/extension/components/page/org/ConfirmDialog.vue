<script lang="ts" setup>
	import { computed, ref, shallowRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Button,
		Dialog,
		DialogContent,
		Field,
		Input,
	} from '@wirecore/wirelayer-vue';
	import OrgFailure from './OrgFailure.vue';
	import FreshFields from '@@/components/FreshFields.vue';
	import { useFresh } from '@@/composables/useFresh';
	import {
		orgFailureOf,
		type Form,
		type OrgFailure as Failure,
	} from '@@/utils/orgFailures';
	import { report } from '@@/utils/report';

	// Says what follows, does it, and asks for the login if the server wants that once
	// more. `word`: what has to be typed before.
	const props = defineProps<{
		title: string;
		texts: string[];
		submit: string;
		danger?: boolean;
		word?: string;
		form?: Form;
		// `accepted`: what the user has seen to stay unsent, see `OrgFailure`
		task: (accepted?: string[]) => Promise<unknown>;
	}>();
	const open = defineModel<boolean>('open', { required: true });
	const emit = defineEmits<{ done: [] }>();

	const { t } = useI18n();
	const fresh = useFresh('fresh.isMaster');
	const typed = ref('');
	// Spaces show as one
	const plain = (text: string) => text.trim().replace(/\s+/g, ' ');
	const valid = computed(
		() =>
			(!props.word || plain(typed.value) === plain(props.word)) &&
			fresh.isFilled()
	);
	const busy = ref(false);
	const failure = shallowRef<Failure>();
	// Shown once: also after the login in between
	let accepted: string[] | undefined;
	async function run() {
		if (busy.value || !valid.value) return;
		busy.value = true;
		failure.value = undefined;
		try {
			if (!(await fresh.run(() => props.task(accepted)))) return;
			// Before it closes: whoever shows it forgets then what it was about
			emit('done');
			open.value = false;
		} catch (error) {
			report(error);
			failure.value = orgFailureOf(error, props.form);
			accepted = failure.value.unsent ?? accepted;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		role="alertdialog"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="title"
			:close-label="t('common.close')"
			:closable="!busy"
			size="md"
			class="wrap-anywhere"
		>
			<form class="flex flex-col gap-4" @submit.prevent="run">
				<p v-for="text in texts" :key="text" class="text-pretty">
					{{ text }}
				</p>
				<slot :failure="failure" />
				<Field v-if="word" :label="t('reset.confirm', { word })">
					<Input
						v-model="typed"
						data-autofocus
						autocomplete="off"
						spellcheck="false"
					/>
				</Field>
				<FreshFields :fresh="fresh" :invalid="!valid" />
				<OrgFailure v-if="failure" :failure="failure" />
				<div class="flex flex-wrap justify-end gap-2">
					<Button
						variant="text"
						:data-autofocus="word ? undefined : ''"
						@click="!busy && (open = false)"
					>
						{{ t('common.cancel') }}
					</Button>
					<Button
						type="submit"
						:variant="danger ? 'danger' : undefined"
						:loading="busy"
						:disabled="!valid"
					>
						{{ props.submit }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
