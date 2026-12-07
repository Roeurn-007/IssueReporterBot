<script setup>
import { Send, Download, Trash2 } from 'lucide-vue-next';
import { getAuthFileUrl } from '../api';

defineProps({
  reportingDate: { type: String, required: true },
  exportsList: { type: Array, default: () => [] },
  pendingDeletes: { type: Array, default: () => [] },
});

const emit = defineEmits(['send-telegram', 'delete-export']);
</script>

<template>
  <div v-if="exportsList.length > 0" class="rounded-xl border border-slate-200 bg-white p-5">
    <h3 class="text-sm font-semibold text-slate-900">Export History ({{ reportingDate }})</h3>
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
            v-for="exp in exportsList.filter((e) => !pendingDeletes.some((d) => d.kind === 'export' && d.targetId === e.id))"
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
                @click="emit('send-telegram', exp)"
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
                @click="emit('delete-export', exp)"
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
</template>
