<script setup>
import { ref, computed, watch } from 'vue';
import { X, FileText, Download, AlertTriangle, CheckCircle2, Image } from 'lucide-vue-next';
import { apiFetch, getAuthFileUrl } from '../api';

const props = defineProps({
  open: Boolean,
  reportingDate: String,
});

const emit = defineEmits(['close', 'exported']);

const loading = ref(false);
const exporting = ref(false);
const preview = ref(null);
const exportMode = ref('table_only'); // 'table_only' | 'with_screenshots' | 'custom'
const includePending = ref(true);
const includeScreenshots = ref(false);
const selectedIds = ref([]);
const error = ref('');
const lastGenerated = ref(null);

async function loadPreview() {
  if (!props.reportingDate) return;
  loading.value = true;
  error.value = '';
  try {
    const data = await apiFetch(
      `/reports/${props.reportingDate}/export/preview?includePending=${includePending.value}&includeScreenshots=${includeScreenshots.value}`
    );
    preview.value = data;
    selectedIds.value = data.issues.map((i) => i.id);
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.open, props.reportingDate, includePending.value],
  ([isOpen]) => {
    if (isOpen) {
      lastGenerated.value = null;
      loadPreview();
    }
  }
);

watch(exportMode, (mode) => {
  if (mode === 'with_screenshots') {
    includeScreenshots.value = true;
  } else if (mode === 'table_only') {
    includeScreenshots.value = false;
  }
});

const effectiveIssues = computed(() => {
  if (!preview.value) return [];
  if (exportMode.value === 'custom') {
    return preview.value.issues.filter((i) => selectedIds.value.includes(i.id));
  }
  return preview.value.issues;
});

const effectiveCount = computed(() => effectiveIssues.value.length);
const effectiveFixedCount = computed(
  () => effectiveIssues.value.filter((i) => i.status === 'Fixed' || i.status === 'Closed').length
);
const effectivePendingCount = computed(() => effectiveCount.value - effectiveFixedCount.value);

function toggleId(id) {
  if (selectedIds.value.includes(id)) {
    selectedIds.value = selectedIds.value.filter((x) => x !== id);
  } else {
    selectedIds.value = [...selectedIds.value, id];
  }
}

async function generatePdfExport() {
  exporting.value = true;
  error.value = '';
  try {
    const body = {
      includePendingReview: includePending.value,
      selectedIssueIds: exportMode.value === 'custom' ? selectedIds.value : null,
    };
    const res = await apiFetch(`/reports/${props.reportingDate}/export/pdf`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    lastGenerated.value = res.exportRecord;
    emit('exported', res.exportRecord);
    window.open(getAuthFileUrl(`/reports/exports/${res.exportRecord.id}/download`), '_blank');
  } catch (err) {
    error.value = err.message;
  } finally {
    exporting.value = false;
  }
}

async function generateExport() {
  exporting.value = true;
  error.value = '';
  try {
    const body = {
      includeScreenshots: includeScreenshots.value,
      includePendingReview: includePending.value,
      exportType: exportMode.value,
      selectedIssueIds: exportMode.value === 'custom' ? selectedIds.value : null,
    };
    const res = await apiFetch(`/reports/${props.reportingDate}/export/word`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    lastGenerated.value = res.exportRecord;
    emit('exported', res.exportRecord);
    // Trigger automatic download
    window.open(getAuthFileUrl(`/reports/exports/${res.exportRecord.id}/download`), '_blank');
  } catch (err) {
    error.value = err.message;
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <Transition name="modal">
    <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-[1px]">
    <div class="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl bg-white shadow-2xl">
      <div class="flex items-center justify-between border-b border-slate-200 px-6 py-4">
        <div class="flex items-center gap-3">
          <div class="flex h-10 w-10 items-center justify-center rounded-lg bg-blue-50 text-blue-700">
            <FileText class="h-5 w-5" />
          </div>
          <div>
            <h3 class="text-lg font-semibold text-slate-900">Export Daily Word Report</h3>
            <p class="text-xs text-slate-500">Preview &amp; generate versioned .docx for {{ reportingDate }}</p>
          </div>
        </div>
        <button @click="emit('close')" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
          <X class="h-5 w-5" />
        </button>
      </div>

      <div class="flex-1 overflow-y-auto p-6 space-y-5">
        <div v-if="error" class="rounded-lg bg-red-50 p-3 text-sm text-red-700">{{ error }}</div>

        <div v-if="lastGenerated" class="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 p-4">
          <div class="flex items-center gap-3">
            <CheckCircle2 class="h-5 w-5 text-emerald-600" />
            <div>
              <p class="text-sm font-semibold text-emerald-900">Generated {{ lastGenerated.filename }}</p>
              <p class="text-xs text-emerald-700">Version v{{ lastGenerated.version }} • {{ lastGenerated.issue_count }} issues included</p>
            </div>
          </div>
          <a
            :href="getAuthFileUrl(`/reports/exports/${lastGenerated.id}/download`)"
            target="_blank"
            class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700"
          >
            <Download class="h-4 w-4" /> Download Again
          </a>
        </div>

        <div v-if="loading" class="py-12 text-center text-sm text-slate-500">Loading export preview...</div>

        <template v-else-if="preview">
          <div v-if="preview.pendingReviewCount > 0 && !includePending" class="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-sm text-amber-800">
            <AlertTriangle class="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
            <div>
              <p class="font-medium">{{ preview.pendingReviewCount }} issue(s) are still awaiting review.</p>
              <p class="text-xs text-amber-700">Only Approved issues are included by default. Approve them first or check "Include Pending Review issues" below.</p>
            </div>
          </div>

          <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div class="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div class="text-xs text-slate-500">Reporting Date</div>
              <div class="mt-0.5 text-sm font-semibold text-slate-900">{{ preview.formattedDate }}</div>
            </div>
            <div class="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div class="text-xs text-slate-500">Approved / Collected</div>
              <div class="mt-0.5 text-sm font-semibold text-slate-900">{{ preview.approvedCount }} / {{ preview.totalCollected }}</div>
            </div>
            <div class="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div class="text-xs text-slate-500">Selected Issues</div>
              <div class="mt-0.5 text-sm font-semibold text-blue-700">{{ effectiveCount }}</div>
            </div>
            <div class="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div class="text-xs text-slate-500">Output Filename</div>
              <div class="mt-0.5 truncate text-xs font-mono font-semibold text-slate-800" :title="preview.suggestedFilename">
                {{ preview.suggestedFilename }}
              </div>
            </div>
          </div>

          <div class="grid gap-3 sm:grid-cols-3">
            <label
              class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition"
              :class="exportMode === 'table_only' ? 'border-blue-600 bg-blue-50/50' : 'border-slate-200 hover:bg-slate-50'"
            >
              <input type="radio" v-model="exportMode" value="table_only" class="mt-1" />
              <div>
                <div class="text-sm font-medium text-slate-900">A. Table Only</div>
                <div class="text-xs text-slate-500">Standard 7-column Issue Report Tracker</div>
              </div>
            </label>
            <label
              class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition"
              :class="exportMode === 'with_screenshots' ? 'border-blue-600 bg-blue-50/50' : 'border-slate-200 hover:bg-slate-50'"
            >
              <input type="radio" v-model="exportMode" value="with_screenshots" class="mt-1" />
              <div>
                <div class="flex items-center gap-1 text-sm font-medium text-slate-900">
                  B. With Screenshots <Image class="h-3.5 w-3.5 text-blue-600" />
                </div>
                <div class="text-xs text-slate-500">7-column table + labeled screenshot appendix</div>
              </div>
            </label>
            <label
              class="flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition"
              :class="exportMode === 'custom' ? 'border-blue-600 bg-blue-50/50' : 'border-slate-200 hover:bg-slate-50'"
            >
              <input type="radio" v-model="exportMode" value="custom" class="mt-1" />
              <div>
                <div class="text-sm font-medium text-slate-900">C. Custom Selection</div>
                <div class="text-xs text-slate-500">Pick specific issues to include</div>
              </div>
            </label>
          </div>

          <div class="flex flex-wrap items-center gap-6">
            <label class="inline-flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" v-model="includePending" class="rounded border-slate-300" />
              Include Pending Review issues
            </label>
            <label v-if="exportMode === 'custom'" class="inline-flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" v-model="includeScreenshots" class="rounded border-slate-300" />
              Include attached screenshots
            </label>
          </div>

          <div class="rounded-lg border border-slate-200 bg-white p-4 shadow-sm">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-3">
              <div>
                <div class="text-xl font-bold text-blue-900">ISSUE REPORT TRACKER</div>
                <div class="mt-1 text-sm font-bold">
                  <span class="text-slate-800">Reporting Date: {{ preview.formattedDate }}</span>
                  <span class="mx-1.5 text-slate-400">|</span>
                  <span class="text-blue-700">Total Receives: {{ effectiveCount }}</span>
                  <span class="mx-1.5 text-slate-400">|</span>
                  <span class="text-emerald-700">Total Fixed: {{ effectiveFixedCount }}</span>
                  <span class="mx-1.5 text-slate-400">|</span>
                  <span class="text-amber-700">Total Pending: {{ effectivePendingCount }}</span>
                </div>
              </div>
              <img src="/rma_logo.png" alt="RMA Cambodia" class="h-12 w-auto object-contain" />
            </div>
            <div class="overflow-x-auto rounded-lg border border-slate-200">
              <table class="min-w-full divide-y divide-slate-200 text-xs">
                <thead class="bg-blue-900 text-white">
                  <tr>
                    <th v-if="exportMode === 'custom'" class="px-3 py-2 text-left">Pick</th>
                    <th class="px-3 py-2 text-center">No</th>
                    <th class="px-3 py-2 text-left">Issue/Request</th>
                    <th class="px-3 py-2 text-left">Group</th>
                    <th class="px-3 py-2 text-left">Reported By</th>
                    <th class="px-3 py-2 text-left">Reason</th>
                    <th class="px-3 py-2 text-left">Request Date</th>
                    <th class="px-3 py-2 text-left">Solve Date</th>
                    <th class="px-3 py-2 text-left">Status</th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-slate-100 bg-white">
                  <tr v-if="preview.issues.length === 0">
                    <td :colspan="exportMode === 'custom' ? 9 : 8" class="px-4 py-6 text-center text-slate-500">
                      No issues collected for this date yet.
                    </td>
                  </tr>
                  <tr v-for="(issue, idx) in preview.issues" :key="issue.id" class="align-top hover:bg-slate-50">
                    <td v-if="exportMode === 'custom'" class="px-3 py-2">
                      <input
                        type="checkbox"
                        :checked="selectedIds.includes(issue.id)"
                        @change="toggleId(issue.id)"
                      />
                    </td>
                    <td class="px-3 py-2 text-center font-semibold text-slate-700">{{ idx + 1 }}</td>
                    <td class="px-3 py-2">
                      <div v-if="issue.attachments && issue.attachments.length > 0" class="space-y-1.5">
                        <a
                          v-for="att in issue.attachments"
                          :key="att.id"
                          :href="getAuthFileUrl(`/issues/attachments/${att.id}/file`)"
                          target="_blank"
                          class="block"
                        >
                          <img
                            :src="getAuthFileUrl(`/issues/attachments/${att.id}/file`)"
                            alt="Issue Screenshot"
                            class="h-20 w-32 rounded border border-slate-200 object-cover bg-slate-50"
                          />
                        </a>
                      </div>
                      <span v-else class="font-medium text-slate-900">{{ issue.title }}</span>
                    </td>
                    <td class="px-3 py-2 font-medium text-slate-800">{{ issue.group_name }}</td>
                    <td class="px-3 py-2 text-slate-700">{{ issue.reported_by }}</td>
                    <td class="max-w-xs whitespace-pre-wrap px-3 py-2 text-slate-700">{{ issue.reason }}</td>
                    <td class="whitespace-nowrap px-3 py-2 text-slate-600">{{ issue.request_date_display }}</td>
                    <td class="whitespace-nowrap px-3 py-2 text-slate-600">{{ issue.solve_time_display || '-' }}</td>
                    <td class="px-3 py-2">
                      <span
                        :class="issue.status === 'Fixed' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'"
                        class="rounded px-2 py-0.5 font-medium"
                      >
                        {{ issue.fix_status_display || issue.status }}
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </template>
      </div>

      <div class="flex items-center justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
        <button @click="emit('close')" class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
          Close
        </button>
        <button
          @click="generatePdfExport"
          :disabled="exporting || loading || effectiveCount === 0"
          class="inline-flex items-center gap-2 rounded-lg border border-rose-300 bg-rose-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-rose-700 disabled:opacity-50"
        >
          <Download class="h-4 w-4" />
          {{ exporting ? 'Generating...' : 'Export PDF (.pdf)' }}
        </button>
        <button
          @click="generateExport"
          :disabled="exporting || loading || effectiveCount === 0"
          class="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-5 py-2 text-sm font-semibold text-white shadow-sm hover:bg-blue-800 disabled:opacity-50"
        >
          <Download class="h-4 w-4" />
          {{ exporting ? 'Generating...' : 'Export Word (.docx)' }}
        </button>
      </div>
    </div>
    </div>
  </Transition>
</template>
