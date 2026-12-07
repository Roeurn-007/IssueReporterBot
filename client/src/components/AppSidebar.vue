<script setup>
import {
  FileText,
  Calendar,
  Bot,
  Settings,
  LogOut,
  Clock,
  PanelLeftClose,
  PanelLeftOpen,
  UserCog,
} from 'lucide-vue-next';
import { getAuthFileUrl } from '../api';

defineProps({
  sidebarCollapsed: { type: Boolean, default: false },
  activeTab: { type: String, required: true },
  settings: { type: Object, default: () => ({}) },
  botStatus: { type: Object, required: true },
  botStatusLabel: { type: String, default: 'Standby' },
  botStatusBadgeClass: { type: String, default: '' },
  user: { type: Object, required: true },
});

const emit = defineEmits([
  'update:sidebarCollapsed',
  'switch-tab',
  'open-profile',
  'logout',
]);

const navItems = [
  { key: 'today', label: "Today's Report", icon: Clock },
  { key: 'history', label: 'Daily Reports', icon: Calendar },
  { key: 'telegram', label: 'Telegram & Groups', icon: Bot },
  { key: 'settings', label: 'Settings & Backups', icon: Settings },
];
</script>

<template>
  <aside
    :class="sidebarCollapsed ? 'w-20' : 'w-64'"
    class="flex shrink-0 flex-col border-r border-slate-200 bg-white transition-all duration-200"
  >
    <div
      :class="sidebarCollapsed ? 'flex-col gap-2 px-2 py-3' : 'justify-between px-4 py-4'"
      class="flex items-center border-b border-slate-200"
    >
      <div class="flex items-center gap-3 overflow-hidden">
        <div class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-700 text-white">
          <FileText class="h-5 w-5" />
        </div>
        <div v-if="!sidebarCollapsed" class="min-w-0">
          <div class="truncate text-sm font-bold text-slate-900">Issue Tracker</div>
          <div class="truncate text-[11px] text-slate-500">{{ settings.timezone || 'Asia/Phnom_Penh' }}</div>
        </div>
      </div>
      <button
        @click="emit('update:sidebarCollapsed', !sidebarCollapsed)"
        :title="sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'"
        class="shrink-0 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
      >
        <component :is="sidebarCollapsed ? PanelLeftOpen : PanelLeftClose" class="h-4 w-4" />
      </button>
    </div>

    <nav class="flex-1 space-y-1 p-3">
      <button
        v-for="item in navItems"
        :key="item.key"
        @click="emit('switch-tab', item.key)"
        :title="sidebarCollapsed ? item.label : ''"
        :class="[
          activeTab === item.key ? 'bg-blue-50 text-blue-700' : 'text-slate-600 hover:bg-slate-100',
          sidebarCollapsed ? 'justify-center px-2' : 'px-3',
        ]"
        class="flex w-full items-center gap-3 rounded-lg py-2.5 text-sm font-medium"
      >
        <component :is="item.icon" class="h-4 w-4 shrink-0" />
        <span v-if="!sidebarCollapsed">{{ item.label }}</span>
      </button>
    </nav>

    <div class="border-t border-slate-200 p-3 space-y-3">
      <div v-if="!sidebarCollapsed" class="flex items-center gap-2.5 rounded-lg bg-slate-50 px-3 py-2 text-xs">
        <img
          v-if="botStatus.hasAvatar"
          :src="getAuthFileUrl('/telegram/avatar')"
          alt="Bot"
          class="h-7 w-7 shrink-0 rounded-full border border-slate-200 object-cover"
        />
        <div v-else class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700">
          <Bot class="h-4 w-4" />
        </div>
        <div class="min-w-0 flex-1">
          <div class="truncate font-semibold text-slate-800">{{ botStatus.displayName || 'Telegram Bot' }}</div>
          <div class="truncate text-[11px] text-slate-500">
            {{ botStatus.username ? `@${botStatus.username}` : 'Not connected' }}
          </div>
        </div>
        <span :class="botStatusBadgeClass" class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold">
          {{ botStatusLabel }}
        </span>
      </div>
      <div :class="sidebarCollapsed ? 'flex-col gap-2' : 'justify-between gap-2'" class="flex items-center">
        <button
          v-if="!sidebarCollapsed"
          @click="emit('open-profile')"
          title="Edit My Profile"
          class="flex min-w-0 flex-1 items-center gap-2 rounded-lg p-1.5 text-left hover:bg-slate-100"
        >
          <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-blue-700 text-xs font-bold text-white">
            {{ (user.displayName || user.username || 'A').slice(0, 2).toUpperCase() }}
          </div>
          <div class="min-w-0">
            <div class="truncate text-xs font-semibold text-slate-800">{{ user.displayName }}</div>
            <div class="truncate text-[11px] text-slate-500">@{{ user.username }} • Edit</div>
          </div>
        </button>
        <button
          v-if="sidebarCollapsed"
          @click="emit('open-profile')"
          title="My Profile"
          class="rounded-lg p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
        >
          <UserCog class="h-4 w-4" />
        </button>
        <button @click="emit('logout')" title="Sign Out" class="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
          <LogOut class="h-4 w-4" />
        </button>
      </div>
    </div>
  </aside>
</template>
