<script setup>
import { ref, watch } from 'vue';
import { Eye, EyeOff } from 'lucide-vue-next';
import { apiFetch } from '../api';

const props = defineProps({
  open: { type: Boolean, default: false },
  user: { type: Object, default: null },
});

const emit = defineEmits(['close', 'saved', 'notify']);

const profileForm = ref({ displayName: '', username: '', newPassword: '' });
const showProfilePassword = ref(false);
const profileSaving = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen && props.user) {
      profileForm.value = {
        displayName: props.user.displayName || '',
        username: props.user.username || '',
        newPassword: '',
      };
      showProfilePassword.value = false;
    }
  }
);

async function saveMyProfile() {
  profileSaving.value = true;
  try {
    const res = await apiFetch('/auth/me', {
      method: 'PATCH',
      body: JSON.stringify(profileForm.value),
    });
    emit('saved', res.user);
    emit('notify', 'Profile updated successfully');
    emit('close');
  } catch (err) {
    emit('notify', `Error: ${err.message}`, 'error');
  } finally {
    profileSaving.value = false;
  }
}
</script>

<template>
  <Transition name="modal">
    <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-[1px]">
      <div class="w-full max-w-md rounded-2xl bg-white shadow-2xl">
        <div class="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div class="flex items-center gap-3">
            <div class="flex h-10 w-10 items-center justify-center rounded-full bg-blue-700 text-sm font-bold text-white">
              {{ (profileForm.displayName || profileForm.username || 'A').slice(0, 2).toUpperCase() }}
            </div>
            <div>
              <h3 class="text-base font-bold text-slate-900">My Profile</h3>
              <p class="text-xs text-slate-500">Update your display name, username, or password</p>
            </div>
          </div>
          <button @click="emit('close')" class="rounded-lg p-1 text-slate-400 hover:bg-slate-100">×</button>
        </div>
        <div class="space-y-4 p-6">
          <div>
            <label class="block text-xs font-semibold text-slate-700">Display Name</label>
            <input v-model="profileForm.displayName" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-700">Username</label>
            <input v-model="profileForm.username" class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          </div>
          <div>
            <label class="block text-xs font-semibold text-slate-700">New Password (leave blank to keep current)</label>
            <div class="relative mt-1">
              <input
                v-model="profileForm.newPassword"
                :type="showProfilePassword ? 'text' : 'password'"
                placeholder="Min 6 characters"
                class="w-full rounded-lg border border-slate-300 py-2 pl-3 pr-9 text-sm"
              />
              <button
                type="button"
                @click="showProfilePassword = !showProfilePassword"
                class="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-600"
              >
                <component :is="showProfilePassword ? EyeOff : Eye" class="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
        <div class="flex justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
          <button @click="emit('close')" class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700">
            Cancel
          </button>
          <button @click="saveMyProfile" :disabled="profileSaving" class="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
            {{ profileSaving ? 'Saving...' : 'Save Profile' }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>
