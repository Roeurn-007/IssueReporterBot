<script setup>
import { ref, computed, watch } from 'vue';
import {
  Search,
  Plus,
  Eye,
  EyeOff,
  Lock,
  Unlock,
  Trash2,
  Send,
  Download,
} from 'lucide-vue-next';
import { apiFetch, getAuthFileUrl } from '../api';
import LiveClockBadge from './LiveClockBadge.vue';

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

watch(
  () => props.activeDayData?.summary?.reportingDate,
  () => {
    historicalEditUnlocked.value = false;
    selectedIssueIds.value = [];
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
          @click="emit('open-add')"
          class="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          <Plus class="h-4 w-4" /> Add Issue
        </button>
        <button
          @click="emit('open-export', activeDayData.summary.reportingDate)"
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
                  class="h-12 w-16 shrink-0 rounded border border-slate-200 bg-slate-50 object-cover"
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
                @click="emit('view-issue', { id: issue.id, readOnly: isReadOnlyDay })"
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

    <!-- Export History -->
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
</template>
