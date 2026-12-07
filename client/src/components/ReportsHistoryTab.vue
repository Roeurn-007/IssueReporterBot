<script setup>
import { ref, watch } from 'vue';
import LiveClockBadge from './LiveClockBadge.vue';

const props = defineProps({
  reportsList: { type: Array, default: () => [] },
  settings: { type: Object, default: () => ({}) },
  currentClock: { type: String, default: '' },
  selectedDate: { type: String, default: '' },
});

const emit = defineEmits(['open-date', 'open-export']);
const dateInput = ref(props.selectedDate);

watch(
  () => props.selectedDate,
  (val) => {
    if (val) dateInput.value = val;
  }
);
</script>

<template>
  <section class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-2xl font-bold text-slate-900">Daily Reports History</h2>
        <p class="text-sm text-slate-500">Pick any date to view past issues, review changes, or export the Word report again.</p>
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
              <button @click="emit('open-date', rep.reportingDate)" class="rounded bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200">
                View Report
              </button>
              <button @click="emit('open-export', rep.reportingDate)" class="rounded bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100">
                Export Word
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
