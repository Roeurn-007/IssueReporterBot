<script setup>
import { ref } from 'vue';
import { X, Upload } from 'lucide-vue-next';
import { apiFetch } from '../api';

const props = defineProps({
  open: Boolean,
  reportingDate: String,
});

const emit = defineEmits(['close', 'created']);

const title = ref('');
const groupName = ref('Sales Support');
const reportedBy = ref('');
const soReference = ref('');
const reason = ref('');
const status = ref('New');
const files = ref([]);
const saving = ref(false);
const error = ref('');

function onFileChange(e) {
  files.value = Array.from(e.target.files || []);
}

async function submit() {
  if (!title.value.trim()) {
    error.value = 'Issue title is required';
    return;
  }
  saving.value = true;
  error.value = '';
  try {
    const fd = new FormData();
    fd.append('reporting_date', props.reportingDate);
    fd.append('title', title.value.trim());
    fd.append('group_name', groupName.value.trim() || 'Manual Entry');
    fd.append('reported_by', reportedBy.value.trim());
    fd.append('so_reference', soReference.value.trim());
    fd.append('reason', reason.value.trim() || title.value.trim());
    fd.append('status', status.value);
    for (const f of files.value) {
      fd.append('screenshots', f);
    }

    await apiFetch('/issues', { method: 'POST', body: fd });
    title.value = '';
    reportedBy.value = '';
    soReference.value = '';
    reason.value = '';
    files.value = [];
    emit('created');
    emit('close');
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <Transition name="modal">
    <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-[1px]">
    <div class="w-full max-w-lg rounded-xl bg-white shadow-2xl">
      <div class="flex items-center justify-between border-b border-slate-200 px-6 py-4">
        <h3 class="text-lg font-semibold text-slate-900">Add Issue ({{ reportingDate }})</h3>
        <button @click="emit('close')" class="rounded-lg p-1 text-slate-400 hover:bg-slate-100">
          <X class="h-5 w-5" />
        </button>
      </div>
      <div class="space-y-4 p-6">
        <div v-if="error" class="rounded bg-red-50 p-2.5 text-xs text-red-700">{{ error }}</div>
        <div>
          <label class="block text-xs font-medium text-slate-600">Issue Title *</label>
          <input v-model="title" placeholder="e.g. User cannot confirm Sales Order" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block text-xs font-medium text-slate-600">Group / Team</label>
            <input v-model="groupName" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-medium text-slate-600">Reported By</label>
            <input v-model="reportedBy" placeholder="Employee name" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block text-xs font-medium text-slate-600">SO Reference</label>
            <input v-model="soReference" placeholder="Optional" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-medium text-slate-600">Status</label>
            <select v-model="status" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm">
              <option>New</option>
              <option>Pending</option>
              <option>In Progress</option>
              <option>Fixed</option>
            </select>
          </div>
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-600">Reason / Description</label>
          <textarea v-model="reason" rows="3" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"></textarea>
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-600">Attach Screenshots</label>
          <label class="mt-1 flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-xs text-slate-600 hover:bg-slate-100">
            <Upload class="h-4 w-4" />
            <span>{{ files.length ? `${files.length} file(s) selected` : 'Choose image files...' }}</span>
            <input type="file" multiple accept="image/*" @change="onFileChange" class="hidden" />
          </label>
        </div>
      </div>
      <div class="flex justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
        <button @click="emit('close')" class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700">Cancel</button>
        <button @click="submit" :disabled="saving" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
          {{ saving ? 'Saving...' : 'Add Issue' }}
        </button>
      </div>
    </div>
    </div>
  </Transition>
</template>
