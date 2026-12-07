<script setup>
import { ref, watch } from 'vue';
import { Send } from 'lucide-vue-next';
import { apiFetch } from '../api';

const props = defineProps({
  groups: { type: Array, default: () => [] },
});

const emit = defineEmits(['notify', 'refresh-view']);

const manualMsg = ref({ chatId: '', groupTitle: 'ERP Support', senderName: 'Staff User', text: '', sendToTelegram: true });
const manualImageFiles = ref([]);
const manualFileInputRef = ref(null);
const sendingManual = ref(false);

watch(
  () => props.groups,
  (list) => {
    if (Array.isArray(list) && list.length > 0 && !manualMsg.value.chatId) {
      const firstEnabled = list.find((g) => g.is_enabled) || list[0];
      manualMsg.value.chatId = firstEnabled.chat_id;
      manualMsg.value.groupTitle = firstEnabled.title;
    }
  },
  { immediate: true }
);

function onManualImageChange(e) {
  manualImageFiles.value = Array.from(e.target.files || []);
}

function onSelectManualGroup(e) {
  const chosen = props.groups.find((g) => g.chat_id === e.target.value);
  if (chosen) {
    manualMsg.value.chatId = chosen.chat_id;
    manualMsg.value.groupTitle = chosen.title;
  }
}

async function sendManualTestMessage() {
  if (!manualMsg.value.chatId) {
    emit('notify', 'Please select an authorized group or enter a Chat ID.', 'error');
    return;
  }
  if (!manualMsg.value.text.trim() && manualImageFiles.value.length === 0) {
    emit('notify', 'Please enter message text or upload a screenshot image.', 'error');
    return;
  }

  sendingManual.value = true;
  try {
    const fd = new FormData();
    fd.append('chatId', manualMsg.value.chatId);
    fd.append('groupTitle', manualMsg.value.groupTitle);
    fd.append('senderName', manualMsg.value.senderName);
    fd.append('text', manualMsg.value.text);
    fd.append('isForwarded', 'false');
    fd.append('sendToTelegram', manualMsg.value.sendToTelegram ? 'true' : 'false');
    for (const file of manualImageFiles.value) {
      fd.append('images', file);
    }
    const res = await apiFetch('/telegram/ingest-manual', { method: 'POST', body: fd });
    manualMsg.value.text = '';
    manualImageFiles.value = [];
    if (manualFileInputRef.value) manualFileInputRef.value.value = '';
    emit('notify', res.sentToTelegram ? "Sent to Telegram group and saved to Today's Report" : "Message saved to Today's Report");
    emit('refresh-view');
  } catch (err) {
    emit('notify', `Failed to send test message: ${err.message}`, 'error');
  } finally {
    sendingManual.value = false;
  }
}
</script>

<template>
  <details class="rounded-xl border border-slate-200 bg-white p-6">
    <summary class="cursor-pointer text-sm font-semibold text-slate-900">
      Test / Forward a Message Manually
    </summary>
    <div class="mt-4 space-y-4">
      <p class="text-xs text-slate-500">Submit a Telegram issue message manually to test extraction and daily collection.</p>
      <div class="grid gap-3 sm:grid-cols-3">
        <div v-if="groups.length > 0">
          <select :value="manualMsg.chatId" @change="onSelectManualGroup" class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
            <option value="" disabled>Select Authorized Group...</option>
            <option v-for="g in groups" :key="g.id" :value="g.chat_id">{{ g.title }}</option>
          </select>
        </div>
        <input v-else v-model="manualMsg.chatId" placeholder="Chat ID (e.g. -100xxxxxxxxxx)" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <input v-model="manualMsg.groupTitle" placeholder="Group Name" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <input v-model="manualMsg.senderName" placeholder="Reporter Name" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
      </div>
      <textarea v-model="manualMsg.text" rows="3" placeholder="Inventory Costing Team, Sophalmonineath Mai, 1:15PM,&#10;&#10;Ask for support on credit note...&#10;&#10;Not yet fix" class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"></textarea>
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-4">
          <label class="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100">
            <span>
              {{
                manualImageFiles.length > 1
                  ? `${manualImageFiles.length} images selected`
                  : manualImageFiles.length === 1
                  ? manualImageFiles[0].name
                  : 'Upload Screenshot Images...'
              }}
            </span>
            <input ref="manualFileInputRef" type="file" multiple accept="image/*" @change="onManualImageChange" class="hidden" />
          </label>
          <label class="inline-flex items-center gap-2 text-xs text-slate-700">
            <input type="checkbox" v-model="manualMsg.sendToTelegram" class="rounded border-slate-300" />
            Also send to Telegram group
          </label>
        </div>
        <button @click="sendManualTestMessage" :disabled="sendingManual" class="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50">
          <Send class="h-4 w-4" /> {{ sendingManual ? 'Sending...' : 'Send Test Message' }}
        </button>
      </div>
    </div>
  </details>
</template>
