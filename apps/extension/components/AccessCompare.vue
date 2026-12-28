<script lang="ts" setup>
	// Before a new access counts here which another device has made: whoever works with the
	// server can invent one. So the user looks at that device first.
	import { onMounted, ref, useTemplateRef } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button, Checkbox } from '@wirecore/wirelayer-vue';
	import { fingerprint } from '@wirelock/core';
	import FingerprintLine from './page/org/FingerprintLine.vue';
	import { report } from '@@/utils/report';

	// `publicKey`: of the new access. `isOpen`: it is in use here already, and only the old
	// one is still missing.
	const props = defineProps<{
		publicKey: string;
		isOpen?: boolean;
		busy?: boolean;
	}>();
	const emit = defineEmits<{ accept: []; refuse: [] }>();

	const { t } = useI18n();
	const print = ref<string>();
	fingerprint(props.publicKey).then((made) => (print.value = made), report);

	const isSame = ref(false);
	const heading = useTemplateRef<HTMLElement>('heading');
	onMounted(() => !props.isOpen && heading.value?.focus());
</script>

<template>
	<div class="flex flex-col gap-4" data-compare>
		<h2
			ref="heading"
			tabindex="-1"
			class="text-lg font-semibold tracking-tight text-balance focus:outline-none"
		>
			{{ t('access.compareTitle') }}
		</h2>
		<p class="text-pretty">{{ t('access.compareText') }}</p>
		<FingerprintLine
			v-if="print"
			:label="t('access.comparePrint')"
			:value="print"
		/>
		<Alert status="warn">{{ t('access.compareWarning') }}</Alert>
		<Checkbox
			:checked="isSame"
			:disabled="!print"
			@update:checked="isSame = $event === true"
		>
			{{ t('access.compareSame') }}
		</Checkbox>
		<p class="text-muted text-[13px] text-pretty">
			{{ t('access.compareGone') }}
		</p>
		<div class="flex flex-wrap gap-2">
			<Button :disabled="!isSame" :loading="busy" @click="emit('accept')">
				{{ t(isOpen ? 'access.next' : 'access.take') }}
			</Button>
			<Button variant="text" :disabled="busy" @click="emit('refuse')">
				{{ t('access.notMine') }}
			</Button>
		</div>
	</div>
</template>
