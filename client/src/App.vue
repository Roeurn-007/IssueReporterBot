<script setup>
import { ref, onMounted, onUnmounted } from 'vue';
import { useDashboardState } from './composables/useDashboardState';
import AppSidebar from './components/AppSidebar.vue';
import ToastStack from './components/ToastStack.vue';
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

const {
  user, activeTab, selectedDate, activeDayData, reportsList,
  botStatus, botStatusLabel, botStatusBadgeClass, groups, settings,
  backups, admins, toasts, pendingDeletes, currentClock, confirmState, lastLiveEvent,
  wakingServer, serverConnectionError,
  notify, askConfirm, handleConfirmOk, updateClock,
  loadInitialData, loadDay, loadTelegramData, loadSettingsData,
  refreshCurrentView, switchTab, checkAuth, onAuthenticated,
  logout, requestLogout, closeSSE, scheduleUndoableDelete, undoDelete,
} = useDashboardState();

const sidebarCollapsed = ref(false);
const showExportModal = ref(false);
const exportTargetDate = ref('');
const showIssueModal = ref(false);
const selectedIssueId = ref(null);
const selectedIssueReadOnly = ref(false);
const showAddModal = ref(false);
const showProfileModal = ref(false);

let clockTimer = null;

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

onMounted(() => {
  window.addEventListener('auth-expired', logout);
  updateClock();
  clockTimer = setInterval(updateClock, 1000);
  checkAuth();
});

onUnmounted(() => {
  window.removeEventListener('auth-expired', logout);
  closeSSE();
  if (clockTimer) clearInterval(clockTimer);
});
</script>

<template>
  <div v-if="wakingServer" class="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 text-center">
    <div class="h-10 w-10 animate-spin rounded-full border-4 border-blue-200 border-t-blue-700"></div>
    <h2 class="mt-4 text-base font-semibold text-slate-800">Loading dashboard...</h2>
  </div>

  <div v-else-if="serverConnectionError" class="flex min-h-screen flex-col items-center justify-center bg-slate-50 px-4 text-center">
    <h2 class="text-lg font-semibold text-slate-800">Local server unavailable</h2>
    <p class="mt-2 max-w-md text-sm text-slate-600">{{ serverConnectionError }}</p>
    <button
      class="mt-5 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800"
      @click="checkAuth"
    >
      Retry connection
    </button>
  </div>

  <LoginView v-else-if="!user" @authenticated="onAuthenticated" />

  <div v-else class="flex min-h-screen bg-slate-50">
    <AppSidebar
      v-model:sidebarCollapsed="sidebarCollapsed"
      :active-tab="activeTab"
      :settings="settings"
      :bot-status="botStatus"
      :bot-status-label="botStatusLabel"
      :bot-status-badge-class="botStatusBadgeClass"
      :user="user"
      @switch-tab="switchTab"
      @open-profile="showProfileModal = true"
      @logout="requestLogout"
    />

    <main class="flex-1 overflow-y-auto p-6 lg:p-8">
      <div v-if="activeTab === 'today' && !activeDayData" class="py-12 text-center text-sm text-slate-500">
        Loading today's report...
      </div>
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
        :pending-deletes="pendingDeletes"
        @open-date="openDateReport"
        @open-export="openExportPreview"
        @refresh="refreshCurrentView"
        @notify="notify"
        @ask-confirm="askConfirm"
        @schedule-delete="scheduleUndoableDelete"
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
        @settings-saved="settings = $event"
        @notify="notify"
        @ask-confirm="askConfirm"
        @schedule-delete="scheduleUndoableDelete"
      />
    </main>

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
      :live-event="lastLiveEvent"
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
    <ToastStack
      :pending-deletes="pendingDeletes"
      :toasts="toasts"
      @undo-delete="undoDelete"
      @dismiss-toast="toasts = toasts.filter((x) => x.id !== $event)"
    />
  </div>
</template>
