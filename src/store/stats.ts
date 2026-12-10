import type { SessionStatsArguments } from '@/api/rpc'
import { rpc } from '@/api/rpc'
import { useIntervalFn } from '@vueuse/core'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { useTrafficStore } from './traffic'

export const useStatsStore = defineStore('stats', () => {
  const stats = ref<SessionStatsArguments | null>(null)
  const trafficStore = useTrafficStore()

  async function fetchStats() {
    const res = await rpc.sessionStats()
    if (res?.arguments) {
      stats.value = res.arguments
      // 顺带把累计计数喂给流量历史，按天累积（不额外增加 RPC 请求）
      const cumulative = res.arguments['cumulative-stats']
      if (cumulative) {
        // 顺带把累计计数喂给「传输情况」，不额外增加 RPC 请求
        trafficStore.record(
          Number(cumulative.uploadedBytes) || 0,
          Number(cumulative.downloadedBytes) || 0,
          Number(cumulative.sessionCount) || 0,
          Number(cumulative.secondsActive) || 0
        )
      }
    }
  }
  const { pause: stopPolling, resume: startPolling } = useIntervalFn(fetchStats, 5000, { immediate: false })
  return { stats, fetchStats, startPolling, stopPolling }
})
