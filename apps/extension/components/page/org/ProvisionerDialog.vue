<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
	} from '@wirecore/wirelayer-vue';
	import { useServer } from '@@/composables/useServer';
	import { copyText } from '@@/utils/clipboard';
	import { vFocus } from '@@/utils/focus';

	// Shows the access of a provisioner, once, and how to use it
	const props = defineProps<{ access: string }>();
	const emit = defineEmits<{ close: [] }>();

	const { t } = useI18n();
	const { login } = useServer();
	const commands = computed(() =>
		[
			`docker compose run --rm provisioner provision init --server ${login.value?.origin ?? ''} --key-file /data/provisioner.json`,
			'docker compose --profile provisioner up -d provisioner',
		].join('\n')
	);
	const copy = (text: string, done: string) =>
		copyText(text, done, t('recoveryKey.copyFailed'));
</script>

<template>
	<Dialog
		open
		:close-on-interact-outside="false"
		@update:open="!$event && emit('close')"
	>
		<DialogContent
			:title="t('provisioner.setupTitle')"
			:close-label="t('common.close')"
			size="md"
		>
			<div class="flex flex-col gap-5">
				<section class="flex flex-col gap-2">
					<h3 class="font-semibold">
						{{ t('provisioner.copyTitle') }}
					</h3>
					<p class="text-muted text-pretty">
						{{ t('provisioner.once') }}
					</p>
					<code
						class="border-line rounded-md border p-3 font-mono text-[13px] wrap-anywhere"
						role="group"
						:aria-label="t('provisioner.access')"
						data-access
						>{{ props.access }}</code
					>
					<Button
						v-focus
						variant="outline"
						size="sm"
						class="self-start"
						@click="
							copy(props.access, t('provisioner.accessCopied'))
						"
					>
						{{ t('provisioner.copyAccess') }}
					</Button>
				</section>
				<section class="flex flex-col gap-2">
					<h3 class="font-semibold">
						{{ t('provisioner.runTitle') }}
					</h3>
					<p class="text-muted text-pretty">
						{{ t('provisioner.runText') }}
					</p>
					<code
						class="border-line rounded-md border p-3 font-mono text-[13px] wrap-anywhere whitespace-pre-wrap"
						data-commands
						>{{ commands }}</code
					>
					<Button
						variant="outline"
						size="sm"
						class="self-start"
						@click="copy(commands, t('provisioner.commandsCopied'))"
					>
						{{ t('provisioner.copyCommands') }}
					</Button>
				</section>
				<p class="text-pretty">{{ t('provisioner.then') }}</p>
				<Alert status="warn" :title="t('provisioner.can')">
					{{ t('provisioner.canText') }}
				</Alert>
				<Button class="self-end" @click="emit('close')">
					{{ t('provisioner.done') }}
				</Button>
			</div>
		</DialogContent>
	</Dialog>
</template>
