<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import {
  FileText,
  Calendar,
  Bot,
  Settings,
  LogOut,
  CheckCircle2,
  Clock,
  AlertCircle,
  PanelLeftClose,
  PanelLeftOpen,
  UserCog,
} from 'lucide-vue-next';
import { apiFetch, getToken, setToken, getAuthFileUrl } from './api';
import LoginView from './components/LoginView.vue';
import TodayReportTab from './components/TodayReportTab.vue';
import ReportsHistoryTab from './components/ReportsHistoryTab.vue';
import TelegramTab from './components/TelegramTab.vue';
import SettingsTab from './components/SettingsTab.vue';
import ProfileModal from './components/ProfileModal.vue';
import ExportPreviewModal from './components/ExportPreviewModal.vue';
import IssueDetailModal from './components/IssueDetailModal.vue';
import AddIssueModal from './components/AddIssueModal.vue';
import ConfirmModal from './components/ConfirmModal.vue';

const user = ref(null);
const activeTab = ref('today'); // 'today' | 'history' | 'telegram' | 'settings'
const selectedDate = ref('');
const todaySummary = ref(null);
const activeDayData = ref(null);
const reportsList = ref([]);
const botStatus = ref({ status: 'standby', mode: null, tokenConfigured: false, username: null, recentEvents: [] });
const groups = ref([]);
const settings = ref({});
const backups = ref([]);
const admins = ref([]);

const sidebarCollapsed = ref(false);
const toasts = ref([]);
const pendingDeletes = ref([]);
const currentClock = ref('');

const showExportModal = ref(false);
const exportTargetDate = ref('');
const showIssueModal = ref(false);
const selectedIssueId = ref(null);
const selectedIssueReadOnly = ref(false);
const showAddModal = ref(false);
const showProfileModal = ref(false);

const confirmState = ref({
  open: false,
  title: '',
  message: '',
  confirmLabel: 'Confirm',
  variant: 'danger',
  onConfirm: null,
});

const botStatusLabel = computed(() => {
  if (botStatus.value.status === 'running') return 'Online';
  if (botStatus.value.status === 'error') return 'Error';
  return 'Standby';
});

const botStatusBadgeClass = computed(() => {
  if (botStatus.value.status === 'running') return 'bg-emerald-100 text-emerald-700';
  if (botStatus.value.status === 'error') return 'bg-rose-100 text-rose-700';
  return 'bg-amber-100 text-amber-800';
});

let eventSource = null;
let clockTimer = null;

function notify(msg, type = 'success') {
  const id = `${Date.now()}-${Math.random()}`;
  toasts.value = [...toasts.value, { id, message: msg, type }];
  setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, 5000);
}

function askConfirm({ title, message, confirmLabel = 'Confirm', variant = 'danger', onConfirm }) {
  confirmState.value = { open: true, title, message, confirmLabel, variant, onConfirm };
}

async function handleConfirmOk() {
  const fn = confirmState.value.onConfirm;
  confirmState.value.open = false;
  if (typeof fn === 'function') {
    await fn();
  }
}

function updateClock() {
  const tz = settings.value?.timezone || 'Asia/Phnom_Penh';
  try {
    currentClock.value = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }).format(new Date());
  } catch {
    currentClock.value = new Date().toLocaleString();
  }
}

function connectSSE() {
  if (eventSource) eventSource.close();
  const token = getToken();
  if (!token) return;
  eventSource = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  eventSource.onmessage = (e) => {
    try {
      const evt = JSON.parse(e.data);
      if (
        evt.type === 'issue_ingested' ||
        evt.type === 'issue_created' ||
        evt.type === 'issue_updated' ||
        evt.type === 'issue_reviewed' ||
        evt.type === 'report_exported'
      ) {
        notify(`Live update: ${evt.type.replace('_', ' ')}`);
        refreshCurrentView();
      } else if (evt.type === 'auto_export_error') {
        notify(`Auto-Export Telegram Error: ${evt.payload?.error || 'Failed to send'}`);
      } else if (evt.type === 'bot_status') {
        botStatus.value = evt.payload;
      } else if (evt.type === 'bot_activity') {
        const currentEvents = Array.isArray(botStatus.value.recentEvents) ? botStatus.value.recentEvents : [];
        botStatus.value = {
          ...botStatus.value,
          recentEvents: [evt.payload, ...currentEvents].slice(0, 15),
        };
      }
    } catch {
      // ignore heartbeat
    }
  };
}

async function checkAuth() {
  if (!getToken()) return;
  try {
    const res = await apiFetch('/auth/me');
    user.value = res.user;
    await loadInitialData();
    connectSSE();
  } catch {
    user.value = null;
  }
}

async function onAuthenticated(authedUser) {
  user.value = authedUser;
  await loadInitialData();
  connectSSE();
}

function requestLogout() {
  askConfirm({
    title: 'Sign Out',
    message: 'Are you sure you want to sign out of the Issue Report dashboard?',
    confirmLabel: 'Sign Out',
    variant: 'warning',
    onConfirm: logout,
  });
}

function logout() {
  setToken('');
  user.value = null;
  if (eventSource) eventSource.close();
}

async function loadInitialData() {
  const [todayRes, botRes, setRes, grpRes] = await Promise.all([
    apiFetch('/reports/today'),
    apiFetch('/telegram/status'),
    apiFetch('/settings'),
    apiFetch('/telegram/groups'),
  ]);
  todaySummary.value = todayRes.summary;
  botStatus.value = botRes.bot;
  settings.value = setRes.settings;
  groups.value = grpRes.groups || [];
  updateClock();
  if (!selectedDate.value && todayRes.summary) {
    selectedDate.value = todayRes.summary.reportingDate;
  }
  await loadDay(selectedDate.value);
}

async function loadDay(dateStr) {
  if (!dateStr) return;
  activeDayData.value = await apiFetch(`/reports/${dateStr}`);
}

async function loadReportsHistory() {
  const res = await apiFetch('/reports');
  reportsList.value = res.reports;
}

async function loadTelegramData() {
  const [botRes, grpRes] = await Promise.all([
    apiFetch('/telegram/status'),
    apiFetch('/telegram/groups'),
  ]);
  botStatus.value = botRes.bot;
  groups.value = grpRes.groups;
}

async function loadSettingsData() {
  const [setRes, bakRes, admRes] = await Promise.all([
    apiFetch('/settings'),
    apiFetch('/settings/backups'),
    apiFetch('/auth/admins'),
  ]);
  settings.value = setRes.settings;
  backups.value = bakRes.backups;
  admins.value = admRes.admins;
}

async function refreshCurrentView() {
  if (activeTab.value === 'today') {
    const todayRes = await apiFetch('/reports/today');
    todaySummary.value = todayRes.summary;
    await loadDay(selectedDate.value || todayRes.summary.reportingDate);
  } else if (activeTab.value === 'history') {
    await loadReportsHistory();
  } else if (activeTab.value === 'telegram') {
    await loadTelegramData();
  } else if (activeTab.value === 'settings') {
    await loadSettingsData();
  }
}

async function switchTab(tab) {
  activeTab.value = tab;
  if (tab === 'today') {
    const todayRes = await apiFetch('/reports/today');
    todaySummary.value = todayRes.summary;
    selectedDate.value = todayRes.summary.reportingDate;
    await loadDay(selectedDate.value);
  } else if (tab === 'history') {
    loadReportsHistory();
  } else if (tab === 'telegram') {
    loadTelegramData();
  } else if (tab === 'settings') {
    loadSettingsData();
  }
}

function openDateReport(dateStr) {
  selectedDate.value = dateStr;
  activeTab.value = 'today';
  loadDay(dateStr);
}

function openExportPreview(dateStr) {
  exportTargetDate.value = dateStr;
  showExportModal.value = true;
}

function openIssueDetail({ id, readOnly }) {
  selectedIssueId.value = id;
  selectedIssueReadOnly.value = Boolean(readOnly);
  showIssueModal.value = true;
}

function scheduleUndoableDelete({ kind, targetId, targetIds = null, label, delaySeconds = 5, onCommit }) {
  const uid = `${kind}-${targetId || 'bulk'}-${Date.now()}`;
  const entry = {
    uid,
    kind,
    targetId,
    targetIds,
    label,
    secondsLeft: delaySeconds,
    totalSeconds: delaySeconds,
    intervalId: null,
    onCommit,
  };

  entry.intervalId = setInterval(async () => {
    const item = pendingDeletes.value.find((d) => d.uid === uid);
    if (!item) return;
    item.secondsLeft -= 1;
    if (item.secondsLeft <= 0) {
      clearInterval(item.intervalId);
      pendingDeletes.value = pendingDeletes.value.filter((d) => d.uid !== uid);
      await item.onCommit();
    }
  }, 1000);

  pendingDeletes.value = [...pendingDeletes.value, entry];
}

function undoDelete(uid) {
  const item = pendingDeletes.value.find((d) => d.uid === uid);
  if (!item) return;
  clearInterval(item.intervalId);
  pendingDeletes.value = pendingDeletes.value.filter((d) => d.uid !== uid);
  notify(`Restored "${item.label}"`);
}

onMounted(() => {
  window.addEventListener('auth-expired', logout);
  updateClock();
  clockTimer = setInterval(updateClock, 1000);
  checkAuth();
});

onUnmounted(() => {
  window.removeEventListener('auth-expired', logout);
  if (eventSource) eventSource.close();
  if (clockTimer) clearInterval(clockTimer);
});
</script>

<template>
  <LoginView v-if="!user" @authenticated="onAuthenticated" />

  <div v-else class="flex min-h-screen bg-slate-50">
    <!-- Sidebar -->
    <aside
      :class="sidebarCollapsed ? 'w-20' : 'w-64'"
      class="flex shrink-0 flex-col border-r border-slate-200 bg-white transition-all duration-200"
    >
      <div
        :class="sidebarCollapsed ? 'flex-col gap-2 px-2 py-3' : 'justify-between px-4 py-4'"
        class="flex items-center border-b border-slate-200"
      >
        <div class="flex items-center gap-3 overflow-hidden">
          <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-700 text-white">
            <FileText class="h-5 w-5" />
          </div>
          <div v-if="!sidebarCollapsed" class="min-w-0">
            <div class="truncate text-sm font-bold text-slate-900">Issue Tracker</div>
            <div class="truncate text-[11px] text-slate-500">{{ settings.timezone || 'Asia/Phnom_Penh' }}</div>
          </div>
        </div>
        <button
          @click="sidebarCollapsed = !sidebarCollapsed"
          :title="sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'"
          class="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >
          <component :is="sidebarCollapsed ? PanelLeftOpen : PanelLeftClose" class="h-4 w-4" />
        </button>
      </div>

      <nav class="flex-1 space-y-1 p-3">
        <button
          @click="switchTab('today')"
          :title="sidebarCollapsed ? 'Today\'s Report' : ''"
          :class="[activeTab === 'today' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100', sidebarCollapsed ? 'justify-center px-2' : 'px-3']"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Clock class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Today's Report</span>
        </button>
        <button
          @click="switchTab('history')"
          :title="sidebarCollapsed ? 'Daily Reports' : ''"
          :class="[activeTab === 'history' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100', sidebarCollapsed ? 'justify-center px-2' : 'px-3']"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Calendar class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Daily Reports</span>
        </button>
        <button
          @click="switchTab('telegram')"
          :title="sidebarCollapsed ? 'Telegram & Groups' : ''"
          :class="[activeTab === 'telegram' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100', sidebarCollapsed ? 'justify-center px-2' : 'px-3']"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Bot class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Telegram &amp; Groups</span>
        </button>
        <button
          @click="switchTab('settings')"
          :title="sidebarCollapsed ? 'Settings & Backups' : ''"
          :class="[activeTab === 'settings' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100', sidebarCollapsed ? 'justify-center px-2' : 'px-3']"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Settings class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Settings &amp; Backups</span>
        </button>
      </nav>

      <div class="border-t border-slate-200 p-3 space-y-3">
        <div v-if="!sidebarCollapsed" class="flex items-center gap-2.5 rounded-lg bg-slate-50 px-3 py-2 text-xs">
          <img
            v-if="botStatus.hasAvatar"
            :src="getAuthFileUrl('/telegram/avatar')"
            alt="Bot"
            class="h-7 w-7 shrink-0 rounded-full border border-slate-200 object-cover"
          />
          <div v-else class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700">
            <Bot class="h-4 w-4" />
          </div>
          <div class="min-w-0 flex-1">
            <div class="truncate font-semibold text-slate-800">{{ botStatus.displayName || 'Telegram Bot' }}</div>
            <div class="truncate text-[11px] text-slate-500">
              {{ botStatus.username ? `@${botStatus.username}` : 'Not connected' }}
            </div>
          </div>
          <span :class="botStatusBadgeClass" class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold">
            {{ botStatusLabel }}
          </span>
        </div>
        <div :class="sidebarCollapsed ? 'flex-col gap-2' : 'justify-between gap-2'" class="flex items-center">
          <button
            v-if="!sidebarCollapsed"
            @click="showProfileModal = true"
            title="Edit My Profile"
            class="flex min-w-0 flex-1 items-center gap-2 rounded-lg p-1.5 text-left hover:bg-slate-100"
          >
            <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-700 text-xs font-bold text-white">
              {{ (user.displayName || user.username || 'A').slice(0, 2).toUpperCase() }}
            </div>
            <div class="min-w-0">
              <div class="truncate text-xs font-semibold text-slate-800">{{ user.displayName }}</div>
              <div class="truncate text-[11px] text-slate-500">@{{ user.username }} • Edit</div>
            </div>
          </button>
          <button
            v-if="sidebarCollapsed"
            @click="showProfileModal = true"
            title="My Profile"
            class="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
          >
            <UserCog class="h-4 w-4" />
          </button>
          <button @click="requestLogout" title="Sign Out" class="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <LogOut class="h-4 w-4" />
          </button>
        </div>
      </div>
    </aside>

    <!-- Main Content -->
    <main class="flex-1 overflow-y-auto p-6 lg:p-8">
      <TodayReportTab
        v-if="activeTab === 'today' && activeDayData"
        :active-day-data="activeDayData"
        :settings="settings"
        :current-clock="currentClock"
        :pending-deletes="pendingDeletes"
        @refresh="refreshCurrentView"
        @notify="notify"
        @open-export="openExportPreview"
        @open-add="showAddModal = true"
        @view-issue="openIssueDetail"
        @ask-confirm="askConfirm"
        @schedule-delete="scheduleUndoableDelete"
      />
      <ReportsHistoryTab
        v-else-if="activeTab === 'history'"
        :reports-list="reportsList"
        :settings="settings"
        :current-clock="currentClock"
        :selected-date="selectedDate"
        @open-date="openDateReport"
        @open-export="openExportPreview"
      />
      <TelegramTab
        v-else-if="activeTab === 'telegram'"
        :bot-status="botStatus"
        :bot-status-label="botStatusLabel"
        :bot-status-badge-class="botStatusBadgeClass"
        :groups="groups"
        :settings="settings"
        :current-clock="currentClock"
        :pending-deletes="pendingDeletes"
        @update:botStatus="botStatus = $event"
        @reload-telegram="loadTelegramData"
        @refresh-view="refreshCurrentView"
        @notify="notify"
        @ask-confirm="askConfirm"
        @schedule-delete="scheduleUndoableDelete"
      />
      <SettingsTab
        v-else-if="activeTab === 'settings'"
        :settings="settings"
        :backups="backups"
        :admins="admins"
        :current-clock="currentClock"
        :pending-deletes="pendingDeletes"
        @reload-settings="loadSettingsData"
        @reload-initial="loadInitialData"
        @update-clock="updateClock"
        @notify="notify"
        @ask-confirm="askConfirm"
        @schedule-delete="scheduleUndoableDelete"
      />
    </main>

    <!-- Modals -->
    <ExportPreviewModal
      :open="showExportModal"
      :reporting-date="exportTargetDate"
      @close="showExportModal = false"
      @exported="notify('Report exported successfully'); refreshCurrentView()"
    />
    <IssueDetailModal
      :open="showIssueModal"
      :issue-id="selectedIssueId"
      :read-only="selectedIssueReadOnly"
      @close="showIssueModal = false"
      @updated="notify('Issue updated'); refreshCurrentView()"
    />
    <AddIssueModal
      :open="showAddModal"
      :reporting-date="selectedDate"
      @close="showAddModal = false"
      @created="notify('Issue added'); refreshCurrentView()"
    />
    <ConfirmModal
      :open="confirmState.open"
      :title="confirmState.title"
      :message="confirmState.message"
      :confirm-label="confirmState.confirmLabel"
      :variant="confirmState.variant"
      @confirm="handleConfirmOk"
      @cancel="confirmState.open = false"
    />
    <ProfileModal
      :open="showProfileModal"
      :user="user"
      @close="showProfileModal = false"
      @saved="user = $event"
      @notify="notify"
    />

    <!-- Top-Right Toast Stack -->
    <TransitionGroup name="toast" tag="div" class="fixed top-5 right-5 z-[70] flex w-80 flex-col gap-2.5">
      <div
        v-for="item in pendingDeletes"
        :key="item.uid"
        class="overflow-hidden rounded-xl border border-slate-700 bg-slate-900 text-white shadow-2xl"
      >
        <div class="flex items-center justify-between gap-3 px-4 py-3">
          <div class="min-w-0">
            <div class="truncate text-xs font-semibold">Deleting "{{ item.label }}"</div>
            <div class="text-[11px] text-slate-300">Permanent in {{ item.secondsLeft }}s...</div>
          </div>
          <button @click="undoDelete(item.uid)" class="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500">
            Undo
          </button>
        </div>
        <div class="h-1 w-full bg-slate-800">
          <div class="h-1 bg-rose-500 transition-all duration-1000 linear" :style="{ width: `${(item.secondsLeft / item.totalSeconds) * 100}%` }"></div>
        </div>
      </div>

      <div
        v-for="t in toasts"
        :key="t.id"
        :class="t.type === 'error' ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-emerald-200 bg-white text-slate-800'"
        class="flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-medium shadow-lg"
      >
        <div class="flex items-center gap-2">
          <AlertCircle v-if="t.type === 'error'" class="h-4 w-4 shrink-0 text-rose-600" />
          <CheckCircle2 v-else class="h-4 w-4 shrink-0 text-emerald-600" />
          <span>{{ t.message }}</span>
        </div>
        <button @click="toasts = toasts.filter((x) => x.id !== t.id)" class="text-slate-400 hover:text-slate-600">×</button>
      </div>
    </TransitionGroup>
  </div>
</template>
