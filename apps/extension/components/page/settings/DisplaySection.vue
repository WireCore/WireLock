<script lang="ts" setup>
	import { computed } from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Field, NativeSelect } from '@wirecore/wirelayer-vue';
	import SettingsSection from './SettingsSection.vue';
	import { useSettings } from '@@/composables/useSettings';
	import {
		colorMode,
		language,
		resolveLanguage,
		type ColorMode,
		type Language,
	} from '@@/utils/preferences';

	const { t } = useI18n();
	const { failed, setting } = useSettings();

	const chosenLanguage = setting<Language>(language, 'system', (value) =>
		language.setValue(value)
	);
	const chosenColors = setting<ColorMode>(colorMode, 'system', (value) =>
		colorMode.setValue(value)
	);

	const names = { de: 'settings.german', en: 'settings.english' };
	const languages = computed(() => [
		{
			value: 'system',
			label: t('settings.browserLanguage', {
				language: t(
					names[resolveLanguage('system', navigator.language)]
				),
			}),
		},
		{ value: 'de', label: t(names.de) },
		{ value: 'en', label: t(names.en) },
	]);
	const colors = computed(() =>
		(['system', 'light', 'dark'] as const).map((value) => ({
			value,
			label: t(`settings.${value}`),
		}))
	);
</script>

<template>
	<SettingsSection :title="t('settings.display')">
		<div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
			<Field :label="t('settings.language')">
				<NativeSelect v-model="chosenLanguage" :items="languages" />
			</Field>
			<Field :label="t('settings.colors')">
				<NativeSelect v-model="chosenColors" :items="colors" />
			</Field>
		</div>
		<Alert v-if="failed" status="danger">{{ t('settings.failed') }}</Alert>
	</SettingsSection>
</template>
