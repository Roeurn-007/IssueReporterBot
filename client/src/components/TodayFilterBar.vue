<script setup>
import { Search, Eye, EyeOff, Trash2, Check } from 'lucide-vue-next';

defineProps({
  stats: { type: Object, required: true },
  uniqueGroups: { type: Array, default: () => [] },
  searchQuery: { type: String, default: '' },
  filterStatus: { type: String, default: '' },
  filterReview: { type: String, default: '' },
  filterGroup: { type: String, default: '' },
  showHiddenIssues: { type: Boolean, default: false },
  selectedCount: { type: Number, default: 0 },
  isReadOnlyDay: { type: Boolean, default: false },
});

const emit = defineEmits([
  'update:searchQuery',
  'update:filterStatus',
  'update:filterReview',
  'update:filterGroup',
  'update:showHiddenIssues',
  'clear-selection',
  'approve-selected',
  'delete-selected',
]);
</script>

<template>
  <div class="grid grid-cols-2 gap-4 sm:grid-cols-4">
    <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
      <div class="text-xs font-medium text-slate-500">Total Receives</div>
      <div class="mt-1 text-2xl font-bold text-slate-900">{{ stats.total }}</div>
    </div>
    <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
      <div class="text-xs font-medium text-slate-500">Fixed</div>
      <div class="mt-1 text-2xl font-bold text-emerald-600">{{ stats.fixedCount }}</div>
    </div>
    <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
      <div class="text-xs font-medium text-slate-500">Not Yet Fix</div>
      <div class="mt-1 text-2xl font-bold text-amber-600">
        {{ stats.newCount + stats.pendingCount + stats.inProgressCount }}
      </div>
    </div>
    <div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md">
      <div class="text-xs font-medium text-slate-500">Awaiting Review</div>
      <div class="mt-1 text-2xl font-bold text-rose-600">{{ stats.pendingReview }}</div>
    </div>
  </div>

  <div class="rounded-xl border border-slate-200 bg-white p-4">
    <div class="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Filter &amp; Search Issues</div>
    <div class="flex flex-wrap items-center gap-3">
      <div class="relative flex-1 min-w-[200px]">
        <Search class="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
        <input
          :value="searchQuery"
          @input="emit('update:searchQuery', $event.target.value)"
          placeholder="Search issues, SO reference, reporter..."
          class="w-full rounded-lg border border-slate-200 py-1.5 pl-9 pr-3 text-sm"
        />
      </div>
      <select :value="filterStatus" @change="emit('update:filterStatus', $event.target.value)" class="rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
        <option value="">All Statuses</option>
        <option>New</option>
        <option>Pending</option>
        <option>In Progress</option>
        <option>Fixed</option>
        <option>Closed</option>
      </select>
      <select :value="filterReview" @change="emit('update:filterReview', $event.target.value)" class="rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
        <option value="">All Review States</option>
        <option>Pending Review</option>
        <option>Approved</option>
        <option>Rejected</option>
        <option>Duplicate</option>
      </select>
      <select :value="filterGroup" @change="emit('update:filterGroup', $event.target.value)" class="rounded-lg border border-slate-200 px-3 py-1.5 text-sm">
        <option value="">All Groups</option>
        <option v-for="g in uniqueGroups" :key="g" :value="g">{{ g }}</option>
      </select>
      <button
        @click="emit('update:showHiddenIssues', !showHiddenIssues)"
        :class="showHiddenIssues ? 'border-blue-300 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600'"
        class="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-slate-50"
        title="Show or hide Rejected/Duplicate issues"
      >
        <component :is="showHiddenIssues ? EyeOff : Eye" class="h-3.5 w-3.5" />
        {{ showHiddenIssues ? 'Hide Rejected' : 'Show Hidden' }}
      </button>
    </div>
  </div>

  <div v-if="selectedCount > 0 && !isReadOnlyDay" class="flex items-center justify-between rounded-xl border border-slate-200 bg-slate-100 px-4 py-2.5">
    <span class="text-sm font-medium text-slate-900">{{ selectedCount }} issue(s) selected</span>
    <div class="flex items-center gap-2">
      <button @click="emit('clear-selection')" class="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
        Clear Selection
      </button>
      <button @click="emit('approve-selected')" class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700">
        <Check class="h-3.5 w-3.5" /> Approve Selected ({{ selectedCount }})
      </button>
      <button @click="emit('delete-selected')" class="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-rose-700">
        <Trash2 class="h-3.5 w-3.5" /> Delete Selected ({{ selectedCount }})
      </button>
    </div>
  </div>
</template>
