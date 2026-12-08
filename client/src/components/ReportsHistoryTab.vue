<script setup>
import { ref, computed, watch } from 'vue';
import { Trash2 } from 'lucide-vue-next';
import { apiFetch } from '../api';
import LiveClockBadge from './LiveClockBadge.vue';

const props = defineProps({
  reportsList: { type: Array, default: () => [] },
  settings: { type: Object, default: () => ({}) },
  currentClock: { type: String, default: '' },
  selectedDate: { type: String, default: '' },
  pendingDeletes: { type: Array, default: () => [] },
});

const emit = defineEmits(['open-date', 'open-export', 'refresh', 'notify', 'ask-confirm', 'schedule-delete']);
const dateInput = ref(props.selectedDate);

watch(
  () => props.selectedDate,
  (val) => {
    if (val) dateInput.value = val;
  }
);

const visibleReports = computed(() => {
  const hiddenDates = new Set(
    props.pendingDeletes.filter((d) => d.kind === 'report').map((d) => d.targetId)
  );
  return props.reportsList.filter((r) => !hiddenDates.has(r.reportingDate));
});

function deleteReportDay(rep) {
  emit('ask-confirm', {
    title: 'Delete Daily Report History',
    message: `Delete "${rep.formattedDate}" (${rep.stats.total} issue(s) and ${rep.exportCount} export(s), including stored screenshots)? You will have 5 seconds to undo.`,
    confirmLabel: 'Delete Report',
    variant: 'danger',
    onConfirm: () => {
      emit('schedule-delete', {
        kind: 'report',
        targetId: rep.reportingDate,
        label: `Report ${rep.reportingDate}`,
        onCommit: async () => {
          try {
            await apiFetch(`/reports/${rep.reportingDate}`, { method: 'DELETE' });
            emit('notify', `Deleted report ${rep.reportingDate} and its stored files`);
            emit('refresh');
          } catch (err) {
            emit('notify', err.message || 'Failed to delete report', 'error');
          }
        },
      });
    },
  });
}
</script>

<template>
  <section class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-2xl font-bold text-slate-900">Daily Reports History</h2>
        <p class="text-sm text-slate-500">Pick any date to view past issues, review changes, export again, or delete old days to free storage.</p>
      </div>
      <div class="flex flex-wrap items-center gap-3">
        <LiveClockBadge :clock="currentClock" :timezone="settings.timezone" />
        <input type="date" v-model="dateInput" class="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
        <button @click="emit('open-date', dateInput)" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800">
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
          <tr v-if="visibleReports.length === 0">
            <td colspan="8" class="px-6 py-10 text-center text-sm text-slate-400">
              No daily reports recorded yet.
            </td>
          </tr>
          <tr v-for="rep in visibleReports" :key="rep.reportingDate" class="hover:bg-slate-50">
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
            <td class="px-4 py-3 text-right space-x-2 whitespace-nowrap">
              <button @click="emit('open-date', rep.reportingDate)" class="rounded bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200">
                View Report
              </button>
              <button @click="emit('open-export', rep.reportingDate)" class="rounded bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100">
                Export Word
              </button>
              <button
                @click="deleteReportDay(rep)"
                title="Delete this day's report, issues, and stored images"
                class="inline-flex items-center rounded bg-rose-50 p-1.5 text-rose-600 hover:bg-rose-100"
              >
                <Trash2 class="h-3.5 w-3.5" />
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
