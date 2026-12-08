<script setup>
import { ref, watch } from 'vue';
import { X, Check, Ban, Copy, RefreshCw, ExternalLink, Clock, Heart, Upload, Trash2 } from 'lucide-vue-next';
import { apiFetch, getAuthFileUrl } from '../api';

const props = defineProps({
  open: Boolean,
  issueId: Number,
  readOnly: Boolean,
  liveEvent: { type: Object, default: null },
});

const emit = defineEmits(['close', 'updated']);

const loading = ref(false);
const saving = ref(false);
const issue = ref(null);
const form = ref({});
const error = ref('');
const successMsg = ref('');

async function loadIssue({ preserveForm = false } = {}) {
  if (!props.issueId) return;
  loading.value = true;
  error.value = '';
  try {
    const data = await apiFetch(`/issues/${props.issueId}`);
    issue.value = data.issue;
    if (!preserveForm) {
      form.value = {
        title: data.issue.title || '',
        group_name: data.issue.group_name || '',
        reported_by: data.issue.reported_by || '',
        request_date: data.issue.request_date || '',
        request_time: data.issue.request_time || '',
        reason: data.issue.reason || '',
        status: data.issue.status || 'New',
        fix_description: data.issue.fix_description || '',
        fixed_date: data.issue.fixed_date || '',
        fixed_time: data.issue.fixed_time || '',
      };
    }
  } catch (err) {
    error.value = err.message;
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.open, props.issueId],
  ([isOpen]) => {
    if (isOpen && props.issueId) {
      successMsg.value = '';
      loadIssue();
    }
  }
);

watch(
  () => props.liveEvent,
  (evt) => {
    if (!props.open || !props.issueId || !evt || !evt.type) return;
    if (evt.payload?.issueId !== props.issueId) return;
    if (evt.type === 'issue_updated') {
      loadIssue({ preserveForm: saving.value });
    } else if (evt.type === 'attachment_updated') {
      loadIssue({ preserveForm: true });
    }
  }
);

async function saveChanges() {
  saving.value = true;
  error.value = '';
  successMsg.value = '';
  try {
    await apiFetch(`/issues/${props.issueId}`, {
      method: 'PATCH',
      body: JSON.stringify(form.value),
    });
    emit('updated');
    emit('close');
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}

async function setReview(reviewStatus) {
  saving.value = true;
  error.value = '';
  successMsg.value = '';
  try {
    await apiFetch(`/issues/${props.issueId}/review`, {
      method: 'POST',
      body: JSON.stringify({ reviewStatus }),
    });
    emit('updated');
    emit('close');
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}

async function moveToDay(target) {
  saving.value = true;
  error.value = '';
  successMsg.value = '';
  try {
    const res = await apiFetch(`/issues/${props.issueId}/move-date`, {
      method: 'POST',
      body: JSON.stringify({ target }),
    });
    if (res.moved) {
      emit('updated');
      emit('close');
    } else {
      successMsg.value = `Issue is already on ${res.issue.reporting_date}`;
    }
  } catch (err) {
    error.value = err.message;
  } finally {
    saving.value = false;
  }
}

async function retryAttachment(attId) {
  try {
    await apiFetch(`/issues/attachments/${attId}/retry`, { method: 'POST' });
    await loadIssue({ preserveForm: true });
  } catch (err) {
    error.value = err.message;
  }
}

async function uploadImage(e, replaceAttachmentId = null) {
  const files = Array.from(e.target.files || []);
  if (files.length === 0) return;
  saving.value = true;
  error.value = '';
  successMsg.value = '';
  try {
    const fd = new FormData();
    if (replaceAttachmentId) {
      fd.append('image', files[0]);
      fd.append('replaceAttachmentId', String(replaceAttachmentId));
    } else {
      for (const f of files) {
        fd.append('images', f);
      }
    }
    await apiFetch(`/issues/${props.issueId}/attachments`, {
      method: 'POST',
      body: fd,
    });
    await loadIssue({ preserveForm: true });
    successMsg.value = replaceAttachmentId
      ? 'Screenshot replaced.'
      : files.length > 1
      ? `Uploaded ${files.length} screenshots.`
      : 'Screenshot uploaded.';
    emit('updated');
  } catch (err) {
    error.value = err.message;
  } finally {
    e.target.value = '';
    saving.value = false;
  }
}

async function deleteAttachment(attId) {
  saving.value = true;
  error.value = '';
  try {
    await apiFetch(`/issues/${props.issueId}/attachments/${attId}`, { method: 'DELETE' });
    await loadIssue({ preserveForm: true });
    successMsg.value = 'Screenshot removed.';
    emit('updated');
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
    <div class="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
      <!-- Header -->
      <div class="flex items-center justify-between border-b border-slate-200 px-6 py-4">
        <div>
          <div class="flex items-center gap-2">
            <span class="rounded bg-blue-50 px-2 py-0.5 font-mono text-xs font-semibold text-blue-700">
              {{ issue?.issue_code }}
            </span>
            <span class="text-xs text-slate-500">{{ issue?.reporting_date }}</span>
            <span v-if="issue?.is_forwarded" class="rounded bg-purple-100 px-2 py-0.5 text-xs font-medium text-purple-700">
              Forwarded
            </span>
          </div>
          <h3 class="mt-1 text-lg font-bold text-slate-900">View &amp; Edit Issue</h3>
        </div>
        <button @click="emit('close')" class="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
          <X class="h-5 w-5" />
        </button>
      </div>

      <!-- Body -->
      <div class="flex-1 overflow-y-auto p-6 space-y-5">
        <div v-if="error" class="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{{ error }}</div>
        <div v-if="successMsg" class="rounded-lg bg-emerald-50 p-3 text-sm font-medium text-emerald-700">{{ successMsg }}</div>
        <div v-if="loading" class="py-12 text-center text-sm text-slate-500">Loading issue details...</div>

        <template v-else-if="issue">
          <!-- Approval Bar -->
          <div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <div class="flex items-center gap-2 text-sm">
              <span class="text-slate-500">Review Status:</span>
              <span
                :class="{
                  'bg-emerald-100 text-emerald-800': issue.review_status === 'Approved',
                  'bg-amber-100 text-amber-800': issue.review_status === 'Pending Review',
                  'bg-rose-100 text-rose-800': issue.review_status === 'Rejected',
                  'bg-slate-200 text-slate-700': issue.review_status === 'Duplicate',
                }"
                class="rounded-full px-2.5 py-0.5 text-xs font-semibold"
              >
                {{ issue.review_status }}
              </span>
            </div>
            <div v-if="!readOnly" class="flex flex-wrap items-center gap-2">
              <button
                @click="setReview('Approved')"
                :disabled="saving"
                class="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                <Check class="h-3.5 w-3.5" /> Approve <Heart class="h-3 w-3 fill-current" />
              </button>
              <button
                @click="setReview('Rejected')"
                :disabled="saving"
                class="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50"
              >
                <Ban class="h-3.5 w-3.5" /> Reject
              </button>
              <button
                @click="setReview('Duplicate')"
                :disabled="saving"
                class="inline-flex items-center gap-1 rounded-lg bg-slate-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700 disabled:opacity-50"
              >
                <Copy class="h-3.5 w-3.5" /> Duplicate
              </button>
              <button
                @click="moveToDay('tomorrow')"
                :disabled="saving"
                class="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
              >
                Keep for Tomorrow
              </button>
              <button
                @click="moveToDay('today')"
                :disabled="saving"
                class="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
              >
                Move to Today
              </button>
            </div>
          </div>

          <!-- Screenshots (Always accessible so user can upload or replace image) -->
          <div>
            <div class="flex items-center justify-between">
              <label class="block text-xs font-semibold uppercase tracking-wider text-slate-500">
                Screenshot ({{ issue.attachments?.length || 0 }})
              </label>
              <label
                v-if="!readOnly"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-100"
              >
                <Upload class="h-3.5 w-3.5" />
                <span>Upload / Add Images</span>
                <input type="file" multiple accept="image/*" @change="uploadImage($event, null)" class="hidden" />
              </label>
            </div>
            <div v-if="!issue.attachments || issue.attachments.length === 0" class="mt-2 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-center text-xs text-slate-400">
              No screenshots attached yet.
            </div>
            <div v-else class="mt-2 grid gap-3 sm:grid-cols-2">
              <div v-for="att in issue.attachments" :key="att.id" class="overflow-hidden rounded-xl border border-slate-200 bg-slate-50 p-2 space-y-2">
                <template v-if="att.download_status === 'downloaded'">
                  <a :href="getAuthFileUrl(`/issues/attachments/${att.id}/file`)" target="_blank" title="Click to open full size">
                    <img
                      :src="getAuthFileUrl(`/issues/attachments/${att.id}/file`)"
                      class="h-48 w-full rounded-lg object-contain bg-white"
                      alt="Screenshot"
                    />
                  </a>
                </template>
                <div v-else class="flex h-32 flex-col items-center justify-center gap-2 text-center">
                  <p class="text-xs text-rose-600">{{ att.error_message || 'Download pending/failed' }}</p>
                  <button
                    @click="retryAttachment(att.id)"
                    class="inline-flex items-center gap-1 rounded bg-slate-800 px-2.5 py-1 text-xs text-white hover:bg-slate-700"
                  >
                    <RefreshCw class="h-3 w-3" /> Retry Download
                  </button>
                </div>
                <div v-if="!readOnly" class="flex items-center justify-end gap-2 pt-1">
                  <label class="inline-flex cursor-pointer items-center gap-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100">
                    <Upload class="h-3 w-3" /> Change Image
                    <input type="file" accept="image/*" @change="uploadImage($event, att.id)" class="hidden" />
                  </label>
                  <button
                    @click="deleteAttachment(att.id)"
                    :disabled="saving"
                    class="inline-flex items-center gap-1 rounded bg-rose-50 px-2.5 py-1 text-xs font-medium text-rose-600 hover:bg-rose-100"
                  >
                    <Trash2 class="h-3 w-3" /> Remove
                  </button>
                </div>
              </div>
            </div>
          </div>

          <!-- Clean Report Form -->
          <div class="grid gap-4 sm:grid-cols-2">
            <div>
              <label class="block text-xs font-semibold text-slate-700">Group</label>
              <input v-model="form.group_name" :disabled="readOnly" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Reported By</label>
              <input v-model="form.reported_by" :disabled="readOnly" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Request Date</label>
              <input v-model="form.request_date" :disabled="readOnly" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Request Time</label>
              <input v-model="form.request_time" :disabled="readOnly" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
            </div>
            <div class="sm:col-span-2">
              <label class="block text-xs font-semibold text-slate-700">Reason / Issue Description</label>
              <textarea v-model="form.reason" :disabled="readOnly" rows="3" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100"></textarea>
            </div>
            <div>
              <label class="block text-xs font-semibold text-slate-700">Status</label>
              <select v-model="form.status" :disabled="readOnly" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100">
                <option value="New">New</option>
                <option value="Pending">Not yet fix (Pending)</option>
                <option value="In Progress">In Progress</option>
                <option value="Fixed">Fixed</option>
                <option value="Closed">Closed</option>
              </select>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div>
                <label class="block text-xs font-semibold text-slate-700">Solve Date</label>
                <input v-model="form.fixed_date" :disabled="readOnly" placeholder="YYYY-MM-DD" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
              </div>
              <div>
                <label class="block text-xs font-semibold text-slate-700">Solve Time</label>
                <input v-model="form.fixed_time" :disabled="readOnly" placeholder="e.g. 2:35 PM" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
              </div>
            </div>
            <div class="sm:col-span-2">
              <label class="block text-xs font-semibold text-slate-700">Fix Note</label>
              <input v-model="form.fix_description" :disabled="readOnly" placeholder="e.g. Fixed or Not yet fix" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-100" />
            </div>
          </div>

          <!-- Collapsible Original Telegram Message & Activity -->
          <details class="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <summary class="flex cursor-pointer items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-600">
              <span>Original Telegram Message &amp; Activity ({{ issue.updates?.length || 0 }})</span>
              <a
                v-if="issue.telegram_message_link"
                :href="issue.telegram_message_link"
                target="_blank"
                @click.stop
                class="inline-flex items-center gap-1 text-blue-600 hover:underline normal-case"
              >
                Open in Telegram <ExternalLink class="h-3 w-3" />
              </a>
            </summary>
            <div class="mt-3 space-y-3">
              <p class="whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-800">
                {{ issue.original_message || '(No text)' }}
              </p>
              <ul v-if="issue.updates && issue.updates.length > 0" class="space-y-1.5">
                <li v-for="upd in issue.updates" :key="upd.id" class="flex items-start gap-2 text-xs text-slate-600">
                  <Clock class="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span><strong class="text-slate-800">{{ upd.updated_by }}</strong>: {{ upd.summary }}</span>
                </li>
              </ul>
            </div>
          </details>
        </template>
      </div>

      <!-- Footer -->
      <div class="flex items-center justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
        <button @click="emit('close')" class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
          Close
        </button>
        <button
          v-if="!readOnly"
          @click="saveChanges"
          :disabled="saving"
          class="rounded-lg bg-blue-700 px-5 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50"
        >
          {{ saving ? 'Saving...' : 'Save Changes' }}
        </button>
      </div>
    </div>
    </div>
  </Transition>
</template>
