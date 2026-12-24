<template>
  <div class="open-api-page">
    <div class="page-header">
      <h1 class="page-title">开放接口</h1>
      <p class="page-desc">
        以机器身份触发 Agent：API Token 用于 REST 调用，Webhook 触发器供外部系统推送事件，出站订阅把任务结果回调给你的系统。
      </p>
    </div>

    <!-- ── 接口文档 ───────────────────────────────────────────── -->
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">接口文档</h2>
          <p class="card-desc">开放接口的完整调用说明：鉴权方式、端点与字段、签名算法、错误码与排障，可直接交给外部系统接入。</p>
        </div>
      </div>
      <div class="doc-actions">
        <button class="create-btn" @click="docDialogVisible = true">
          <el-icon><Reading /></el-icon> 查阅文档
        </button>
        <button class="ghost-btn" @click="downloadDoc">
          <el-icon :size="14"><Download /></el-icon> 下载 Markdown
        </button>
        <button class="ghost-btn" @click="copyDoc">
          <el-icon :size="14"><CopyDocument /></el-icon> 复制 Markdown
        </button>
      </div>
    </section>

    <!-- ── API Token ─────────────────────────────────────────────── -->
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">API Token</h2>
          <p class="card-desc">以个人身份调用 POST /api/v1/open/agents/:agentId/run 异步触发 Agent；泄露请立即吊销。</p>
        </div>
        <button class="create-btn" @click="openTokenDialog">
          <el-icon><Plus /></el-icon> 签发 Token
        </button>
      </div>
      <!-- 骨架加载态 -->
      <div v-if="tokensLoading" class="skeleton-list" aria-busy="true">
        <div v-for="n in 2" :key="n" class="skeleton-row">
          <div class="skeleton-left">
            <div class="skeleton-line skeleton-line-title" />
            <div class="skeleton-line skeleton-line-meta" />
          </div>
          <div class="skeleton-actions">
            <div class="skeleton-btn" /><div class="skeleton-btn" /><div class="skeleton-btn" />
          </div>
        </div>
      </div>
      <!-- 空态 -->
      <div v-else-if="tokens.length === 0" class="empty-state">
        <div class="empty-icon-wrap" aria-hidden="true"><el-icon :size="18"><Key /></el-icon></div>
        <p class="empty-title">暂无 API Token</p>
        <p class="empty-desc">签发 Token 后即可以个人身份调用开放接口</p>
      </div>
      <div v-else class="item-list">
        <div v-for="token in tokens" :key="token.id" class="item-card">
          <div class="item-row">
            <div class="item-title">
              {{ token.name }}
              <span v-if="token.revokedAt" class="badge badge-danger">已吊销</span>
              <span v-else-if="isExpired(token.expiresAt)" class="badge badge-danger">已过期</span>
            </div>
            <div class="item-actions" :class="{ 'is-confirming': confirmingRevokeId === token.id }">
              <template v-if="confirmingRevokeId === token.id">
                <button type="button" class="row-action-btn is-danger-solid" @click="confirmRevoke(token)">
                  <span>确认吊销</span>
                </button>
                <button type="button" class="row-action-btn" @click="confirmingRevokeId = null">
                  <span>取消</span>
                </button>
              </template>
              <template v-else>
                <el-tooltip
                  v-if="!token.revokedAt"
                  :content="token.canCopy ? '复制 Token' : '该 Token 签发于旧版本，未留存加密明文，无法再次复制；请吊销后重新签发'"
                  :show-after="300"
                >
                  <button type="button" class="row-action-btn" :disabled="!token.canCopy" @click="copyToken(token)">
                    <el-icon :size="12"><CopyDocument /></el-icon>
                    <span>复制</span>
                  </button>
                </el-tooltip>
                <button type="button" class="row-action-btn" @click="showCalls({ tokenId: token.id, title: token.name })">
                  <el-icon :size="12"><Tickets /></el-icon>
                  <span>调用记录</span>
                </button>
                <button
                  v-if="!token.revokedAt"
                  type="button"
                  class="row-action-btn is-danger"
                  title="吊销"
                  aria-label="吊销"
                  @click="confirmRevoke(token)"
                >
                  <el-icon :size="12"><CircleClose /></el-icon>
                  <span>吊销</span>
                </button>
                <button type="button" class="row-action-btn is-danger" title="删除" aria-label="删除" @click="removeToken(token)">
                  <el-icon :size="12"><Delete /></el-icon>
                  <span>删除</span>
                </button>
              </template>
            </div>
          </div>
          <div v-if="token.autoDisabledAt" class="item-row">
            <span class="badge badge-danger">已自动停用</span>
            <button
              v-if="!token.revokedAt"
              type="button"
              class="row-action-btn"
              :title="confirmingReenableId === token.id ? '确认重新启用' : '重新启用'"
              @click="confirmReenable(token)"
            >
              <span>{{ confirmingReenableId === token.id ? '确认重新启用' : '重新启用' }}</span>
            </button>
          </div>
          <div v-if="!token.revokedAt" class="full-body-row">
            <span>完整记录</span>
            <el-switch
              :model-value="token.logFullBody"
              @change="(val: string | number | boolean) => toggleFullBody(token, val === true)"
            />
          </div>
          <p v-if="token.logFullBody" class="full-body-warn">完整记录已开启。该 Token 的请求体会写入调用流水，可能含敏感信息，开关操作留审计。</p>
          <div class="item-meta">
            <span class="mono">{{ token.tokenPrefix }}…</span>
            <span>scope：{{ token.scopes.join('、') }}</span>
            <span>过期：{{ token.expiresAt ? formatTime(token.expiresAt) : '永不过期' }}</span>
            <span>最后使用：{{ token.lastUsedAt ? formatTime(token.lastUsedAt) : '从未使用' }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- ── Webhook 触发器 ────────────────────────────────────────── -->
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">Webhook 触发器</h2>
          <p class="card-desc">外部系统向触发器 URL POST 事件即触发 Agent；HMAC-SHA256 验签，连续失败 5 次自动停用。</p>
        </div>
        <button class="create-btn" @click="openTriggerDialog">
          <el-icon><Plus /></el-icon> 新建触发器
        </button>
      </div>
      <!-- 骨架加载态 -->
      <div v-if="triggersLoading" class="skeleton-list" aria-busy="true">
        <div v-for="n in 2" :key="n" class="skeleton-row">
          <div class="skeleton-left">
            <div class="skeleton-line skeleton-line-title" />
            <div class="skeleton-line skeleton-line-meta" />
          </div>
          <div class="skeleton-actions">
            <div class="skeleton-btn" /><div class="skeleton-btn" /><div class="skeleton-btn" />
          </div>
        </div>
      </div>
      <!-- 空态 -->
      <div v-else-if="triggers.length === 0" class="empty-state">
        <div class="empty-icon-wrap" aria-hidden="true"><el-icon :size="18"><Link /></el-icon></div>
        <p class="empty-title">暂无 Webhook 触发器</p>
        <p class="empty-desc">外部系统向触发器 URL POST 事件即可触发 Agent</p>
        <button type="button" class="empty-action-btn is-primary" @click="openTriggerDialog">
          <el-icon :size="13"><Plus /></el-icon>
          <span>新建触发器</span>
        </button>
      </div>
      <div v-else class="item-list">
        <div v-for="trigger in triggers" :key="trigger.id" class="item-card">
          <div class="item-row">
            <div class="item-title">
              {{ trigger.name }}
              <span v-if="trigger.enabled" class="badge badge-ok">启用中</span>
              <span v-else class="badge badge-danger">已停用</span>
              <span v-if="trigger.consecutiveFailures > 0" class="badge badge-warn">连续失败 {{ trigger.consecutiveFailures }}</span>
            </div>
            <div class="item-actions" :class="{ 'is-confirming': confirmingDeleteTriggerId === trigger.id }">
              <template v-if="confirmingDeleteTriggerId === trigger.id">
                <button type="button" class="row-action-btn is-danger-solid" @click="removeTrigger(trigger)">
                  <span>确认删除</span>
                </button>
                <button type="button" class="row-action-btn" @click="confirmingDeleteTriggerId = null">
                  <span>取消</span>
                </button>
              </template>
              <template v-else>
                <button type="button" class="row-action-btn" title="编辑" aria-label="编辑" @click="openEditTrigger(trigger)">
                  <el-icon :size="12"><Edit /></el-icon>
                  <span>编辑</span>
                </button>
                <button type="button" class="row-action-btn" title="调用记录" aria-label="调用记录" @click="showCalls({ triggerId: trigger.id, title: trigger.name })">
                  <el-icon :size="12"><Tickets /></el-icon>
                  <span>调用记录</span>
                </button>
                <button type="button" class="row-action-btn" title="轮换 Secret" aria-label="轮换 Secret" @click="rotateTrigger(trigger)">
                  <el-icon :size="12"><RefreshRight /></el-icon>
                  <span>轮换</span>
                </button>
                <button type="button" class="row-action-btn" :title="trigger.enabled ? '停用' : '启用'" :aria-label="trigger.enabled ? '停用' : '启用'" @click="toggleTrigger(trigger)">
                  <el-icon :size="12"><component :is="trigger.enabled ? VideoPause : VideoPlay" /></el-icon>
                  <span>{{ trigger.enabled ? '停用' : '启用' }}</span>
                </button>
                <button type="button" class="row-action-btn is-danger" title="删除" aria-label="删除" @click="confirmingDeleteTriggerId = trigger.id">
                  <el-icon :size="12"><Delete /></el-icon>
                  <span>删除</span>
                </button>
              </template>
            </div>
          </div>
          <div class="item-meta">
            <span class="mono url-text" :title="trigger.url ?? ''">{{ trigger.url }}</span>
            <span>绑定会话：{{ trigger.sessionId != null ? `#${trigger.sessionId}` : '每次新建会话' }}</span>
            <span>最近触发：{{ trigger.lastFiredAt ? formatTime(trigger.lastFiredAt) : '从未触发' }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- ── 出站订阅 ──────────────────────────────────────────────── -->
    <section class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">出站订阅</h2>
          <p class="card-desc">任务完成/失败或 Agent 提问时，向你的系统回调带 HMAC 签名的事件；失败自动退避重试 3 次。</p>
        </div>
        <button class="create-btn" @click="openSubscriptionDialog">
          <el-icon><Plus /></el-icon> 新建订阅
        </button>
      </div>
      <!-- 骨架加载态 -->
      <div v-if="subscriptionsLoading" class="skeleton-list" aria-busy="true">
        <div v-for="n in 2" :key="n" class="skeleton-row">
          <div class="skeleton-left">
            <div class="skeleton-line skeleton-line-title" />
            <div class="skeleton-line skeleton-line-meta" />
          </div>
          <div class="skeleton-actions">
            <div class="skeleton-btn" /><div class="skeleton-btn" /><div class="skeleton-btn" />
          </div>
        </div>
      </div>
      <!-- 空态 -->
      <div v-else-if="subscriptions.length === 0" class="empty-state">
        <div class="empty-icon-wrap" aria-hidden="true"><el-icon :size="18"><Promotion /></el-icon></div>
        <p class="empty-title">暂无出站订阅</p>
        <p class="empty-desc">任务完成/失败或 Agent 提问时向你的系统回调事件</p>
        <button type="button" class="empty-action-btn is-primary" @click="openSubscriptionDialog">
          <el-icon :size="13"><Plus /></el-icon>
          <span>新建订阅</span>
        </button>
      </div>
      <div v-else class="item-list">
        <div v-for="sub in subscriptions" :key="sub.id" class="item-card">
          <div class="item-row">
            <div class="item-title">
              <span class="mono">{{ sub.event }}</span>
              <span v-if="sub.enabled" class="badge badge-ok">接收中</span>
              <span v-else class="badge badge-danger">已停用</span>
            </div>
            <div class="item-actions" :class="{ 'is-confirming': confirmingDeleteSubId === sub.id }">
              <template v-if="confirmingDeleteSubId === sub.id">
                <button type="button" class="row-action-btn is-danger-solid" @click="removeSubscription(sub)">
                  <span>确认删除</span>
                </button>
                <button type="button" class="row-action-btn" @click="confirmingDeleteSubId = null">
                  <span>取消</span>
                </button>
              </template>
              <template v-else>
                <button type="button" class="row-action-btn" :disabled="testingId === sub.id" title="测试投递" aria-label="测试投递" @click="testDelivery(sub)">
                  <el-icon :size="12"><Promotion /></el-icon>
                  <span>{{ testingId === sub.id ? '测试中' : '测试' }}</span>
                </button>
                <button type="button" class="row-action-btn" title="最近投递" aria-label="最近投递" @click="showDeliveries(sub)">
                  <el-icon :size="12"><Clock /></el-icon>
                  <span>投递记录</span>
                </button>
                <button type="button" class="row-action-btn" :title="sub.enabled ? '停用' : '启用'" :aria-label="sub.enabled ? '停用' : '启用'" @click="toggleSubscription(sub)">
                  <el-icon :size="12"><component :is="sub.enabled ? VideoPause : VideoPlay" /></el-icon>
                  <span>{{ sub.enabled ? '停用' : '启用' }}</span>
                </button>
                <button type="button" class="row-action-btn is-danger" title="删除" aria-label="删除" @click="confirmingDeleteSubId = sub.id">
                  <el-icon :size="12"><Delete /></el-icon>
                  <span>删除</span>
                </button>
              </template>
            </div>
          </div>
          <div class="item-meta">
            <span class="mono url-text" :title="sub.targetUrl">{{ sub.targetUrl }}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 签发 Token -->
    <el-dialog v-model="tokenDialogVisible" title="签发 API Token" width="440px" class="open-api-dialog" append-to-body @closed="resetTokenForm">
      <el-form label-position="top">
        <el-form-item label="名称">
          <el-input v-model="tokenForm.name" placeholder="如：CI 流水线" maxlength="128" />
        </el-form-item>
        <el-form-item label="权限（scope）">
          <el-checkbox-group v-model="tokenForm.scopes">
            <el-checkbox value="open:run">open:run（触发 Agent 执行）</el-checkbox>
          </el-checkbox-group>
        </el-form-item>
      </el-form>
      <template #footer>
        <button class="dialog-btn dialog-btn-cancel" @click="tokenDialogVisible = false">取消</button>
        <button class="dialog-btn dialog-btn-confirm" :disabled="!canIssueToken || submitting" @click="submitToken">
          {{ submitting ? '签发中…' : '签发' }}
        </button>
      </template>
    </el-dialog>

    <!-- 新建 / 编辑触发器（编辑复用同表单，pathToken 与 Secret 不变） -->
    <el-dialog v-model="triggerDialogVisible" :title="editingTriggerId != null ? '编辑 Webhook 触发器' : '新建 Webhook 触发器'" width="440px" class="open-api-dialog" append-to-body @closed="resetTriggerForm">
      <el-form label-position="top">
        <el-form-item label="名称">
          <el-input v-model="triggerForm.name" placeholder="如：CI 失败分析" maxlength="128" />
        </el-form-item>
        <el-form-item label="Agent">
          <el-select v-model="triggerForm.agentId" placeholder="选择 Agent" filterable style="width: 100%" @change="onTriggerAgentChange">
            <el-option v-for="agent in agents" :key="agent.id" :label="agent.name" :value="agent.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="绑定会话（可选，默认每次新建会话）">
          <el-date-picker
            v-model="sessionSearchDateRange"
            type="daterange"
            value-format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            clearable
            style="width: 100%; margin-bottom: 8px"
            @change="onSessionSearchDateChange"
          />
          <el-select
            v-model="triggerForm.sessionId"
            :placeholder="sessionSearchPlaceholder"
            clearable
            filterable
            remote
            :disabled="sessionSearchDateRange == null || triggerForm.agentId == null"
            :remote-method="searchSessionOptions"
            :loading="sessionSearching"
            style="width: 100%"
          >
            <el-option v-for="s in sessionOptions" :key="s.id" :label="s.title" :value="Number(s.id)" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <button class="dialog-btn dialog-btn-cancel" @click="triggerDialogVisible = false">取消</button>
        <button class="dialog-btn dialog-btn-confirm" :disabled="!canCreateTrigger || submitting" @click="submitTrigger">
          {{ submitting ? (editingTriggerId != null ? '保存中…' : '创建中…') : (editingTriggerId != null ? '保存' : '创建') }}
        </button>
      </template>
    </el-dialog>

    <!-- 新建订阅 -->
    <el-dialog v-model="subscriptionDialogVisible" title="新建出站订阅" width="440px" class="open-api-dialog" append-to-body @closed="resetSubscriptionForm">
      <el-form label-position="top">
        <el-form-item label="事件">
          <el-select v-model="subscriptionForm.event" style="width: 100%">
            <el-option label="任务完成（task.completed）" value="task.completed" />
            <el-option label="任务失败（task.failed）" value="task.failed" />
            <el-option label="提问待答（question.pending）" value="question.pending" />
          </el-select>
        </el-form-item>
        <el-form-item label="回调地址（仅支持 https）">
          <el-input v-model="subscriptionForm.targetUrl" placeholder="https://your-system.example.com/hooks/mao" />
        </el-form-item>
      </el-form>
      <template #footer>
        <button class="dialog-btn dialog-btn-cancel" @click="subscriptionDialogVisible = false">取消</button>
        <button class="dialog-btn dialog-btn-confirm" :disabled="!canCreateSubscription || submitting" @click="submitSubscription">
          {{ submitting ? '创建中…' : '创建' }}
        </button>
      </template>
    </el-dialog>

    <!-- Secret 一次性展示 -->
    <el-dialog v-model="secretDialogVisible" :title="secretDialogTitle" width="520px" class="open-api-dialog" append-to-body>
      <p class="secret-warn">{{ secretDialogWarning }}</p>
      <div v-if="secretDialogUrl" class="secret-field">
        <div class="secret-label">触发器 URL</div>
        <el-input :model-value="secretDialogUrl" readonly>
          <template #suffix>
            <button type="button" class="input-icon-btn" title="复制" aria-label="复制触发器 URL" @click="copyText(secretDialogUrl)">
              <el-icon><CopyDocument /></el-icon>
            </button>
          </template>
        </el-input>
      </div>
      <div v-if="secretDialogSecret" class="secret-field">
        <div class="secret-label">Secret</div>
        <el-input :model-value="secretDialogSecret" readonly>
          <template #suffix>
            <button type="button" class="input-icon-btn" title="复制" aria-label="复制 Secret" @click="copyText(secretDialogSecret)">
              <el-icon><CopyDocument /></el-icon>
            </button>
          </template>
        </el-input>
      </div>
      <div v-if="secretDialogToken" class="secret-field">
        <div class="secret-label">API Token（明文仅此一次）</div>
        <el-input :model-value="secretDialogToken" readonly>
          <template #suffix>
            <button type="button" class="input-icon-btn" title="复制" aria-label="复制 API Token" @click="copyText(secretDialogToken)">
              <el-icon><CopyDocument /></el-icon>
            </button>
          </template>
        </el-input>
      </div>
      <template #footer>
        <button class="dialog-btn dialog-btn-confirm" @click="secretDialogVisible = false">我已保存</button>
      </template>
    </el-dialog>

    <!-- 最近投递 -->
    <el-dialog v-model="deliveriesDialogVisible" title="最近投递记录" width="560px" class="open-api-dialog" append-to-body>
      <div v-if="deliveriesLoading" class="dialog-skeleton" aria-busy="true">
        <div v-for="n in 3" :key="n" class="dialog-skeleton-row">
          <div class="skeleton-line skeleton-line-title" />
          <div class="skeleton-line skeleton-line-meta" />
        </div>
      </div>
      <div v-else-if="deliveries.length === 0" class="dialog-empty">暂无投递记录</div>
      <div v-else class="item-list">
        <div v-for="d in deliveries" :key="d.id" class="item-card">
          <div class="item-row">
            <div class="item-title">
              <span class="badge" :class="d.status === 'SUCCEEDED' ? 'badge-ok' : d.status === 'PENDING' || d.status === 'SENDING' ? 'badge-warn' : 'badge-danger'">{{ d.status }}</span>
              <span class="mono">{{ d.event }}</span>
            </div>
            <div class="item-meta">
              <span>第 {{ d.attemptCount }} 次尝试</span>
              <span v-if="d.lastHttpStatus != null">HTTP {{ d.lastHttpStatus }}</span>
              <span v-if="d.lastError">{{ d.lastError }}</span>
              <span>{{ d.createdAt ? formatTime(d.createdAt) : '' }}</span>
            </div>
          </div>
        </div>
      </div>
    </el-dialog>

    <el-dialog v-model="callsDialogVisible" :title="callsDialogTitle" width="640px" class="open-api-dialog" append-to-body>
      <div v-if="callsLoading" class="dialog-skeleton" aria-busy="true">
        <div v-for="n in 3" :key="n" class="dialog-skeleton-row">
          <div class="skeleton-line skeleton-line-title" />
          <div class="skeleton-line skeleton-line-meta" />
        </div>
      </div>
      <div v-else-if="calls.length === 0" class="dialog-empty">暂无调用记录</div>
      <div v-else class="item-list">
        <div v-for="row in calls" :key="row.id" class="item-card">
          <div class="item-row">
            <div class="item-title">
              <span class="badge" :class="outcomeBadge(row.outcome)">{{ outcomeLabel(row.outcome) }}</span>
              <span v-if="row.httpStatus != null">HTTP {{ row.httpStatus }}</span>
              <span>{{ formatMs(row.executionMs ?? row.durationMs) }}</span>
            </div>
            <button v-if="row.sessionId != null" type="button" class="row-action-btn" @click="openSession(row.sessionId)">
              <el-icon :size="12"><FolderOpened /></el-icon>
              <span>查看会话</span>
            </button>
          </div>
          <div class="item-meta">
            <span>{{ row.createdAt ? formatTime(row.createdAt) : '' }}</span>
            <span v-if="row.errorSummary">{{ row.errorSummary }}</span>
          </div>
        </div>
      </div>
      <p v-if="callsTotal > calls.length" class="full-body-warn">仅显示最近 {{ calls.length }} 条，共 {{ callsTotal }} 条。更多记录请到管理后台查看。</p>
    </el-dialog>

    <!-- 接口文档 -->
    <el-dialog v-model="docDialogVisible" title="开放接口文档" width="760px" class="open-api-dialog" append-to-body>
      <div class="doc-body">
        <MarkdownContent :content="openApiDocMarkdown" body-class="markdown-body doc-markdown" />
      </div>
      <template #footer>
        <div class="doc-dialog-footer">
          <button class="dialog-btn dialog-btn-cancel" @click="downloadDoc"><el-icon :size="14"><Download /></el-icon> 下载 Markdown</button>
          <button class="dialog-btn dialog-btn-cancel" @click="copyDoc"><el-icon :size="14"><CopyDocument /></el-icon> 复制 Markdown</button>
          <button class="dialog-btn dialog-btn-confirm" @click="docDialogVisible = false">关闭</button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { Plus, Delete, CircleClose, Edit, RefreshRight, VideoPause, VideoPlay, Clock, CopyDocument, Tickets, Reading, Download, Promotion, Key, Link, FolderOpened } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useRouter } from 'vue-router'
import { navigateToSession } from '../../utils/navigateToSession'
import {
  api, searchSessions,
  listApiTokens, issueApiToken, revealApiToken, revokeApiToken, deleteApiToken, setTokenLogFullBody, reEnableToken,
  listWebhookTriggers, createWebhookTrigger, updateWebhookTrigger, deleteWebhookTrigger, rotateWebhookTriggerSecret,
  listOutboundSubscriptions, createOutboundSubscription, setOutboundSubscriptionEnabled, deleteOutboundSubscription,
  listOutboundDeliveries, listOpenApiCalls, testOutboundSubscription,
  type ApiTokenView, type WebhookTriggerView, type OutboundSubscriptionView, type OutboundDeliveryView, type OpenApiCallView
} from '../../api'
import { copyText as copyToClipboard } from '../../utils/clipboard'
import MarkdownContent from '../../components/common/MarkdownContent.vue'
import openApiDocMarkdown from './open-api-doc.md?raw'
import { formatMs } from '../../utils/llmCallLabels'
import { DEFAULT_SESSION_SEARCH_MAX_DAYS, defaultSessionSearchRange, isValidSessionSearchRange } from '../../utils/sessionSearchRange'
import { getSessionSearchLimits } from '../../utils/sessionSearchLimits'

const router = useRouter()

/** GET /v1/agents 列表项（后端 Agent DTO：enabled 为 1/0 数字，使用侧列表默认不返回停用项）。 */
interface AgentOption { id: number; name: string | null; enabled?: number | boolean | null }
/** `/v1/sessions/search` 在必填的任意历史区间内搜索用户消息（跨度上限取系统设置「会话搜索」，含首尾），分组结果用来选会话。 */
interface SessionOption { id: number; title?: string | null }

const tokens = ref<ApiTokenView[]>([])
const triggers = ref<WebhookTriggerView[]>([])
const subscriptions = ref<OutboundSubscriptionView[]>([])
const agents = ref<AgentOption[]>([])
const sessionOptions = ref<SessionOption[]>([])
/** 会话搜索日期范围仅用于远程检索，不随触发器保存；默认最近 7 天，可改选任意历史短区间。 */
const sessionSearchDateRange = ref<[string, string] | null>(defaultSessionSearchRange())
/** 日期跨度上限（系统设置「会话搜索」）：取不到时为缺省值，不影响搜索 */
const sessionSearchMaxDays = ref(DEFAULT_SESSION_SEARCH_MAX_DAYS)
void getSessionSearchLimits().then((limits) => { sessionSearchMaxDays.value = limits.maxDays })
let sessionSearchAbort: AbortController | null = null

const tokensLoading = ref(false)
const triggersLoading = ref(false)
const subscriptionsLoading = ref(false)
const sessionSearching = ref(false)
const submitting = ref(false)

const tokenDialogVisible = ref(false)
const triggerDialogVisible = ref(false)
const subscriptionDialogVisible = ref(false)
const secretDialogVisible = ref(false)
const deliveriesDialogVisible = ref(false)
const deliveriesLoading = ref(false)
const deliveries = ref<OutboundDeliveryView[]>([])
/** 编辑态：非 null 表示触发器对话框处于编辑模式（复用新建对话框）。 */
const editingTriggerId = ref<number | null>(null)
/** 测试投递进行中的订阅 id（按钮级 loading，防连点）。 */
const testingId = ref<number | null>(null)

const tokenForm = ref({ name: '', scopes: ['open:run'] as string[] })
const triggerForm = ref<{ name: string; agentId: number | null; sessionId: number | null }>({ name: '', agentId: null, sessionId: null })
const sessionSearchPlaceholder = computed(() => {
  if (triggerForm.value.agentId == null) return '请先选择 Agent，再搜索用户消息'
  if (sessionSearchDateRange.value == null) return `请选择日期范围（最多 ${sessionSearchMaxDays.value} 个自然日）`
  return '输入关键词搜索用户消息'
})
const subscriptionForm = ref({ event: 'task.completed', targetUrl: '' })

const secretDialogTitle = ref('')
const secretDialogWarning = ref('')
const secretDialogUrl = ref('')
const secretDialogSecret = ref('')
const secretDialogToken = ref('')

const confirmingRevokeId = ref<number | null>(null)
const confirmingReenableId = ref<number | null>(null)
/** 触发器删除原地二次确认 */
const confirmingDeleteTriggerId = ref<number | null>(null)
/** 订阅删除原地二次确认 */
const confirmingDeleteSubId = ref<number | null>(null)
const callsDialogVisible = ref(false)
const callsDialogTitle = ref('调用记录')
const callsLoading = ref(false)
const calls = ref<OpenApiCallView[]>([])
const callsTotal = ref(0)
const docDialogVisible = ref(false)

const canIssueToken = computed(() => tokenForm.value.name.trim().length > 0 && tokenForm.value.scopes.length > 0)
const canCreateTrigger = computed(() => triggerForm.value.name.trim().length > 0 && triggerForm.value.agentId != null)
const canCreateSubscription = computed(() => subscriptionForm.value.targetUrl.trim().startsWith('https://'))

function formatTime(value: string | null): string {
  if (!value) return '-'
  return value.replace('T', ' ').slice(0, 16)
}

function isExpired(expiresAt: string | null): boolean {
  if (!expiresAt) return false
  return new Date(expiresAt.replace(' ', 'T')).getTime() < Date.now()
}

/** 统一复制入口：navigator.clipboard 不可用（http 访问等）时回退 execCommand */
async function copyText(value: string): Promise<void> {
  const ok = await copyToClipboard(value)
  if (ok) ElMessage.success('已复制')
  else ElMessage.warning('复制失败，请手动选择复制')
}

// ── 接口文档 ──
const OPEN_API_DOC_FILE_NAME = 'mao-open-api.md'

function downloadDoc(): void {
  const blob = new Blob([openApiDocMarkdown], { type: 'text/markdown;charset=utf-8' })
  const objectUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objectUrl
  a.download = OPEN_API_DOC_FILE_NAME
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(objectUrl)
  ElMessage.success('已开始下载')
}

async function copyDoc(): Promise<void> {
  const ok = await copyToClipboard(openApiDocMarkdown)
  if (ok) ElMessage.success('Markdown 已复制')
  else ElMessage.warning('复制失败，请手动选择复制')
}

/** 复制完整明文 Token：服务端解密后写入剪贴板，不经过任何中间展示 */
async function copyToken(token: ApiTokenView): Promise<void> {
  try {
    await copyText(await revealApiToken(token.id))
  } catch {
    // handled by interceptor
  }
}

async function fetchAgents(): Promise<void> {
  try {
    const { data } = await api.get('/agents', { params: { scope: 'client' } })
    agents.value = ((data || []) as AgentOption[]).filter((agent) => agent.enabled !== false && agent.enabled !== 0)
    // agents 列表已按后端使用侧口径过滤停用项，本地仅兜底
  } catch {
    agents.value = []
  }
}

function validSessionSearchDateRange(range = sessionSearchDateRange.value): [string, string] | null {
  return isValidSessionSearchRange(range, sessionSearchMaxDays.value) ? range : null
}

function clearSessionSearchOptions(): void {
  sessionSearchAbort?.abort()
  sessionSearchAbort = null
  sessionOptions.value = []
  sessionSearching.value = false
}

function onSessionSearchDateChange(): void {
  if (sessionSearchDateRange.value != null && validSessionSearchDateRange() == null) {
    ElMessage.warning(`日期范围最多 ${sessionSearchMaxDays.value} 个自然日（含首尾）`)
    sessionSearchDateRange.value = null
  }
  clearSessionSearchOptions()
  // 日期范围变化后旧候选失效，避免提交与当前搜索区间不一致的会话。
  triggerForm.value.sessionId = null
}

function onTriggerAgentChange(): void {
  clearSessionSearchOptions()
  triggerForm.value.sessionId = null
}

/** 未选完整日期范围或 Agent 时不发请求；只检索该 Agent 的主会话。 */
async function searchSessionOptions(keyword: string): Promise<void> {
  const kw = keyword.trim()
  const range = validSessionSearchDateRange()
  if (kw === '' || triggerForm.value.agentId == null || range == null) {
    clearSessionSearchOptions()
    return
  }
  sessionSearchAbort?.abort()
  const controller = new AbortController()
  sessionSearchAbort = controller
  sessionSearching.value = true
  try {
    const result = await searchSessions(kw, {
      agentId: triggerForm.value.agentId,
      dateFrom: range[0],
      dateTo: range[1],
      sessionType: 'NORMAL',
      signal: controller.signal,
    })
    if (sessionSearchAbort !== controller) return
    sessionOptions.value = (result.items ?? []).map((item) => ({ id: item.sessionId, title: item.title }))
  } catch {
    if (sessionSearchAbort === controller && !controller.signal.aborted) sessionOptions.value = []
  } finally {
    if (sessionSearchAbort === controller) {
      sessionSearchAbort = null
      sessionSearching.value = false
    }
  }
}

async function fetchTokens(): Promise<void> {
  tokensLoading.value = true
  try {
    tokens.value = await listApiTokens()
  } finally {
    tokensLoading.value = false
  }
}

async function fetchTriggers(): Promise<void> {
  triggersLoading.value = true
  try {
    triggers.value = await listWebhookTriggers()
  } finally {
    triggersLoading.value = false
  }
}

async function fetchSubscriptions(): Promise<void> {
  subscriptionsLoading.value = true
  try {
    subscriptions.value = await listOutboundSubscriptions()
  } finally {
    subscriptionsLoading.value = false
  }
}

// ── Token ──
function openTokenDialog(): void {
  tokenForm.value = { name: '', scopes: ['open:run'] }
  tokenDialogVisible.value = true
}

function resetTokenForm(): void {
  tokenForm.value = { name: '', scopes: ['open:run'] }
}

async function submitToken(): Promise<void> {
  if (!canIssueToken.value || submitting.value) return
  submitting.value = true
  try {
    const issued = await issueApiToken({ name: tokenForm.value.name.trim(), scopes: tokenForm.value.scopes })
    tokenDialogVisible.value = false
    secretDialogTitle.value = 'Token 已签发'
    secretDialogWarning.value = 'Token 已加密留存，可随时通过列表中的「复制 Token」按钮再次获取；泄露请立即吊销。'
    secretDialogUrl.value = ''
    secretDialogSecret.value = ''
    secretDialogToken.value = issued.plainToken
    secretDialogVisible.value = true
    await fetchTokens()
  } catch {
    // handled by interceptor
  } finally {
    submitting.value = false
  }
}

async function removeToken(token: ApiTokenView): Promise<void> {
  try {
    await ElMessageBox.confirm(
      '删除后无法恢复。尚未吊销的 Token 会立即失效。历史调用记录仍保留。',
      '删除 API Token',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  try {
    await deleteApiToken(token.id)
    ElMessage.success('Token 已删除')
    await fetchTokens()
  } catch {
    // handled by interceptor
  }
}

async function confirmRevoke(token: ApiTokenView): Promise<void> {
  if (confirmingRevokeId.value !== token.id) {
    confirmingRevokeId.value = token.id
    setTimeout(() => {
      if (confirmingRevokeId.value === token.id) confirmingRevokeId.value = null
    }, 3000)
    return
  }
  confirmingRevokeId.value = null
  try {
    await revokeApiToken(token.id)
    ElMessage.success('Token 已吊销')
    await fetchTokens()
  } catch {
    // handled by interceptor
  }
}

async function toggleFullBody(token: ApiTokenView, enabled: boolean): Promise<void> {
  if (enabled === token.logFullBody) return
  if (enabled) {
    try {
      await ElMessageBox.confirm(
        '将记录该 Token 调用的完整请求体，含可能的敏感信息，操作留审计。',
        '开启完整记录',
        { type: 'warning', confirmButtonText: '开启', cancelButtonText: '取消' },
      )
    } catch {
      return
    }
  }
  try {
    await setTokenLogFullBody(token.id, enabled)
    ElMessage.success(enabled ? '已开启完整记录' : '已关闭完整记录')
    await fetchTokens()
  } catch {
    // handled by interceptor
  }
}

async function confirmReenable(token: ApiTokenView): Promise<void> {
  if (confirmingReenableId.value !== token.id) {
    confirmingReenableId.value = token.id
    setTimeout(() => {
      if (confirmingReenableId.value === token.id) confirmingReenableId.value = null
    }, 3000)
    return
  }
  confirmingReenableId.value = null
  try {
    await reEnableToken(token.id)
    ElMessage.success('Token 已重新启用')
    await fetchTokens()
  } catch {
    // handled by interceptor
  }
}

async function showCalls(target: { tokenId?: number; triggerId?: number; title: string }): Promise<void> {
  callsDialogTitle.value = `${target.title} 的调用记录`
  callsDialogVisible.value = true
  callsLoading.value = true
  calls.value = []
  try {
    const page = await listOpenApiCalls({ tokenId: target.tokenId, triggerId: target.triggerId, page: 1, size: 50 })
    calls.value = page.records
    callsTotal.value = page.total
  } catch {
    callsTotal.value = 0
  } finally {
    callsLoading.value = false
  }
}

function openSession(sessionId: number): void {
  callsDialogVisible.value = false
  void navigateToSession(router, sessionId)
}

function outcomeBadge(outcome: string): string {
  if (outcome === 'completed') return 'badge-ok'
  if (outcome === 'queued' || outcome === 'pending') return 'badge-warn'
  return 'badge-danger'
}

function outcomeLabel(outcome: string): string {
  const labels: Record<string, string> = {
    pending: '处理中', queued: '排队中', rejected: '已拒绝', completed: '成功', failed: '失败', cancelled: '已取消',
  }
  return labels[outcome] ?? outcome
}

// ── 触发器 ──
function openTriggerDialog(): void {
  triggerForm.value = { name: '', agentId: null, sessionId: null }
  sessionSearchDateRange.value = defaultSessionSearchRange()
  clearSessionSearchOptions()
  if (agents.value.length === 0) void fetchAgents()
  triggerDialogVisible.value = true
}

function resetTriggerForm(): void {
  triggerForm.value = { name: '', agentId: null, sessionId: null }
  sessionSearchDateRange.value = defaultSessionSearchRange()
  clearSessionSearchOptions()
  editingTriggerId.value = null
}

/** 编辑触发器：回填当前值；绑定会话塞入下拉保证回显；pathToken 与 Secret 不变、启用态不在表单内。 */
function openEditTrigger(trigger: WebhookTriggerView): void {
  editingTriggerId.value = trigger.id
  triggerForm.value = { name: trigger.name, agentId: trigger.agentId, sessionId: trigger.sessionId }
  sessionSearchDateRange.value = defaultSessionSearchRange()
  clearSessionSearchOptions()
  sessionOptions.value = trigger.sessionId != null ? [{ id: trigger.sessionId, title: `#${trigger.sessionId}` }] : []
  if (agents.value.length === 0) void fetchAgents()
  triggerDialogVisible.value = true
}

async function submitTrigger(): Promise<void> {
  if (!canCreateTrigger.value || submitting.value) return
  submitting.value = true
  try {
    if (editingTriggerId.value != null) {
      // 编辑：不传 enabled（启用态原样保留）；sessionId 显式传 null 表示解绑回「每次新建会话」
      await updateWebhookTrigger(editingTriggerId.value, {
        name: triggerForm.value.name.trim(),
        agentId: triggerForm.value.agentId!,
        sessionId: triggerForm.value.sessionId ?? null
      })
      triggerDialogVisible.value = false
      ElMessage.success('触发器已更新')
      await fetchTriggers()
      return
    }
    const created = await createWebhookTrigger({
      name: triggerForm.value.name.trim(),
      agentId: triggerForm.value.agentId!,
      sessionId: triggerForm.value.sessionId ?? null
    })
    triggerDialogVisible.value = false
    secretDialogTitle.value = '触发器已创建'
    secretDialogWarning.value = '请立即保存以下 Secret，关闭后无法再次查看；可通过「轮换 Secret」重置。'
    secretDialogUrl.value = created.url
    secretDialogSecret.value = created.plainSecret
    secretDialogToken.value = ''
    secretDialogVisible.value = true
    await fetchTriggers()
  } catch {
    // handled by interceptor
  } finally {
    submitting.value = false
  }
}

async function toggleTrigger(trigger: WebhookTriggerView): Promise<void> {
  try {
    await updateWebhookTrigger(trigger.id, { enabled: !trigger.enabled })
    await fetchTriggers()
  } catch {
    // handled by interceptor
  }
}

async function rotateTrigger(trigger: WebhookTriggerView): Promise<void> {
  try {
    const rotated = await rotateWebhookTriggerSecret(trigger.id)
    secretDialogTitle.value = 'Secret 已轮换'
    secretDialogWarning.value = '旧 Secret 已立即失效，请将新 Secret 更新到外部系统。'
    secretDialogUrl.value = trigger.url ?? ''
    secretDialogSecret.value = rotated.plainSecret
    secretDialogToken.value = ''
    secretDialogVisible.value = true
  } catch {
    // handled by interceptor
  }
}

async function removeTrigger(trigger: WebhookTriggerView): Promise<void> {
  try {
    await deleteWebhookTrigger(trigger.id)
    confirmingDeleteTriggerId.value = null
    ElMessage.success('触发器已删除')
    await fetchTriggers()
  } catch {
    // handled by interceptor
  }
}

// ── 订阅 ──
function openSubscriptionDialog(): void {
  subscriptionForm.value = { event: 'task.completed', targetUrl: '' }
  subscriptionDialogVisible.value = true
}

function resetSubscriptionForm(): void {
  subscriptionForm.value = { event: 'task.completed', targetUrl: '' }
}

async function submitSubscription(): Promise<void> {
  if (!canCreateSubscription.value || submitting.value) return
  submitting.value = true
  try {
    const created = await createOutboundSubscription({
      event: subscriptionForm.value.event,
      targetUrl: subscriptionForm.value.targetUrl.trim()
    })
    subscriptionDialogVisible.value = false
    secretDialogTitle.value = '订阅已创建'
    secretDialogWarning.value = '请立即保存以下 Secret，用于校验回调的 X-Mao-Signature 签名头。'
    secretDialogUrl.value = ''
    secretDialogSecret.value = created.plainSecret
    secretDialogToken.value = ''
    secretDialogVisible.value = true
    await fetchSubscriptions()
  } catch {
    // handled by interceptor
  } finally {
    submitting.value = false
  }
}

async function toggleSubscription(sub: OutboundSubscriptionView): Promise<void> {
  try {
    await setOutboundSubscriptionEnabled(sub.id, !sub.enabled)
    await fetchSubscriptions()
  } catch {
    // handled by interceptor
  }
}

/** 测试投递：用真实 Secret 同步发一条 test:true 示例事件，一秒验证签名与连通性（不写投递历史）。 */
async function testDelivery(sub: OutboundSubscriptionView): Promise<void> {
  if (testingId.value != null) return
  testingId.value = sub.id
  try {
    const result = await testOutboundSubscription(sub.id)
    if (result.success) {
      ElMessage.success(`测试成功（HTTP ${result.httpStatus ?? 200}，${result.durationMs}ms）`)
    } else {
      ElMessage.error(`测试失败：${result.error ?? '目标不可达'}`)
    }
  } catch {
    // handled by interceptor
  } finally {
    testingId.value = null
  }
}

async function removeSubscription(sub: OutboundSubscriptionView): Promise<void> {
  try {
    await deleteOutboundSubscription(sub.id)
    confirmingDeleteSubId.value = null
    ElMessage.success('订阅已删除')
    await fetchSubscriptions()
  } catch {
    // handled by interceptor
  }
}

async function showDeliveries(sub: OutboundSubscriptionView): Promise<void> {
  deliveriesDialogVisible.value = true
  deliveriesLoading.value = true
  try {
    deliveries.value = await listOutboundDeliveries(sub.id)
  } catch {
    deliveries.value = []
  } finally {
    deliveriesLoading.value = false
  }
}

onMounted(() => {
  void fetchTokens()
  void fetchTriggers()
  void fetchSubscriptions()
})
</script>

<style scoped>
.open-api-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.page-header {
  margin-bottom: 4px;
}

.page-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 8px;
}

.page-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.5;
  max-width: 560px;
}

.card {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: 8px;
  padding: 14px 16px;
  max-width: 760px;
}

.card-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.card-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 4px;
}

.card-desc {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.5;
  max-width: 520px;
}

.create-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: none;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-primary);
  color: #fff;
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.create-btn:hover {
  opacity: 0.85;
}

/* ── 骨架加载态 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.skeleton-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
}

.skeleton-left {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.skeleton-line,
.skeleton-btn {
  border-radius: 4px;
  background: var(--panel-hover);
  animation: openapi-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-title { height: 14px; width: 42%; }
.skeleton-line-meta { height: 11px; width: 200px; }

.skeleton-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.skeleton-btn {
  width: 56px;
  height: 22px;
  border-radius: var(--aw-radius-xs);
}

@keyframes openapi-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line, .skeleton-btn { animation: none; }
}

/* ── 空态 ── */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 36px 20px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
}

.empty-icon-wrap {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  margin-bottom: 12px;
}

.empty-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--aw-ink);
  line-height: 1.55;
}

.empty-desc {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  max-width: 380px;
  line-height: 1.55;
}

.empty-action-btn {
  margin-top: 14px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 13px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.empty-action-btn.is-primary {
  border-color: transparent;
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.empty-action-btn.is-primary:hover {
  background: var(--aw-primary-focus);
}

.item-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.item-card {
  position: relative;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 12px 14px 10px 17px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.item-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-primary, var(--aw-primary));
  opacity: 0.45;
}

.item-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.item-card:hover::before { opacity: 0.9; }

.item-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.item-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  flex-wrap: wrap;
}

.item-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
}

/* 原地二次确认时的红色语境提示 */
.item-actions.is-confirming .row-action-btn:not(.is-danger-solid) {
  color: var(--aw-ink-muted);
}

.item-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--aw-divider-soft);
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.item-meta .mono,
.item-title .mono {
  font-family: var(--aw-font-mono, monospace);
}

.url-text {
  word-break: break-all;
}

/* ── 行操作按钮（记忆页范式） ── */
.row-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.row-action-btn:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.row-action-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.row-action-btn.is-danger:hover {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.row-action-btn.is-danger-solid {
  background: var(--panel-red);
  color: #ffffff;
  font-weight: 500;
}

.row-action-btn.is-danger-solid:hover {
  background: var(--panel-red);
  color: #ffffff;
  filter: brightness(0.94);
}

.badge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
}

.badge-ok {
  background: rgba(34, 197, 94, 0.12);
  color: #16a34a;
}

.badge-warn {
  background: rgba(245, 158, 11, 0.14);
  color: #d97706;
}

.badge-danger {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.full-body-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-top: 8px;
  font-size: 12px;
}

.full-body-warn {
  margin: 6px 0 0;
  padding: 6px 8px;
  border-radius: var(--aw-radius-xs);
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
  font-size: 12px;
}

.dialog-btn {
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: none;
  border-radius: var(--aw-radius-xs);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
}

.dialog-btn-cancel {
  background: transparent;
  color: var(--aw-ink-muted);
  border: 1px solid var(--aw-hairline);
}

.dialog-btn-confirm {
  background: var(--aw-primary);
  color: #fff;
  margin-left: 8px;
}

.dialog-btn-confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.secret-warn {
  font-size: 12px;
  color: #d97706;
  margin: 0 0 12px;
}

.secret-field {
  margin-bottom: 12px;
}

.secret-label {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-bottom: 4px;
}

.doc-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.ghost-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.doc-body {
  max-height: 62vh;
  overflow-y: auto;
}

.doc-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

/* MarkdownContent 的 v-html 内容不带 scoped 属性，代码块样式需在此自带一份 */
.doc-markdown :deep(h1) {
  font-size: 18px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 12px;
}

.doc-markdown :deep(h2) {
  font-size: 15px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 20px 0 8px;
}

.doc-markdown :deep(h3) {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 16px 0 6px;
}

.doc-markdown :deep(p) {
  font-size: 13px;
  line-height: 1.7;
  color: var(--aw-ink);
  margin: 6px 0;
}

.doc-markdown :deep(ul),
.doc-markdown :deep(ol) {
  padding-left: 20px;
  margin: 6px 0;
}

.doc-markdown :deep(li) {
  font-size: 13px;
  line-height: 1.7;
}

.doc-markdown :deep(table) {
  border-collapse: collapse;
  width: 100%;
  margin: 8px 0;
  font-size: 12px;
}

.doc-markdown :deep(th),
.doc-markdown :deep(td) {
  border: 1px solid var(--aw-divider-soft);
  padding: 5px 8px;
  text-align: left;
  line-height: 1.6;
}

.doc-markdown :deep(th) {
  background: var(--aw-surface-hover);
  font-weight: 600;
}

.doc-markdown :deep(code) {
  font-family: var(--aw-font-mono, monospace);
  font-size: 12px;
  background: var(--aw-surface-hover);
  border-radius: 3px;
  padding: 1px 4px;
}

.doc-markdown :deep(.code-block) {
  margin: 8px 0;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  overflow: hidden;
}

.doc-markdown :deep(.code-block-header) {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 12px;
  background: var(--aw-surface-code-header);
  font-size: var(--aw-text-fine);
}

.doc-markdown :deep(.code-lang) {
  color: var(--aw-ink-muted-48);
  font-family: var(--aw-font-mono);
  text-transform: uppercase;
}

.doc-markdown :deep(.code-copy-btn) {
  height: var(--aw-btn-height);
  background: none;
  border: 1px solid var(--aw-hairline);
  color: var(--aw-ink-muted-48);
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  font-size: var(--aw-text-fine);
}

.doc-markdown :deep(.code-copy-btn:hover) {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-48);
}

.doc-markdown :deep(blockquote) {
  margin: 8px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--aw-hairline);
  color: var(--aw-ink-muted);
}

.doc-markdown :deep(hr) {
  border: none;
  border-top: 1px solid var(--aw-divider-soft);
  margin: 16px 0;
}

.input-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
  padding: 0;
}
.input-icon-btn:hover { color: var(--aw-ink); }

.dialog-skeleton {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 0;
}
.dialog-skeleton-row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
}
.dialog-empty {
  text-align: center;
  padding: 28px 16px;
  color: var(--aw-ink-muted);
  font-size: 13px;
}
</style>

<style>
.open-api-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}
</style>
