<script setup>
import { ref } from 'vue';
import { FileText } from 'lucide-vue-next';
import { apiFetch, setToken } from '../api';

const emit = defineEmits(['authenticated']);

const loginForm = ref({ username: 'admin', password: '' });
const loginError = ref('');
const loggingIn = ref(false);

async function login() {
  loggingIn.value = true;
  loginError.value = '';
  try {
    const res = await apiFetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify(loginForm.value),
    });
    setToken(res.token);
    emit('authenticated', res.user);
  } catch (err) {
    loginError.value = err.message;
  } finally {
    loggingIn.value = false;
  }
}
</script>

<template>
  <div class="flex min-h-screen items-center justify-center bg-slate-100 p-4">
    <div class="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
      <div class="mb-6 flex items-center gap-3">
        <div class="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-700 text-white">
          <FileText class="h-6 w-6" />
        </div>
        <div>
          <h1 class="text-xl font-bold text-slate-900">Issue Report Tracker</h1>
          <p class="text-xs text-slate-500">Telegram Daily Issue Automation</p>
        </div>
      </div>

      <form @submit.prevent="login" class="space-y-4">
        <div v-if="loginError" class="rounded-lg bg-red-50 p-3 text-xs text-red-700">{{ loginError }}</div>
        <div>
          <label class="block text-xs font-medium text-slate-700">Username</label>
          <input v-model="loginForm.username" required class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <div>
          <label class="block text-xs font-medium text-slate-700">Password</label>
          <input v-model="loginForm.password" type="password" required class="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        </div>
        <button :disabled="loggingIn" class="w-full rounded-lg bg-blue-700 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
          {{ loggingIn ? 'Signing in...' : 'Sign In' }}
        </button>
      </form>
    </div>
  </div>
</template>
