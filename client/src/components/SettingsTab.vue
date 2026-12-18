<script setup>
import { onBeforeUnmount, reactive, ref, watch } from 'vue';
import { Database, Eye, EyeOff, Trash2 } from 'lucide-vue-next';
import { apiFetch, getAuthFileUrl } from '../api';
import LiveClockBadge from './LiveClockBadge.vue';

const props = defineProps({
  settings: { type: Object, required: true },
  backups: { type: Array, default: () => [] },
  admins: { type: Array, default: () => [] },
  currentClock: { type: String, default: '' },
  pendingDeletes: { type: Array, default: () => [] },
});

const emit = defineEmits([
  'reload-settings',
  'reload-initial',
  'update-clock',
  'notify',
  'ask-confirm',
  'schedule-delete',
  'settings-saved',
]);

const newAdmin = ref({ username: '', displayName: '', password: '' });
const showAdminPassword = ref(false);
const savingSettings = ref(false);
const saveStatus = ref('saved');
const localSettings = reactive({ ...props.settings });
let persistedSettingsSnapshot = getSettingsSnapshot(props.settings);
let saveTimer = null;
let isSaving = false;
let saveFailed = false;
let isUnmounted = false;

function getSettingsSnapshot(settings) {
  return JSON.stringify(Object.keys(settings || {}).sort().map((key) => [key, settings[key]]));
}

function replaceSettings(target, source) {
  for (const key of Object.keys(target)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      delete target[key];
    }
  }
  Object.assign(target, source);
}

function scheduleSettingsSave(delay = 300) {
  if (saveTimer) clearTimeout(saveTimer);
  saveStatus.value = 'pending';
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveSettings(false);
  }, delay);
}

watch(
  () => getSettingsSnapshot(localSettings),
  (snapshot) => {
    if (snapshot === persistedSettingsSnapshot) {
      saveStatus.value = 'saved';
      return;
    }
    saveFailed = false;
    scheduleSettingsSave();
  }
);

watch(
  () => getSettingsSnapshot(props.settings),
  (snapshot) => {
    if (
      snapshot === persistedSettingsSnapshot ||
      isSaving ||
      getSettingsSnapshot(localSettings) !== persistedSettingsSnapshot
    ) {
      return;
    }
    replaceSettings(localSettings, props.settings);
    persistedSettingsSnapshot = snapshot;
    saveFailed = false;
    saveStatus.value = 'saved';
  }
);

async function saveSettings(notifyUser = true) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (isSaving) return;

  const submittedSnapshot = getSettingsSnapshot(localSettings);
  if (submittedSnapshot === persistedSettingsSnapshot) {
    saveStatus.value = 'saved';
    if (notifyUser) emit('notify', 'Settings are already saved');
    return;
  }

  const submittedSettings = JSON.parse(JSON.stringify(localSettings));
  isSaving = true;
  savingSettings.value = true;
  saveStatus.value = 'saving';
  saveFailed = false;
  try {
    const response = await apiFetch('/settings', {
      method: 'PUT',
      body: JSON.stringify(submittedSettings),
    });
    const savedSettings = response.settings || submittedSettings;
    persistedSettingsSnapshot = getSettingsSnapshot(savedSettings);
    if (getSettingsSnapshot(localSettings) === submittedSnapshot) {
      replaceSettings(localSettings, savedSettings);
    }
    if (!isUnmounted) {
      emit('settings-saved', savedSettings);
      emit('update-clock');
      if (notifyUser) emit('notify', 'Settings saved to local SQLite');
    }
    saveStatus.value = 'saved';
  } catch (err) {
    saveFailed = true;
    saveStatus.value = 'error';
    if (isUnmounted) {
      console.error('[Settings] Save failed while leaving the settings page:', err.message);
    } else {
      emit('notify', err.message || 'Failed to save settings', 'error');
    }
  } finally {
    isSaving = false;
    savingSettings.value = false;
    if (!saveFailed && getSettingsSnapshot(localSettings) !== persistedSettingsSnapshot) {
      scheduleSettingsSave(0);
    }
  }
}

onBeforeUnmount(() => {
  isUnmounted = true;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!saveFailed && getSettingsSnapshot(localSettings) !== persistedSettingsSnapshot) {
      saveSettings(false);
    }
  }
});

async function createBackup() {
  await apiFetch('/settings/backups', { method: 'POST' });
  emit('reload-settings');
  emit('notify', 'Database backup created');
}

function restoreBackup(b) {
  emit('ask-confirm', {
    title: 'Restore Database Backup',
    message: `Restore "${b.filename}"? A safety backup of your current data will be created automatically first.`,
    confirmLabel: 'Restore Now',
    variant: 'warning',
    onConfirm: async () => {
      await apiFetch(`/settings/backups/${encodeURIComponent(b.filename)}/restore`, { method: 'POST' });
      emit('notify', `Restored backup ${b.filename}`);
      emit('reload-initial');
      emit('reload-settings');
    },
  });
}

function deleteBackup(b) {
  emit('ask-confirm', {
    title: 'Delete Backup',
    message: `Delete backup "${b.filename}"? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete Backup',
    variant: 'danger',
    onConfirm: () => {
      emit('schedule-delete', {
        kind: 'backup',
        targetId: b.filename,
        label: b.filename,
        onCommit: async () => {
          await apiFetch(`/settings/backups/${encodeURIComponent(b.filename)}`, { method: 'DELETE' });
          emit('reload-settings');
        },
      });
    },
  });
}

async function createAdmin() {
  if (!newAdmin.value.username || !newAdmin.value.password) return;
  await apiFetch('/auth/admins', { method: 'POST', body: JSON.stringify(newAdmin.value) });
  newAdmin.value = { username: '', displayName: '', password: '' };
  emit('notify', 'Admin account created');
  emit('reload-settings');
}
</script>

<template>
  <section class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-2xl font-bold text-slate-900">Settings &amp; Backups</h2>
        <p class="text-sm text-slate-500">Customize your daily schedule, auto-export, bot reactions, database backups, and admin accounts.</p>
      </div>
      <LiveClockBadge :clock="currentClock" :timezone="localSettings.timezone" />
    </div>

    <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
      <div>
        <h3 class="text-base font-semibold text-slate-900">General &amp; Bot Collection Settings</h3>
        <p class="text-xs text-slate-500">Set your timezone, working days, daily cutoff time, and automatic Word export &amp; Telegram delivery.</p>
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <div>
          <label class="block text-xs font-semibold text-slate-700">Timezone</label>
          <select v-model="localSettings.timezone" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="Asia/Phnom_Penh">Cambodia — Asia/Phnom_Penh (UTC+7)</option>
            <option value="Asia/Bangkok">Thailand — Asia/Bangkok (UTC+7)</option>
            <option value="Asia/Ho_Chi_Minh">Vietnam — Asia/Ho_Chi_Minh (UTC+7)</option>
            <option value="Asia/Singapore">Singapore — Asia/Singapore (UTC+8)</option>
            <option value="Asia/Kuala_Lumpur">Malaysia — Asia/Kuala_Lumpur (UTC+8)</option>
            <option value="Asia/Tokyo">Japan — Asia/Tokyo (UTC+9)</option>
            <option value="UTC">UTC (Coordinated Universal Time)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Word Report Title</label>
          <input v-model="localSettings.report_title" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Auto-Export &amp; Send Time</label>
          <input
            v-model="localSettings.preferred_export_time"
            type="time"
            @click="$event.target.showPicker && $event.target.showPicker()"
            class="mt-1 w-full cursor-pointer rounded-lg border border-slate-300 px-3 py-2 text-sm"
          />
          <p class="mt-1 text-[11px] text-slate-400">Time to auto-export Word &amp; send to Telegram group (e.g. 2:30 PM).</p>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Collection End Time (Stop Collecting)</label>
          <div class="mt-1 flex gap-2">
            <input
              v-model="localSettings.collection_end_time"
              type="time"
              @click="$event.target.showPicker && $event.target.showPicker()"
              class="w-full cursor-pointer rounded-lg border border-slate-300 px-3 py-2 text-sm"
            />
            <button
              type="button"
              @click="localSettings.collection_end_time = '23:59'"
              class="whitespace-nowrap rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Whole Day
            </button>
          </div>
          <p class="mt-1 text-[11px] text-slate-400">Ignore messages sent after this time (click Whole Day for 23:59).</p>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Bot Working Days</label>
          <select v-model="localSettings.collection_days" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="everyday">Every Day (Monday – Sunday)</option>
            <option value="mon_fri">Monday to Friday (Weekdays)</option>
            <option value="sat_sun">Weekend (Saturday &amp; Sunday)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Telegram Auto-Collection</label>
          <select v-model="localSettings.collection_enabled" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="true">Enabled (Collect messages)</option>
            <option value="false">Paused (Stop collecting)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Auto-Approve Collected Issues</label>
          <select v-model="localSettings.auto_approve_collected" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="false">No (Manual approval)</option>
            <option value="true">Yes (Auto-approve new issues)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Bot Heart Reaction (❤️)</label>
          <select v-model="localSettings.react_on_collect" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="on_approve">Auto react ❤️ when Approved</option>
            <option value="on_collect">Auto react ❤️ when Collected</option>
            <option value="disabled">Disable react ❤️</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Require Image for New Issues</label>
          <select v-model="localSettings.require_image_for_issue" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="true">Yes (Ignore text-only chat messages)</option>
            <option value="false">No (Collect text-only messages too)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Auto-Export Word at Scheduled Time</label>
          <select v-model="localSettings.auto_export_enabled" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="false">Disabled (Manual export only)</option>
            <option value="true">Enabled (Auto-export at Auto-Export Time)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">Auto-Send Exported Word to Telegram Group</label>
          <select v-model="localSettings.auto_send_to_group" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="true">Yes (Send .docx file into Telegram group)</option>
            <option value="false">No (Save in dashboard only)</option>
          </select>
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-700">After-Export / Overtime Issues (After 2:30 PM)</label>
          <select v-model="localSettings.post_export_collection_mode" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
            <option value="today">Add to Today's Report (update today)</option>
            <option value="tomorrow">Keep for Tomorrow's Report (next working day)</option>
          </select>
          <p class="mt-1 text-[11px] text-slate-400">Choose what happens when new Telegram issues arrive after today's export or cutoff time.</p>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-3">
        <button
          @click="saveSettings()"
          :disabled="savingSettings"
          class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
        >
          {{ savingSettings ? 'Saving...' : 'Save Settings Now' }}
        </button>
        <p class="text-xs text-slate-500" role="status" aria-live="polite">
          <span v-if="saveStatus === 'saving'">Saving changes to local SQLite...</span>
          <span v-else-if="saveStatus === 'pending'">Saving your changes automatically...</span>
          <span v-else-if="saveStatus === 'error'">Save failed. Edit a setting or select Save Settings Now to retry.</span>
          <span v-else>All settings are saved to local SQLite.</span>
        </p>
      </div>
    </div>

    <div class="rounded-xl border border-blue-100 bg-blue-50 p-4">
      <h3 class="text-sm font-semibold text-blue-900">Local SQLite Storage</h3>
      <p class="mt-1 text-xs text-blue-800">
        Setting changes are saved to this computer's SQLite database automatically. Use Database Backups to keep a separate copy.
      </p>
    </div>

    <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
      <div class="flex items-center justify-between">
        <h3 class="text-base font-semibold text-slate-900">Database Backups</h3>
        <button @click="createBackup" class="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-slate-800">
          <Database class="h-4 w-4" /> Create Backup Now
        </button>
      </div>
      <ul class="divide-y divide-slate-100 text-sm">
        <li v-if="backups.length === 0" class="py-4 text-center text-xs text-slate-400">
          No backups created yet.
        </li>
        <li
          v-for="b in backups.filter((x) => !pendingDeletes.some((d) => d.kind === 'backup' && d.targetId === x.filename))"
          :key="b.filename"
          class="flex flex-wrap items-center justify-between gap-2 py-2.5"
        >
          <div>
            <div class="font-mono text-xs font-medium text-slate-800">{{ b.filename }}</div>
            <div class="text-[11px] text-slate-400">{{ Math.round(b.size / 1024) }} KB • {{ new Date(b.createdAt).toLocaleString() }}</div>
          </div>
          <div class="flex items-center gap-2">
            <a
              :href="getAuthFileUrl(`/settings/backups/${encodeURIComponent(b.filename)}/download`)"
              target="_blank"
              class="rounded bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200"
            >
              Download
            </a>
            <button
              @click="restoreBackup(b)"
              class="rounded bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100"
            >
              Restore
            </button>
            <button
              @click="deleteBackup(b)"
              title="Delete backup"
              class="rounded bg-rose-50 p-1.5 text-rose-600 hover:bg-rose-100"
            >
              <Trash2 class="h-3.5 w-3.5" />
            </button>
          </div>
        </li>
      </ul>
    </div>

    <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
      <h3 class="text-base font-semibold text-slate-900">Administrators</h3>
      <div class="flex flex-wrap gap-3">
        <input v-model="newAdmin.username" placeholder="Username" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <input v-model="newAdmin.displayName" placeholder="Display Name" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <div class="relative">
          <input
            v-model="newAdmin.password"
            :type="showAdminPassword ? 'text' : 'password'"
            placeholder="Password (min 6 chars)"
            class="rounded-lg border border-slate-300 py-2 pl-3 pr-9 text-sm"
          />
          <button
            type="button"
            @click="showAdminPassword = !showAdminPassword"
            class="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
            title="Show or hide password"
          >
            <component :is="showAdminPassword ? EyeOff : Eye" class="h-4 w-4" />
          </button>
        </div>
        <button @click="createAdmin" class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">Add Admin</button>
      </div>
      <ul class="divide-y divide-slate-100 text-sm">
        <li v-for="a in admins" :key="a.id" class="flex items-center justify-between py-2">
          <span><strong>{{ a.display_name }}</strong> (@{{ a.username }})</span>
          <span class="text-xs text-slate-500">{{ a.is_active ? 'Active' : 'Disabled' }}</span>
        </li>
      </ul>
    </div>
  </section>
</template>
