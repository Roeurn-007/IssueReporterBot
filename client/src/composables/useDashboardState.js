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
  const lastLiveEvent = ref(null);
  const wakingServer = ref(false);
  const serverConnectionError = ref('');
  const realtimeConnected = ref(false);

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
  let webSocket = null;
  let wsReconnectTimer = null;
  let wsRetryAttempt = 0;
  let realtimeClosedManually = false;
  let hadConnectedOnce = false;
  let refreshDebounceTimer = null;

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

  function scheduleRefreshCurrentView() {
    if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
    refreshDebounceTimer = setTimeout(() => {
      refreshDebounceTimer = null;
      refreshCurrentView().catch(() => {});
    }, 150);
  }

  function handleRealtimeEvent(evt) {
    if (!evt || !evt.type) return;
    lastLiveEvent.value = evt;
    if (
      [
        'issue_ingested',
        'issue_created',
        'issue_updated',
        'issue_reviewed',
        'issue_deleted',
        'report_exported',
        'report_deleted',
      ].includes(evt.type)
    ) {
      notify(`Live update: ${evt.type.replace(/_/g, ' ')}`);
      scheduleRefreshCurrentView();
    } else if (evt.type === 'attachment_updated') {
      scheduleRefreshCurrentView();
    } else if (evt.type === 'settings_updated') {
      if (evt.payload?.settings) {
        settings.value = evt.payload.settings;
        updateClock();
      } else {
        apiFetch('/settings')
          .then((res) => {
            settings.value = res.settings || settings.value;
            updateClock();
          })
          .catch(() => {});
      }
      scheduleRefreshCurrentView();
    } else if (evt.type === 'auto_export_error') {
      notify(`Auto-Export Telegram Error: ${evt.payload?.error || 'Failed to send'}`);
    } else if (evt.type === 'bot_status') {
      botStatus.value = evt.payload;
    } else if (evt.type === 'bot_activity') {
      const cur = Array.isArray(botStatus.value.recentEvents) ? botStatus.value.recentEvents : [];
      botStatus.value = { ...botStatus.value, recentEvents: [evt.payload, ...cur].slice(0, 15) };
    }
  }

  function handleVisibilityResume() {
    if (document.visibilityState === 'visible' && getToken() && user.value) {
      refreshCurrentView().catch(() => {});
      if (!webSocket || webSocket.readyState === WebSocket.CLOSED) {
        connectSSE();
      }
    }
  }

  function connectSSEFallback() {
    if (eventSource) eventSource.close();
    const token = getToken();
    if (!token) return;
    eventSource = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
    eventSource.onopen = () => {
      realtimeConnected.value = true;
      if (hadConnectedOnce) {
        scheduleRefreshCurrentView();
      }
      hadConnectedOnce = true;
    };
    eventSource.onmessage = (e) => {
      try {
        handleRealtimeEvent(JSON.parse(e.data));
      } catch {
        // ignore heartbeat
      }
    };
  }

  function connectSSE() {
    closeSSE();
    realtimeClosedManually = false;
    const token = getToken();
    if (!token) return;

    document.addEventListener('visibilitychange', handleVisibilityResume);

    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}/api/ws?token=${encodeURIComponent(token)}`;
    let openedThisSocket = false;

    try {
      const ws = new WebSocket(wsUrl);
      webSocket = ws;

      ws.onopen = () => {
        openedThisSocket = true;
        wsRetryAttempt = 0;
        realtimeConnected.value = true;
        if (hadConnectedOnce) {
          scheduleRefreshCurrentView();
        }
        hadConnectedOnce = true;
      };

      ws.onmessage = (e) => {
        try {
          handleRealtimeEvent(JSON.parse(e.data));
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (webSocket === ws) webSocket = null;
        realtimeConnected.value = false;
        if (realtimeClosedManually || !getToken()) return;
        if (!openedThisSocket && wsRetryAttempt >= 6) {
          connectSSEFallback();
          return;
        }
        const delays = [1500, 3000, 5000, 10000, 10000, 15000];
        const delay = delays[Math.min(wsRetryAttempt, delays.length - 1)];
        wsRetryAttempt += 1;
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          if (!realtimeClosedManually && getToken()) {
            connectSSE();
          }
        }, delay);
      };

      ws.onerror = () => {
        // onclose handles reconnect / fallback
      };
    } catch {
      connectSSEFallback();
    }
  }

  function closeSSE() {
    realtimeClosedManually = true;
    realtimeConnected.value = false;
    document.removeEventListener('visibilitychange', handleVisibilityResume);
    if (refreshDebounceTimer) {
      clearTimeout(refreshDebounceTimer);
      refreshDebounceTimer = null;
    }
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (webSocket) {
      try {
        webSocket.close();
      } catch {
        // ignore
      }
      webSocket = null;
    }
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
  }

  async function checkAuth() {
    if (!getToken()) return;
    wakingServer.value = true;
    serverConnectionError.value = '';
    try {
      const res = await apiFetch('/auth/me', { maxRetries: 0 });
      user.value = res.user;
      connectSSE();
      wakingServer.value = false;
      loadInitialData().catch((err) => {
        notify(`Could not load dashboard data: ${err.message}`, 'error');
      });
    } catch (err) {
      user.value = null;
      if (getToken()) {
        serverConnectionError.value = `Could not connect to the local issue server. ${err.message}`;
      }
    } finally {
      wakingServer.value = false;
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
    backups, admins, toasts, pendingDeletes, currentClock, confirmState, lastLiveEvent,
    wakingServer, serverConnectionError, realtimeConnected,
    notify, askConfirm, handleConfirmOk, updateClock,
    loadInitialData, loadDay, loadTelegramData, loadSettingsData,
    refreshCurrentView, switchTab, checkAuth, onAuthenticated,
    logout, requestLogout, closeSSE, scheduleUndoableDelete, undoDelete,
  };
}
