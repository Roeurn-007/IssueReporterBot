<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue';
import {
  FileText,
  Calendar,
  Bot,
  Settings,
  LogOut,
  Download,
  Plus,
  Search,
  CheckCircle2,
  Clock,
  AlertCircle,
  RefreshCw,
  Trash2,
  Database,
  Lock,
  Unlock,
  Send,
  Eye,
  EyeOff,
  PanelLeftClose,
  PanelLeftOpen,
  UserCog,
} from 'lucide-vue-next';
import { apiFetch, getToken, setToken, getAuthFileUrl } from './api';
import ExportPreviewModal from './components/ExportPreviewModal.vue';
import IssueDetailModal from './components/IssueDetailModal.vue';
import AddIssueModal from './components/AddIssueModal.vue';
import ConfirmModal from './components/ConfirmModal.vue';

const user = ref(null);
const loginForm = ref({ username: 'admin', password: '' });
const loginError = ref('');
const loggingIn = ref(false);

const activeTab = ref('today'); // 'today' | 'history' | 'telegram' | 'settings'
const selectedDate = ref('');
const todaySummary = ref(null);
const activeDayData = ref(null);
const reportsList = ref([]);
const botStatus = ref({ status: 'standby', mode: null, tokenConfigured: false, username: null, recentEvents: [] });
const reconnectingBot = ref(false);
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
const groups = ref([]);
const settings = ref({});
const backups = ref([]);
const admins = ref([]);

const searchQuery = ref('');
const filterStatus = ref('');
const filterReview = ref('');
const filterGroup = ref('');
const historicalEditUnlocked = ref(false);
const showHiddenIssues = ref(false);
const showBotToken = ref(false);
const showAdminPassword = ref(false);
const revealedGroupIds = ref({});
const sidebarCollapsed = ref(false);
const toasts = ref([]); // [{ id, message }]

const showExportModal = ref(false);
const exportTargetDate = ref('');
const showIssueModal = ref(false);
const selectedIssueId = ref(null);
const showAddModal = ref(false);
const showProfileModal = ref(false);
const profileForm = ref({ displayName: '', username: '', newPassword: '' });
const showProfilePassword = ref(false);
const profileSaving = ref(false);
const selectedIssueIds = ref([]);
const pendingDeletes = ref([]); // [{ id, label, secondsLeft, totalSeconds, timerId, intervalId, onCommit, onUndo }]
const confirmState = ref({
  open: false,
  title: '',
  message: '',
  confirmLabel: 'Confirm',
  variant: 'danger',
  onConfirm: null,
});

function askConfirm({ title, message, confirmLabel = 'Confirm', variant = 'danger', onConfirm }) {
  confirmState.value = {
    open: true,
    title,
    message,
    confirmLabel,
    variant,
    onConfirm,
  };
}

async function handleConfirmOk() {
  const fn = confirmState.value.onConfirm;
  confirmState.value.open = false;
  if (typeof fn === 'function') {
    await fn();
  }
}

// Forms
const newGroup = ref({ chatId: '', title: '' });
const botTokenInput = ref('');
const manualMsg = ref({ chatId: '', groupTitle: 'ERP Support', senderName: 'Staff User', text: '', sendToTelegram: true });
const manualImageFile = ref(null);
const manualFileInputRef = ref(null);
const sendingManual = ref(false);
const newAdmin = ref({ username: '', displayName: '', password: '' });
const statusBanner = ref('');
const currentClock = ref('');

let eventSource = null;
let clockTimer = null;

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

function notify(msg, type = 'success') {
  const id = Date.now() + Math.random();
  toasts.value = [...toasts.value, { id, message: msg, type }];
  setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, 5000);
}

function connectSSE() {
  if (eventSource) eventSource.close();
  const token = getToken();
  if (!token) return;
  eventSource = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  eventSource.onmessage = (e) => {
    try {
      const evt = JSON.parse(e.data);
      if (evt.type === 'issue_ingested' || evt.type === 'issue_created' || evt.type === 'issue_updated' || evt.type === 'issue_reviewed' || evt.type === 'report_exported') {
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

async function login() {
  loggingIn.value = true;
  loginError.value = '';
  try {
    const res = await apiFetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify(loginForm.value),
    });
    setToken(res.token);
    user.value = res.user;
    await loadInitialData();
    connectSSE();
  } catch (err) {
    loginError.value = err.message;
  } finally {
    loggingIn.value = false;
  }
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
  if (groups.value.length > 0 && !manualMsg.value.chatId) {
    const firstEnabled = groups.value.find((g) => g.is_enabled) || groups.value[0];
    manualMsg.value.chatId = firstEnabled.chat_id;
    manualMsg.value.groupTitle = firstEnabled.title;
  }
  updateClock();
  if (!selectedDate.value && todayRes.summary) {
    selectedDate.value = todayRes.summary.reportingDate;
  }
  await loadDay(selectedDate.value);
}

async function loadDay(dateStr) {
  if (!dateStr) return;
  const data = await apiFetch(`/reports/${dateStr}`);
  activeDayData.value = data;
  historicalEditUnlocked.value = false;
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
  if (groups.value.length > 0 && !manualMsg.value.chatId) {
    manualMsg.value.chatId = groups.value[0].chat_id;
    manualMsg.value.groupTitle = groups.value[0].title;
  }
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

const filteredIssues = computed(() => {
  const hiddenDeleteIds = new Set(
    pendingDeletes.value
      .filter((d) => d.kind === 'issue' || d.kind === 'issues_bulk')
      .flatMap((d) => (Array.isArray(d.targetIds) ? d.targetIds : [d.targetId]))
  );
  const list = activeDayData.value?.issues || [];
  return list.filter((i) => {
    if (hiddenDeleteIds.has(i.id)) return false;
    if (!showHiddenIssues.value && !filterReview.value && (i.review_status === 'Rejected' || i.review_status === 'Duplicate')) {
      return false;
    }
    if (filterStatus.value && i.status !== filterStatus.value) return false;
    if (filterReview.value && i.review_status !== filterReview.value) return false;
    if (filterGroup.value && i.group_name !== filterGroup.value) return false;
    if (searchQuery.value) {
      const q = searchQuery.value.toLowerCase();
      const hay = `${i.issue_code} ${i.title} ${i.reason} ${i.reported_by} ${i.so_reference || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
});

const uniqueGroups = computed(() => {
  const set = new Set((activeDayData.value?.issues || []).map((i) => i.group_name).filter(Boolean));
  return Array.from(set);
});

const isReadOnlyDay = computed(() => {
  if (!activeDayData.value?.summary) return false;
  return !activeDayData.value.summary.isToday && !historicalEditUnlocked.value;
});

function openExportPreview(dateStr) {
  exportTargetDate.value = dateStr;
  showExportModal.value = true;
}

async function exportExcel(dateStr) {
  const res = await apiFetch(`/reports/${dateStr}/export/excel`, {
    method: 'POST',
    body: JSON.stringify({ includePendingReview: false }),
  });
  window.open(getAuthFileUrl(`/reports/exports/${res.exportRecord.id}/download`), '_blank');
  await refreshCurrentView();
}

async function quickApprove(issueId) {
  await apiFetch(`/issues/${issueId}/review`, {
    method: 'POST',
    body: JSON.stringify({ reviewStatus: 'Approved' }),
  });
  notify('Issue approved & reacted ❤️');
  await loadDay(selectedDate.value);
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

function toggleIssueSelection(id) {
  if (selectedIssueIds.value.includes(id)) {
    selectedIssueIds.value = selectedIssueIds.value.filter((x) => x !== id);
  } else {
    selectedIssueIds.value = [...selectedIssueIds.value, id];
  }
}

const allVisibleSelected = computed(() => {
  if (filteredIssues.value.length === 0) return false;
  return filteredIssues.value.every((i) => selectedIssueIds.value.includes(i.id));
});

function toggleSelectAllVisible() {
  if (allVisibleSelected.value) {
    const visibleSet = new Set(filteredIssues.value.map((i) => i.id));
    selectedIssueIds.value = selectedIssueIds.value.filter((id) => !visibleSet.has(id));
  } else {
    const merged = new Set([...selectedIssueIds.value, ...filteredIssues.value.map((i) => i.id)]);
    selectedIssueIds.value = Array.from(merged);
  }
}

function deleteSelectedIssues() {
  const ids = [...selectedIssueIds.value];
  if (ids.length === 0) return;
  askConfirm({
    title: `Delete ${ids.length} Selected Issue(s)`,
    message: `Are you sure you want to delete ${ids.length} selected issue(s)? You will have 5 seconds to undo.`,
    confirmLabel: `Delete (${ids.length})`,
    variant: 'danger',
    onConfirm: () => {
      selectedIssueIds.value = [];
      scheduleUndoableDelete({
        kind: 'issues_bulk',
        targetIds: ids,
        label: `${ids.length} selected issues`,
        onCommit: async () => {
          for (const id of ids) {
            await apiFetch(`/issues/${id}`, { method: 'DELETE' });
          }
          await loadDay(selectedDate.value);
        },
      });
    },
  });
}

function deleteIssue(issue) {
  askConfirm({
    title: 'Delete Issue',
    message: `Are you sure you want to delete "${issue.title}"? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete Issue',
    variant: 'danger',
    onConfirm: () => {
      scheduleUndoableDelete({
        kind: 'issue',
        targetId: issue.id,
        label: issue.title,
        onCommit: async () => {
          await apiFetch(`/issues/${issue.id}`, { method: 'DELETE' });
          await loadDay(selectedDate.value);
        },
      });
    },
  });
}

async function sendExportToTelegram(exp) {
  try {
    const res = await apiFetch(`/reports/exports/${exp.id}/send-telegram`, { method: 'POST' });
    notify(`Sent ${exp.filename} to ${res.sentCount} Telegram group(s)`);
  } catch (err) {
    notify(`Telegram send failed: ${err.message}`, 'error');
  }
}

function deleteExport(exp) {
  askConfirm({
    title: 'Delete Exported File',
    message: `Are you sure you want to delete "${exp.filename}"? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete Export',
    variant: 'danger',
    onConfirm: () => {
      scheduleUndoableDelete({
        kind: 'export',
        targetId: exp.id,
        label: exp.filename,
        onCommit: async () => {
          await apiFetch(`/reports/exports/${exp.id}`, { method: 'DELETE' });
          await loadDay(selectedDate.value);
        },
      });
    },
  });
}

async function addGroup() {
  if (!newGroup.value.chatId || !newGroup.value.title) return;
  await apiFetch('/telegram/groups', { method: 'POST', body: JSON.stringify(newGroup.value) });
  newGroup.value = { chatId: '', title: '' };
  notify('Telegram group added');
  await loadTelegramData();
}

async function toggleGroup(grp) {
  await apiFetch(`/telegram/groups/${grp.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ isEnabled: !grp.is_enabled }),
  });
  notify(`${grp.title} ${grp.is_enabled ? 'disabled' : 'enabled'}`);
  await loadTelegramData();
}

function removeGroup(grp) {
  askConfirm({
    title: 'Remove Telegram Group',
    message: `Remove "${grp.title}" (${grp.chat_id}) from authorized groups? You will have 5 seconds to undo.`,
    confirmLabel: 'Remove Group',
    variant: 'danger',
    onConfirm: () => {
      scheduleUndoableDelete({
        kind: 'group',
        targetId: grp.id,
        label: grp.title,
        onCommit: async () => {
          await apiFetch(`/telegram/groups/${grp.id}`, { method: 'DELETE' });
          await loadTelegramData();
        },
      });
    },
  });
}

async function saveBotToken() {
  if (!botTokenInput.value.trim()) {
    askConfirm({
      title: 'Disconnect Bot?',
      message: 'Saving an empty token will disconnect the Telegram bot and put it in Standby mode.',
      confirmLabel: 'Put in Standby',
      variant: 'warning',
      onConfirm: async () => {
        const res = await apiFetch('/telegram/token', {
          method: 'POST',
          body: JSON.stringify({ token: '' }),
        });
        botStatus.value = res.bot;
        notify(`Telegram bot status: ${res.bot.status}`);
      },
    });
    return;
  }
  const res = await apiFetch('/telegram/token', {
    method: 'POST',
    body: JSON.stringify({ token: botTokenInput.value }),
  });
  botStatus.value = res.bot;
  botTokenInput.value = '';
  notify(`Telegram bot status: ${res.bot.status}`);
}

async function reconnectBot() {
  reconnectingBot.value = true;
  try {
    const res = await apiFetch('/telegram/reconnect', { method: 'POST' });
    botStatus.value = res.bot;
    notify(`Telegram bot status: ${res.bot.status}`);
  } catch (err) {
    notify(err.message || 'Failed to reconnect bot', 'error');
  } finally {
    reconnectingBot.value = false;
  }
}

async function authorizeFromEvent(evt) {
  if (!evt?.chatId) return;
  try {
    await apiFetch('/telegram/groups', {
      method: 'POST',
      body: JSON.stringify({
        chatId: String(evt.chatId),
        title: evt.groupTitle || `Group ${evt.chatId}`,
      }),
    });
    notify(`Authorized "${evt.groupTitle || evt.chatId}" for collection`);
    await loadTelegramData();
  } catch (err) {
    notify(err.message || 'Failed to authorize group', 'error');
  }
}

function onManualImageChange(e) {
  manualImageFile.value = (e.target.files && e.target.files[0]) || null;
}

function onSelectManualGroup(e) {
  const chosen = groups.value.find((g) => g.chat_id === e.target.value);
  if (chosen) {
    manualMsg.value.chatId = chosen.chat_id;
    manualMsg.value.groupTitle = chosen.title;
  }
}

async function sendManualTestMessage() {
  if (!manualMsg.value.chatId) {
    notify('Please select an authorized group or enter a Chat ID.', 'error');
    return;
  }
  if (!manualMsg.value.text.trim() && !manualImageFile.value) {
    notify('Please enter message text or upload a screenshot image.', 'error');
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
    if (manualImageFile.value) {
      fd.append('image', manualImageFile.value);
    }
    const res = await apiFetch('/telegram/ingest-manual', {
      method: 'POST',
      body: fd,
    });
    manualMsg.value.text = '';
    manualImageFile.value = null;
    if (manualFileInputRef.value) {
      manualFileInputRef.value.value = '';
    }
    notify(res.sentToTelegram ? "Sent to Telegram group and saved to Today's Report" : "Message saved to Today's Report");
    await refreshCurrentView();
  } catch (err) {
    notify(`Failed to send test message: ${err.message}`, 'error');
  } finally {
    sendingManual.value = false;
  }
}

async function saveSettings() {
  await apiFetch('/settings', { method: 'PUT', body: JSON.stringify(settings.value) });
  updateClock();
  notify('Settings saved successfully');
}

async function createBackup() {
  await apiFetch('/settings/backups', { method: 'POST' });
  await loadSettingsData();
  notify('Database backup created');
}

function restoreBackup(b) {
  askConfirm({
    title: 'Restore Database Backup',
    message: `Restore "${b.filename}"? A safety backup of your current data will be created automatically first.`,
    confirmLabel: 'Restore Now',
    variant: 'warning',
    onConfirm: async () => {
      await apiFetch(`/settings/backups/${encodeURIComponent(b.filename)}/restore`, { method: 'POST' });
      notify(`Restored backup ${b.filename}`);
      await loadInitialData();
      await loadSettingsData();
    },
  });
}

function deleteBackup(b) {
  askConfirm({
    title: 'Delete Backup',
    message: `Delete backup "${b.filename}"? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete Backup',
    variant: 'danger',
    onConfirm: () => {
      scheduleUndoableDelete({
        kind: 'backup',
        targetId: b.filename,
        label: b.filename,
        onCommit: async () => {
          await apiFetch(`/settings/backups/${encodeURIComponent(b.filename)}`, { method: 'DELETE' });
          await loadSettingsData();
        },
      });
    },
  });
}

async function createAdmin() {
  if (!newAdmin.value.username || !newAdmin.value.password) return;
  await apiFetch('/auth/admins', { method: 'POST', body: JSON.stringify(newAdmin.value) });
  newAdmin.value = { username: '', displayName: '', password: '' };
  notify('Admin account created');
  await loadSettingsData();
}

function openProfileModal() {
  profileForm.value = {
    displayName: user.value?.displayName || '',
    username: user.value?.username || '',
    newPassword: '',
  };
  showProfileModal.value = true;
}

async function saveMyProfile() {
  profileSaving.value = true;
  try {
    const res = await apiFetch('/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(profileForm.value),
    });
    user.value = res.user;
    showProfileModal.value = false;
    notify('Profile updated successfully');
  } catch (err) {
    notify(`Error: ${err.message}`);
  } finally {
    profileSaving.value = false;
  }
}

function statusBadgeClass(status) {
  switch (status) {
    case 'Fixed':
    case 'Closed':
      return 'bg-emerald-100 text-emerald-800';
    case 'In Progress':
      return 'bg-blue-100 text-blue-800';
    case 'Pending':
      return 'bg-amber-100 text-amber-800';
    default:
      return 'bg-slate-100 text-slate-800';
  }
}

function reviewBadgeClass(review) {
  switch (review) {
    case 'Approved':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'Rejected':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    case 'Duplicate':
      return 'bg-slate-100 text-slate-600 border-slate-200';
    default:
      return 'bg-amber-50 text-amber-700 border-amber-200';
  }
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
  <!-- Login View -->
  <div v-if="!user" class="flex min-h-screen items-center justify-center bg-slate-100 p-4">
    <div class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
      <div class="mb-6 flex items-center gap-3">
        <div class="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-700 text-white">
          <FileText class="h-6 w-6" />
        </div>
        <div>
          <h1 class="text-xl font-bold text-slate-900">Issue Report Tracker</h1>
          <p class="text-xs text-slate-500">Telegram Daily Issue Automation</p>
        </div>
      </div>

      <form @submit.prevent="login" class="space-y-4">
        <div v-if="loginError" class="rounded-lg bg-red-50 p-3 text-xs text-red-700">{{ loginError }}</div>
        <div>
          <label class="block text-xs font-medium text-slate-700">Username</label>
          <input v-model="loginForm.username" required class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-700">Password</label>
          <input v-model="loginForm.password" type="password" required class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <button :disabled="loggingIn" class="w-full rounded-lg bg-blue-700 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
          {{ loggingIn ? 'Signing in...' : 'Sign In' }}
        </button>
      </form>
    </div>
  </div>

  <!-- Main Dashboard -->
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
          :class="[
            activeTab === 'today' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100',
            sidebarCollapsed ? 'justify-center px-2' : 'px-3'
          ]"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Clock class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Today's Report</span>
        </button>
        <button
          @click="switchTab('history')"
          :title="sidebarCollapsed ? 'Daily Reports' : ''"
          :class="[
            activeTab === 'history' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100',
            sidebarCollapsed ? 'justify-center px-2' : 'px-3'
          ]"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Calendar class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Daily Reports</span>
        </button>
        <button
          @click="switchTab('telegram')"
          :title="sidebarCollapsed ? 'Telegram & Groups' : ''"
          :class="[
            activeTab === 'telegram' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100',
            sidebarCollapsed ? 'justify-center px-2' : 'px-3'
          ]"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Bot class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Telegram &amp; Groups</span>
        </button>
        <button
          @click="switchTab('settings')"
          :title="sidebarCollapsed ? 'Settings & Backups' : ''"
          :class="[
            activeTab === 'settings' ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100',
            sidebarCollapsed ? 'justify-center px-2' : 'px-3'
          ]"
          class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
        >
          <Settings class="h-4 w-4 shrink-0" />
          <span v-if="!sidebarCollapsed">Settings &amp; Backups</span>
        </button>
      </nav>

      <div class="border-t border-slate-200 p-3 space-y-3">
        <div
          v-if="!sidebarCollapsed"
          class="flex items-center gap-2.5 rounded-lg bg-slate-50 px-3 py-2 text-xs"
        >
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
          <span
            :class="botStatusBadgeClass"
            class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
          >
            {{ botStatusLabel }}
          </span>
        </div>
        <div :class="sidebarCollapsed ? 'flex-col gap-2' : 'justify-between gap-2'" class="flex items-center">
          <button
            v-if="!sidebarCollapsed"
            @click="openProfileModal"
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
            @click="openProfileModal"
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

      <!-- TODAY / SELECTED DAY VIEW -->
      <section v-if="activeTab === 'today' && activeDayData" class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <div class="flex items-center gap-2.5">
              <h2 class="text-2xl font-bold text-slate-900">
                {{ activeDayData.summary.isToday ? "Today's Report" : activeDayData.summary.formattedDate }}
              </h2>
              <span class="rounded-full bg-blue-100 px-3 py-0.5 text-xs font-semibold text-blue-800">
                {{ activeDayData.summary.collectionStatus }}
              </span>
            </div>
            <p class="mt-1 text-sm text-slate-500">
              {{ activeDayData.summary.formattedDate }}
              <span class="mx-1.5 text-slate-300">•</span>
              <span>Cutoff: {{ settings.collection_end_time === '23:59' ? 'Whole Day' : (settings.collection_end_time || 'Whole Day') }}</span>
              <span v-if="settings.auto_export_enabled === 'true'" class="mx-1.5 text-slate-300">•</span>
              <span v-if="settings.auto_export_enabled === 'true'" class="text-blue-700 font-medium">Auto-Export: {{ settings.preferred_export_time }}</span>
              <span v-if="activeDayData.summary.lastExportedAt"> • Last Exported: {{ new Date(activeDayData.summary.lastExportedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }}</span>
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-2.5">
            <div class="inline-flex items-center gap-2.5 rounded-full border border-blue-200/80 bg-gradient-to-r from-blue-50 to-slate-50 px-4 py-2 shadow-sm">
              <span class="relative flex h-2 w-2">
                <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
                <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
              </span>
              <Clock class="h-3.5 w-3.5 text-blue-700" />
              <span class="text-xs font-semibold tabular-nums text-slate-800">{{ currentClock }}</span>
              <span class="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
                {{ (settings.timezone || 'Asia/Phnom_Penh').split('/').pop().replace('_', ' ') }}
              </span>
            </div>
            <button
              v-if="!activeDayData.summary.isToday"
              @click="historicalEditUnlocked = !historicalEditUnlocked"
              class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <component :is="historicalEditUnlocked ? Unlock : Lock" class="h-3.5 w-3.5" />
              {{ historicalEditUnlocked ? 'Lock Edits' : 'Unlock to Edit' }}
            </button>
            <button
              @click="showAddModal = true"
              class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              <Plus class="h-4 w-4" /> Add Issue
            </button>
            <button
              @click="openExportPreview(activeDayData.summary.reportingDate)"
              class="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-blue-800"
            >
              <Eye class="h-4 w-4" />
              Preview &amp; Export Word
            </button>
          </div>
        </div>

        <!-- Summary Cards -->
        <div class="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
            <div class="text-xs font-medium text-slate-500">Total Receives</div>
            <div class="mt-1 text-2xl font-bold text-slate-900">{{ activeDayData.summary.stats.total }}</div>
          </div>
          <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
            <div class="text-xs font-medium text-slate-500">Fixed</div>
            <div class="mt-1 text-2xl font-bold text-emerald-600">{{ activeDayData.summary.stats.fixedCount }}</div>
          </div>
          <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
            <div class="text-xs font-medium text-slate-500">Not Yet Fix</div>
            <div class="mt-1 text-2xl font-bold text-amber-600">
              {{ activeDayData.summary.stats.newCount + activeDayData.summary.stats.pendingCount + activeDayData.summary.stats.inProgressCount }}
            </div>
          </div>
          <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
            <div class="text-xs font-medium text-slate-500">Awaiting Review</div>
            <div class="mt-1 text-2xl font-bold text-rose-600">{{ activeDayData.summary.stats.pendingReview }}</div>
          </div>
        </div>

        <!-- Filter Bar -->
        <div class="rounded-xl border border-slate-200 bg-white p-4">
          <div class="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Filter &amp; Search Issues</div>
          <div class="flex flex-wrap items-center gap-3">
            <div class="relative flex-1 min-w-[200px]">
              <Search class="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <input v-model="searchQuery" placeholder="Search issues, SO reference, reporter..." class="w-full rounded-lg border border-slate-200 py-1.5 pl-9 pr-3 text-sm" />
            </div>
            <select v-model="filterStatus" class="rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
              <option value="">All Statuses</option>
              <option>New</option>
              <option>Pending</option>
              <option>In Progress</option>
              <option>Fixed</option>
              <option>Closed</option>
            </select>
            <select v-model="filterReview" class="rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
              <option value="">All Review States</option>
              <option>Pending Review</option>
              <option>Approved</option>
              <option>Rejected</option>
              <option>Duplicate</option>
            </select>
            <select v-model="filterGroup" class="rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
              <option value="">All Groups</option>
              <option v-for="g in uniqueGroups" :key="g" :value="g">{{ g }}</option>
            </select>
            <button
              @click="showHiddenIssues = !showHiddenIssues"
              :class="showHiddenIssues ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600'"
              class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-slate-50"
              title="Show or hide Rejected/Duplicate issues"
            >
              <component :is="showHiddenIssues ? EyeOff : Eye" class="h-3.5 w-3.5" />
              {{ showHiddenIssues ? 'Hide Rejected' : 'Show Hidden' }}
            </button>
          </div>
        </div>

        <!-- Bulk Selection Bar -->
        <div
          v-if="selectedIssueIds.length > 0 && !isReadOnlyDay"
          class="flex items-center justify-between rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5"
        >
          <span class="text-sm font-medium text-rose-900">{{ selectedIssueIds.length }} issue(s) selected</span>
          <div class="flex items-center gap-2">
            <button
              @click="selectedIssueIds = []"
              class="rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Clear Selection
            </button>
            <button
              @click="deleteSelectedIssues"
              class="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
            >
              <Trash2 class="h-3.5 w-3.5" /> Delete Selected ({{ selectedIssueIds.length }})
            </button>
          </div>
        </div>

        <!-- Issues Table -->
        <div class="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
          <table class="min-w-full divide-y divide-slate-200 text-sm">
            <thead class="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-500">
              <tr>
                <th v-if="!isReadOnlyDay" class="px-3 py-3 text-center">
                  <input
                    type="checkbox"
                    :checked="allVisibleSelected"
                    @change="toggleSelectAllVisible"
                    class="rounded border-slate-300"
                    title="Select all visible issues"
                  />
                </th>
                <th class="px-4 py-3 text-center">No</th>
                <th class="px-4 py-3 text-left">Issue/Request</th>
                <th class="px-4 py-3 text-left">Group</th>
                <th class="px-4 py-3 text-left">Reported By</th>
                <th class="px-4 py-3 text-left">Time</th>
                <th class="px-4 py-3 text-left">Solve Date</th>
                <th class="px-4 py-3 text-left">Status</th>
                <th class="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-if="filteredIssues.length === 0">
                <td :colspan="isReadOnlyDay ? 8 : 9" class="px-6 py-10 text-center text-sm text-slate-400">
                  No issues collected for {{ activeDayData.summary.formattedDate }} yet.
                </td>
              </tr>
              <tr v-for="(issue, idx) in filteredIssues" :key="issue.id" class="hover:bg-slate-50/70">
                <td v-if="!isReadOnlyDay" class="whitespace-nowrap px-3 py-3 text-center">
                  <input
                    type="checkbox"
                    :checked="selectedIssueIds.includes(issue.id)"
                    @change="toggleIssueSelection(issue.id)"
                    class="rounded border-slate-300"
                  />
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-center font-semibold text-slate-600">{{ idx + 1 }}</td>
                <td class="max-w-sm px-4 py-3">
                  <div class="flex items-center gap-3">
                    <img
                      v-if="issue.attachments && issue.attachments.length > 0 && issue.attachments[0].download_status === 'downloaded'"
                      :src="getAuthFileUrl(`/issues/attachments/${issue.attachments[0].id}/file`)"
                      alt="Screenshot"
                      class="h-12 w-16 shrink-0 rounded border border-slate-200 object-cover bg-slate-50"
                    />
                    <div class="min-w-0">
                      <div class="truncate font-medium text-slate-900">{{ issue.title }}</div>
                      <div class="truncate text-xs text-slate-500">{{ issue.reason }}</div>
                    </div>
                  </div>
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-slate-700">{{ issue.group_name }}</td>
                <td class="whitespace-nowrap px-4 py-3 text-slate-700">{{ issue.reported_by }}</td>
                <td class="whitespace-nowrap px-4 py-3 text-xs text-slate-500">{{ issue.request_time }}</td>
                <td class="whitespace-nowrap px-4 py-3 text-xs text-slate-600">{{ issue.fixed_time || '-' }}</td>
                <td class="whitespace-nowrap px-4 py-3">
                  <span :class="statusBadgeClass(issue.status)" class="rounded-full px-2.5 py-0.5 text-xs font-medium">
                    {{ issue.status === 'Fixed' ? 'Fixed' : 'Not yet fix' }}
                  </span>
                </td>
                <td class="whitespace-nowrap px-4 py-3 text-right space-x-2">
                  <button
                    v-if="issue.review_status === 'Pending Review' && !isReadOnlyDay"
                    @click="quickApprove(issue.id)"
                    class="rounded bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                  >
                    Approve
                  </button>
                  <button
                    @click="selectedIssueId = issue.id; showIssueModal = true"
                    class="inline-flex items-center gap-1 rounded bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200"
                  >
                    <Eye class="h-3.5 w-3.5" /> View
                  </button>
                  <button
                    v-if="!isReadOnlyDay"
                    @click="deleteIssue(issue)"
                    title="Delete issue"
                    class="inline-flex items-center rounded bg-rose-50 p-1.5 text-rose-600 hover:bg-rose-100"
                  >
                    <Trash2 class="h-3.5 w-3.5" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Live Bot Incoming Activity / Diagnostics -->
        <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-3">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-base font-semibold text-slate-900">Recent Incoming Telegram Activity</h3>
              <p class="text-xs text-slate-500">Live diagnostics showing collected messages or why an incoming message was skipped.</p>
            </div>
          </div>
          <div v-if="!botStatus.recentEvents || botStatus.recentEvents.length === 0" class="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-400">
            No incoming Telegram events recorded since the server started.
          </div>
          <div v-else class="divide-y divide-slate-100 rounded-lg border border-slate-200">
            <div
              v-for="evt in botStatus.recentEvents"
              :key="evt.id"
              class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span
                    :class="
                      evt.outcome === 'ignored'
                        ? 'bg-amber-100 text-amber-800'
                        : evt.outcome === 'error'
                        ? 'bg-rose-100 text-rose-700'
                        : 'bg-emerald-100 text-emerald-700'
                    "
                    class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase"
                  >
                    {{ evt.outcome }}
                  </span>
                  <span class="font-semibold text-slate-800">{{ evt.groupTitle }}</span>
                  <span class="text-slate-400">by {{ evt.senderName }}</span>
                  <span v-if="evt.reason" class="font-mono text-[11px] text-rose-600">({{ evt.reason }})</span>
                </div>
                <p v-if="evt.textPreview" class="mt-0.5 truncate text-slate-500">{{ evt.textPreview }}</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <button
                  v-if="evt.reason === 'unauthorized_or_disabled_group' && !groups.some((g) => g.chat_id === String(evt.chatId))"
                  @click="authorizeFromEvent(evt)"
                  class="rounded bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-800"
                >
                  + Authorize Group
                </button>
                <span class="text-[11px] text-slate-400">{{ new Date(evt.timestamp).toLocaleTimeString() }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Export History for Selected Day -->
        <div v-if="activeDayData.summary.exports.length > 0" class="rounded-xl border border-slate-200 bg-white p-5">
          <h3 class="text-sm font-semibold text-slate-900">Export History ({{ activeDayData.summary.reportingDate }})</h3>
          <div class="mt-3 overflow-x-auto">
            <table class="min-w-full divide-y divide-slate-200 text-xs">
              <thead class="bg-slate-50 text-slate-500">
                <tr>
                  <th class="px-3 py-2 text-left">Version</th>
                  <th class="px-3 py-2 text-left">Format</th>
                  <th class="px-3 py-2 text-left">Filename</th>
                  <th class="px-3 py-2 text-left">Issues</th>
                  <th class="px-3 py-2 text-left">Exported By</th>
                  <th class="px-3 py-2 text-left">Time</th>
                  <th class="px-3 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100">
                <tr
                  v-for="exp in activeDayData.summary.exports.filter((e) => !pendingDeletes.some((d) => d.kind === 'export' && d.targetId === e.id))"
                  :key="exp.id"
                >
                  <td class="px-3 py-2 font-semibold">
                    v{{ exp.version }}
                    <span v-if="exp.is_outdated" class="ml-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800">Outdated</span>
                  </td>
                  <td class="px-3 py-2 uppercase">{{ exp.format }}</td>
                  <td class="px-3 py-2 font-mono">{{ exp.filename }}</td>
                  <td class="px-3 py-2">{{ exp.issue_count }}</td>
                  <td class="px-3 py-2">{{ exp.exported_by }}</td>
                  <td class="px-3 py-2 text-slate-500">{{ exp.created_at }}</td>
                  <td class="px-3 py-2 text-right space-x-3">
                    <button
                      @click="sendExportToTelegram(exp)"
                      title="Send to Telegram Group"
                      class="inline-flex items-center gap-1 font-medium text-emerald-700 hover:underline"
                    >
                      <Send class="h-3.5 w-3.5" /> Send Telegram
                    </button>
                    <a
                      :href="getAuthFileUrl(`/reports/exports/${exp.id}/download`)"
                      target="_blank"
                      class="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                    >
                      <Download class="h-3.5 w-3.5" /> Download
                    </a>
                    <button
                      @click="deleteExport(exp)"
                      title="Delete export"
                      class="inline-flex items-center text-rose-600 hover:text-rose-800"
                    >
                      <Trash2 class="h-3.5 w-3.5" />
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- DAILY REPORTS HISTORY PAGE -->
      <section v-if="activeTab === 'history'" class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 class="text-2xl font-bold text-slate-900">Daily Reports History</h2>
            <p class="text-sm text-slate-500">Pick any date to view past issues, review changes, or export the Word report again.</p>
          </div>
          <div class="flex flex-wrap items-center gap-3">
            <div class="inline-flex items-center gap-2.5 rounded-full border border-blue-200/80 bg-gradient-to-r from-blue-50 to-slate-50 px-4 py-2 shadow-sm">
              <span class="relative flex h-2 w-2">
                <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
                <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
              </span>
              <Clock class="h-3.5 w-3.5 text-blue-700" />
              <span class="text-xs font-semibold tabular-nums text-slate-800">{{ currentClock }}</span>
              <span class="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
                {{ (settings.timezone || 'Asia/Phnom_Penh').split('/').pop().replace('_', ' ') }}
              </span>
            </div>
            <input type="date" v-model="selectedDate" class="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
            <button @click="openDateReport(selectedDate)" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800">
              Open Date
            </button>
          </div>
        </div>

        <div class="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
          <table class="min-w-full divide-y divide-slate-200 text-sm">
            <thead class="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-500">
              <tr>
                <th class="px-4 py-3 text-left">Date</th>
                <th class="px-4 py-3 text-right">Total Issues</th>
                <th class="px-4 py-3 text-right">Fixed</th>
                <th class="px-4 py-3 text-right">Pending</th>
                <th class="px-4 py-3 text-right">In Progress</th>
                <th class="px-4 py-3 text-left">Review Status</th>
                <th class="px-4 py-3 text-left">Export Status</th>
                <th class="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-100">
              <tr v-for="rep in reportsList" :key="rep.reportingDate" class="hover:bg-slate-50">
                <td class="px-4 py-3 font-medium text-slate-900">
                  {{ rep.formattedDate }}
                  <span v-if="rep.isToday" class="ml-1.5 rounded bg-blue-100 px-2 py-0.5 text-[11px] font-semibold text-blue-800">Today</span>
                </td>
                <td class="px-4 py-3 text-right font-semibold">{{ rep.stats.total }}</td>
                <td class="px-4 py-3 text-right text-emerald-700">{{ rep.stats.fixedCount }}</td>
                <td class="px-4 py-3 text-right text-amber-700">{{ rep.stats.newCount + rep.stats.pendingCount }}</td>
                <td class="px-4 py-3 text-right text-blue-700">{{ rep.stats.inProgressCount }}</td>
                <td class="px-4 py-3 text-xs text-slate-600">{{ rep.reviewStatusSummary }}</td>
                <td class="px-4 py-3">
                  <span class="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                    {{ rep.collectionStatus }} ({{ rep.exportCount }})
                  </span>
                </td>
                <td class="px-4 py-3 text-right space-x-2">
                  <button @click="openDateReport(rep.reportingDate)" class="rounded bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200">
                    View Report
                  </button>
                  <button @click="openExportPreview(rep.reportingDate)" class="rounded bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100">
                    Export Word
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Live Bot Incoming Activity / Diagnostics -->
        <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-3">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-base font-semibold text-slate-900">Recent Incoming Telegram Activity</h3>
              <p class="text-xs text-slate-500">Live diagnostics showing collected messages or why an incoming message was skipped.</p>
            </div>
          </div>
          <div v-if="!botStatus.recentEvents || botStatus.recentEvents.length === 0" class="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-400">
            No incoming Telegram events recorded since the server started.
          </div>
          <div v-else class="divide-y divide-slate-100 rounded-lg border border-slate-200">
            <div
              v-for="evt in botStatus.recentEvents"
              :key="evt.id"
              class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span
                    :class="
                      evt.outcome === 'ignored'
                        ? 'bg-amber-100 text-amber-800'
                        : evt.outcome === 'error'
                        ? 'bg-rose-100 text-rose-700'
                        : 'bg-emerald-100 text-emerald-700'
                    "
                    class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase"
                  >
                    {{ evt.outcome }}
                  </span>
                  <span class="font-semibold text-slate-800">{{ evt.groupTitle }}</span>
                  <span class="text-slate-400">by {{ evt.senderName }}</span>
                  <span v-if="evt.reason" class="font-mono text-[11px] text-rose-600">({{ evt.reason }})</span>
                </div>
                <p v-if="evt.textPreview" class="mt-0.5 truncate text-slate-500">{{ evt.textPreview }}</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <button
                  v-if="evt.reason === 'unauthorized_or_disabled_group' && !groups.some((g) => g.chat_id === String(evt.chatId))"
                  @click="authorizeFromEvent(evt)"
                  class="rounded bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-800"
                >
                  + Authorize Group
                </button>
                <span class="text-[11px] text-slate-400">{{ new Date(evt.timestamp).toLocaleTimeString() }}</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- TELEGRAM & GROUPS PAGE -->
      <section v-if="activeTab === 'telegram'" class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 class="text-2xl font-bold text-slate-900">Telegram Bot &amp; Groups</h2>
            <p class="text-sm text-slate-500">Connect your Telegram bot and choose which support groups it monitors.</p>
          </div>
          <div class="inline-flex items-center gap-2.5 rounded-full border border-blue-200/80 bg-gradient-to-r from-blue-50 to-slate-50 px-4 py-2 shadow-sm">
            <span class="relative flex h-2 w-2">
              <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
              <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
            </span>
            <Clock class="h-3.5 w-3.5 text-blue-700" />
            <span class="text-xs font-semibold tabular-nums text-slate-800">{{ currentClock }}</span>
            <span class="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
              {{ (settings.timezone || 'Asia/Phnom_Penh').split('/').pop().replace('_', ' ') }}
            </span>
          </div>
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-4">
            <div class="flex items-center gap-3.5">
              <img
                v-if="botStatus.hasAvatar"
                :src="getAuthFileUrl('/telegram/avatar')"
                alt="Bot Avatar"
                class="h-12 w-12 rounded-full border border-slate-200 object-cover shadow-sm"
              />
              <div v-else class="flex h-12 w-12 items-center justify-center rounded-full bg-blue-100 text-blue-700">
                <Bot class="h-6 w-6" />
              </div>
              <div>
                <div class="flex items-center gap-2">
                  <h3 class="text-base font-semibold text-slate-900">{{ botStatus.displayName || 'Telegram Bot' }}</h3>
                  <span
                    :class="botStatusBadgeClass"
                    class="rounded-full px-2.5 py-0.5 text-xs font-semibold"
                  >
                    {{ botStatusLabel }}
                  </span>
                  <span
                    v-if="botStatus.status === 'running' && botStatus.mode"
                    class="rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700"
                  >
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
              <input
                v-model="botTokenInput"
                :type="showBotToken ? 'text' : 'password'"
                placeholder="Paste Telegram Bot Token (from @BotFather) when ready..."
                class="w-full rounded-lg border border-slate-300 py-2 pl-3 pr-10 text-sm"
              />
              <button
                type="button"
                @click="showBotToken = !showBotToken"
                class="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
                title="Show or hide token"
              >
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
            <button @click="addGroup" class="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">
              Add Group
            </button>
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
              <tr
                v-for="grp in groups.filter((g) => !pendingDeletes.some((d) => d.kind === 'group' && d.targetId === g.id))"
                :key="grp.id"
              >
                <td class="px-3 py-2 font-mono text-xs">
                  <div class="inline-flex items-center gap-2">
                    <span>{{ revealedGroupIds[grp.id] ? grp.chat_id : '•••••••••••••' }}</span>
                    <button
                      type="button"
                      @click="revealedGroupIds[grp.id] = !revealedGroupIds[grp.id]"
                      class="text-slate-400 hover:text-slate-600"
                      title="Show or hide Chat ID"
                    >
                      <component :is="revealedGroupIds[grp.id] ? EyeOff : Eye" class="h-3.5 w-3.5" />
                    </button>
                  </div>
                </td>
                <td class="px-3 py-2 font-medium">{{ grp.title }}</td>
                <td class="px-3 py-2">
                  <button
                    @click="toggleGroup(grp)"
                    :class="grp.is_enabled ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'"
                    class="rounded-full px-2.5 py-0.5 text-xs font-medium"
                  >
                    {{ grp.is_enabled ? 'Enabled' : 'Disabled' }}
                  </button>
                </td>
                <td class="px-3 py-2 text-xs text-slate-500">{{ grp.last_message_at || '-' }}</td>
                <td class="px-3 py-2 text-right">
                  <button @click="removeGroup(grp)" class="text-rose-600 hover:text-rose-800">
                    <Trash2 class="h-4 w-4" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Live Bot Incoming Activity / Diagnostics -->
        <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-3">
          <div class="flex items-center justify-between">
            <div>
              <h3 class="text-base font-semibold text-slate-900">Recent Incoming Telegram Activity</h3>
              <p class="text-xs text-slate-500">Live diagnostics showing collected messages or why an incoming message was skipped.</p>
            </div>
          </div>
          <div v-if="!botStatus.recentEvents || botStatus.recentEvents.length === 0" class="rounded-lg border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-400">
            No incoming Telegram events recorded since the server started.
          </div>
          <div v-else class="divide-y divide-slate-100 rounded-lg border border-slate-200">
            <div
              v-for="evt in botStatus.recentEvents"
              :key="evt.id"
              class="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span
                    :class="
                      evt.outcome === 'ignored'
                        ? 'bg-amber-100 text-amber-800'
                        : evt.outcome === 'error'
                        ? 'bg-rose-100 text-rose-700'
                        : 'bg-emerald-100 text-emerald-700'
                    "
                    class="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase"
                  >
                    {{ evt.outcome }}
                  </span>
                  <span class="font-semibold text-slate-800">{{ evt.groupTitle }}</span>
                  <span class="text-slate-400">by {{ evt.senderName }}</span>
                  <span v-if="evt.reason" class="font-mono text-[11px] text-rose-600">({{ evt.reason }})</span>
                </div>
                <p v-if="evt.textPreview" class="mt-0.5 truncate text-slate-500">{{ evt.textPreview }}</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <button
                  v-if="evt.reason === 'unauthorized_or_disabled_group' && !groups.some((g) => g.chat_id === String(evt.chatId))"
                  @click="authorizeFromEvent(evt)"
                  class="rounded bg-blue-700 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-800"
                >
                  + Authorize Group
                </button>
                <span class="text-[11px] text-slate-400">{{ new Date(evt.timestamp).toLocaleTimeString() }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Manual Forward / Message Ingestion (Collapsible) -->
        <details class="rounded-xl border border-slate-200 bg-white p-6">
          <summary class="cursor-pointer text-sm font-semibold text-slate-900">
            Test / Forward a Message Manually
          </summary>
          <div class="mt-4 space-y-4">
            <p class="text-xs text-slate-500">Submit a Telegram issue message manually to test extraction and daily collection.</p>
            <div class="grid gap-3 sm:grid-cols-3">
              <div v-if="groups.length > 0">
                <select
                  :value="manualMsg.chatId"
                  @change="onSelectManualGroup"
                  class="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="" disabled>Select Authorized Group...</option>
                  <option v-for="g in groups" :key="g.id" :value="g.chat_id">{{ g.title }}</option>
                </select>
              </div>
              <input
                v-else
                v-model="manualMsg.chatId"
                placeholder="Chat ID (e.g. -100xxxxxxxxxx)"
                class="rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <input v-model="manualMsg.groupTitle" placeholder="Group Name" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
              <input v-model="manualMsg.senderName" placeholder="Reporter Name" class="rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </div>
            <textarea v-model="manualMsg.text" rows="3" placeholder="Inventory Costing Team, Sophalmonineath Mai, 1:15PM,&#10;&#10;Ask for support on credit note...&#10;&#10;Not yet fix" class="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"></textarea>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="flex flex-wrap items-center gap-4">
                <label class="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100">
                  <span>{{ manualImageFile ? manualImageFile.name : 'Upload Screenshot Image...' }}</span>
                  <input ref="manualFileInputRef" type="file" accept="image/*" @change="onManualImageChange" class="hidden" />
                </label>
                <label class="inline-flex items-center gap-2 text-xs text-slate-700">
                  <input type="checkbox" v-model="manualMsg.sendToTelegram" class="rounded border-slate-300" />
                  Also send to Telegram group
                </label>
              </div>
              <button
                @click="sendManualTestMessage"
                :disabled="sendingManual"
                class="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-50"
              >
                <Send class="h-4 w-4" /> {{ sendingManual ? 'Sending...' : 'Send Test Message' }}
              </button>
            </div>
          </div>
        </details>
      </section>

      <!-- SETTINGS & BACKUPS PAGE -->
      <section v-if="activeTab === 'settings'" class="space-y-6">
        <div class="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 class="text-2xl font-bold text-slate-900">Settings &amp; Backups</h2>
            <p class="text-sm text-slate-500">Customize your daily schedule, auto-export, bot reactions, database backups, and admin accounts.</p>
          </div>
          <div class="inline-flex items-center gap-2.5 rounded-full border border-blue-200/80 bg-gradient-to-r from-blue-50 to-slate-50 px-4 py-2 shadow-sm">
            <span class="relative flex h-2 w-2">
              <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
              <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
            </span>
            <Clock class="h-3.5 w-3.5 text-blue-700" />
            <span class="text-xs font-semibold tabular-nums text-slate-800">{{ currentClock }}</span>
            <span class="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
              {{ (settings.timezone || 'Asia/Phnom_Penh').split('/').pop().replace('_', ' ') }}
            </span>
          </div>
        </div>

        <div class="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
          <div>
            <h3 class="text-base font-semibold text-slate-900">General &amp; Bot Collection Settings</h3>
            <p class="text-xs text-slate-500">Set your timezone, working days, daily cutoff time, and automatic Word export &amp; Telegram delivery.</p>
          </div>
          <div class="grid gap-4 sm:grid-cols-2">
            <div>
              <label class="block text-xs font-semibold text-slate-700">Timezone</label>
              <select v-model="settings.timezone" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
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
              <input v-model="settings.report_title" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Auto-Export &amp; Send Time</label>
              <input
                v-model="settings.preferred_export_time"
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
                  v-model="settings.collection_end_time"
                  type="time"
                  @click="$event.target.showPicker && $event.target.showPicker()"
                  class="w-full cursor-pointer rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
                <button
                  type="button"
                  @click="settings.collection_end_time = '23:59'"
                  class="whitespace-nowrap rounded-lg border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Whole Day
                </button>
              </div>
              <p class="mt-1 text-[11px] text-slate-400">Ignore messages sent after this time (click Whole Day for 23:59).</p>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Bot Working Days</label>
              <select v-model="settings.collection_days" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="everyday">Every Day (Monday – Sunday)</option>
                <option value="mon_fri">Monday to Friday (Weekdays)</option>
                <option value="sat_sun">Weekend (Saturday &amp; Sunday)</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Telegram Auto-Collection</label>
              <select v-model="settings.collection_enabled" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="true">Enabled (Collect messages)</option>
                <option value="false">Paused (Stop collecting)</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Bot Heart Reaction (❤️)</label>
              <select v-model="settings.react_on_collect" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="on_approve">Auto react ❤️ when Approved</option>
                <option value="on_collect">Auto react ❤️ when Collected</option>
                <option value="disabled">Disable react ❤️</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Require Image for New Issues</label>
              <select v-model="settings.require_image_for_issue" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="true">Yes (Ignore text-only chat messages)</option>
                <option value="false">No (Collect text-only messages too)</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Auto-Export Word at Scheduled Time</label>
              <select v-model="settings.auto_export_enabled" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="false">Disabled (Manual export only)</option>
                <option value="true">Enabled (Auto-export at Auto-Export Time)</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Auto-Send Exported Word to Telegram Group</label>
              <select v-model="settings.auto_send_to_group" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
                <option value="true">Yes (Send .docx file into Telegram group)</option>
                <option value="false">No (Save in dashboard only)</option>
              </select>
            </div>
          </div>
          <button @click="saveSettings" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800">
            Save Settings
          </button>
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
      :read-only="isReadOnlyDay"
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

    <!-- My Profile Modal -->
    <Transition name="modal">
    <div v-if="showProfileModal" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-[1px]">
      <div class="w-full max-w-md rounded-2xl bg-white shadow-2xl">
        <div class="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div class="flex items-center gap-3">
            <div class="flex h-10 w-10 items-center justify-center rounded-full bg-blue-700 text-sm font-bold text-white">
              {{ (profileForm.displayName || profileForm.username || 'A').slice(0, 2).toUpperCase() }}
            </div>
            <div>
              <h3 class="text-base font-bold text-slate-900">My Profile</h3>
              <p class="text-xs text-slate-500">Update your display name, username, or password</p>
            </div>
          </div>
          <button @click="showProfileModal = false" class="rounded-lg p-1 text-slate-400 hover:bg-slate-100">×</button>
        </div>
        <div class="space-y-4 p-6">
          <div>
            <label class="block text-xs font-semibold text-slate-700">Display Name</label>
            <input v-model="profileForm.displayName" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-700">Username</label>
            <input v-model="profileForm.username" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-700">New Password (leave blank to keep current)</label>
            <div class="relative mt-1">
              <input
                v-model="profileForm.newPassword"
                :type="showProfilePassword ? 'text' : 'password'"
                placeholder="Min 6 characters"
                class="w-full rounded-lg border border-slate-300 py-2 pl-3 pr-9 text-sm"
              />
              <button
                type="button"
                @click="showProfilePassword = !showProfilePassword"
                class="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
              >
                <component :is="showProfilePassword ? EyeOff : Eye" class="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
        <div class="flex justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
          <button @click="showProfileModal = false" class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700">
            Cancel
          </button>
          <button @click="saveMyProfile" :disabled="profileSaving" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
            {{ profileSaving ? 'Saving...' : 'Save Profile' }}
          </button>
        </div>
      </div>
    </div>
    </Transition>

    <!-- Top-Right Toast Stack (Notifications & Delete Undo) -->
    <TransitionGroup
      name="toast"
      tag="div"
      class="fixed top-5 right-5 z-[70] flex w-80 flex-col gap-2.5"
    >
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
          <button
            @click="undoDelete(item.uid)"
            class="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500"
          >
            Undo
          </button>
        </div>
        <div class="h-1 w-full bg-slate-800">
          <div
            class="h-1 bg-rose-500 transition-all duration-1000 linear"
            :style="{ width: `${(item.secondsLeft / item.totalSeconds) * 100}%` }"
          ></div>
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
        <button @click="toasts = toasts.filter((x) => x.id !== t.id)" class="text-slate-400 hover:text-slate-600">
          ×
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>
