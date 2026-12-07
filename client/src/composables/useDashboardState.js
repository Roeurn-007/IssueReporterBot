import { ref, computed } from 'vue';
import { apiFetch, getToken, setToken } from '../api';

export function useDashboardState() {
  const user = ref(null);
  const activeTab = ref('today');
  const selectedDate = ref('');
  const todaySummary = ref(null);
  const activeDayData = ref(null);
  const reportsList = ref([]);
  const botStatus = ref({ status: 'standby', mode: null, tokenConfigured: false, username: null, recentEvents: [] });
  const groups = ref([]);
  const settings = ref({});
  const backups = ref([]);
  const admins = ref([]);
  const toasts = ref([]);
  const pendingDeletes = ref([]);
  const currentClock = ref('');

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
    if (typeof fn === 'function') await fn();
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

  async function loadDay(dateStr) {
    if (!dateStr) return;
    activeDayData.value = await apiFetch(`/reports/${dateStr}`);
  }

  async function loadReportsHistory() {
    const res = await apiFetch('/reports');
    reportsList.value = res.reports;
  }

  async function loadTelegramData() {
    const [botRes, grpRes] = await Promise.all([apiFetch('/telegram/status'), apiFetch('/telegram/groups')]);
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

  function connectSSE() {
    if (eventSource) eventSource.close();
    const token = getToken();
    if (!token) return;
    eventSource = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    eventSource.onmessage = (e) => {
      try {
        const evt = JSON.parse(e.data);
        if (['issue_ingested', 'issue_created', 'issue_updated', 'issue_reviewed', 'report_exported'].includes(evt.type)) {
          notify(`Live update: ${evt.type.replace('_', ' ')}`);
          refreshCurrentView();
        } else if (evt.type === 'auto_export_error') {
          notify(`Auto-Export Telegram Error: ${evt.payload?.error || 'Failed to send'}`);
        } else if (evt.type === 'bot_status') {
          botStatus.value = evt.payload;
        } else if (evt.type === 'bot_activity') {
          const cur = Array.isArray(botStatus.value.recentEvents) ? botStatus.value.recentEvents : [];
          botStatus.value = { ...botStatus.value, recentEvents: [evt.payload, ...cur].slice(0, 15) };
        }
      } catch {
        // ignore heartbeat
      }
    };
  }

  function closeSSE() {
    if (eventSource) eventSource.close();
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

  function logout() {
    setToken('');
    user.value = null;
    closeSSE();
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

  function scheduleUndoableDelete({ kind, targetId, targetIds = null, label, delaySeconds = 5, onCommit }) {
    const uid = `${kind}-${targetId || 'bulk'}-${Date.now()}`;
    const entry = { uid, kind, targetId, targetIds, label, secondsLeft: delaySeconds, totalSeconds: delaySeconds, intervalId: null, onCommit };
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

  return {
    user, activeTab, selectedDate, activeDayData, reportsList,
    botStatus, botStatusLabel, botStatusBadgeClass, groups, settings,
    backups, admins, toasts, pendingDeletes, currentClock, confirmState,
    notify, askConfirm, handleConfirmOk, updateClock,
    loadInitialData, loadDay, loadTelegramData, loadSettingsData,
    refreshCurrentView, switchTab, checkAuth, onAuthenticated,
    logout, requestLogout, closeSSE, scheduleUndoableDelete, undoDelete,
  };
}
