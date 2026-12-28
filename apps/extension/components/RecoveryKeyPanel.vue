<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Checkbox,
		DownloadTrigger,
	} from '@wirecore/wirelayer-vue';
	import { useAuth } from '@@/composables/useAuth';

	// `replaced`: this page knows that the key replaced an older one.
	// `resumed`: the page did not run the setup itself, so there may be one.
	const props = defineProps<{
		recoveryKey: string;
		replaced?: boolean;
		resumed?: boolean;
		// For a key which is not in use yet: what the button does then, and says
		task?: () => Promise<unknown>;
		submit?: string;
	}>();

	const { t, locale } = useI18n();
	const { acknowledgeRecoveryKey } = useAuth();

	const groups = computed(() => props.recoveryKey.split('-'));
	const stored = ref(false);
	const copied = ref(false);
	const error = ref('');
	const busy = ref(false);

	async function copy() {
		error.value = '';
		try {
			await navigator.clipboard.writeText(props.recoveryKey);
			copied.value = true;
			setTimeout(() => (copied.value = false), 2000);
		} catch {
			error.value = 'recoveryKey.copyFailed';
		}
	}

	const file = () =>
		t('recoveryKey.file', {
			key: props.recoveryKey,
			date: new Date().toLocaleDateString(locale.value),
		});

	const print = () => window.print();

	async function acknowledge() {
		if (busy.value) return;
		error.value = '';
		busy.value = true;
		try {
			await (props.task ?? acknowledgeRecoveryKey)();
		} catch {
			// If the page locked meanwhile, the unlock screen replaces this one
			error.value = 'recoveryKey.failed';
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<div class="flex flex-col gap-6">
		<div class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ t(replaced ? 'recoveryKey.newTitle' : 'recoveryKey.title') }}
			</h1>
			<p v-if="!replaced" class="text-muted text-[15px] text-pretty">
				{{ t('recoveryKey.text') }}
			</p>
		</div>
		<div
			role="group"
			:aria-label="t('recover.key')"
			data-print
			class="bg-bg-2 grid grid-cols-4 gap-x-2 gap-y-3.5 rounded-xl px-4 py-5 text-center font-mono text-xl font-medium"
		>
			<span v-for="(group, index) in groups" :key="index">{{
				group
			}}</span>
		</div>
		<div class="flex flex-wrap gap-2">
			<Button variant="secondary" @click="copy">
				{{ t(copied ? 'recoveryKey.copied' : 'recoveryKey.copy') }}
			</Button>
			<DownloadTrigger
				variant="secondary"
				file-name="WireLock-Recovery-Key.txt"
				:data="file"
			>
				{{ t('recoveryKey.save') }}
			</DownloadTrigger>
			<Button variant="secondary" @click="print">
				{{ t('recoveryKey.print') }}
			</Button>
		</div>
		<p v-if="replaced" class="text-muted text-pretty">
			{{ t('recoveryKey.newText') }}
		</p>
		<p v-if="!replaced && resumed" class="text-pretty">
			{{ t('recoveryKey.onlyThis') }}
		</p>
		<slot />
		<Checkbox v-if="!replaced" v-model:checked="stored">
			{{ t('recoveryKey.stored') }}
		</Checkbox>
		<Alert v-if="error" status="danger">{{ t(error) }}</Alert>
		<Button
			:class="replaced ? 'self-end' : 'self-start'"
			:loading="busy"
			:disabled="!replaced && !stored"
			@click="acknowledge"
		>
			{{
				submit ?? t(replaced ? 'recoveryKey.done' : 'recoveryKey.open')
			}}
		</Button>
	</div>
</template>
