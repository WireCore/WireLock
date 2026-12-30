<script lang="ts" setup>
	import {
		computed,
		nextTick,
		onMounted,
		ref,
		shallowRef,
		useTemplateRef,
	} from 'vue';
	import { useI18n } from 'vue-i18n';
	import { ApiError } from '@wirelock/client';
	import { ArrowLeft, Plus } from '@lucide/vue';
	import {
		Badge,
		Button,
		Field,
		IconButton,
		Input,
	} from '@wirecore/wirelayer-vue';
	import ServerFailure from './server/ServerFailure.vue';
	import { useServer } from '@@/composables/useServer';
	import {
		createInvite,
		listInvites,
		removeInvite,
		type Invite,
	} from '@@/utils/account';
	import { copyText } from '@@/utils/clipboard';
	import { report } from '@@/utils/report';
	import { hostOf } from '@@/utils/server';
	import { failureOf, type Failure } from '@@/utils/serverErrors';
	import { notify } from '@@/utils/toast';

	const emit = defineEmits<{
		// Back, or this user is no admin
		leave: [];
	}>();

	const { t, locale } = useI18n();
	const { login, start } = useServer();
	const origin = ref('');

	const invites = shallowRef<Invite[]>();
	const email = ref('');
	const failure = shallowRef<Failure>();
	// The id of the one which is taken back, or `new`
	const busy = ref<string>();

	const root = useTemplateRef<HTMLElement>('root');
	async function focus(selector: string) {
		await nextTick();
		(
			root.value?.querySelector<HTMLElement>(selector) ??
			root.value?.querySelector('h1')
		)?.focus();
	}

	function fail(error: unknown) {
		if (error instanceof ApiError && error.code === 'A-NATR') emit('leave');
		else if (failureOf(error).text === 'fresh.changed')
			failure.value = { text: 'invites.changed' };
		else failure.value = failureOf(error);
	}
	async function load() {
		try {
			invites.value = await listInvites(origin.value);
		} catch (error) {
			fail(error);
		}
	}
	onMounted(async () => {
		// The page may open with this view
		await start().catch(report);
		origin.value = login.value?.origin ?? '';
		await load();
	});
	async function retry() {
		failure.value = undefined;
		origin.value = login.value?.origin ?? '';
		await load();
		if (!failure.value) await focus('h1');
	}

	async function run(id: string, task: () => Promise<void>) {
		if (busy.value) return;
		busy.value = id;
		failure.value = undefined;
		try {
			await task();
		} catch (error) {
			// Without an answer it may have happened
			invites.value = await listInvites(origin.value).catch(
				() => invites.value
			);
			fail(error);
		} finally {
			busy.value = undefined;
		}
	}

	const add = () => {
		const sent = email.value.trim();
		return run('new', async () => {
			const invite = await createInvite(origin.value, sent || undefined);
			email.value = '';
			invites.value = [invite, ...(invites.value ?? [])];
			await focus(`[data-invite="${CSS.escape(invite.id)}"] button`);
			notify({ title: t('invites.created'), type: 'success' });
		});
	};
	const remove = ({ id }: Invite) =>
		run(id, async () => {
			await removeInvite(origin.value, id).catch((error: unknown) => {
				// Used or taken back meanwhile: the list says which
				if (!(error instanceof ApiError && error.code === 'NF'))
					throw error;
			});
			const list = sorted.value ?? [];
			const at = list.findIndex((i) => i.id === id);
			const next = list[at + 1] ?? list[at - 1];
			invites.value = await listInvites(origin.value).catch(() =>
				list.filter((i) => i.id !== id)
			);
			await focus(`[data-invite="${CSS.escape(next?.id ?? '')}"] button`);
		});

	const day = (date: string) =>
		new Date(date).toLocaleDateString(locale.value, { dateStyle: 'long' });
	const isExpired = ({ expiresAt }: Invite) =>
		new Date(expiresAt).getTime() <= Date.now();
	// What still counts comes first
	const sorted = computed(() => {
		const isOver = (i: Invite) => Number(!!i.usedAt || isExpired(i));
		return invites.value?.toSorted((a, b) => isOver(a) - isOver(b));
	});
	const copy = ({ code }: Invite) =>
		copyText(code, t('recoveryKey.copied'), t('recoveryKey.copyFailed'));
</script>

<template>
	<section
		ref="root"
		:aria-label="t('invites.title')"
		class="mx-auto flex w-full max-w-[864px] flex-col gap-7 px-8 py-10 max-[760px]:px-4"
	>
		<div class="flex flex-col gap-1.5">
			<div class="flex items-center gap-2">
				<IconButton
					:icon="ArrowLeft"
					:label="t('invites.back')"
					variant="text"
					size="sm"
					@click="emit('leave')"
				/>
				<h1
					tabindex="-1"
					class="text-[26px] leading-tight font-semibold tracking-tight focus:outline-none"
				>
					{{ t('invites.title') }}
				</h1>
			</div>
			<p
				class="text-muted max-w-[620px] text-[15px] text-pretty wrap-anywhere"
			>
				{{ t('invites.text', { host: hostOf(origin) }) }}
			</p>
		</div>

		<form
			class="flex max-w-[620px] flex-wrap items-start gap-3"
			novalidate
			@submit.prevent="add"
		>
			<Field
				class="min-w-0 flex-[1_1_260px]"
				:label="t('invites.email')"
				:helper-text="t('invites.emailHint')"
				:error="
					failure?.field === 'email' ? t(failure.text) : undefined
				"
			>
				<Input
					v-model="email"
					type="email"
					autocomplete="off"
					spellcheck="false"
					:invalid="failure?.field === 'email'"
				/>
			</Field>
			<Button
				type="submit"
				class="mt-6 max-[460px]:mt-0"
				:leading-icon="Plus"
				:loading="busy === 'new'"
			>
				{{ t('invites.create') }}
			</Button>
		</form>

		<ServerFailure
			v-if="failure && failure.field !== 'email'"
			:failure="{ ...failure, host: hostOf(origin) }"
		>
			<Button size="sm" variant="secondary" @click="retry">
				{{ t('server.retry') }}
			</Button>
		</ServerFailure>

		<p v-if="!invites && !failure" role="status" class="text-muted">
			{{ t('loading') }}
		</p>
		<p v-else-if="invites?.length === 0" class="text-muted">
			{{ t('invites.none') }}
		</p>
		<div v-else-if="invites" class="relative overflow-x-auto">
			<table class="w-full min-w-[640px] text-left">
				<thead class="text-muted text-[13px]">
					<tr class="border-line border-b">
						<th scope="col" class="py-2 pr-4 font-medium">
							{{ t('invites.code') }}
						</th>
						<th scope="col" class="py-2 pr-4 font-medium">
							{{ t('invites.for') }}
						</th>
						<th scope="col" class="py-2 pr-4 font-medium">
							{{ t('invites.until') }}
						</th>
						<th scope="col" class="py-2">
							<span class="sr-only">
								{{ t('invites.actions') }}
							</span>
						</th>
					</tr>
				</thead>
				<tbody>
					<tr
						v-for="invite in sorted"
						:key="invite.id"
						:data-invite="invite.id"
						class="border-line border-b"
					>
						<td class="py-2.5 pr-4">
							<code
								class="font-mono whitespace-nowrap"
								:class="{
									'text-muted':
										invite.usedAt || isExpired(invite),
								}"
								>{{ invite.code }}</code
							>
						</td>
						<td class="py-2.5 pr-4 wrap-anywhere">
							<template v-if="invite.email">
								{{ invite.email }}
							</template>
							<span v-else class="text-muted">
								{{ t('invites.anyone') }}
							</span>
						</td>
						<td class="py-2.5 pr-4 whitespace-nowrap">
							<Badge v-if="invite.usedAt">
								{{ t('invites.used') }}
							</Badge>
							<Badge v-else-if="isExpired(invite)" variant="warn">
								{{ t('invites.expired') }}
							</Badge>
							<template v-else>
								{{ day(invite.expiresAt) }}
							</template>
						</td>
						<td class="py-1.5 text-right whitespace-nowrap">
							<Button
								v-if="!invite.usedAt && !isExpired(invite)"
								variant="text"
								size="sm"
								:aria-label="
									t('invites.copyOf', { code: invite.code })
								"
								@click="copy(invite)"
							>
								{{ t('recoveryKey.copy') }}
							</Button>
							<Button
								v-if="!invite.usedAt"
								variant="text"
								size="sm"
								class="text-danger"
								:loading="busy === invite.id"
								:aria-label="
									t('invites.removeOf', { code: invite.code })
								"
								@click="remove(invite)"
							>
								{{ t('invites.remove') }}
							</Button>
						</td>
					</tr>
				</tbody>
			</table>
		</div>
	</section>
</template>
