import { getServerClockOffset, rpc, serverNow } from '@/api/rpc'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useSettingStore } from './setting'

/**
 * 每日流量记录
 *
 * Transmission RPC 只提供「累计」与「当前会话」两组计数，没有按天的历史数据，
 * 所以这里用采样差值在本地累积：每次 session-stats 返回时，用累计值减去上一次
 * 采样值，把增量按时间比例摊到跨过的日期上。
 *
 * 时间基准（统一为服务器时间）：
 * - 采样时刻取服务器时钟：RPC 响应头的 Date（GMT）与本机时间之差即为偏差，
 *   浏览器时钟被改错或与服务器有明显时差时，仍能切到正确的日期；
 * - 日期按「服务器时间 + 固定 UTC+8 偏移」的日历日切分（见 DAY_BOUNDARY_OFFSET_MS），
 *   只存一份按天汇总，不做时区副本、不存时区偏好；
 * - 偏移是代码里的常量而非读取浏览器时区，因此同一台 Transmission 不论从哪个
 *   时区的浏览器打开，切分规则都一致；国内部署时「今天」按北京时间零点换日。
 *
 * 固有限制（UI 里也会提示用户）：
 * 1. 历史只能从本客户端第一次采样开始积累，之前的流量无法追溯；
 * 2. 页面完全关闭期间不采样，重新打开时那段增量会按时间比例摊到跨过的日期上，
 *    总量准确但单日分布是估算值。
 */
export interface ITrafficDay {
  /** 上传字节数 */
  up: number
  /** 下载字节数 */
  down: number
}

export interface ITrafficPoint extends ITrafficDay {
  /** 日期键，YYYY-MM-DD */
  key: string
  /** 图表 X 轴标签，MM-DD */
  label: string
  total: number
}

export const TRAFFIC_HISTORY_DAYS = 14

const STORAGE_PREFIX = 'traffic-history:'
/** v4：日切分由 UTC 改为固定 UTC+8，旧的 UTC 日键不再对齐，必须重新积累 */
const STORAGE_VERSION = 4
/** 保留天数（只展示 14 天，多留一些便于以后扩展） */
const KEEP_DAYS = 60
/** 超过该间隔的采样不再按比例摊（多半是长时间没打开页面，摊了也是猜） */
const MAX_ALLOCATE_GAP = 30 * 24 * 60 * 60 * 1000
/**
 * 日切分偏移：把服务器时间整体平移后取其日历日，等价于在 UTC+8 的零点换日。
 * 固定常量，不读取浏览器时区，保证任何客户端算出的日键都一致。
 */
const DAY_BOUNDARY_OFFSET_MS = 8 * 60 * 60 * 1000

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 日键（YYYY-MM-DD，按 UTC+8 日历日） */
const dayKey = (ts: number) => {
  const d = new Date(ts + DAY_BOUNDARY_OFFSET_MS)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** 下一个 UTC+8 零点的时间戳（服务器时间基准） */
const nextDayStart = (ts: number) => {
  const d = new Date(ts + DAY_BOUNDARY_OFFSET_MS)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - DAY_BOUNDARY_OFFSET_MS
}

const emptyDay = (): ITrafficDay => ({ up: 0, down: 0 })

interface IPersistPayload {
  version: number
  days: Record<string, ITrafficDay>
  last: { up: number; down: number; t: number } | null
  firstAt: number
}

export const useTrafficStore = defineStore('traffic', () => {
  const settingStore = useSettingStore()

  // 不同服务器（domain）的累计计数互不相干，按 host 分开存
  const storageKey = computed(() => `${STORAGE_PREFIX}${settingStore.serverHost || 'default'}`)
  const days = ref<Record<string, ITrafficDay>>({})
  const lastSample = ref<{ up: number; down: number; t: number } | null>(null)
  const firstAt = ref(0)
  const loadedKey = ref('')
  /** 服务器时钟偏差（毫秒，正数表示服务器更快），用于 UI 提示 */
  const clockSkew = ref(0)

  function load() {
    const key = storageKey.value
    if (loadedKey.value === key) {
      return
    }
    loadedKey.value = key
    days.value = {}
    lastSample.value = null
    firstAt.value = 0
    try {
      const raw = localStorage.getItem(key)
      if (!raw) {
        return
      }
      const parsed = JSON.parse(raw) as Partial<IPersistPayload>
      if (parsed?.version !== STORAGE_VERSION || !parsed.days || typeof parsed.days !== 'object') {
        // 旧版本（按浏览器时区切的 v1/v2）直接丢弃，重新积累
        return
      }
      Object.entries(parsed.days).forEach(([date, value]) => {
        const up = Number(value?.up) || 0
        const down = Number(value?.down) || 0
        if (up > 0 || down > 0) {
          days.value[date] = { up, down }
        }
      })
      if (parsed.last && Number.isFinite(parsed.last.t)) {
        lastSample.value = {
          up: Number(parsed.last.up) || 0,
          down: Number(parsed.last.down) || 0,
          t: Number(parsed.last.t)
        }
      }
      firstAt.value = Number(parsed.firstAt) || 0
    } catch {
      // 本地数据损坏时按空数据处理，不影响主流程
    }
  }

  function persist() {
    try {
      const payload: IPersistPayload = {
        version: STORAGE_VERSION,
        days: days.value,
        last: lastSample.value,
        firstAt: firstAt.value
      }
      localStorage.setItem(storageKey.value, JSON.stringify(payload))
    } catch {
      // 隐身模式 / 配额超限时静默失败
    }
  }

  const addToDay = (date: string, up: number, down: number) => {
    const day = days.value[date] || (days.value[date] = emptyDay())
    day.up += up
    day.down += down
  }

  /** 把 [from, to] 区间内的增量按时间比例摊到跨过的 UTC 日期上 */
  function allocate(from: number, to: number, up: number, down: number) {
    const span = to - from
    if (!(span > 0) || !(up || down)) {
      return
    }
    let cursor = from
    let guard = 0
    while (cursor < to && guard < KEEP_DAYS + 2) {
      const boundary = Math.min(nextDayStart(cursor), to)
      const weight = (boundary - cursor) / span
      addToDay(dayKey(cursor), up * weight, down * weight)
      cursor = boundary > cursor ? boundary : cursor + 1
      guard++
    }
  }

  function prune() {
    const cutoff = dayKey(serverNow() - KEEP_DAYS * 24 * 60 * 60 * 1000)
    Object.keys(days.value).forEach((key) => {
      if (key < cutoff) {
        delete days.value[key]
      }
    })
  }

  /**
   * 记录一次累计计数采样
   * @param uploaded 累计上传字节数（cumulative-stats.uploadedBytes）
   * @param downloaded 累计下载字节数（cumulative-stats.downloadedBytes）
   * @param at 采样时刻（服务器时钟）
   */
  function record(uploaded: number, downloaded: number, at: number = serverNow()) {
    if (!Number.isFinite(uploaded) || !Number.isFinite(downloaded)) {
      return
    }
    load()
    clockSkew.value = getServerClockOffset()
    const prev = lastSample.value
    if (!prev) {
      // 第一次采样只作为基线，此前发生的流量无法追溯
      lastSample.value = { up: uploaded, down: downloaded, t: at }
      firstAt.value = at
      persist()
      return
    }

    let upDelta = uploaded - prev.up
    let downDelta = downloaded - prev.down
    // Transmission 重启后累计值归零，此时把新值当作重启以来的流量
    if (upDelta < 0) {
      upDelta = uploaded
    }
    if (downDelta < 0) {
      downDelta = downloaded
    }

    const gap = at - prev.t
    if (gap > 0 && gap <= MAX_ALLOCATE_GAP) {
      allocate(prev.t, at, upDelta, downDelta)
    } else {
      addToDay(dayKey(at), upDelta, downDelta)
    }

    lastSample.value = { up: uploaded, down: downloaded, t: at }
    prune()
    persist()
  }

  /** 主动采样一次，供面板打开时补齐当前数据 */
  async function sample() {
    const res = await rpc.sessionStats()
    const cumulative = res?.arguments?.['cumulative-stats']
    if (cumulative) {
      record(Number(cumulative.uploadedBytes) || 0, Number(cumulative.downloadedBytes) || 0)
    }
  }

  /** 最近 count 天的连续序列（按服务器时间的 UTC+8 日历日切分），缺失日期补 0 */
  const buildSeries = (count: number): ITrafficPoint[] => {
    const today = new Date(serverNow() + DAY_BOUNDARY_OFFSET_MS)
    const points: ITrafficPoint[] = []
    for (let i = count - 1; i >= 0; i--) {
      const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i))
      const key = dayKey(date.getTime() - DAY_BOUNDARY_OFFSET_MS)
      const day = days.value[key] || emptyDay()
      points.push({
        key,
        label: key.slice(5),
        up: Math.round(day.up),
        down: Math.round(day.down),
        total: Math.round(day.up + day.down)
      })
    }
    return points
  }

  const series = computed(() => buildSeries(TRAFFIC_HISTORY_DAYS))

  const summary = computed(() => {
    const points = series.value
    const down = points.reduce((sum, p) => sum + p.down, 0)
    const up = points.reduce((sum, p) => sum + p.up, 0)
    return {
      down,
      up,
      ratio: down > 0 ? up / down : up > 0 ? Infinity : 0,
      max: Math.max(0, ...points.map((p) => Math.max(p.up, p.down))),
      hasData: down > 0 || up > 0
    }
  })

  /** 最早一条记录的日期，用于提示「自 xx 起记录」 */
  const startedAt = computed(() => {
    const keys = Object.keys(days.value).sort()
    return keys.length > 0 ? keys[0] : ''
  })

  watch(storageKey, () => {
    loadedKey.value = ''
    load()
  })

  // 初始化时同步读一次本地数据（此时 settingStore.serverHost 已从 localStorage 就绪）
  load()

  return { days, series, summary, startedAt, clockSkew, record, sample, load }
})
