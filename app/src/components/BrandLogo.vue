<script setup lang="ts">
import { useId } from 'vue'

withDefaults(
  defineProps<{
    size?: number
    label?: string
  }>(),
  {
    size: 32,
    label: 'AI Together'
  }
)

const gradientId = `brand-logo-${useId().replace(/:/g, '')}`
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 64 64"
    role="img"
    :aria-label="label"
    class="brand-logo"
  >
    <title>{{ label }}</title>
    <defs>
      <linearGradient
        :id="gradientId"
        x1="8"
        y1="6"
        x2="57"
        y2="59"
        gradientUnits="userSpaceOnUse"
      >
        <stop stop-color="#3F7BFF" />
        <stop offset="1" stop-color="#0AA58F" />
      </linearGradient>
    </defs>
    <rect x="2" y="2" width="60" height="60" rx="18" :fill="`url(#${gradientId})`" />
    <g stroke="#FFFFFF" stroke-width="3.2" stroke-linecap="round" opacity=".9">
      <path d="M32 31 32 13" />
      <path d="m32 31 17-8" />
      <path d="m32 31 12 15" />
      <path d="M32 31 20 46" />
      <path d="m32 31-17-8" />
    </g>
    <g fill="#FFFFFF">
      <circle cx="32" cy="13" r="4.2" />
      <circle cx="49" cy="23" r="4.2" />
      <circle cx="44" cy="46" r="4.2" />
      <circle cx="20" cy="46" r="4.2" />
      <circle cx="15" cy="23" r="4.2" />
      <path d="M32 23.5 40.5 32 32 40.5 23.5 32Z" />
    </g>
    <circle cx="32" cy="32" r="3.2" fill="#2F6BFF" />
  </svg>
</template>

<style scoped>
.brand-logo {
  display: block;
  flex: none;
}
</style>
