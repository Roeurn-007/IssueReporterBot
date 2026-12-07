<script setup>
import { Clock } from 'lucide-vue-next';

defineProps({
  clock: { type: String, default: '' },
  timezone: { type: String, default: 'Asia/Phnom_Penh' },
});
</script>

<template>
  <div class="inline-flex items-center gap-2.5 rounded-full border border-blue-200/80 bg-gradient-to-r from-blue-50 to-slate-50 px-4 py-2 shadow-sm">
    <span class="relative flex h-2 w-2">
      <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75"></span>
      <span class="relative inline-flex h-2 w-2 rounded-full bg-emerald-500"></span>
    </span>
    <Clock class="h-3.5 w-3.5 text-blue-700" />
    <span class="text-xs font-semibold tabular-nums text-slate-800">{{ clock }}</span>
    <span class="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
      {{ (timezone || 'Asia/Phnom_Penh').split('/').pop().replace('_', ' ') }}
    </span>
  </div>
</template>
