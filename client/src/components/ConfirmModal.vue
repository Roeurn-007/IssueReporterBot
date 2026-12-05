<script setup>
import { AlertTriangle, LogOut, Trash2, Info } from 'lucide-vue-next';

const props = defineProps({
  open: Boolean,
  title: String,
  message: String,
  confirmLabel: { type: String, default: 'Confirm' },
  variant: { type: String, default: 'danger' }, // 'danger' | 'warning' | 'info'
});

const emit = defineEmits(['confirm', 'cancel']);
</script>

<template>
  <Transition name="modal">
    <div v-if="open" class="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-[1px]">
    <div class="w-full max-w-md overflow-hidden rounded-xl bg-white shadow-2xl">
      <div class="p-6">
        <div class="flex items-start gap-4">
          <div
            :class="{
              'bg-rose-100 text-rose-600': variant === 'danger',
              'bg-amber-100 text-amber-600': variant === 'warning',
              'bg-blue-100 text-blue-600': variant === 'info',
            }"
            class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full"
          >
            <Trash2 v-if="variant === 'danger' && confirmLabel.toLowerCase().includes('delete')" class="h-5 w-5" />
            <LogOut v-else-if="confirmLabel.toLowerCase().includes('sign out')" class="h-5 w-5" />
            <AlertTriangle v-else-if="variant === 'warning' || variant === 'danger'" class="h-5 w-5" />
            <Info v-else class="h-5 w-5" />
          </div>
          <div>
            <h3 class="text-base font-semibold text-slate-900">{{ title }}</h3>
            <p class="mt-1 text-sm text-slate-600">{{ message }}</p>
          </div>
        </div>
      </div>
      <div class="flex items-center justify-end gap-3 border-t border-slate-100 bg-slate-50 px-6 py-3.5">
        <button
          @click="emit('cancel')"
          class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Cancel
        </button>
        <button
          @click="emit('confirm')"
          :class="{
            'bg-rose-600 hover:bg-rose-700': variant === 'danger',
            'bg-amber-600 hover:bg-amber-700': variant === 'warning',
            'bg-blue-700 hover:bg-blue-800': variant === 'info',
          }"
          class="rounded-lg px-4 py-2 text-sm font-semibold text-white"
        >
          {{ confirmLabel }}
        </button>
      </div>
    </div>
    </div>
  </Transition>
</template>
