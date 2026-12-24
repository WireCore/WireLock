<script lang="ts" setup>
	import { computed, ref } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Cloud, Monitor } from '@lucide/vue';
	import {
		Alert,
		Button,
		Field,
		PasswordInput,
		RadioCard,
		RadioGroup,
	} from '@wirecore/wirelayer-vue';
	import type { SavingMethod } from '@@/types/items';

	// Steps 1 and 2; nothing is stored before `create`
	const step = defineModel<number>('step', { required: true });
	// `failed`: also why, if it is the full browser cloud
	defineProps<{ busy: boolean; failed?: 'full' | 'other' }>();
	const emit = defineEmits<{
		create: [method: SavingMethod, password: string];
	}>();

	const { t } = useI18n();
	const method = ref<SavingMethod | null>(null);
	const password = ref('');
	const repeat = ref('');

	const match = computed(() => password.value === repeat.value);
	const valid = computed(() => password.value.length >= 8 && match.value);

	function submit() {
		if (valid.value && method.value)
			emit('create', method.value, password.value);
	}
</script>

<template>
	<form
		v-if="step === 0"
		class="flex flex-col gap-6"
		@submit.prevent="method && (step = 1)"
	>
		<div class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ t('setup.locationTitle') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('setup.locationText') }}
			</p>
		</div>
		<RadioGroup
			v-model="method"
			:aria-label="t('setup.location')"
			:columns="1"
		>
			<RadioCard
				value="local"
				:icon="Monitor"
				:title="t('setup.local')"
				:description="t('setup.localText')"
			/>
			<RadioCard
				value="browsercloud"
				:icon="Cloud"
				:title="t('setup.browsercloud')"
				:description="t('setup.browsercloudText')"
			/>
		</RadioGroup>
		<Button type="submit" class="self-start" :disabled="!method">
			{{ t('setup.next') }}
		</Button>
	</form>

	<form v-else class="flex flex-col gap-6" @submit.prevent="submit">
		<div class="flex flex-col gap-1.5">
			<h1 class="text-[26px] font-semibold tracking-tight text-balance">
				{{ t('setup.passwordTitle') }}
			</h1>
			<p class="text-muted text-[15px] text-pretty">
				{{ t('setup.passwordText') }}
			</p>
		</div>
		<div class="flex flex-col gap-4">
			<Field
				:label="t('password.label')"
				:helper-text="t('password.minLength')"
			>
				<PasswordInput
					v-model="password"
					autocomplete="off"
					autofocus
				/>
			</Field>
			<Field
				:label="t('password.repeat')"
				:error="repeat && !match ? t('password.mismatch') : undefined"
				:success="repeat && match ? t('setup.match') : undefined"
			>
				<PasswordInput v-model="repeat" autocomplete="off" />
			</Field>
		</div>
		<Alert status="warn">{{ t('setup.warning') }}</Alert>
		<Alert v-if="failed === 'full'" status="danger">
			<div class="flex flex-col items-start gap-2">
				<span class="font-semibold">{{ t('storage.full') }}</span>
				<span>{{ t('storage.fullText') }}</span>
			</div>
		</Alert>
		<Alert v-else-if="failed" status="danger">
			{{ t('setup.failed') }}
		</Alert>
		<div class="flex gap-2">
			<Button type="submit" :loading="busy" :disabled="!valid">
				{{ t('setup.next') }}
			</Button>
			<Button variant="text" :disabled="busy" @click="step = 0">
				{{ t('setup.back') }}
			</Button>
		</div>
	</form>
</template>
