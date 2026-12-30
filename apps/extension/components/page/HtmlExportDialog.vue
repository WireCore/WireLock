<script lang="ts" setup>
	import { computed, onUnmounted, ref, shallowRef, watch } from 'vue';
	import { useI18n } from 'vue-i18n';
	import {
		Alert,
		Button,
		Dialog,
		DialogContent,
		Field,
	} from '@wirecore/wirelayer-vue';
	import SecretInput from '@@/components/SecretInput.vue';
	import { useAuth } from '@@/composables/useAuth';
	import { useItems } from '@@/composables/useItems';
	import { useOrg } from '@@/composables/useOrg';
	import { toBookmarksHtml } from '@@/utils/bookmarksHtml';
	import { download } from '@@/utils/download';
	import { normalizeUrl, readable, unreadableOf } from '@@/utils/items';
	import { report } from '@@/utils/report';

	// Exists only while open: no password stays behind
	const open = defineModel<boolean>('open', { required: true });

	const { t } = useI18n();
	const { checkPassword, userKey } = useAuth();
	const { items, tags, vaults, closedVaults: sealed, load } = useItems();
	const { closedVaults } = useOrg();
	// By name, or the beginning of the id
	const closed = shallowRef<string[]>([]);
	watch(
		vaults,
		async () => {
			const shared = await closedVaults().catch(report);
			closed.value = [
				...sealed.value.map((id) => id.slice(0, 8)),
				...(shared ?? []).map(({ name }) => name),
			];
		},
		{ immediate: true }
	);

	// What the file cannot hold
	const missing = computed(() => {
		const notes = items.value.filter((i) => i.type === 'note').length;
		const refused = readable(items.value).filter(
			(i) => i.type === 'bookmark' && !normalizeUrl(i.url)
		).length;
		const unreadable = unreadableOf(items.value).length;
		return [
			notes && t('transfer.noNotes', { n: notes }, notes),
			refused && t('transfer.noAddress', { n: refused }, refused),
			unreadable &&
				t('transfer.noUnreadable', { n: unreadable }, unreadable),
			closed.value.length > 0 &&
				t(
					'transfer.noVaults',
					{ n: closed.value.length, names: closed.value.join(', ') },
					closed.value.length
				),
		]
			.filter(Boolean)
			.join(' ');
	});

	const password = ref('');
	const wrong = ref(false);
	const failed = ref(false);
	const busy = ref(false);

	let gone = false;
	onUnmounted(() => (gone = true));

	async function submit() {
		if (!password.value || busy.value) return;
		wrong.value = failed.value = false;
		busy.value = true;
		try {
			if (!(await checkPassword(password.value))) {
				wrong.value = true;
				return;
			}
			await load();
			// Locked or left meanwhile
			if (gone || !userKey.value) return;
			// Swedish dates are written as YYYY-MM-DD
			const date = new Date().toLocaleDateString('sv');
			download(
				t('transfer.fileName', { date }),
				toBookmarksHtml(
					vaults.value,
					readable(items.value),
					tags.value
				),
				'text/html'
			);
			open.value = false;
		} catch {
			failed.value = true;
		} finally {
			busy.value = false;
		}
	}
</script>

<template>
	<Dialog
		v-model:open="open"
		:close-on-escape="!busy"
		:close-on-interact-outside="false"
	>
		<DialogContent
			:title="t('transfer.exportTitle')"
			:close-label="t('common.close')"
			:closable="!busy"
			size="lg"
		>
			<form class="flex flex-col gap-5" @submit.prevent="submit">
				<Alert status="danger" :title="t('transfer.unprotected')">
					{{ t('transfer.unprotectedText') }}
				</Alert>
				<p v-if="missing" class="text-muted text-pretty">
					{{ missing }}
				</p>
				<Field
					:label="t('transfer.confirm')"
					:error="wrong ? t('unlock.wrong') : undefined"
				>
					<SecretInput
						v-model="password"
						:invalid="wrong"
						data-autofocus
					/>
				</Field>
				<Alert v-if="failed" status="danger">
					{{ t('transfer.exportFailed') }}
				</Alert>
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
						variant="danger"
						:loading="busy"
						:disabled="!password"
					>
						{{ t('transfer.saveFile') }}
					</Button>
				</div>
			</form>
		</DialogContent>
	</Dialog>
</template>
