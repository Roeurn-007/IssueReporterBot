<script setup>
import { ref } from 'vue';
import { Bot, Eye, EyeOff, RefreshCw, Trash2 } from 'lucide-vue-next';
import { apiFetch, getAuthFileUrl } from '../api';
import LiveClockBadge from './LiveClockBadge.vue';
import ManualIngestForm from './ManualIngestForm.vue';

defineProps({
  botStatus: { type: Object, required: true },
  botStatusLabel: { type: String, default: 'Standby' },
  botStatusBadgeClass: { type: String, default: '' },
  groups: { type: Array, default: () => [] },
  settings: { type: Object, default: () => ({}) },
  currentClock: { type: String, default: '' },
  pendingDeletes: { type: Array, default: () => [] },
});

const emit = defineEmits([
  'update:botStatus',
  'reload-telegram',
  'refresh-view',
  'notify',
  'ask-confirm',
  'schedule-delete',
]);

const botTokenInput = ref('');
const showBotToken = ref(false);
const reconnectingBot = ref(false);
const newGroup = ref({ chatId: '', title: '' });
const revealedGroupIds = ref({});

async function saveBotToken() {
  if (!botTokenInput.value.trim()) {
    emit('ask-confirm', {
      title: 'Disconnect Bot?',
      message: 'Saving an empty token will disconnect the Telegram bot and put it in Standby mode.',
      confirmLabel: 'Put in Standby',
      variant: 'warning',
      onConfirm: async () => {
        try {
          const res = await apiFetch('/telegram/token', {
            method: 'POST',
            body: JSON.stringify({ token: '' }),
          });
          emit('update:botStatus', res.bot);
          emit('notify', `Telegram bot status: ${res.bot.status}`);
        } catch (err) {
          emit('notify', err.message || 'Failed to update bot token', 'error');
        }
      },
    });
    return;
  }
  try {
    const res = await apiFetch('/telegram/token', {
      method: 'POST',
      body: JSON.stringify({ token: botTokenInput.value }),
    });
    emit('update:botStatus', res.bot);
    botTokenInput.value = '';
    emit('notify', `Telegram bot status: ${res.bot.status}`);
  } catch (err) {
    emit('notify', err.message || 'Failed to update bot token', 'error');
  }
}

async function reconnectBot() {
  reconnectingBot.value = true;
  try {
    const res = await apiFetch('/telegram/reconnect', { method: 'POST' });
    emit('update:botStatus', res.bot);
    emit('notify', `Telegram bot status: ${res.bot.status}`);
  } catch (err) {
    emit('notify', err.message || 'Failed to reconnect bot', 'error');
  } finally {
    reconnectingBot.value = false;
  }
}

async function addGroup() {
  if (!newGroup.value.chatId || !newGroup.value.title) {
    emit('notify', 'Both Group Chat ID and Group Name are required', 'error');
    return;
  }
  try {
    await apiFetch('/telegram/groups', { method: 'POST', body: JSON.stringify(newGroup.value) });
    newGroup.value = { chatId: '', title: '' };
    emit('notify', 'Telegram group added');
    emit('reload-telegram');
  } catch (err) {
    emit('notify', err.message || 'Failed to add Telegram group', 'error');
  }
}

async function toggleGroup(grp) {
  try {
    await apiFetch(`/telegram/groups/${grp.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ isEnabled: !grp.is_enabled }),
    });
    emit('notify', `${grp.title} ${grp.is_enabled ? 'disabled' : 'enabled'}`);
    emit('reload-telegram');
  } catch (err) {
    emit('notify', err.message || 'Failed to update group', 'error');
  }
}

function removeGroup(grp) {
  emit('ask-confirm', {
    title: 'Remove Telegram Group',
    message: `Remove "${grp.title}" (${grp.chat_id}) from authorized groups? You will have 5 seconds to undo.`,
    confirmLabel: 'Remove Group',
    variant: 'danger',
    onConfirm: () => {
      emit('schedule-delete', {
        kind: 'group',
        targetId: grp.id,
        label: grp.title,
        onCommit: async () => {
          await apiFetch(`/telegram/groups/${grp.id}`, { method: 'DELETE' });
          emit('reload-telegram');
        },
      });
    },
  });
}

async function authorizeFromEvent(evt) {
  if (!evt?.chatId) return;
  try {
    await apiFetch('/telegram/groups', {
      method: 'POST',
      body: JSON.stringify({ chatId: String(evt.chatId), title: evt.groupTitle || `Group ${evt.chatId}` }),
    });
    emit('notify', `Authorized "${evt.groupTitle || evt.chatId}" for collection`);
    emit('reload-telegram');
  } catch (err) {
    emit('notify', err.message || 'Failed to authorize group', 'error');
  }
}
</script>

<template>
  <section class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-2xl font-bold text-slate-900">Telegram Bot &amp; Groups</h2>
        <p class="text-sm text-slate-500">Connect your Telegram bot and choose which support groups it monitors.</p>
      </div>
      <LiveClockBadge :clock="currentClock" :timezone="settings.timezone" />
    </div>

    <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-4">
        <div class="flex items-center gap-3.5">
          <img v-if="botStatus.hasAvatar" :src="getAuthFileUrl(`/telegram/avatar?v=${encodeURIComponent(botStatus.startedAt || '')}`)" alt="Bot Avatar" class="h-12 w-12 rounded-full border border-slate-200 object-cover shadow-sm" />
          <div v-else class="flex h-12 w-12 items-center justify-center rounded-full bg-blue-100 text-blue-700">
            <Bot class="h-6 w-6" />
          </div>
          <div>
            <div class="flex items-center gap-2">
              <h3 class="text-base font-semibold text-slate-900">{{ botStatus.displayName || 'Telegram Bot' }}</h3>
              <span :class="botStatusBadgeClass" class="rounded-full px-2.5 py-0.5 text-xs font-semibold">
                {{ botStatusLabel }}
              </span>
              <span v-if="botStatus.status === 'running' && botStatus.mode" class="rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700">
                {{ botStatus.mode === 'webhook' ? 'Webhook' : 'Polling' }}
              </span>
            </div>
            <p class="text-xs text-slate-500">
              <span v-if="botStatus.username">@{{ botStatus.username }}</span>
              <span v-else>No bot connected</span>
              <span v-if="botStatus.lastError" class="text-rose-600"> — {{ botStatus.lastError }}</span>
            </p>
          </div>
        </div>
        <button
          v-if="botStatus.tokenConfigured"
          @click="reconnectBot"
          :disabled="reconnectingBot"
          class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
        >
          <RefreshCw :class="{ 'animate-spin': reconnectingBot }" class="h-3.5 w-3.5" />
          <span>{{ reconnectingBot ? 'Reconnecting...' : 'Reconnect Bot' }}</span>
        </button>
      </div>
      <div class="flex flex-wrap gap-3">
        <div class="relative flex-1 min-w-[260px]">
          <input v-model="botTokenInput" :type="showBotToken ? 'text' : 'password'" placeholder="Paste Telegram Bot Token (from @BotFather) when ready..." class="w-full rounded-lg border border-slate-300 py-2 pl-3 pr-10 text-sm" />
          <button type="button" @click="showBotToken = !showBotToken" class="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600" title="Show or hide token">
            <component :is="showBotToken ? EyeOff : Eye" class="h-4 w-4" />
          </button>
        </div>
        <button @click="saveBotToken" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800">
          Save &amp; Connect Bot
        </button>
      </div>
    </div>

    <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
      <h3 class="text-base font-semibold text-slate-900">Authorized Telegram Groups</h3>
      <div class="flex flex-wrap gap-3">
        <input v-model="newGroup.chatId" placeholder="Group Chat ID (e.g. -1001234567890)" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <input v-model="newGroup.title" placeholder="Group Name (e.g. ERP Support)" class="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <button @click="addGroup" class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">Add Group</button>
      </div>

      <table class="min-w-full divide-y divide-slate-200 text-sm">
        <thead class="bg-slate-50 text-xs text-slate-500">
          <tr>
            <th class="px-3 py-2 text-left">Chat ID</th>
            <th class="px-3 py-2 text-left">Group Name</th>
            <th class="px-3 py-2 text-left">Status</th>
            <th class="px-3 py-2 text-left">Last Message</th>
            <th class="px-3 py-2 text-right">Actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          <tr v-for="grp in groups.filter((g) => !pendingDeletes.some((d) => d.kind === 'group' && d.targetId === g.id))" :key="grp.id">
            <td class="px-3 py-2 font-mono text-xs">
              <div class="inline-flex items-center gap-2">
                <span>{{ revealedGroupIds[grp.id] ? grp.chat_id : '•••••••••••••' }}</span>
                <button type="button" @click="revealedGroupIds[grp.id] = !revealedGroupIds[grp.id]" class="text-slate-400 hover:text-slate-600" title="Show or hide Chat ID">
                  <component :is="revealedGroupIds[grp.id] ? EyeOff : Eye" class="h-3.5 w-3.5" />
                </button>
              </div>
            </td>
            <td class="px-3 py-2 font-medium">{{ grp.title }}</td>
            <td class="px-3 py-2">
              <button @click="toggleGroup(grp)" :class="grp.is_enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'" class="rounded-full px-2.5 py-0.5 text-xs font-medium">
                {{ grp.is_enabled ? 'Enabled' : 'Disabled' }}
              </button>
            </td>
            <td class="px-3 py-2 text-xs text-slate-500">{{ grp.last_message_at || '-' }}</td>
            <td class="px-3 py-2 text-right">
              <button @click="removeGroup(grp)" class="text-rose-600 hover:text-rose-800"><Trash2 class="h-4 w-4" /></button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-3">
      <div>
        <h3 class="text-base font-semibold text-slate-900">Recent Incoming Telegram Activity</h3>
        <p class="text-xs text-slate-500">Live diagnostics showing collected messages or why an incoming message was skipped.</p>
      </div>
      <div v-if="!botStatus.recentEvents || botStatus.recentEvents.length === 0" class="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-400">
        No incoming Telegram events recorded since the server started.
      </div>
      <div v-else class="divide-y divide-slate-100 rounded-lg border border-slate-200">
        <div v-for="evt in botStatus.recentEvents" :key="evt.id" class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <span :class="evt.outcome === 'ignored' ? 'bg-amber-100 text-amber-800' : evt.outcome === 'error' ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'" class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase">
                {{ evt.outcome }}
              </span>
              <span class="font-semibold text-slate-800">{{ evt.groupTitle }}</span>
              <span class="text-slate-400">by {{ evt.senderName }}</span>
              <span v-if="evt.reason" class="font-mono text-[11px] text-rose-600">({{ evt.reason }})</span>
            </div>
            <p v-if="evt.textPreview" class="mt-0.5 truncate text-slate-500">{{ evt.textPreview }}</p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <button v-if="evt.reason === 'unauthorized_or_disabled_group' && !groups.some((g) => g.chat_id === String(evt.chatId))" @click="authorizeFromEvent(evt)" class="rounded bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-800">
              + Authorize Group
            </button>
            <span class="text-[11px] text-slate-400">{{ new Date(evt.timestamp).toLocaleTimeString() }}</span>
          </div>
        </div>
      </div>
    </div>

    <ManualIngestForm
      :groups="groups"
      @notify="(m, t) => emit('notify', m, t)"
      @refresh-view="emit('refresh-view')"
    />
  </section>
</template>
