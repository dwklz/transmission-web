<template>
  <n-modal
    v-model:show="show"
    preset="card"
    :title="t('trafficDialog.title')"
    :bordered="false"
    :class="$style.dialog"
    style="width: 720px; max-width: 94vw"
  >
    <n-spin :show="loading">
      <div :class="$style.body">
        <div :class="$style.summary">
          <div :class="$style.summaryItem">
            <span :class="$style.summaryLabel">{{ t('trafficDialog.download') }}</span>
            <span :class="$style.summaryValue" :style="{ color: DOWN_COLOR }">{{ formatSize(summary.down) }}</span>
          </div>
          <div :class="$style.summaryItem">
            <span :class="$style.summaryLabel">{{ t('trafficDialog.upload') }}</span>
            <span :class="$style.summaryValue" :style="{ color: UP_COLOR }">{{ formatSize(summary.up) }}</span>
          </div>
          <div :class="$style.summaryItem">
            <span :class="$style.summaryLabel">{{ t('trafficDialog.ratio') }}</span>
            <span :class="$style.summaryValue">{{ ratioText }}</span>
          </div>
          <div :class="$style.summaryItem">
            <span :class="$style.summaryLabel">{{ t('trafficDialog.dailyAverage') }}</span>
            <span :class="$style.summaryValue">{{ formatSize((summary.up + summary.down) / DAYS) }}</span>
          </div>
        </div>

        <div :class="$style['chart-wrap']">
          <div :class="$style.axis">
            <span v-for="tick in ticks" :key="tick.percent" :class="$style.axisLabel" :style="{ bottom: tick.percent + '%' }">
              {{ tick.label }}
            </span>
          </div>
          <div :class="$style.plot">
            <div
              v-for="tick in ticks"
              :key="tick.percent"
              :class="$style.gridline"
              :style="{ bottom: tick.percent + '%' }"
            />
            <div :class="$style.days">
              <n-tooltip v-for="point in series" :key="point.key" trigger="hover" placement="top" :show-arrow="false">
                <template #trigger>
                  <div
                    :class="[$style.day, point.key === todayKey ? $style.today : '']"
                    :aria-label="tooltipText(point)"
                  >
                    <div :class="$style.bars">
                      <span :class="[$style.bar, $style.barDown]" :style="{ height: barHeight(point.down) }" />
                      <span :class="[$style.bar, $style.barUp]" :style="{ height: barHeight(point.up) }" />
                    </div>
                  </div>
                </template>
                <div :class="$style.tip">
                  <div :class="$style.tipTitle">{{ point.key }}</div>
                  <div :class="$style.tipRow">
                    <span :class="$style.tipDot" :style="{ background: DOWN_COLOR }" />
                    <span>{{ t('trafficDialog.download') }}</span>
                    <span :class="$style.tipValue">{{ formatSize(point.down) }}</span>
                  </div>
                  <div :class="$style.tipRow">
                    <span :class="$style.tipDot" :style="{ background: UP_COLOR }" />
                    <span>{{ t('trafficDialog.upload') }}</span>
                    <span :class="$style.tipValue">{{ formatSize(point.up) }}</span>
                  </div>
                </div>
              </n-tooltip>
            </div>
            <div :class="$style.xaxis">
              <span v-for="point in series" :key="point.key" :class="$style.dayLabel">{{ point.label }}</span>
            </div>
            <div v-if="!summary.hasData" :class="$style.empty">
              <div :class="$style.emptyTitle">{{ t('trafficDialog.empty') }}</div>
              <div :class="$style.emptyHint">{{ t('trafficDialog.emptyHint') }}</div>
            </div>
          </div>
        </div>

        <div :class="$style.legend">
          <span :class="$style.legendItem">
            <span :class="$style.legendDot" :style="{ background: DOWN_COLOR }" />{{ t('trafficDialog.download') }}
          </span>
          <span :class="$style.legendItem">
            <span :class="$style.legendDot" :style="{ background: UP_COLOR }" />{{ t('trafficDialog.upload') }}
          </span>
        </div>

        <div :class="$style.footer">
          <span v-if="startedAt">{{ t('trafficDialog.since', { date: startedAt }) }}</span>
          <span>{{ t('trafficDialog.basis') }}</span>
          <span v-if="skewText">{{ skewText }}</span>
          <span>{{ t('trafficDialog.hint') }}</span>
        </div>
      </div>
    </n-spin>
  </n-modal>
</template>

<script setup lang="ts">
import { useTrafficStore, TRAFFIC_HISTORY_DAYS, type ITrafficPoint } from '@/store/traffic'
import { formatSize } from '@/utils'
import { useI18n } from 'vue-i18n'

const DOWN_COLOR = '#16a34a'
const UP_COLOR = '#3b82f6'
const DAYS = TRAFFIC_HISTORY_DAYS

const show = defineModel<boolean>('show', { default: false })
const { t } = useI18n()
const trafficStore = useTrafficStore()
const loading = ref(false)

const series = computed(() => trafficStore.series)
const summary = computed(() => trafficStore.summary)
const startedAt = computed(() => trafficStore.startedAt)
const todayKey = computed(() => series.value[series.value.length - 1]?.key ?? '')

/** 服务器与本机时钟偏差超过 1 分钟才提示，秒级抖动属正常 */
const skewText = computed(() => {
  const skew = trafficStore.clockSkew
  if (!skew || Math.abs(skew) < 60 * 1000) {
    return ''
  }
  const minutes = Math.round(Math.abs(skew) / 60000)
  return t(skew > 0 ? 'trafficDialog.clockSkewAhead' : 'trafficDialog.clockSkewBehind', { minutes })
})

watch(show, async (val) => {
  if (!val) {
    return
  }
  // 打开时补一次采样，避免显示上一次轮询之后的数据
  loading.value = true
  try {
    await trafficStore.sample()
  } catch {
    // 采样失败时沿用已有本地数据，不阻塞展示
  } finally {
    loading.value = false
  }
})

const ratioText = computed(() => {
  const { ratio } = summary.value
  if (!Number.isFinite(ratio)) {
    return '∞'
  }
  return ratio.toFixed(2)
})

/** 纵轴刻度：0 / 1/4 / 1/2 / 3/4 / 1，最大值取上传、下载中的峰值 */
const ticks = computed(() => {
  const max = summary.value.max || 1
  return [0, 25, 50, 75, 100].map((percent) => ({
    percent,
    label: summary.value.hasData ? formatSize((max * percent) / 100) : ''
  }))
})

/** 柱高按列高百分比计算；非零值至少保留 1.5% 以便可见 */
function barHeight(value: number) {
  const max = summary.value.max
  if (!max || !value) {
    return '0%'
  }
  return `${Math.max((value / max) * 100, 1.5)}%`
}

function tooltipText(point: ITrafficPoint) {
  return `${point.key} ↓ ${formatSize(point.down)} ↑ ${formatSize(point.up)}`
}
</script>

<style lang="less" module>
.dialog {
  :global(.n-card__content) {
    padding-top: 8px;
  }
}

.body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.summary {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--action-color, rgba(128, 128, 128, 0.08));
}

.summaryItem {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.summaryLabel {
  font-size: 11px;
  opacity: 0.6;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.summaryValue {
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.chart-wrap {
  display: flex;
  gap: 8px;
  height: 240px;
  padding-top: 4px;
}

.axis {
  position: relative;
  width: 58px;
  flex-shrink: 0;
  height: calc(100% - 22px);
}

.axisLabel {
  position: absolute;
  right: 0;
  transform: translateY(50%);
  font-size: 10px;
  line-height: 1;
  opacity: 0.55;
  white-space: nowrap;
}

.plot {
  position: relative;
  flex: 1;
  min-width: 0;
  height: calc(100% - 22px);
  border-left: 1px solid var(--border-color);
  border-bottom: 1px solid var(--border-color);
}

.gridline {
  position: absolute;
  left: 0;
  right: 0;
  height: 1px;
  background: var(--border-color);
  opacity: 0.45;
  pointer-events: none;
}

.days {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 0 4px;
}

.day {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  border-radius: 4px 4px 0 0;
  cursor: default;

  &:hover {
    background: rgba(128, 128, 128, 0.12);
  }
}

.today {
  background: rgba(128, 128, 128, 0.08);
}

.bars {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: 2px;
  min-height: 0;
}

.bar {
  width: 45%;
  max-width: 12px;
  border-radius: 2px 2px 0 0;
  transition: height 0.2s ease;
}

.barDown {
  background: #16a34a;
}

.barUp {
  background: #3b82f6;
}

.xaxis {
  position: absolute;
  top: 100%;
  left: 0;
  right: 0;
  height: 22px;
  display: flex;
  gap: 2px;
  padding: 0 4px;
}

.dayLabel {
  flex: 1;
  min-width: 0;
  text-align: center;
  font-size: 10px;
  line-height: 22px;
  opacity: 0.55;
  white-space: nowrap;
}

.empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  text-align: center;
  pointer-events: none;
}

.emptyTitle {
  font-size: 13px;
  font-weight: 500;
  opacity: 0.75;
}

.emptyHint {
  font-size: 11px;
  opacity: 0.45;
  max-width: 320px;
}

.legend {
  display: flex;
  gap: 16px;
  font-size: 12px;
  opacity: 0.75;
}

.legendItem {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.legendDot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
}

.footer {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  line-height: 1.5;
  opacity: 0.45;
}

.tip {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}

.tipTitle {
  font-weight: 600;
  margin-bottom: 2px;
}

.tipRow {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tipDot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.tipValue {
  margin-left: auto;
  padding-left: 10px;
  font-variant-numeric: tabular-nums;
}

@media (max-width: 640px) {
  .summary {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .chart-wrap {
    height: 220px;
  }

  .axis {
    width: 44px;
  }

  .axisLabel,
  .dayLabel {
    font-size: 9px;
  }

  .axis,
  .plot {
    height: calc(100% - 34px);
  }

  .xaxis {
    height: 34px;
  }

  .dayLabel {
    font-size: 9px;
    line-height: 34px;

    // 窄屏放不下 14 个日期，隔一个显示一个
    &:nth-child(even) {
      visibility: hidden;
    }
  }
}
</style>
