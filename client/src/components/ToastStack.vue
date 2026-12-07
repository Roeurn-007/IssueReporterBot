<script setup>
import { AlertCircle, CheckCircle2 } from 'lucide-vue-next';

defineProps({
  pendingDeletes: { type: Array, default: () => [] },
  toasts: { type: Array, default: () => [] },
});

const emit = defineEmits(['undo-delete', 'dismiss-toast']);
</script>

<template>
  <TransitionGroup name="toast" tag="div" class="fixed top-5 right-5 z-[70] flex w-80 flex-col gap-2.5">
    <div
      v-for="item in pendingDeletes"
      :key="item.uid"
      class="overflow-hidden rounded-xl border border-slate-700 bg-slate-900 text-white shadow-2xl"
    >
      <div class="flex items-center justify-between gap-3 px-4 py-3">
        <div class="min-w-0">
          <div class="truncate text-xs font-semibold">Deleting "{{ item.label }}"</div>
          <div class="text-[11px] text-slate-300">Permanent in {{ item.secondsLeft }}s...</div>
        </div>
        <button
          @click="emit('undo-delete', item.uid)"
          class="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500"
        >
          Undo
        </button>
      </div>
      <div class="h-1 w-full bg-slate-800">
        <div
          class="h-1 bg-rose-500 transition-all duration-1000 linear"
          :style="{ width: `${(item.secondsLeft / item.totalSeconds) * 100}%` }"
        ></div>
      </div>
    </div>

    <div
      v-for="t in toasts"
      :key="t.id"
      :class="t.type === 'error' ? 'border-rose-200 bg-rose-50 text-rose-900' : 'border-emerald-200 bg-white text-slate-800'"
      class="flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs font-medium shadow-lg"
    >
      <div class="flex items-center gap-2">
        <AlertCircle v-if="t.type === 'error'" class="h-4 w-4 shrink-0 text-rose-600" />
        <CheckCircle2 v-else class="h-4 w-4 shrink-0 text-emerald-600" />
        <span>{{ t.message }}</span>
      </div>
      <button @click="emit('dismiss-toast', t.id)" class="text-slate-400 hover:text-slate-600">×</button>
    </div>
  </TransitionGroup>
</template>
