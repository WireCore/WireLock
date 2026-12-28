<script lang="ts" setup>
	import {
		computed,
		inject,
		onMounted,
		ref,
		useTemplateRef,
		watch,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { Alert, Button } from '@wirecore/wirelayer-vue';
	import CloudUsage from '@@/components/CloudUsage.vue';
	import DiscardDialog from '@@/components/page/DiscardDialog.vue';
	import { copyText } from '@@/utils/clipboard';
	import { report } from '@@/utils/report';
	import { useItems } from '@@/composables/useItems';
	import { LargeTabsError } from '@@/composables/useTabs';
	import { openPage } from '@@/utils/pages';
	import { StorageError } from '@@/utils/records';
	import { trashBytes } from '@@/utils/trash';

	// Why something could not be saved
	// `dirty`: there is input which closing the popup would lose
	// `vault`: the name of the one where the next try goes
	// `noInput`: nothing was typed or chosen which could stay
	// `entry`: what failed to save is one, which the trash may make room for
	const props = defineProps<{
		error: unknown;
		dirty?: boolean;
		noInput?: boolean;
		vault?: string;
		entry?: boolean;
		entryId?: string;
		// It is a tag, which has no other place
		tag?: boolean;
		// What the user has typed, to copy it if it cannot be saved there any more
		typed?: string;
	}>();

	const { t, locale } = useI18n();
	const { vaults } = useItems();
	const code = computed(() =>
		props.error instanceof StorageError ? props.error.code : undefined
	);
	const largeTabs = computed(() =>
		props.error instanceof LargeTabsError ? props.error.tabs : []
	);
	const message = computed(() => {
		if (code.value === 'itemTooLarge') return 'settings.itemLimit';
		if (code.value === 'tooLarge') return 'storage.tooLarge';
		if (code.value === 'deviceFull') return 'storage.deviceFull';
		if (code.value === 'cycle') return 'folder.cycle';
		if (code.value === 'shared') return 'storage.shared';
		if (code.value === 'right') return 'storage.right';
		if (code.value === 'sealed') return 'access.readOnly';
		if (code.value === 'noAccess') return 'storage.noAccess';
		if (code.value === 'closed') return 'storage.closed';
		if (code.value === 'movedShared')
			return props.tag ? 'storage.turned' : 'storage.movedShared';
		if (code.value === 'onTheWay') return 'storage.onTheWay';
		if (code.value === 'unmerged') return 'storage.unmerged';
		if (code.value === 'changed') return 'storage.changed';
		return props.noInput ? 'storage.failed' : 'entry.saveFailed';
	});
	// The full page provides its own way, which asks about unsaved input
	type Target = 'settings' | 'trash' | undefined;
	const toPage = inject<((view: Target) => void) | null>('toPage', null);
	const asking = ref(false);
	let target: Target;
	const leave = () => void openPage(target);
	function go(view: Target) {
		target = view;
		if (toPage) toPage(view);
		else if (props.dirty) asking.value = true;
		else leave();
	}

	// What the trash holds, if emptying it makes enough room
	const holds = ref<number>();
	const size = computed(() =>
		new Intl.NumberFormat(locale.value, {
			maximumFractionDigits: 1,
		}).format((holds.value ?? 0) / 1024)
	);
	onMounted(() => {
		const { error } = props;
		const missing =
			error instanceof StorageError ? error.missing : undefined;
		if (!props.entry || missing === undefined) return;
		trashBytes(props.entryId).then((bytes) => {
			if (bytes >= missing) holds.value = bytes;
		}, report);
	});

	// Not every browser can tell how full its cloud is
	const used = ref<number>();
	// The forms scroll: a message below the fold would go unseen. Again once it
	// has grown by the usage.
	const box = useTemplateRef<{ $el: HTMLElement }>('box');
	const reveal = () => box.value?.$el.scrollIntoView({ block: 'nearest' });
	onMounted(reveal);
	watch([used, holds], reveal, { flush: 'post' });
	onMounted(() => {
		const { sync } = browser.storage;
		if (code.value !== 'full' || typeof sync.getBytesInUse !== 'function')
			return;
		sync.getBytesInUse(null).then((bytes) => (used.value = bytes), report);
	});
</script>

<template>
	<Alert ref="box" status="danger">
		<div v-if="code === 'full'" class="flex flex-col items-start gap-2">
			<span class="font-semibold">{{ t('storage.full') }}</span>
			<span>{{ t('storage.fullText') }}</span>
			<CloudUsage v-if="used !== undefined" :used="used" class="w-full" />
			<template v-if="holds !== undefined">
				<span>{{ t('trash.holds', { size }) }}</span>
				<Button variant="link" @click="go('trash')">
					{{ t('trash.open') }}
				</Button>
			</template>
			<Button variant="link" @click="go('settings')">
				{{ t('settings.move') }}
			</Button>
		</div>
		<div
			v-else-if="code === 'noVault' && vaults.length === 0"
			class="flex flex-col items-start gap-2"
		>
			<span>{{ t(toPage ? 'vault.noneHere' : 'vault.none') }}</span>
			<Button v-if="!toPage" variant="link" @click="go(undefined)">
				{{ t('page.open') }}
			</Button>
		</div>
		<template v-else-if="code === 'noVault'">
			{{ t('vault.gone') }}
			<template v-if="vault">
				{{ t('vault.nextTry', { name: vault }) }}
			</template>
		</template>
		<div
			v-else-if="
				['right', 'noAccess', 'closed', 'movedShared'].includes(
					code ?? ''
				)
			"
			class="flex flex-col items-start gap-2"
		>
			<span>
				{{ t(message) }}
				<template v-if="code !== 'right' && vault">
					{{ t('vault.nextTry', { name: vault }) }}
				</template>
			</span>
			<Button
				v-if="typed"
				variant="link"
				@click="
					copyText(typed, t('entry.copied'), t('entry.copyFailed'))
				"
			>
				{{ t('storage.copyTyped') }}
			</Button>
		</div>
		<template v-else-if="largeTabs.length > 0">
			{{ t('tabs.tooLarge', { n: largeTabs.length }, largeTabs.length) }}
			<ul class="mt-1 list-disc pl-5">
				<li v-for="tab in largeTabs" :key="tab.id">
					<span class="line-clamp-2 font-semibold wrap-anywhere">
						{{ tab.title }}
					</span>
				</li>
			</ul>
		</template>
		<template v-else>{{ t(message) }}</template>
		<DiscardDialog v-model:open="asking" @discard="leave" />
	</Alert>
</template>
