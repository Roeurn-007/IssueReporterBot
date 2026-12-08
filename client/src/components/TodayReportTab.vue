<script setup>
import { ref, computed, watch } from 'vue';
import { Plus, Eye, Lock, Unlock, Trash2, CheckCheck } from 'lucide-vue-next';
import { apiFetch, getAuthFileUrl } from '../api';
import LiveClockBadge from './LiveClockBadge.vue';
import TodayFilterBar from './TodayFilterBar.vue';
import ExportHistoryCard from './ExportHistoryCard.vue';

const props = defineProps({
  activeDayData: { type: Object, required: true },
  settings: { type: Object, default: () => ({}) },
  currentClock: { type: String, default: '' },
  pendingDeletes: { type: Array, default: () => [] },
});

const emit = defineEmits([
  'refresh',
  'notify',
  'open-export',
  'open-add',
  'view-issue',
  'ask-confirm',
  'schedule-delete',
]);

const searchQuery = ref('');
const filterStatus = ref('');
const filterReview = ref('');
const filterGroup = ref('');
const showHiddenIssues = ref(false);
const historicalEditUnlocked = ref(false);
const selectedIssueIds = ref([]);
const approvingAll = ref(false);

watch(
  () => props.activeDayData?.summary?.reportingDate,
  () => {
    historicalEditUnlocked.value = false;
    selectedIssueIds.value = [];
  }
);

watch(
  () => props.activeDayData?.issues,
  (nextIssues) => {
    const validIds = new Set((nextIssues || []).map((i) => i.id));
    selectedIssueIds.value = selectedIssueIds.value.filter((id) => validIds.has(id));
  }
);

const isReadOnlyDay = computed(() => {
  if (!props.activeDayData?.summary) return false;
  return !props.activeDayData.summary.isToday && !historicalEditUnlocked.value;
});

const uniqueGroups = computed(() => {
  const set = new Set((props.activeDayData?.issues || []).map((i) => i.group_name).filter(Boolean));
  return Array.from(set);
});

const filteredIssues = computed(() => {
  const hiddenDeleteIds = new Set(
    props.pendingDeletes
      .filter((d) => d.kind === 'issue' || d.kind === 'issues_bulk')
      .flatMap((d) => (Array.isArray(d.targetIds) ? d.targetIds : [d.targetId]))
  );
  const list = props.activeDayData?.issues || [];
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

const allVisibleSelected = computed(() => {
  if (filteredIssues.value.length === 0) return false;
  return filteredIssues.value.every((i) => selectedIssueIds.value.includes(i.id));
});

function toggleIssueSelection(id) {
  if (selectedIssueIds.value.includes(id)) {
    selectedIssueIds.value = selectedIssueIds.value.filter((x) => x !== id);
  } else {
    selectedIssueIds.value = [...selectedIssueIds.value, id];
  }
}

function toggleSelectAllVisible() {
  if (allVisibleSelected.value) {
    const visibleSet = new Set(filteredIssues.value.map((i) => i.id));
    selectedIssueIds.value = selectedIssueIds.value.filter((id) => !visibleSet.has(id));
  } else {
    const merged = new Set([...selectedIssueIds.value, ...filteredIssues.value.map((i) => i.id)]);
    selectedIssueIds.value = Array.from(merged);
  }
}

async function quickApprove(issueId) {
  await apiFetch(`/issues/${issueId}/review`, {
    method: 'POST',
    body: JSON.stringify({ reviewStatus: 'Approved' }),
  });
  emit('notify', 'Issue approved & reacted ❤️');
  emit('refresh');
}

async function moveIssueDay(issue, target) {
  try {
    const res = await apiFetch(`/issues/${issue.id}/move-date`, {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    if (res.moved) {
      emit('notify', `Moved issue to ${res.issue.reporting_date}`);
      emit('refresh');
    }
  } catch (err) {
    emit('notify', err.message || 'Failed to move issue', 'error');
  }
}

async function approveIssuesBatch(issueIds = null) {
  const dateStr = props.activeDayData?.summary?.reportingDate;
  if (!dateStr || approvingAll.value) return;
  approvingAll.value = true;
  try {
    const res = await apiFetch(`/reports/${dateStr}/approve-all`, {
      method: 'POST',
      body: JSON.stringify(issueIds ? { issueIds } : {}),
    });
    selectedIssueIds.value = [];
    if (res.approvedCount > 0) {
      emit('notify', `Approved ${res.approvedCount} issue(s) ❤️`);
    } else {
      emit('notify', 'No pending issues needed approval');
    }
    emit('refresh');
  } catch (err) {
    emit('notify', err.message || 'Failed to approve issues', 'error');
  } finally {
    approvingAll.value = false;
  }
}

function deleteSelectedIssues() {
  const ids = [...selectedIssueIds.value];
  if (ids.length === 0) return;
  emit('ask-confirm', {
    title: `Delete ${ids.length} Selected Issue(s)`,
    message: `Are you sure you want to delete ${ids.length} selected issue(s)? You will have 5 seconds to undo.`,
    confirmLabel: `Delete (${ids.length})`,
    variant: 'danger',
    onConfirm: () => {
      selectedIssueIds.value = [];
      emit('schedule-delete', {
        kind: 'issues_bulk',
        targetIds: ids,
        label: `${ids.length} selected issues`,
        onCommit: async () => {
          for (const id of ids) {
            await apiFetch(`/issues/${id}`, { method: 'DELETE' });
          }
          emit('refresh');
        },
      });
    },
  });
}

function deleteIssue(issue) {
  emit('ask-confirm', {
    title: 'Delete Issue',
    message: `Are you sure you want to delete "${issue.title}"? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete Issue',
    variant: 'danger',
    onConfirm: () => {
      emit('schedule-delete', {
        kind: 'issue',
        targetId: issue.id,
        label: issue.title,
        onCommit: async () => {
          await apiFetch(`/issues/${issue.id}`, { method: 'DELETE' });
          emit('refresh');
        },
      });
    },
  });
}

async function sendExportToTelegram(exp) {
  try {
    const res = await apiFetch(`/reports/exports/${exp.id}/send-telegram`, { method: 'POST' });
    emit('notify', `Sent ${exp.filename} to ${res.sentCount} Telegram group(s)`);
  } catch (err) {
    emit('notify', `Telegram send failed: ${err.message}`, 'error');
  }
}

function deleteExport(exp) {
  emit('ask-confirm', {
    title: 'Delete Exported Report',
    message: `Delete "${exp.filename}" from Export History? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete File',
    variant: 'danger',
    onConfirm: () => {
      emit('schedule-delete', {
        kind: 'export',
        targetId: exp.id,
        label: exp.filename,
        onCommit: async () => {
          await apiFetch(`/reports/exports/${exp.id}`, { method: 'DELETE' });
          emit('refresh');
        },
      });
    },
  });
}

function downloadedAttachments(issue) {
  return (issue.attachments || []).filter((a) => a.download_status === 'downloaded');
}

function statusBadgeClass(status) {
  if (status === 'Fixed' || status === 'Closed') return 'bg-emerald-100 text-emerald-800';
  if (status === 'In Progress') return 'bg-blue-100 text-blue-800';
  if (status === 'Pending') return 'bg-amber-100 text-amber-800';
  return 'bg-slate-100 text-slate-800';
}
</script>

<template>
  <section class="space-y-6">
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
          <span v-if="settings.auto_export_enabled === 'true'" class="font-medium text-blue-700">Auto-Export: {{ settings.preferred_export_time }}</span>
          <span v-if="activeDayData.summary.lastExportedAt"> • Last Exported: {{ new Date(activeDayData.summary.lastExportedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }}</span>
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2.5">
        <LiveClockBadge :clock="currentClock" :timezone="settings.timezone" />
        <button
          v-if="!activeDayData.summary.isToday"
          @click="historicalEditUnlocked = !historicalEditUnlocked"
          class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          <component :is="historicalEditUnlocked ? Unlock : Lock" class="h-3.5 w-3.5" />
          {{ historicalEditUnlocked ? 'Lock Edits' : 'Unlock to Edit' }}
        </button>
        <button
          v-if="!isReadOnlyDay && activeDayData.summary.stats.pendingReview > 0"
          @click="approveIssuesBatch()"
          :disabled="approvingAll"
          class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
        >
          <CheckCheck class="h-4 w-4" />
          {{ approvingAll ? 'Approving...' : `Approve All (${activeDayData.summary.stats.pendingReview})` }}
        </button>
        <button @click="emit('open-add')" class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
          <Plus class="h-4 w-4" /> Add Issue
        </button>
        <button @click="emit('open-export', activeDayData.summary.reportingDate)" class="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-blue-800">
          <Eye class="h-4 w-4" /> Preview &amp; Export Word
        </button>
      </div>
    </div>

    <TodayFilterBar
      v-model:searchQuery="searchQuery"
      v-model:filterStatus="filterStatus"
      v-model:filterReview="filterReview"
      v-model:filterGroup="filterGroup"
      v-model:showHiddenIssues="showHiddenIssues"
      :stats="activeDayData.summary.stats"
      :unique-groups="uniqueGroups"
      :selected-count="selectedIssueIds.length"
      :is-read-only-day="isReadOnlyDay"
      @clear-selection="selectedIssueIds = []"
      @approve-selected="approveIssuesBatch([...selectedIssueIds])"
      @delete-selected="deleteSelectedIssues"
    />

    <div class="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
      <table class="min-w-full divide-y divide-slate-200 text-sm">
        <thead class="bg-slate-50 text-xs font-semibold uppercase tracking-wider text-slate-500">
          <tr>
            <th v-if="!isReadOnlyDay" class="px-3 py-3 text-center">
              <input type="checkbox" :checked="allVisibleSelected" @change="toggleSelectAllVisible" class="rounded border-slate-300" title="Select all visible issues" />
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
          <tr
            v-for="(issue, idx) in filteredIssues"
            :key="issue.id"
            @click="emit('view-issue', { id: issue.id, readOnly: isReadOnlyDay })"
            class="cursor-pointer hover:bg-slate-50/70"
          >
            <td v-if="!isReadOnlyDay" @click.stop class="whitespace-nowrap px-3 py-3 text-center">
              <input type="checkbox" :checked="selectedIssueIds.includes(issue.id)" @change="toggleIssueSelection(issue.id)" class="rounded border-slate-300" />
            </td>
            <td class="whitespace-nowrap px-4 py-3 text-center font-semibold text-slate-600">{{ idx + 1 }}</td>
            <td class="max-w-sm px-4 py-3">
              <div class="flex items-center gap-3">
                <div v-if="downloadedAttachments(issue).length > 0" class="relative shrink-0">
                  <img
                    :src="getAuthFileUrl(`/issues/attachments/${downloadedAttachments(issue)[0].id}/file`)"
                    :title="`${downloadedAttachments(issue).length} screenshot(s) attached`"
                    alt="Screenshot"
                    class="h-12 w-16 rounded border border-slate-200 bg-slate-50 object-cover"
                  />
                  <span
                    v-if="downloadedAttachments(issue).length > 1"
                    class="absolute -bottom-1 -right-1 rounded-full bg-slate-900/90 px-1.5 py-0.5 text-[10px] font-bold text-white shadow"
                  >
                    +{{ downloadedAttachments(issue).length - 1 }}
                  </span>
                </div>
                <div class="min-w-0">
                  <div class="truncate font-medium text-slate-900">{{ issue.title }}</div>
                  <div class="truncate text-xs text-slate-500">{{ issue.reason }}</div>
                </div>
              </div>
            </td>
            <td class="whitespace-nowrap px-4 py-3 text-slate-700">{{ issue.group_name }}</td>
            <td class="whitespace-nowrap px-4 py-3 text-slate-700">{{ issue.reported_by }}</td>
            <td class="whitespace-nowrap px-4 py-3 text-xs text-slate-500">
              {{ issue.request_date && issue.request_date !== activeDayData.summary.reportingDate ? `${issue.request_date} ${issue.request_time}` : issue.request_time }}
            </td>
            <td class="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
              {{ issue.fixed_time ? (issue.fixed_date && issue.fixed_date !== activeDayData.summary.reportingDate ? `${issue.fixed_date} ${issue.fixed_time}` : issue.fixed_time) : (issue.fixed_date || '-') }}
            </td>
            <td class="whitespace-nowrap px-4 py-3">
              <span :class="statusBadgeClass(issue.status)" class="rounded-full px-2.5 py-0.5 text-xs font-medium">
                {{ issue.status === 'Fixed' ? 'Fixed' : 'Not yet fix' }}
              </span>
            </td>
            <td @click.stop class="whitespace-nowrap px-4 py-3 text-right space-x-2">
              <button v-if="issue.review_status === 'Pending Review' && !isReadOnlyDay" @click="quickApprove(issue.id)" class="rounded bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100">
                Approve
              </button>
              <button
                v-if="!isReadOnlyDay"
                @click="moveIssueDay(issue, activeDayData.summary.isToday ? 'tomorrow' : 'today')"
                :title="activeDayData.summary.isToday ? 'Keep for Tomorrow\'s report' : 'Move to Today\'s report'"
                class="rounded bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
              >
                {{ activeDayData.summary.isToday ? '→ Tomorrow' : '→ Today' }}
              </button>
              <button @click="emit('view-issue', { id: issue.id, readOnly: isReadOnlyDay })" class="inline-flex items-center gap-1 rounded bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200">
                <Eye class="h-3.5 w-3.5" /> View
              </button>
              <button v-if="!isReadOnlyDay" @click="deleteIssue(issue)" title="Delete issue" class="inline-flex items-center rounded bg-rose-50 p-1.5 text-rose-600 hover:bg-rose-100">
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <ExportHistoryCard
      :reporting-date="activeDayData.summary.reportingDate"
      :exports-list="activeDayData.summary.exports"
      :pending-deletes="pendingDeletes"
      @send-telegram="sendExportToTelegram"
      @delete-export="deleteExport"
    />
  </section>
</template>
