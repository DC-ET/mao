<template>
  <div class="run-trace-panel">
    <!-- 顶栏：标题 + 快速筛选 + 阈值/导出/刷新操作 -->
    <header class="trace-toolbar">
      <div class="trace-toolbar-left">
        <div class="trace-toolbar-title">
          <span class="title-icon-wrap">
            <el-icon :size="14"><TrendCharts /></el-icon>
          </span>
          <span>运行轨迹</span>
        </div>
        <div v-if="runs.length > 0" class="trace-filter-group" role="group" aria-label="任务筛选">
          <button
            type="button"
            class="filter-pill"
            :class="{ active: filterMode === 'all' }"
            @click="filterMode = 'all'"
          >全部 {{ runs.length }}</button>
          <button
            type="button"
            class="filter-pill"
            :class="{ active: filterMode === 'attention', 'has-issue': attentionRunCount > 0 }"
            @click="filterMode = 'attention'"
          >
            需关注
            <span v-if="attentionRunCount > 0" class="filter-count">{{ attentionRunCount }}</span>
          </button>
        </div>
      </div>

      <div class="trace-toolbar-actions">
        <button
          v-if="filteredRuns.length > 0"
          type="button"
          class="trace-btn trace-btn-ghost"
          :title="allExpanded ? '全部折叠' : '全部展开'"
          @click="toggleExpandAll"
        >{{ allExpanded ? '全部折叠' : '全部展开' }}</button>

        <button
          type="button"
          class="trace-btn"
          :class="{ active: showThresholds }"
          title="设置慢调用与高成本告警阈值"
          @click="showThresholds = !showThresholds"
        >
          <svg class="btn-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M2.5 4.5H13.5M2.5 8H13.5M2.5 11.5H13.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
            <circle cx="5.5" cy="4.5" r="1.5" fill="var(--panel-surface)" stroke="currentColor" stroke-width="1.35" />
            <circle cx="10.5" cy="8" r="1.5" fill="var(--panel-surface)" stroke="currentColor" stroke-width="1.35" />
            <circle cx="6.5" cy="11.5" r="1.5" fill="var(--panel-surface)" stroke="currentColor" stroke-width="1.35" />
          </svg>
          <span>阈值</span>
          <span class="threshold-summary">{{ formatMs(slowMsInput) }} / {{ expensiveCostInput }}元</span>
        </button>

        <el-tooltip
          content="并行执行的工具耗时互相重叠，逐项相加会大于墙钟；墙钟取最早的开始到最晚的结束。工具按 tool_call_id 归轮；缺 id 的历史行按 created_at 归轮，时间戳完全相同时不猜轮，单独列为「未挂到轮」。"
          placement="bottom"
          :show-after="250"
        >
          <button type="button" class="trace-icon-btn" aria-label="统计口径说明" title="统计口径说明">
            <el-icon :size="14"><InfoFilled /></el-icon>
          </button>
        </el-tooltip>

        <div class="export-group" role="group" aria-label="导出轨迹">
          <button type="button" class="trace-btn export-btn" :disabled="exporting" title="导出完整 JSON 轨迹" @click="exportJson">JSON</button>
          <button type="button" class="trace-btn export-btn" :disabled="exporting" title="导出 CSV 表格" @click="exportCsv">CSV</button>
        </div>

        <button type="button" class="trace-btn trace-btn-primary" :disabled="loading" title="重新加载运行轨迹" @click="reload">
          <svg class="btn-svg" :class="{ spinning: loading }" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M13 8a5 5 0 1 1-1.2-3.25M13 3v2.5h-2.5" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <span>刷新</span>
        </button>
      </div>
    </header>

    <!-- 折叠式阈值配置条：避免输入框挤占主工具栏或被抽屉裁切 -->
    <div v-if="showThresholds" class="threshold-bar">
      <div class="threshold-bar-inner">
        <label class="threshold-field" title="模型调用耗时达到该值记「慢」">
          <span class="threshold-label">慢调用 ≥</span>
          <el-input-number
            v-model="slowMsInput"
            :min="1000"
            :max="3600000"
            :step="1000"
            :controls="false"
            size="small"
            @change="applyThresholds"
          />
          <span class="threshold-unit">ms</span>
        </label>
        <label class="threshold-field" title="模型调用成本达到该值记「贵」；模型未配置价格时不算贵">
          <span class="threshold-label">高成本 ≥</span>
          <el-input-number
            v-model="expensiveCostInput"
            :min="0.001"
            :max="1000"
            :precision="3"
            :step="0.1"
            :controls="false"
            size="small"
            @change="applyThresholds"
          />
          <span class="threshold-unit">元</span>
        </label>
        <button
          v-if="hasCustomThresholds"
          type="button"
          class="threshold-reset-btn"
          @click="resetThresholds"
        >恢复默认</button>
      </div>
    </div>

    <div class="trace-scroll">
      <div class="trace-container">
        <!-- L0 会话总览：先回答「整体怎么样」，再下钻到单个 run -->
        <section v-if="runs.length > 0" class="trace-overview">
          <div class="overview-head">
            <span class="overview-count">最近 {{ runs.length }} 次任务</span>
            <div class="overview-status-pills">
              <span class="status-pill pill-ok"><i class="pill-dot" />{{ traceSummary.ok }} 成功</span>
              <span v-if="traceSummary.error > 0" class="status-pill pill-error"><i class="pill-dot" />{{ traceSummary.error }} 失败</span>
              <span v-if="traceSummary.interrupted > 0" class="status-pill pill-interrupted"><i class="pill-dot" />{{ traceSummary.interrupted }} 中断</span>
            </div>
          </div>
          <div class="overview-kpis">
            <div class="kpi-item">
              <span class="kpi-label">总耗时</span>
              <span class="kpi-value">{{ formatMs(traceSummary.wallClockMs) }}</span>
              <span class="kpi-sub">均 {{ formatMs(Math.round(traceSummary.wallClockMs / runs.length)) }} / 次</span>
            </div>
            <div class="kpi-item">
              <span class="kpi-label">Token 消耗</span>
              <span class="kpi-value">{{ formatTokens(traceSummary.tokens) }} <em class="kpi-unit">tokens</em></span>
              <span class="kpi-sub">{{ totalRoundCount }} 轮模型调用</span>
            </div>
            <div v-if="traceSummary.costMicros != null" class="kpi-item">
              <span class="kpi-label">总成本</span>
              <span class="kpi-value">{{ formatCost(traceSummary.costMicros) }} <em class="kpi-unit">元</em></span>
              <span class="kpi-sub">均 {{ formatCost(Math.round(traceSummary.costMicros / runs.length)) }} 元 / 次</span>
            </div>
            <div v-if="toolRate != null" class="kpi-item">
              <span class="kpi-label">工具成功率</span>
              <span class="kpi-value" :class="{ 'kpi-warn': toolRate < 100 }">{{ toolRate }}%</span>
              <div class="kpi-bar-row">
                <div class="kpi-mini-bar">
                  <span class="kpi-mini-fill" :class="{ warn: toolRate < 100 }" :style="{ width: `${toolRate}%` }" />
                </div>
                <span class="kpi-sub">{{ traceSummary.toolSuccess }}/{{ traceSummary.toolSuccess + traceSummary.toolError }}</span>
              </div>
            </div>
          </div>
        </section>

        <!-- 执行中的临时态：REST 要等工具 / 轮结束才有行，这里用 tool_call_start 本地走表 -->
        <section v-if="liveRound || liveTools.length > 0" class="live-card">
          <div class="live-head">
            <span class="live-dot mao-breath"></span>
            <span class="live-title">执行中</span>
            <span v-if="liveRound" class="live-round">第 {{ liveRound.round }} 轮</span>
            <span v-if="liveRound?.inModelCall" class="live-phase">模型调用中…</span>
          </div>
          <div v-if="liveTools.length > 0" class="live-tools">
            <div v-for="tool in liveTools" :key="tool.toolCallId" class="live-tool">
              <span class="live-tool-name">{{ toolDisplayName(tool.name) }}</span>
              <span class="live-tool-elapsed">{{ formatElapsed(tool.startedAt) }}</span>
            </div>
          </div>
        </section>

        <div v-if="loading && runs.length === 0" class="trace-empty">
          <div class="empty-title">加载运行轨迹中…</div>
        </div>
        <div v-else-if="runs.length === 0 && unattributed == null" class="trace-empty">
          <div class="empty-title">暂无轨迹</div>
          <div class="empty-desc">会话中产生模型调用或工具执行后，将在此按任务展示完整执行轨迹</div>
        </div>
        <div v-else-if="filteredRuns.length === 0 && filterMode === 'attention'" class="trace-empty">
          <div class="empty-title">没有需要特别关注的任务</div>
          <div class="empty-desc">当前已加载的 {{ runs.length }} 次任务均未触发失败、中断、重试、慢调用或高成本告警</div>
          <button type="button" class="trace-btn empty-action" @click="filterMode = 'all'">查看全部任务</button>
        </div>

        <div class="runs-list">
          <article
            v-for="run in filteredRuns"
            :key="run.runId"
            class="run-card"
            :class="[`severity-${runSeverity(run)}`, { expanded: isExpanded(run.runId) }]"
          >
            <button type="button" class="run-summary" @click="toggleRun(run.runId)">
              <span class="run-caret" :class="{ open: isExpanded(run.runId) }">
                <el-icon :size="12">
                  <ArrowRight v-if="!isExpanded(run.runId)" />
                  <ArrowDown v-else />
                </el-icon>
              </span>
              <span class="run-status" :class="`status-${runStatus(run)}`" :title="RUN_STATUS_META[runStatus(run)].label">
                <el-icon :size="13">
                  <CircleCheck v-if="runStatus(run) === 'ok'" />
                  <CircleClose v-else-if="runStatus(run) === 'error'" />
                  <WarningFilled v-else />
                </el-icon>
              </span>
              <span v-if="formatClock(run.startedAt)" class="run-clock" :title="run.startedAt ?? ''">{{ formatClock(run.startedAt) }}</span>
              <!-- 消息预览不带自己的点击入口：整行（含任务名）只做展开 / 收起切换；
                   完整原文入口在展开区顶部「查看原文」（预览曾独占点击并把 toggle 拦掉） -->
              <span class="run-preview" :title="displayPreview(run.userMessagePreview)">{{ displayPreview(run.userMessagePreview) || '(空消息)' }}</span>

              <span class="run-summary-right">
                <span v-if="runAttentionBadges(run).length > 0" class="run-badges">
                  <span v-for="badge in runAttentionBadges(run)" :key="badge.label" class="run-badge" :class="`badge-${badge.tone}`">{{ badge.label }}</span>
                </span>
                <span class="run-counts" :title="`${runRoundCount(run)} 轮模型调用，${runToolCount(run)} 次工具执行`">
                  {{ runRoundCount(run) }} 轮<template v-if="runToolCount(run) > 0"> · {{ runToolCount(run) }} 工具</template>
                </span>
                <span class="run-metrics">
                  <span class="metric-chip">耗时 {{ formatMs(run.totals.wallClockMs) }}</span>
                  <span class="metric-chip">{{ formatTokens(tokenTotal(run)) }} tokens</span>
                </span>
              </span>
            </button>

            <div v-if="isExpanded(run.runId)" class="run-detail">
              <!-- 时间概览条带：run 展开区顶部（第一个元素子节点），与该 run 时间域对齐；点击色条定位到对应行 -->
              <RunTraceTimeBand
                :run="run"
                :active-run-key="activeBandKey"
                @locate="(key: string) => locateNode(run.runId, key)"
              />

              <!-- 消息原文入口 + 任务级细分指标 -->
              <div class="run-origin-row">
                <div class="run-detail-stats">
                  <span class="detail-stat">输入 <b>{{ formatTokens(run.totals.promptTokens) }}</b></span>
                  <span class="detail-stat">输出 <b>{{ formatTokens(run.totals.completionTokens) }}</b></span>
                  <span v-if="runCacheHitRate(run) != null" class="detail-stat stat-cache">缓存命中 <b>{{ runCacheHitRate(run) }}%</b></span>
                  <span v-if="run.totals.costMicros != null" class="detail-stat">成本 <b>{{ formatCost(run.totals.costMicros) }} 元</b></span>
                </div>
                <button
                  type="button"
                  class="run-origin-btn"
                  title="查看该任务的用户消息完整原文"
                  @click="openMessageRecord(run.runId)"
                >
                  <svg class="origin-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M3.5 3.5h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6.5L3.5 13.5v-2h0a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                  </svg>
                  <span>查看原文</span>
                </button>
              </div>

              <div v-for="segment in run.segments" :key="segment.kind" class="trace-segment">
                <div v-if="run.segments.length > 1" class="segment-label segment-pill">
                  {{ segment.kind === 'before_edit' ? '编辑前' : '当前' }}
                </div>
                <div v-else-if="segment.rounds.length > 0" class="segment-label">
                  执行轮次（{{ segment.rounds.length }}）
                </div>

                <div class="rounds-list">
                  <div
                    v-for="round in segment.rounds"
                    :key="`${segment.kind}-${round.seq}`"
                    :id="rowAnchorId(run.runId, 'round', roundAnchorKey(segment.kind, round.seq))"
                    class="round-row"
                    :class="{
                      'round-is-error': !round.success && !round.interrupted,
                      'round-is-warn': round.interrupted || round.retryCount > 0,
                      'round-clickable': round.llmCallId != null,
                    }"
                  >
                    <div
                      class="round-head"
                      @click="round.llmCallId != null ? openCallRecord(round.llmCallId) : undefined"
                    >
                      <div class="round-head-main">
                        <span class="round-seq">#{{ round.seq }}</span>
                        <span class="round-model">{{ round.modelName ?? '未知模型' }}</span>
                        <span v-if="round.provider" class="round-provider" :title="`模型提供方 ${round.provider}`">{{ round.provider }}</span>
                        <span class="round-scene">{{ llmCallSceneLabel(round.scene) }}</span>
                        <span class="round-badges">
                          <span v-if="round.interrupted" class="run-badge badge-warn">中断</span>
                          <span v-else-if="!round.success" class="run-badge badge-danger">失败</span>
                          <span v-if="round.retryCount > 0" class="run-badge badge-warn">重试 {{ round.retryCount }}</span>
                          <span v-if="round.slow" class="run-badge badge-info">慢</span>
                          <span v-if="round.expensive" class="run-badge badge-info">贵</span>
                        </span>
                      </div>
                      <div class="round-head-right">
                        <span class="round-duration">{{ formatMs(round.durationMs) }}</span>
                        <button
                          v-if="round.llmCallId != null"
                          type="button"
                          class="row-detail-btn"
                          title="查看本轮回复、工具与请求构成"
                          @click="openCallRecord(round.llmCallId, $event)"
                        >详情</button>
                      </div>
                    </div>

                    <div class="round-metrics">
                      <span v-if="round.firstTokenMs != null" class="rm-item">
                        <span class="rm-label">首字</span>
                        <span class="rm-val">{{ formatMs(round.firstTokenMs) }}</span>
                      </span>
                      <span v-if="decodingMs(round) != null" class="rm-item" title="解码耗时 = 总耗时 − 首字耗时">
                        <span class="rm-label">解码</span>
                        <span class="rm-val">{{ formatMs(decodingMs(round)) }}</span>
                      </span>
                      <span v-if="throughput(round) != null" class="rm-item" title="吞吐量 = 输出 tokens ÷ 解码耗时">
                        <span class="rm-val">{{ formatThroughput(round) }}</span>
                      </span>
                      <span class="rm-item" :title="`输入 ${round.promptTokens.toLocaleString('zh-CN')} / 输出 ${round.completionTokens.toLocaleString('zh-CN')} / 缓存读 ${round.cachedTokens.toLocaleString('zh-CN')}`">
                        <span class="rm-val">{{ formatTokens(tokenTotalOfRound(round)) }} tokens</span>
                      </span>
                      <span v-if="roundCacheRate(round) != null" class="rm-item rm-cache" title="缓存读 tokens ÷ 输入 tokens">
                        <span class="rm-label">缓存</span>
                        <span class="rm-val">{{ roundCacheRate(round) }}%</span>
                      </span>
                      <span v-if="round.costMicros != null" class="rm-item">
                        <span class="rm-label">成本</span>
                        <span class="rm-val">{{ formatCost(round.costMicros) }}</span>
                      </span>
                    </div>

                    <div v-if="round.errorMessage" class="round-error">{{ round.errorMessage }}</div>

                    <div v-if="round.tools.length > 0" class="round-tools-list">
                      <div
                        v-for="tool in round.tools"
                        :key="toolRowKey(run, tool)"
                        :id="rowAnchorId(run.runId, 'tool', toolRowAnchor(run, tool))"
                        class="tool-row"
                        :class="{ 'tool-clickable': tool.toolCallId != null, 'tool-is-error': tool.status === 'ERROR' }"
                        @click="tool.toolCallId ? openToolRecord(tool.toolCallId) : undefined"
                      >
                        <span class="tool-status" :class="tool.status === 'ERROR' ? 'tool-error' : 'tool-ok'">
                          {{ tool.status === 'ERROR' ? '✕' : '✓' }}
                        </span>
                        <span v-if="tool.actor === 'user'" class="tool-actor" title="用户手动操作">用户</span>
                        <span class="tool-name">{{ toolDisplayName(tool.name) }}</span>
                        <span v-if="tool.target" class="tool-target" :title="tool.target">{{ tool.target }}</span>
                        <span v-if="tool.approvalMark" class="tool-approval">{{ tool.approvalMark }}</span>
                        <span class="tool-duration">{{ tool.durationMs == null ? '—' : formatMs(tool.durationMs) }}</span>
                        <button
                          v-if="tool.toolCallId"
                          type="button"
                          class="row-detail-btn"
                          title="查看本次调用的参数与结果"
                          @click="openToolRecord(tool.toolCallId, $event)"
                        >详情</button>
                      </div>
                    </div>
                  </div>
                </div>

                <div v-if="segment.unplacedTools.length > 0" class="unplaced-tools">
                  <div class="unplaced-label">未挂到轮（{{ segment.unplacedTools.length }}）</div>
                  <div class="unplaced-list">
                    <div
                      v-for="tool in segment.unplacedTools"
                      :key="toolRowKey(run, tool)"
                      :id="rowAnchorId(run.runId, 'tool', toolRowAnchor(run, tool))"
                      class="tool-row"
                      :class="{ 'tool-clickable': tool.toolCallId != null, 'tool-is-error': tool.status === 'ERROR' }"
                      @click="tool.toolCallId ? openToolRecord(tool.toolCallId) : undefined"
                    >
                      <span class="tool-status" :class="tool.status === 'ERROR' ? 'tool-error' : 'tool-ok'">
                        {{ tool.status === 'ERROR' ? '✕' : '✓' }}
                      </span>
                      <span v-if="tool.actor === 'user'" class="tool-actor" title="用户手动操作">用户</span>
                      <span class="tool-name">{{ toolDisplayName(tool.name) }}</span>
                      <span v-if="tool.target" class="tool-target" :title="tool.target">{{ tool.target }}</span>
                      <span v-if="tool.approvalMark" class="tool-approval">{{ tool.approvalMark }}</span>
                      <span class="tool-duration">{{ tool.durationMs == null ? '—' : formatMs(tool.durationMs) }}</span>
                      <button
                        v-if="tool.toolCallId"
                        type="button"
                        class="row-detail-btn"
                        title="查看本次调用的参数与结果"
                        @click="openToolRecord(tool.toolCallId, $event)"
                      >详情</button>
                    </div>
                  </div>
                </div>
              </div>

              <div v-if="run.sideCalls.length > 0" class="aux-section side-calls">
                <div class="segment-label">旁路调用（{{ run.sideCalls.length }}）</div>
                <div class="aux-list">
                  <div v-for="(side, idx) in run.sideCalls" :key="idx" :id="rowAnchorId(run.runId, 'side', idx)" class="side-row">
                    <span class="side-scene">{{ llmCallSceneLabel(side.scene) }}</span>
                    <span class="side-model">{{ side.modelName ?? '未知模型' }}</span>
                    <span class="side-metrics">
                      <span>{{ formatMs(side.durationMs) }}</span>
                      <span>{{ formatTokens(tokenTotalOfSide(side)) }} tokens</span>
                      <span v-if="side.costMicros != null">成本 {{ formatCost(side.costMicros) }}</span>
                    </span>
                    <span v-if="!side.success" class="run-badge badge-danger">失败</span>
                  </div>
                </div>
              </div>

              <div v-if="run.subagentLinks.length > 0" class="aux-section subagent-links">
                <div class="segment-label">子代理（{{ run.subagentLinks.length }}）</div>
                <div class="aux-list">
                  <div v-for="link in run.subagentLinks" :key="link.sessionId" class="subagent-link">
                    <span class="subagent-title" :title="link.title ?? ''">{{ link.title || `会话 ${link.sessionId}` }}</span>
                    <span class="subagent-id">#{{ link.sessionId }}</span>
                  </div>
                </div>
              </div>

              <div v-if="run.markers.length > 0" class="aux-section markers">
                <div class="aux-list">
                  <div v-for="marker in run.markers" :key="marker.atMessageId" class="marker-row">
                    <span class="marker-label">上下文压缩</span>
                    <span class="marker-detail" :title="marker.detail">{{ marker.detail }}</span>
                  </div>
                </div>
              </div>
            </div>
          </article>
        </div>

        <!-- 未归属组只在第一页、列表末尾：没有用户消息或早于首条用户消息的调用 / 活动 -->
        <div v-if="unattributed != null" class="unattributed-card">
          <button type="button" class="run-summary" @click="unattributedExpanded = !unattributedExpanded">
            <span class="run-caret">
              <el-icon :size="12">
                <ArrowRight v-if="!unattributedExpanded" />
                <ArrowDown v-else />
              </el-icon>
            </span>
            <span class="run-preview">未归属（{{ unattributed.count }}）</span>
            <span class="run-metrics">
              <span v-if="unattributed.startedAt">{{ unattributed.startedAt }}</span>
              <span v-if="unattributed.endedAt">→ {{ unattributed.endedAt }}</span>
            </span>
          </button>
          <div v-if="unattributedExpanded" class="run-detail">
            <div class="rounds-list">
              <div v-for="round in unattributed.rounds" :key="round.seq" class="round-row">
                <div class="round-head">
                  <div class="round-head-main">
                    <span class="round-seq">#{{ round.seq }}</span>
                    <span class="round-model">{{ round.modelName ?? '未知模型' }}</span>
                    <span class="round-scene">{{ llmCallSceneLabel(round.scene) }}</span>
                    <span class="round-badges">
                      <span v-if="round.interrupted" class="run-badge badge-warn">中断</span>
                      <span v-else-if="!round.success" class="run-badge badge-danger">失败</span>
                      <span v-if="round.retryCount > 0" class="run-badge badge-warn">重试 {{ round.retryCount }}</span>
                    </span>
                  </div>
                  <div class="round-head-right">
                    <span class="round-duration">{{ formatMs(round.durationMs) }}</span>
                  </div>
                </div>
                <div class="round-metrics">
                  <span class="rm-item">
                    <span class="rm-val">{{ formatTokens(tokenTotalOfRound(round)) }} tokens</span>
                  </span>
                </div>
                <div v-if="round.errorMessage" class="round-error">{{ round.errorMessage }}</div>
              </div>
            </div>
            <div v-if="unattributed.tools.length > 0" class="unplaced-list">
              <div v-for="(tool, toolIndex) in unattributed.tools" :key="`${toolKey(tool)}|${toolIndex}`" class="tool-row">
                <span class="tool-status" :class="tool.status === 'ERROR' ? 'tool-error' : 'tool-ok'">
                  {{ tool.status === 'ERROR' ? '✕' : '✓' }}
                </span>
                <span v-if="tool.actor === 'user'" class="tool-actor" title="用户手动操作">用户</span>
                <span class="tool-name">{{ toolDisplayName(tool.name) }}</span>
                <span v-if="tool.target" class="tool-target" :title="tool.target">{{ tool.target }}</span>
                <span class="tool-duration">{{ tool.durationMs == null ? '—' : formatMs(tool.durationMs) }}</span>
              </div>
            </div>
          </div>
        </div>

        <div v-if="hasMore" class="load-more">
          <button type="button" class="load-more-btn" :disabled="loading" @click="loadMore">
            {{ loading ? '加载中…' : '加载更多历史任务' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 记录详情抽屉：面板内 absolute 定位，不挂全局侧边栏（el-drawer 的 append-to-body
         会带出跨会话错配类问题，抽屉的 sessionId 上下文必须严格属于本面板）。
         抽屉内下钻（轮次详情 → 工具详情）走抽屉栈，关闭只收当前一级 -->
    <RunTraceRecordDrawer
      v-if="drawerTarget != null"
      :session-id="props.sessionId"
      :target="drawerTarget"
      :can-back="drawerStack.length > 1"
      @close="closeDrawer"
      @open-tool="openToolRecordFromDrawer"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { ArrowDown, ArrowRight, CircleCheck, CircleClose, InfoFilled, TrendCharts, WarningFilled } from '@element-plus/icons-vue'
import { api } from '../../api'
import { useSessionStore } from '../../stores/session'
import { getToolDisplayName } from '../../utils/toolDisplay'
import { llmCallSceneLabel } from '../../utils/llmCallLabels'
import { stripPromptSectionsForDisplay } from '../../utils/promptSections'
import { downloadTraceCsv, downloadTraceJson } from '../../utils/trace-export'
import {
  decodingMs, formatClock, formatTokens, RUN_STATUS_META, runAttentionBadges, runStatus, summarizeRuns,
  throughput, formatThroughput, toolSuccessRate, toolAnchorKey as toolAnchorKeyOf, runTimeNodes,
} from '../../utils/trace-display'
import RunTraceTimeBand from './RunTraceTimeBand.vue'
import RunTraceRecordDrawer from './RunTraceRecordDrawer.vue'
import { DEFAULT_TRACE_THRESHOLDS } from '../../types/trace'
import type { RunTrace, RunTracePage, TraceRound, TraceSideCall, TraceTool, UnattributedGroup } from '../../types/trace'
import type { TraceDrawerTarget } from '../../types/trace'

const props = defineProps<{
  sessionId: string
}>()

const sessionStore = useSessionStore()

const SLOW_MS_MIN = 1_000
const SLOW_MS_MAX = 3_600_000
const COST_MIN = 0.001
const COST_MAX = 1000
const TERMINAL_PHASES = new Set(['IDLE', 'COMPLETED', 'FAILED', 'CANCELLED'])

const runs = computed(() => sessionStore.getTraceRuns(props.sessionId))
const hasMore = computed(() => sessionStore.getTraceHasMore(props.sessionId))
const unattributed = computed(() => sessionStore.getTraceUnattributed(props.sessionId))
const loading = computed(() => sessionStore.isTraceLoading(props.sessionId))

/** L0 会话总览：先回答「整体怎么样」，再下钻到单个 run */
const traceSummary = computed(() => summarizeRuns(runs.value))
const toolRate = computed(() => toolSuccessRate(traceSummary.value))
const totalRoundCount = computed(() =>
  runs.value.reduce((acc, run) => acc + runRoundCount(run), 0),
)

/** 快速筛选：全部 vs 需关注（失败 / 中断 / 重试 / 慢 / 贵） */
const filterMode = ref<'all' | 'attention'>('all')
const showThresholds = ref(false)

function isAttentionRun(run: RunTrace): boolean {
  return runSeverity(run) !== 'none'
}

const attentionRunCount = computed(() => runs.value.filter(isAttentionRun).length)
const filteredRuns = computed(() =>
  filterMode.value === 'attention' ? runs.value.filter(isAttentionRun) : runs.value,
)

const expandedRuns = ref<Set<number>>(new Set())
const unattributedExpanded = ref(false)
const exporting = ref(false)
/** 已加载的页数：执行结束后按同样页数重拉，避免把用户翻出来的历史页丢掉 */
const loadedPages = ref(1)

const allExpanded = computed(() =>
  filteredRuns.value.length > 0 && filteredRuns.value.every((r) => expandedRuns.value.has(r.runId)),
)

function toggleExpandAll() {
  if (allExpanded.value) {
    expandedRuns.value = new Set()
  } else {
    expandedRuns.value = new Set(filteredRuns.value.map((r) => r.runId))
  }
}

const slowMsInput = ref(sessionStore.traceThresholds.slowMs)
const expensiveCostInput = ref(sessionStore.traceThresholds.expensiveCost)
watch(() => sessionStore.traceThresholds, (value) => {
  slowMsInput.value = value.slowMs
  expensiveCostInput.value = value.expensiveCost
}, { deep: true })

const hasCustomThresholds = computed(() =>
  slowMsInput.value !== DEFAULT_TRACE_THRESHOLDS.slowMs
  || expensiveCostInput.value !== DEFAULT_TRACE_THRESHOLDS.expensiveCost,
)

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 金额阈值保留小数：0.5 元这类输入不能被取整成 0。 */
function clampCost(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, value))
}

function applyThresholds() {
  sessionStore.setTraceThresholds({
    slowMs: clamp(slowMsInput.value, SLOW_MS_MIN, SLOW_MS_MAX),
    expensiveCost: clampCost(expensiveCostInput.value, COST_MIN, COST_MAX),
  })
  void reload()
}

function resetThresholds() {
  slowMsInput.value = DEFAULT_TRACE_THRESHOLDS.slowMs
  expensiveCostInput.value = DEFAULT_TRACE_THRESHOLDS.expensiveCost
  applyThresholds()
}

async function fetchTracePage(beforeRunId: number | null, limit: number): Promise<RunTracePage> {
  const { data } = await api.get(`/sessions/${props.sessionId}/trace`, {
    params: {
      limit,
      beforeRunId: beforeRunId ?? undefined,
      slowMs: sessionStore.traceThresholds.slowMs,
      expensiveCost: sessionStore.traceThresholds.expensiveCost,
    },
  })
  return data as RunTracePage
}

/** 首页整页替换（首次打开 / 阈值变更 / 执行结束后重拉）。 */
async function loadFirstPage() {
  sessionStore.setTraceLoading(props.sessionId, true)
  try {
    const page = await fetchTracePage(null, 5)
    sessionStore.setTracePage(props.sessionId, page)
    loadedPages.value = 1
  } catch {
    /* 拦截器已提示 */
  } finally {
    sessionStore.setTraceLoading(props.sessionId, false)
  }
}

/** 执行结束后按当前已加载页数重拉：进行中的 run 结束后才落库，不重拉就看不到。 */
async function refetchLoadedPages() {
  const pages = Math.max(1, loadedPages.value)
  const collected: RunTrace[] = []
  let beforeRunId: number | null = null
  let pageHasMore = false
  let firstUnattributed: UnattributedGroup | null = null
  for (let i = 0; i < pages; i++) {
    const page = await fetchTracePage(beforeRunId, 5)
    if (i === 0) firstUnattributed = page.unattributed
    collected.push(...page.runs)
    pageHasMore = page.hasMore
    if (!pageHasMore || page.runs.length === 0) break
    beforeRunId = page.runs[page.runs.length - 1]!.runId
  }
  sessionStore.setTracePage(props.sessionId, { runs: collected, hasMore: pageHasMore, unattributed: firstUnattributed })
  loadedPages.value = pages
}

function reload() {
  void loadFirstPage()
}

async function loadMore() {
  const current = runs.value
  const last = current[current.length - 1]
  if (last == null) return
  sessionStore.setTraceLoading(props.sessionId, true)
  try {
    const page = await fetchTracePage(last.runId, 5)
    sessionStore.appendTracePage(props.sessionId, page)
    loadedPages.value += 1
  } catch {
    /* 拦截器已提示 */
  } finally {
    sessionStore.setTraceLoading(props.sessionId, false)
  }
}

onMounted(() => {
  // KeepAlive 逐出后重挂载 / 首次打开同一条路径：按当前会话重拉
  void loadFirstPage()
})

// 兜底：正常情况下 key（trace-{会话 id}）变化会重挂载并重拉；万一实例被复用、
// 只触发 props 变化，必须自己重拉，否则显示的是上一个会话的轨迹
watch(() => props.sessionId, () => {
  loadedPages.value = 1
  filterMode.value = 'all'
  void loadFirstPage()
})

// 执行终止后重拉：run 的 llm_call / 活动都是结束时才落库，临时行丢掉后以 REST 为准
watch(
  () => sessionStore.getSessionPhase(props.sessionId),
  (phase, prev) => {
    if (phase == null || !TERMINAL_PHASES.has(phase)) return
    if (prev == null || TERMINAL_PHASES.has(prev)) return
    void refetchLoadedPages().catch(() => { /* 拦截器已提示 */ })
  }
)

// ===== 进行中临时态 =====
const liveExecutionId = computed(() => sessionStore.getLiveExecutionId(props.sessionId))
const liveRound = computed(() =>
  liveExecutionId.value != null ? sessionStore.getLiveRound(props.sessionId, liveExecutionId.value) : null
)
const liveTools = computed(() =>
  liveExecutionId.value != null ? sessionStore.getLiveTools(props.sessionId, liveExecutionId.value) : []
)

// 本地走表：duration_ms 要等工具结束才有，回答不了「卡了多久」
const nowTick = ref(Date.now())
let tickTimer: number | null = null

watch(liveTools, (list) => {
  if (list.length > 0 && tickTimer == null) {
    tickTimer = window.setInterval(() => { nowTick.value = Date.now() }, 1000)
  } else if (list.length === 0 && tickTimer != null) {
    window.clearInterval(tickTimer)
    tickTimer = null
  }
}, { immediate: true })

onUnmounted(() => {
  if (tickTimer != null) window.clearInterval(tickTimer)
})

function formatElapsed(startedAt: number): string {
  void nowTick.value
  return formatMs(Date.now() - startedAt)
}

// ===== 展示格式化 =====
function displayPreview(raw: string): string {
  if (!raw) return ''
  return stripPromptSectionsForDisplay(raw).trim()
}

function formatMs(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function formatCost(costMicros: number): string {
  const value = costMicros / 1_000_000
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
}

function tokenTotal(run: RunTrace): number {
  const t = run.totals
  return t.promptTokens + t.completionTokens
}

function tokenTotalOfRound(round: TraceRound): number {
  return round.promptTokens + round.completionTokens
}

function tokenTotalOfSide(side: TraceSideCall): number {
  return side.promptTokens + side.completionTokens
}

function runRoundCount(run: RunTrace): number {
  return run.segments.reduce((acc, s) => acc + s.rounds.length, 0)
}

function runToolCount(run: RunTrace): number {
  return run.segments.reduce(
    (acc, s) => acc + s.unplacedTools.length + s.rounds.reduce((rAcc, r) => rAcc + r.tools.length, 0),
    0,
  )
}

function runCacheHitRate(run: RunTrace): number | null {
  const { promptTokens, cachedTokens } = run.totals
  if (promptTokens <= 0 || cachedTokens <= 0) return null
  return Math.min(100, Math.round((cachedTokens / promptTokens) * 100))
}

function roundCacheRate(round: TraceRound): number | null {
  if (round.promptTokens <= 0 || round.cachedTokens <= 0) return null
  return Math.min(100, Math.round((round.cachedTokens / round.promptTokens) * 100))
}

function toolDisplayName(name: string): string {
  return getToolDisplayName(name)
}

/** 工具行 :key 与条带定位 key 的唯一口径，实现在 utils/trace-display.ts（与条带节点同源）。 */
function toolKey(tool: TraceTool): string {
  return toolAnchorKeyOf(tool)
}

/**
 * 工具节点 key 反查：runTimeNodes 的遍历顺序（每段先 unplacedTools 再 rounds.tools）与
 * 序号是唯一口径。行锚点直接复用条带 key，避免两处各自编号（曾经行用列表内下标、
 * 条带用跨段全局序号，导致第 2 轮之后的工具色条点击定位不到行）。
 * WeakMap 以 run 对象为键缓存，同一 run 的多行 / 多次渲染只算一次。
 */
const toolBandKeysByRun = new WeakMap<RunTrace, Map<TraceTool, string>>()
function toolBandKeyMap(run: RunTrace): Map<TraceTool, string> {
  const cached = toolBandKeysByRun.get(run)
  if (cached != null) return cached
  const map = new Map<TraceTool, string>()
  for (const node of runTimeNodes(run)) {
    if (node.toolRef != null) map.set(node.toolRef, node.key)
  }
  toolBandKeysByRun.set(run, map)
  return map
}

/** 行 :key 直接用条带 key（含段维度 + 全局序号），同 toolCallId/target/name 也不会重复。 */
function toolRowKey(run: RunTrace, tool: TraceTool): string {
  return toolBandKeyMap(run).get(tool) ?? toolAnchorKeyOf(tool)
}

/** 行锚点 key = 条带 key 去掉 `tool:` 前缀（locateNode 已按同样规则剥前缀）。 */
function toolRowAnchor(run: RunTrace, tool: TraceTool): string {
  const key = toolRowKey(run, tool)
  return key.startsWith('tool:') ? key.slice('tool:'.length) : key
}

/**
 * 轮次行锚点 key：与条带节点 key 同口径（`${segment.kind}:${seq}`）。
 * 必须带段维度——编辑重发时 before_edit / current 两段各自从 1 编号，只用 seq 会撞。
 */
function roundAnchorKey(segmentKind: string, seq: number): string {
  return `${segmentKind}:${seq}`
}

/**
 * 行锚点 id：sessionId + runId + kind + key 四个维度都要带。
 * sessionId 防多个轨迹 Tab 并存串锚；runId 防同一会话内多个 run 同时展开串锚
 * （expandedRuns 是 Set，可同时展开多个 run，两段的 seq 又各自从 1 起）；
 * key 里的段维度防编辑重发的 before_edit / current 两段相撞。
 */
function rowAnchorId(runId: number, kind: 'round' | 'tool' | 'side', key: string | number): string {
  return `trace-${props.sessionId}-run${runId}-${kind}-${key}`
}

// ===== 时间条带点击定位 =====
/** 当前定位到的节点：runId + key 一起记，避免多个展开 run 的同名色条一起高亮 */
const activeBandKey = ref<string | null>(null)

/**
 * 条带色条点击：确保该 run 已展开 → nextTick 后按行锚点滚动定位 → 该行加 1.2s 高亮后移除。
 * 行不存在（如条带节点的工具行在另一段）时静默返回：定位是辅助操作，不该弹错误打扰。
 * key 形如 `round:${段}:${seq}` / `tool:${段}:${toolCallId}` / `side:${index}`，后半段
 * （toolCallId）自身可能含冒号，所以按第一个冒号切，余下整段都当 key。
 */
async function locateNode(runId: number, key: string) {
  activeBandKey.value = `${runId}|${key}`
  const sep = key.indexOf(':')
  if (sep <= 0) return
  const kind = key.slice(0, sep)
  const rawKey = key.slice(sep + 1)
  if (rawKey === '') return
  const anchor = rowAnchorId(runId, kind as 'round' | 'tool' | 'side', rawKey)
  await nextTick()
  const row = document.getElementById(anchor)
  if (row == null) return
  row.scrollIntoView({ block: 'center', behavior: 'smooth' })
  row.classList.add('row-located')
  window.setTimeout(() => { row.classList.remove('row-located') }, 1200)
}

// ===== 记录详情抽屉 =====
/**
 * 抽屉栈：轮次详情的「工具」tab 里点某条工具是下钻，关掉工具详情要回到轮次详情。
 * 单个 ref 存不下这个层级——close 直接置 null 会把整条抽屉链一起收掉，用户被迫
 * 从轨迹列表重新下钻。主面板入口（行内「详情」/「查看原文」）开新链，栈重置为
 * 单元素；抽屉内下钻压栈；关闭（× / Esc / 遮罩同口径）弹出一级，栈空才整体卸载。
 */
const drawerStack = ref<TraceDrawerTarget[]>([])
const drawerTarget = computed(() => drawerStack.value.at(-1) ?? null)

function openToolRecord(toolCallId: string, event?: Event) {
  event?.stopPropagation()
  drawerStack.value = [{ kind: 'tool', toolCallId }]
}

function openCallRecord(llmCallId: number, event?: Event) {
  event?.stopPropagation()
  drawerStack.value = [{ kind: 'call', llmCallId }]
}

/** run 锚点 id 就是 runId（run-trace.service 的归属口径）：按主键直查该条用户消息。 */
function openMessageRecord(runId: number) {
  drawerStack.value = [{ kind: 'message', messageId: runId }]
}

/** 抽屉内下钻（轮次详情 → 工具详情）：压栈，关闭时一级级回退。 */
function openToolRecordFromDrawer(toolCallId: string) {
  drawerStack.value = [...drawerStack.value, { kind: 'tool', toolCallId }]
}

function closeDrawer() {
  drawerStack.value = drawerStack.value.slice(0, -1)
}

/** 摘要条按最高严重度描边：失败红，重试与中断黄，慢与贵中性色。 */
function runSeverity(run: RunTrace): 'error' | 'warn' | 'info' | 'none' {
  const rounds = run.segments.flatMap((s) => s.rounds)
  if (rounds.some((r) => !r.success && !r.interrupted)) return 'error'
  if (rounds.some((r) => r.interrupted || r.retryCount > 0)) return 'warn'
  if (rounds.some((r) => r.slow || r.expensive)) return 'info'
  return 'none'
}

function isExpanded(runId: number): boolean {
  return expandedRuns.value.has(runId)
}

function toggleRun(runId: number) {
  const next = new Set(expandedRuns.value)
  if (next.has(runId)) next.delete(runId)
  else next.add(runId)
  expandedRuns.value = next
}

// ===== 导出 =====
async function fetchAllPages(): Promise<{ runs: RunTrace[]; unattributed: UnattributedGroup | null }> {
  const collected: RunTrace[] = []
  let beforeRunId: number | null = null
  let pageUnattributed: UnattributedGroup | null = null
  // 兜底上限：正常会话远小于 200 页，防后端异常时无限翻页
  for (let guard = 0; guard < 200; guard++) {
    const page = await fetchTracePage(beforeRunId, 50)
    if (guard === 0) pageUnattributed = page.unattributed
    if (page.runs.length === 0) break
    collected.push(...page.runs)
    if (!page.hasMore) break
    beforeRunId = page.runs[page.runs.length - 1]!.runId
  }
  return { runs: collected, unattributed: pageUnattributed }
}

async function exportJson() {
  exporting.value = true
  try {
    const payload = await fetchAllPages()
    if (payload.runs.length === 0 && payload.unattributed == null) {
      ElMessage.warning('没有可导出的轨迹')
      return
    }
    downloadTraceJson(payload, props.sessionId)
  } catch {
    /* 拦截器已提示 */
  } finally {
    exporting.value = false
  }
}

async function exportCsv() {
  exporting.value = true
  try {
    const payload = await fetchAllPages()
    if (payload.runs.length === 0 && payload.unattributed == null) {
      ElMessage.warning('没有可导出的轨迹')
      return
    }
    downloadTraceCsv(payload, props.sessionId)
  } catch {
    /* 拦截器已提示 */
  } finally {
    exporting.value = false
  }
}
</script>

<style scoped>
.run-trace-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--panel-bg);
  /* 记录详情抽屉 .record-drawer-layer 是 position: absolute，需要定位祖先做包含块；
     否则包含块回落到初始包含块（视口），遮罩会铺满整个屏幕、抽屉右边缘贴屏幕右边。 */
  position: relative;
}

/* ===== 顶部工具栏 ===== */
.trace-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 18px;
  background: var(--panel-surface);
  border-bottom: 1px solid var(--panel-line);
  flex-wrap: wrap;
  flex-shrink: 0;
}

.trace-toolbar-left {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.trace-toolbar-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--panel-ink);
}

.title-icon-wrap {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--aw-primary-soft);
  color: var(--aw-primary);
}

.trace-filter-group {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 7px;
  background: var(--panel-bg);
  border: 1px solid var(--panel-line);
  gap: 2px;
}

.filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 9px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--panel-muted);
  font-family: var(--aw-font-text);
  font-size: 11.5px;
  cursor: pointer;
  transition: color 0.14s, background 0.14s, box-shadow 0.14s;
}

.filter-pill:hover:not(.active) {
  color: var(--panel-ink);
}

.filter-pill.active {
  color: var(--panel-ink);
  background: var(--panel-surface);
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

.filter-count {
  font-family: var(--aw-font-mono);
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.trace-toolbar-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.trace-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-family: var(--aw-font-text);
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface);
  color: var(--panel-ink-2);
  cursor: pointer;
  transition: color 0.14s, background 0.14s, border-color 0.14s;
}

.trace-btn:hover:not(:disabled) {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.trace-btn.active {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.trace-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.trace-btn-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--panel-muted);
}

.trace-btn-ghost:hover:not(:disabled) {
  color: var(--panel-ink);
  border-color: transparent;
  background: var(--panel-hover);
}

.trace-btn-primary {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.trace-btn-primary:hover:not(:disabled) {
  background: var(--aw-primary-hover);
}

.threshold-summary {
  font-family: var(--aw-font-mono);
  font-size: 11px;
  color: var(--panel-muted);
}

.btn-svg {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}

.btn-svg.spinning {
  animation: trace-spin 0.9s linear infinite;
}

@keyframes trace-spin {
  to { transform: rotate(360deg); }
}

.trace-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--panel-muted);
  cursor: help;
  transition: color 0.14s, background 0.14s;
}

.trace-icon-btn:hover {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.export-group {
  display: inline-flex;
  align-items: center;
}

.export-group .export-btn {
  border-radius: 0;
  font-family: var(--aw-font-mono);
  font-size: 11px;
  padding: 0 8px;
}

.export-group .export-btn:first-child {
  border-top-left-radius: 6px;
  border-bottom-left-radius: 6px;
}

.export-group .export-btn:last-child {
  border-top-right-radius: 6px;
  border-bottom-right-radius: 6px;
  margin-left: -1px;
}

/* ===== 折叠式阈值栏 ===== */
.threshold-bar {
  background: var(--panel-surface-subtle);
  border-bottom: 1px solid var(--panel-line);
  padding: 8px 18px;
  flex-shrink: 0;
}

.threshold-bar-inner {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}

.threshold-field {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--panel-ink-2);
}

.threshold-label {
  color: var(--panel-muted);
}

.threshold-unit {
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  color: var(--panel-muted);
}

.threshold-field :deep(.el-input-number) {
  width: 84px;
}

.threshold-field :deep(.el-input__wrapper) {
  padding: 1px 8px;
  border-radius: 6px;
}

.threshold-field :deep(.el-input__inner) {
  font-family: var(--aw-font-mono);
  font-size: 12px;
  text-align: right;
}

.threshold-reset-btn {
  font-size: 11.5px;
  font-family: var(--aw-font-text);
  border: none;
  background: transparent;
  color: var(--aw-primary);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
}

.threshold-reset-btn:hover {
  background: var(--aw-primary-soft);
}

/* ===== 主滚动容器 ===== */
.trace-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 18px 24px;
}

.trace-container {
  max-width: 1120px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.trace-empty {
  padding: 48px 20px;
  text-align: center;
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  border-radius: 10px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.empty-title {
  font-size: 13.5px;
  font-weight: 500;
  color: var(--panel-ink-2);
}

.empty-desc {
  font-size: 12px;
  color: var(--panel-muted);
}

.empty-action {
  margin-top: 8px;
}

/* ===== L0 会话总览看板 ===== */
.trace-overview {
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  border-radius: 10px;
  box-shadow: var(--aw-shadow-card);
  overflow: hidden;
}

.overview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 16px;
  border-bottom: 1px solid var(--panel-line);
  background: var(--panel-surface-subtle);
}

.overview-count {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--panel-ink);
}

.overview-status-pills {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: var(--aw-radius-pill);
}

.pill-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.pill-ok {
  color: var(--panel-green);
  background: var(--panel-green-soft);
}

.pill-error {
  color: var(--panel-red);
  background: var(--panel-red-soft);
}

.pill-interrupted {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.overview-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
}

.kpi-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
  border-right: 1px solid var(--panel-line);
}

.kpi-item:last-child {
  border-right: none;
}

.kpi-label {
  font-size: 11.5px;
  color: var(--panel-muted);
}

.kpi-value {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 17px;
  font-weight: 600;
  color: var(--panel-ink);
  line-height: 1.25;
}

.kpi-value.kpi-warn {
  color: var(--panel-amber);
}

.kpi-unit {
  font-style: normal;
  font-size: 11.5px;
  font-weight: 400;
  color: var(--panel-muted);
}

.kpi-sub {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--panel-muted-light);
}

.kpi-bar-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.kpi-mini-bar {
  flex: 1;
  height: 4px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-bg);
  overflow: hidden;
}

.kpi-mini-fill {
  display: block;
  height: 100%;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-green);
}

.kpi-mini-fill.warn {
  background: var(--panel-amber);
}

/* ===== 执行中临时态 ===== */
.live-card {
  border: 1px solid var(--aw-primary-line);
  background: var(--aw-primary-soft);
  border-radius: 10px;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.live-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--aw-primary);
}

.live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--aw-primary);
}

.live-title {
  font-weight: 600;
}

.live-round {
  font-size: 11.5px;
  padding: 1px 7px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-surface);
  color: var(--aw-primary);
  font-weight: 500;
}

.live-phase {
  color: var(--panel-muted);
  font-size: 12px;
}

.live-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.live-tool {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--panel-surface);
  border: 1px solid var(--aw-primary-line);
  font-size: 12px;
  color: var(--panel-ink-2);
}

.live-tool-elapsed {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--aw-primary);
}

/* ===== run 列表与卡片 ===== */
.runs-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.run-card {
  position: relative;
  border: 1px solid var(--panel-line);
  border-radius: 10px;
  background: var(--panel-surface);
  box-shadow: var(--aw-shadow-card);
  overflow: hidden;
  transition: border-color 0.16s, box-shadow 0.16s;
}

.run-card:hover {
  border-color: var(--panel-line-strong);
}

.run-card.expanded {
  border-color: var(--panel-line-strong);
}

/* 左侧 3px 状态强调条，替代刺眼的整框红黄描边 */
.run-card.severity-error {
  border-left: 3px solid var(--panel-red);
}

.run-card.severity-warn {
  border-left: 3px solid var(--panel-amber);
}

.run-card.severity-info {
  border-left: 3px solid var(--aw-primary);
}

.run-summary {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 11px 14px;
  border: none;
  background: transparent;
  cursor: pointer;
  text-align: left;
  font-family: var(--aw-font-text);
  transition: background 0.14s;
}

.run-summary:hover {
  background: var(--panel-hover);
}

.run-card.expanded > .run-summary {
  background: var(--panel-surface-subtle);
}

.run-caret {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--panel-muted-light);
  flex-shrink: 0;
  width: 16px;
}

.run-status {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
}

.run-status.status-ok {
  color: var(--panel-green);
  background: var(--panel-green-soft);
}

.run-status.status-error {
  color: var(--panel-red);
  background: var(--panel-red-soft);
}

.run-status.status-interrupted {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.run-clock {
  flex-shrink: 0;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--panel-muted);
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--panel-bg);
}

.run-preview {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--panel-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.run-summary-right {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.run-counts {
  font-size: 11.5px;
  color: var(--panel-muted-light);
  white-space: nowrap;
}

.run-metrics {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  font-size: 11.5px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-muted);
}

.metric-chip {
  white-space: nowrap;
}

.run-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.run-badge {
  font-size: 11px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 5px;
  line-height: 1.45;
  white-space: nowrap;
}

.badge-neutral {
  color: var(--panel-muted);
  background: var(--panel-bg);
}

.badge-danger {
  color: var(--panel-red);
  background: var(--panel-red-soft);
}

.badge-warn {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.badge-info {
  color: var(--aw-primary);
  background: var(--aw-primary-soft);
}

/* ===== 展开明细 ===== */
.run-detail {
  border-top: 1px solid var(--panel-line);
  padding: 12px 14px 14px;
  background: var(--panel-bg);
}

.run-origin-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
  padding: 6px 10px;
  border-radius: 7px;
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
}

.run-detail-stats {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--panel-muted);
}

.detail-stat b {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--panel-ink-2);
  margin-left: 2px;
}

.detail-stat.stat-cache b {
  color: var(--panel-green);
}

.run-origin-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  font-size: 11.5px;
  font-family: var(--aw-font-text);
  height: 24px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface-subtle);
  color: var(--panel-ink-2);
  cursor: pointer;
  transition: color 0.14s, border-color 0.14s, background 0.14s;
}

.run-origin-btn:hover {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.origin-svg {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
}

.trace-segment + .trace-segment {
  margin-top: 12px;
}

.segment-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--panel-muted);
  padding: 2px 2px 6px;
}

.segment-label.segment-pill {
  display: inline-block;
  padding: 2px 8px;
  margin-bottom: 6px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  color: var(--panel-ink-2);
}

.rounds-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.round-row {
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  padding: 10px 12px;
  transition: border-color 0.14s, box-shadow 0.14s;
}

.round-row.round-clickable:hover {
  border-color: var(--panel-line-strong);
}

.round-row.round-is-error {
  border-left: 3px solid var(--panel-red);
}

.round-row.round-is-warn {
  border-left: 3px solid var(--panel-amber);
}

.round-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.round-clickable .round-head {
  cursor: pointer;
}

.round-head-main {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  min-width: 0;
}

.round-seq {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--aw-primary-soft);
  color: var(--aw-primary);
  flex-shrink: 0;
}

.round-model {
  font-size: 13px;
  font-weight: 600;
  color: var(--panel-ink);
}

.round-provider {
  flex-shrink: 0;
  font-family: var(--aw-font-mono);
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  line-height: 1.45;
  color: var(--panel-muted);
  background: var(--panel-bg);
}

.round-scene {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--panel-line);
  color: var(--panel-muted);
  line-height: 1.4;
}

.round-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.round-head-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.round-duration {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--panel-ink);
}

.round-metrics {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 14px;
  margin-top: 6px;
  padding-left: 2px;
  font-size: 11.5px;
}

.rm-item {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
}

.rm-label {
  color: var(--panel-muted-light);
}

.rm-val {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-muted);
}

.rm-item.rm-cache .rm-val {
  color: var(--panel-green);
}

.round-error {
  margin-top: 8px;
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--panel-red-soft);
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--panel-red);
  word-break: break-word;
}

/* ===== 轮内工具列表 ===== */
.round-tools-list {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--panel-line);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tool-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--panel-ink-2);
  background: var(--panel-surface-subtle);
  transition: background 0.14s, border-color 0.14s;
}

.tool-row.tool-clickable {
  cursor: pointer;
}

.tool-row.tool-clickable:hover {
  background: var(--panel-hover);
}

.tool-row.tool-is-error {
  background: var(--panel-red-soft);
}

.tool-status {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  border-radius: 50%;
  font-size: 10px;
  font-weight: 700;
}

.tool-status.tool-ok {
  color: var(--panel-green);
  background: var(--panel-green-soft);
}

.tool-status.tool-error {
  color: var(--panel-red);
  background: rgba(220, 38, 38, 0.18);
}

.tool-name {
  flex-shrink: 0;
  font-weight: 500;
  color: var(--panel-ink);
}

.tool-actor {
  flex-shrink: 0;
  font-size: 10.5px;
  padding: 0 5px;
  border-radius: 4px;
  color: var(--aw-primary);
  background: var(--aw-primary-soft);
}

.tool-target {
  flex: 1;
  min-width: 0;
  font-family: var(--aw-font-mono);
  font-size: 11px;
  color: var(--panel-muted);
  background: var(--aw-surface-code);
  padding: 1px 6px;
  border-radius: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tool-approval {
  flex-shrink: 0;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 4px;
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.tool-duration {
  flex-shrink: 0;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--panel-muted);
}

/* 详情按钮默认温和可见（不再 opacity:0 隐藏导致用户找不到入口） */
.row-detail-btn {
  flex-shrink: 0;
  font-size: 11px;
  font-family: var(--aw-font-text);
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface);
  color: var(--panel-muted);
  cursor: pointer;
  transition: color 0.14s, border-color 0.14s, background 0.14s;
}

.round-row:hover > .round-head .row-detail-btn,
.tool-row:hover .row-detail-btn,
.row-detail-btn:hover,
.row-detail-btn:focus-visible {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

/* 条带点击定位的高亮：1.2s 后由 JS 移除，不靠 transition 残留 */
.row-located {
  animation: row-locate-flash 1.2s ease-out;
}

@keyframes row-locate-flash {
  0%, 55% {
    background: var(--aw-primary-lighter);
    border-color: var(--aw-primary-line);
  }
  100% {
    background: var(--panel-surface);
  }
}

.unplaced-tools {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--panel-surface);
  border: 1px dashed var(--panel-line-strong);
}

.unplaced-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--panel-muted);
  margin-bottom: 6px;
}

.unplaced-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* ===== 旁路 / 子代理 / 压缩标记 ===== */
.aux-section {
  margin-top: 10px;
}

.aux-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.side-row,
.subagent-link,
.marker-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  font-size: 12px;
  color: var(--panel-ink-2);
}

.side-scene {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--panel-violet-soft);
  color: var(--panel-violet);
  font-weight: 500;
}

.side-model {
  font-weight: 500;
  color: var(--panel-ink);
}

.side-metrics {
  margin-left: auto;
  display: inline-flex;
  gap: 10px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--panel-muted);
}

.subagent-title {
  flex: 1;
  min-width: 0;
  font-weight: 500;
  color: var(--panel-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.subagent-id {
  font-family: var(--aw-font-mono);
  font-size: 11px;
  color: var(--panel-muted);
}

.marker-label {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 4px;
  color: var(--aw-primary);
  background: var(--aw-primary-soft);
}

.marker-detail {
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  color: var(--panel-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.unattributed-card {
  border: 1px dashed var(--panel-line-strong);
  border-radius: 10px;
  background: var(--panel-surface);
  overflow: hidden;
}

.load-more {
  display: flex;
  justify-content: center;
  padding: 6px 0 12px;
}

.load-more-btn {
  font-size: 12px;
  font-family: var(--aw-font-text);
  height: 32px;
  padding: 0 20px;
  border-radius: var(--aw-radius-pill);
  border: 1px solid var(--panel-line);
  background: var(--panel-surface);
  color: var(--panel-ink-2);
  cursor: pointer;
  box-shadow: var(--aw-shadow-card);
  transition: color 0.14s, border-color 0.14s, background 0.14s;
}

.load-more-btn:hover:not(:disabled) {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.load-more-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

/* 窄屏自适应 */
@media (max-width: 768px) {
  .trace-toolbar {
    padding: 8px 12px;
  }

  .trace-scroll {
    padding: 10px 12px 20px;
  }

  .run-counts,
  .threshold-summary {
    display: none;
  }

  .overview-kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .kpi-item {
    border-bottom: 1px solid var(--panel-line);
  }
}
</style>
