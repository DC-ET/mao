<template>
  <div class="system-settings">
    <el-card class="page-card">
      <template #header>
        <div class="card-header">
          <div class="card-heading">
            <div class="card-title">系统设置</div>
            <div class="card-hint">按分组编辑。不知道在哪一组时，用搜索按名称或 key 定位。</div>
          </div>
          <SettingsSearchBox class="header-search" :fields="locatorFields" :sections="locatorSections" @select="locateSetting" />
          <el-button class="header-refresh" aria-label="刷新" title="刷新" @click="fetchSettings">
            <el-icon><Refresh /></el-icon>
          </el-button>
        </div>
      </template>

      <div v-loading="loading" class="settings-layout">
        <aside class="toc">
          <div class="toc-title">目录</div>
          <div class="toc-list">
            <div v-for="group in tocGroups" :key="group.label" class="toc-group">
              <div
                class="toc-group-header"
                :class="{ expanded: isGroupExpanded(group.label) }"
                @click="toggleGroup(group.label)"
              >
                <el-icon class="toc-chevron"><ArrowRight /></el-icon>
                <span>{{ group.label }}</span>
              </div>
              <div v-if="isGroupExpanded(group.label)" class="toc-group-items">
                <div
                  v-for="item in group.sections"
                  :key="item.id"
                  class="toc-item"
                  :class="{ active: activeSection === item.id }"
                  @click="scrollToSection(item.id)"
                >
                  {{ item.label }}
                </div>
              </div>
            </div>
          </div>
        </aside>

        <div class="settings-content">
          <template v-for="group in tocGroups" :key="group.label">
            <template v-for="section in group.sections" :key="section.id">
              <CompanySsoConfigPanel
                v-if="section.kind === 'company-sso'"
                :row="companySsoRow"
                :can-write="canWrite"
                :ready="settingsLoaded && !loading"
                @saved="fetchSettings"
              />
              <MenuVisibilityPanel
                v-else-if="section.kind === 'menu-visibility'"
                :can-write="canWrite"
                @saved="fetchSettings"
              />
              <EcpConfigPanel
                v-else-if="section.kind === 'ecp'"
                :row="ecpRow"
                :can-write="canWrite"
                :ready="settingsLoaded && !loading"
                @saved="fetchSettings"
              />
              <ShellEnvVarsPanel
                v-else-if="section.kind === 'shell-env'"
                :can-write="canWrite"
                :enabled-row="shellEnvEnabledRow"
              />
              <CloudApprovalConfigPanel
                v-else-if="section.kind === 'cloud-approval'"
                :can-write="canWrite"
              />
              <ContainerHostsPanel
                v-else-if="section.kind === 'container-hosts'"
                :can-write="canWrite"
                :inherit-row="containerInheritRow"
                :extra-hosts-row="containerExtraHostsRow"
                @saved="fetchSettings"
              />
              <ContainerRebuildPanel
                v-else-if="section.kind === 'container-rebuild'"
              />
              <GitDefaultCredentialsPanel
                v-else-if="section.kind === 'git-default-credentials'"
                :can-write="canWrite"
              />
              <template v-else-if="section.kind === 'integration'">
                <el-alert
                  v-if="section.name === firstIntegrationName"
                  type="info"
                  :closable="false"
                  show-icon
                  title="集成配置保存后即时生效；Agent 运行 / Harness 调参为启动时构建，保存后需重启后端生效。加密项保存后仅显示掩码，留空表示不修改。"
                  class="integration-tip"
                />
                <IntegrationConfigPanel
                  :rows="integrationRows"
                  :group-name="section.name"
                  :can-write="canWrite"
                  @saved="fetchSettings"
                />
              </template>
              <section v-else :id="`setting-cat-${section.name}`" class="setting-section">
                <el-card class="group-card" shadow="never">
                  <template #header>
                    <div class="group-header">
                      <span class="group-title">{{ section.name }}</span>
                      <div v-if="hasEditable(section.name)" class="group-actions">
                        <el-button
                          v-if="section.name === '通知与消息'"
                          size="small"
                          :loading="testingSmtp"
                          :disabled="!canWrite"
                          @click="testSmtpConnection"
                        >测试连接</el-button>
                        <el-button
                          type="primary"
                          size="small"
                          :loading="savingKeys.has(section.name)"
                          :disabled="!canWrite"
                          @click="saveCategory(section.name)"
                        >保存</el-button>
                      </div>
                    </div>
                  </template>
                  <el-form label-position="top" class="group-form">
                    <div
                      v-for="row in settingsByCategory[section.name]"
                      :id="settingFieldId(row.settingKey)"
                      :key="row.settingKey"
                      class="setting-field"
                    >
                    <el-form-item :label="row.description || row.settingKey">
                      <div v-if="row.editable !== 1" class="field-readonly">{{ row.value || '未设置' }}</div>
                      <template v-else>
                        <el-switch
                          v-if="isBooleanSetting(row.settingKey)"
                          :model-value="isSwitchOn(row.settingKey)"
                          :disabled="!canWrite"
                          @change="(val: string | number | boolean) => { plainModel[row.settingKey] = val === true ? 'true' : 'false' }"
                        />
                        <el-select
                          v-else-if="isMcpLoadModeSetting(row.settingKey)"
                          v-model="plainModel[row.settingKey]"
                          :disabled="!canWrite"
                          placeholder="MCP 工具加载模式"
                          style="width: 100%"
                        >
                          <el-option label="工作集（默认，按需查询参数）" value="working_set" />
                          <el-option label="全量注入（旧行为，每次请求带完整 schema）" value="full" />
                        </el-select>
                        <el-select
                          v-else-if="isRuntimeModeSetting(row.settingKey)"
                          v-model="plainModel[row.settingKey]"
                          :disabled="!canWrite"
                          placeholder="用户运行时模式"
                          style="width: 100%"
                        >
                          <el-option label="宿主机（host，默认）：工具在服务端宿主机执行" value="host" />
                          <el-option label="容器隔离（docker）：每用户独立容器；切换后旧 shell 会话会终止" value="docker" />
                        </el-select>
                        <el-select
                          v-else-if="isGitScopePolicySetting(row.settingKey)"
                          v-model="plainModel[row.settingKey]"
                          :disabled="!canWrite"
                          placeholder="Git 凭据域策略"
                          style="width: 100%"
                        >
                          <el-option label="宽松：未配置允许域的 Agent 不限制（兼容现状）" value="lenient" />
                          <el-option label="严格：未配置允许域的 Agent 不注入任何 Git 凭据" value="strict" />
                        </el-select>
                        <el-select
                          v-else-if="isAgentSetting(row.settingKey)"
                          v-model="plainModel[row.settingKey]"
                          :disabled="!canWrite"
                          clearable
                          filterable
                          placeholder="默认 Agent"
                          style="width: 100%"
                        >
                          <el-option
                            v-for="agent in agents"
                            :key="agent.id"
                            :label="agentLabel(agent)"
                            :value="String(agent.id)"
                            :disabled="agent.enabled === false"
                          />
                        </el-select>
                        <el-select
                          v-else-if="isModelSetting(row.settingKey)"
                          v-model="plainModel[row.settingKey]"
                          :disabled="!canWrite"
                          clearable
                          filterable
                          :placeholder="modelSelectPlaceholder(row.settingKey)"
                          style="width: 100%"
                        >
                          <el-option
                            v-for="model in modelOptionsFor(row.settingKey)"
                            :key="model.id"
                            :label="modelLabel(model, row.settingKey)"
                            :value="String(model.id)"
                          />
                        </el-select>
                        <el-input-number
                          v-else-if="isNumericKey(row.settingKey)"
                          :model-value="toNumberOrNull(plainModel[row.settingKey])"
                          :min="1"
                          :step="1"
                          step-strictly
                          controls-position="right"
                          :disabled="!canWrite"
                          style="width: 100%"
                          @update:model-value="(val: number | undefined) => { plainModel[row.settingKey] = val == null ? '' : String(val) }"
                        />
                        <el-input
                          v-else-if="isCidrAllowlistSetting(row.settingKey)"
                          v-model="plainModel[row.settingKey]"
                          type="textarea"
                          :rows="4"
                          :disabled="!canWrite"
                          placeholder='["10.0.0.0/8","192.168.1.0/24"]'
                        />
                        <el-input
                          v-else
                          v-model="plainModel[row.settingKey]"
                          :type="row.isSecret === 1 ? 'password' : 'text'"
                          :placeholder="row.isSecret === 1 && row.value ? '已设置，留空表示不修改' : ''"
                          :disabled="!canWrite"
                          autocomplete="new-password"
                        >
                          <template v-if="row.isSecret === 1 && row.value" #append>
                            <el-button
                              v-if="!pendingClearKeys.has(row.settingKey)"
                              :disabled="!canWrite"
                              @click="markSecretClear(row.settingKey)"
                            >清除</el-button>
                            <el-tag v-else type="danger" size="small" closable @close="unmarkSecretClear(row.settingKey)">将清除</el-tag>
                          </template>
                        </el-input>
                        <div v-if="isCidrAllowlistSetting(row.settingKey) && cidrAllowlistError(plainModel[row.settingKey])" class="field-error">
                          {{ cidrAllowlistError(plainModel[row.settingKey]) }}
                        </div>
                        <div class="field-hint">{{ row.settingKey }}</div>
                      </template>
                    </el-form-item>
                    </div>
                  </el-form>
                </el-card>
              </section>
            </template>
          </template>
        </div>
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch, nextTick, onBeforeUnmount, onActivated, onMounted } from 'vue'
import { api, apiGet, apiPost } from '../../api'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Refresh, ArrowRight } from '@element-plus/icons-vue'
import { useAuthStore } from '../../stores/auth'
import IntegrationConfigPanel from './components/IntegrationConfigPanel.vue'
import SettingsSearchBox from './components/SettingsSearchBox.vue'
import { INTEGRATION_GROUP_CATALOG } from './integrationFieldCatalog'
import { buildSettingsLocatorFields, isRetiredSettingKey, settingFieldId, type SearchHit } from './settingsLocator'
import { PANEL_LOCATOR_FIELDS, SECTION_KEYWORDS } from './settingsSearchCatalog'
import CompanySsoConfigPanel from './components/CompanySsoConfigPanel.vue'
import CloudApprovalConfigPanel from './components/CloudApprovalConfigPanel.vue'
import EcpConfigPanel from './components/EcpConfigPanel.vue'
import MenuVisibilityPanel from './components/MenuVisibilityPanel.vue'
import ShellEnvVarsPanel from './components/ShellEnvVarsPanel.vue'
import ContainerHostsPanel from './components/ContainerHostsPanel.vue'
import ContainerRebuildPanel from './components/ContainerRebuildPanel.vue'
import GitDefaultCredentialsPanel from './components/GitDefaultCredentialsPanel.vue'
import { COMPANY_SSO_KEY } from './companySsoConfig'
import { ECP_CONFIG_KEY } from './ecpConfig'
import { cidrAllowlistError } from './cidrAllowlist'

const authStore = useAuthStore()
/** 后端 PUT /system-settings/:key 需 settings:write，无权限时禁用全部写控件 */
const canWrite = computed(() => authStore.hasPermission('settings:write'))

/** 模型下拉 key → 数据源类型：text 取 /models/active，decision 取 /models/active?modelType=decision。 */
const MODEL_SELECT_KEYS = new Map<string, 'text' | 'decision'>([
  ['weixin.modelId', 'text'],
  ['session.titleModelId', 'text'],
  ['git.commitMessageModelId', 'text'],
  ['approval.modelId', 'text'],
  ['memory.extractionModelId', 'text'],
  ['compaction.modelId', 'text'],
  ['approval.decisionModelId', 'decision'],
])
/** Agent 下拉 key：weixin.agentId / embed.agentId 共用同一 el-select + agents 数据源（留空回落默认 Agent）。 */
const AGENT_SELECT_KEYS = new Set(['weixin.agentId', 'embed.agentId'])
const INTEGRATION_KEYS = new Set([
  'auth.password.enabled',
  'auth.ldap.enabled', 'auth.ldap.url', 'auth.ldap.baseDn', 'auth.ldap.userDn', 'auth.ldap.password', 'auth.ldap.userSearchBase',
  'auth.feishu.enabled', 'auth.feishu.appId', 'auth.feishu.appSecret', 'auth.feishu.redirectUri',
  'dingtalk.oauth.clientId', 'dingtalk.oauth.clientSecret', 'dingtalk.oauth.redirectUri',
  'upload.storageMode', 'upload.baseUrl', 'file.maxSizeMb', 'site.baseUrl',
  'tools.webSearchProvider', 'tools.tavilyApiKey', 'tools.tinyfishApiKey',
  'oss.region', 'oss.accessKeyId', 'oss.accessKeySecret', 'oss.bucket',
  'cos.region', 'cos.secretId', 'cos.secretKey', 'cos.bucket',
  'obs.endpoint', 'obs.accessKeyId', 'obs.accessKeySecret', 'obs.bucket',
  'agent.threadPoolSize', 'agent.threadPoolMax', 'agent.threadPoolQueue', 'ws.idleTimeoutMs',
  // 会话搜索阈值（V245）：五个数值项走 IntegrationConfigPanel 的带上限数字输入
  'session.searchMaxDays', 'session.searchScanSessions', 'session.searchTimeoutMs',
  'session.searchConcurrencyPerUser', 'session.searchConcurrencyGlobal',
  'notify.workerDelayMs', 'notify.batchSize', 'notify.maxAttempts',
  'harness.compaction.enabled', 'harness.compaction.contextWindowTokens', 'harness.compaction.triggerRatio', 'harness.compaction.triggerPayloadBytes', 'harness.compaction.maxSummaryTokens', 'harness.compaction.loopMidwayCompact',
  'harness.llm.rateLimitMaxRetries', 'harness.llm.rateLimitRetryDelaySeconds', 'harness.llm.rateLimitMaxRetryDelaySeconds', 'harness.llm.callTimeoutSeconds', 'harness.llm.httpCallTimeoutSeconds', 'harness.llm.streamIdleTimeoutSeconds',
  'harness.webPage.connectTimeout', 'harness.webPage.readTimeout', 'harness.webPage.maxRawBytes', 'harness.webPage.maxOutputLength', 'harness.webPage.userAgent',
  'harness.shell.maxSessionsPerConversation', 'harness.shell.sessionIdleTimeoutMinutes', 'harness.shell.sessionMaxLifetimeHours',
  'terminal.maxSessionsPerTask', 'terminal.maxSessionsGlobal', 'terminal.idleTimeoutMinutes', 'terminal.maxLifetimeHours', 'terminal.outputBufferBytes',
  // 浏览器直播回放（V202 + 2026-11-30 归档）：录制开关、本地 TTL、四个归档键与 Shell TTL
  // 走 IntegrationConfigPanel 的 browser-live 组；不留在「运行环境」分类卡片里（那里只能渲染成文本框）
  'browserLive.recordEnabled', 'harness.cleanup.browserReplayTtlDays',
  'browserReplay.archive.enabled', 'browserReplay.archive.provider', 'browserReplay.archive.bucket', 'browserReplay.archive.extraRetentionDays',
  'harness.cleanup.shellOutputMaxAgeDays',
])

/** 集成组显示名：key 为 IntegrationConfigPanel 的 group name，锚点 id 为 `setting-group-${name}`。 */
const INTEGRATION_LABELS: Record<string, string> = {
  password: '账号密码登录',
  ldap: 'LDAP 认证',
  feishu: '飞书 OAuth 登录',
  dingtalk: '钉钉 OAuth 登录',
  upload: '上传配置',
  site: '站点',
  oss: '阿里云 OSS',
  cos: '腾讯云 COS',
  obs: '华为云 OBS',
  agent: 'Agent 运行',
  'harness-llm': 'LLM 超时与重试',
  'harness-compaction': '上下文压缩',
  'session-search': '会话搜索',
  tools: '网络工具',
  'harness-webpage': '网页抓取',
  'harness-shell': 'Shell 会话',
  terminal: '云端终端',
  notify: '任务通知',
  'browser-live': '浏览器直播',
}

/** 目录分组声明：右侧卡片渲染顺序与目录一致。integration=集成配置组，category=后端 system_setting 分类；后端新增的未声明分类兜底归入「其他」。 */
const TOC_GROUPS: Array<{ label: string; sections: Array<{ kind: 'company-sso' | 'ecp' | 'menu-visibility' | 'shell-env' | 'container-hosts' | 'container-rebuild' | 'git-default-credentials' | 'integration' | 'category' | 'cloud-approval'; name: string }> }> = [
  {
    label: '登录认证',
    sections: [
      { kind: 'integration', name: 'password' },
      { kind: 'company-sso', name: 'company-sso' },
      { kind: 'ecp', name: 'ecp' },
      { kind: 'integration', name: 'ldap' },
      { kind: 'integration', name: 'feishu' },
      { kind: 'integration', name: 'dingtalk' },
      // 集成配置分类：既有 key 均走 IntegrationConfigPanel / 专属面板，此处只渲染 embed.agentId（浮窗助手）。
      // oss.sts.* 由 isRetiredSettingKey 整组排除，不再以只读废弃行占满这张卡片。
      { kind: 'category', name: '集成配置' },
    ],
  },
  {
    label: '文件与存储',
    sections: [
      { kind: 'integration', name: 'upload' },
      { kind: 'integration', name: 'site' },
      { kind: 'integration', name: 'oss' },
      { kind: 'integration', name: 'cos' },
      { kind: 'integration', name: 'obs' },
    ],
  },
  {
    label: 'Agent 引擎',
    sections: [
      { kind: 'integration', name: 'agent' },
      { kind: 'integration', name: 'harness-llm' },
      { kind: 'integration', name: 'harness-compaction' },
    ],
  },
  {
    label: '模型任务',
    sections: [
      { kind: 'category', name: '会话' },
      // 会话搜索阈值（V245）：时间范围 / 扫描会话数 / 超时 / 并发上限，保存后即时生效
      { kind: 'integration', name: 'session-search' },
      { kind: 'category', name: '代码' },
      // 系统默认 Git 凭据（技术方案 2026-11-12）：不属于 system_setting 行，独立面板渲染
      { kind: 'git-default-credentials', name: 'git-default-credentials' },
      { kind: 'category', name: 'Agent 与模型' },
      { kind: 'category', name: '记忆' },
    ],
  },
  {
    label: '工具与终端',
    sections: [
      { kind: 'integration', name: 'tools' },
      { kind: 'integration', name: 'harness-webpage' },
      { kind: 'integration', name: 'harness-shell' },
      { kind: 'integration', name: 'terminal' },
      // 三级环境变量：系统变量列表与注入总开关 shell.envVars.enabled 同一张卡片
      { kind: 'shell-env', name: 'shell-env' },
      // 云端智能审批（2026-12-16 技术方案）：独立面板渲染，不在 category 键值行里
      { kind: 'cloud-approval', name: 'cloud-approval' },
      { kind: 'category', name: '审批' },
      // 自定义 HTTP 工具：内网放行清单 + 单用户启用上限
      { kind: 'category', name: '自定义 HTTP 工具' },
    ],
  },
  {
    label: '通知与消息',
    sections: [
      { kind: 'integration', name: 'notify' },
      // 邮件（SMTP）设置行（V161，category=通知与消息）：含启用开关与测试连接
      { kind: 'category', name: '通知与消息' },
      { kind: 'category', name: '微信' },
    ],
  },
  {
    label: '平台与运维',
    sections: [
      // 菜单可见性：部署级隐藏不用的功能菜单（V182 admin.menu.hidden）
      { kind: 'menu-visibility', name: 'menu-visibility' },
      { kind: 'category', name: '分享' },
      { kind: 'category', name: '审计' },
      // 浏览器直播回放（V202 + 2026-11-30 归档）：录制开关、本地 TTL、归档配置与 Shell TTL。
      // 排在「运行环境」前：这些行 category 也是「运行环境」，进了分类卡片只能渲染成文本框
      { kind: 'integration', name: 'browser-live' },
      { kind: 'category', name: '运行环境' },
      // 容器域名解析注入（V176）：宿主机 hosts 继承 + 自定义规则；下方为容器管理（列表/重建）
      { kind: 'container-hosts', name: 'container-hosts' },
      { kind: 'container-rebuild', name: 'container-rebuild' },
    ],
  },
]

const loading = ref(false)
const settingsLoaded = ref(false)
const settings = ref<any[]>([])
const companySsoRow = computed(() => settings.value.find((item) => item.settingKey === COMPANY_SSO_KEY))
const ecpRow = computed(() => settings.value.find((item) => item.settingKey === ECP_CONFIG_KEY))
/** 容器域名解析（V176）：走 ContainerHostsPanel 专属面板，不在「运行环境」分类里重复渲染。 */
const CONTAINER_INHERIT_KEY = 'runtime.container.inheritHostHosts'
const CONTAINER_EXTRA_HOSTS_KEY = 'runtime.container.extraHosts'
/** 开关在「容器管理」面板，不进「运行环境」分类卡片（那里只能渲染成文本框）。 */
const CONTAINER_AUTO_UPGRADE_KEY = 'runtime.container.autoUpgrade'
/** 菜单可见性（V182）：值是 JSON 数组，走 MenuVisibilityPanel 专属面板，不进分类卡片 /「其他」兜底 / 未保存检查。 */
const ADMIN_MENU_HIDDEN_KEY = 'admin.menu.hidden'
/** 浏览器依赖安装状态（V200）：值是内部状态机 JSON（not_installed/installing/ready/failed），
 *  由 /admin/skill-deps 专用端点（skill:read/skill:write）维护，迁移里 editable=0。
 *  人类可读的呈现面在「Skills 管理页」browser-use 行（就绪/安装中/失败标签 + 安装依赖按钮），
 *  设置页没有它的专属面板，故整行排除——否则「运行环境」分类卡片会把它渲染成一行只读 JSON，
 *  对人零信息量，还会被设置搜索收录成死条目（搜到但页面上没有对应控件）。 */
const BROWSER_DEPS_STATUS_KEY = 'browser_deps.status'
/** 环境变量注入总开关：与系统变量列表同卡，不单独占「Shell 环境」分类。 */
const SHELL_ENV_VARS_ENABLED_KEY = 'shell.envVars.enabled'
const SPECIAL_KEYS = new Set([
  ...INTEGRATION_KEYS, COMPANY_SSO_KEY, ECP_CONFIG_KEY, CONTAINER_INHERIT_KEY, CONTAINER_EXTRA_HOSTS_KEY,
  CONTAINER_AUTO_UPGRADE_KEY, ADMIN_MENU_HIDDEN_KEY, BROWSER_DEPS_STATUS_KEY, SHELL_ENV_VARS_ENABLED_KEY,
  // 云端审批策略：专属面板渲染（2026-12-16），不进「审批」通用键值卡（P2-8）
  'cloudApproval.policy',
])

/** 不进通用分类卡片：专属面板已覆盖，或整行已从设置页撤下（如废弃的 oss.sts.*）。 */
function excludedFromCategoryCard(key: string): boolean {
  return SPECIAL_KEYS.has(key) || isRetiredSettingKey(key)
}
const containerInheritRow = computed(() => settings.value.find((item) => item.settingKey === CONTAINER_INHERIT_KEY))
const containerExtraHostsRow = computed(() => settings.value.find((item) => item.settingKey === CONTAINER_EXTRA_HOSTS_KEY))
const shellEnvEnabledRow = computed(() => settings.value.find((item) => item.settingKey === SHELL_ENV_VARS_ENABLED_KEY))
const agents = ref<any[]>([])
const models = ref<any[]>([])
const decisionModels = ref<any[]>([])
const activeSection = ref('')
/** 分类卡片表单编辑副本：进入/刷新时从 rows 拷贝，保存成功后回写。secret 留空 = 不修改。 */
const plainModel = reactive<Record<string, string>>({})
const savingKeys = ref(new Set<string>())
const testingSmtp = ref(false)
/** 待清除的 secret key 集合：保存时提交空串（后端 isSecret=1 空串=显式清空），从已设置 secret 的输入框旁触发 */
const pendingClearKeys = ref(new Set<string>())

function markSecretClear(key: string) {
  const next = new Set(pendingClearKeys.value)
  next.add(key)
  pendingClearKeys.value = next
}

function unmarkSecretClear(key: string) {
  const next = new Set(pendingClearKeys.value)
  next.delete(key)
  pendingClearKeys.value = next
}

/** 数值类配置键：渲染为数字输入。 */
const NUMERIC_KEYS = new Set(['audit.retentionDays', 'agent.threadPoolSize', 'agent.threadPoolMax', 'agent.threadPoolQueue', 'ws.idleTimeoutMs', 'notify.workerDelayMs', 'notify.batchSize', 'notify.maxAttempts', 'file.maxSizeMb', 'openapi.callLogRetentionDays', 'openapi.tokenAutoDisableThreshold', 'notify.email.smtpPort', 'harness.progressNote.silentRounds', 'harness.progressNote.cooldownRounds', 'harness.progressNote.maxPerExecution'])

/** 布尔开关 key：默认按 *.enabled 后缀判定；notify.email.smtpSecure（TLS 开关）同款渲染。 */
const BOOLEAN_KEYS = new Set(['notify.email.smtpSecure'])

function isNumericKey(key: string): boolean {
  return NUMERIC_KEYS.has(key)
}

function toNumberOrNull(raw: string | undefined): number | undefined {
  if (raw == null || String(raw).trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

// 无条件以服务端值覆盖：早期只填 undefined 的键，导致「刷新」对已渲染字段完全无效——
// 既不丢弃本地未保存编辑也不拉取最新值，多人同时改配置时还会用陈旧值覆盖别人的修改。
// secret 字段仍统一置空，空串在保存时语义为「不修改」。
function syncPlainModel() {
  for (const row of settings.value) {
    if (excludedFromCategoryCard(row.settingKey)) continue
    plainModel[row.settingKey] = row.isSecret === 1 ? '' : (row.value ?? '')
  }
  // 待清除标记是绑在刷新前那批值上的，同步后必须一起丢弃，否则下次保存会误清空 secret
  if (pendingClearKeys.value.size > 0) {
    pendingClearKeys.value = new Set()
  }
}

function hasEditable(category: string): boolean {
  return (settingsByCategory.value[category] || []).some((row) => row.editable === 1)
}

/** 分类卡片批量保存：先整体校验数值，再走 batch 接口，失败任一条则整体报错。 */
async function saveCategory(category: string) {
  if (!canWrite.value || savingKeys.value.has(category)) return
  const rows = settingsByCategory.value[category] || []
  const items: Array<{ key: string; value: string | null }> = []
  for (const row of rows) {
    if (row.editable !== 1) continue
    const raw = plainModel[row.settingKey] ?? ''
    if (row.isSecret === 1) {
      if (pendingClearKeys.value.has(row.settingKey)) {
        // 显式清除：提交空串，后端对 isSecret=1 的空串做清空落库
        items.push({ key: row.settingKey, value: '' })
        continue
      }
      // secret 语义：非空=保存新值；空串=不修改（null）
      items.push({ key: row.settingKey, value: raw !== '' ? raw : null })
      continue
    }
    if (isNumericKey(row.settingKey) && String(raw).trim() !== '') {
      const n = Number(raw)
      if (!Number.isInteger(n) || n <= 0) {
        ElMessage.error(`「${row.description || row.settingKey}」需为正整数`)
        return
      }
    }
    if (isCidrAllowlistSetting(row.settingKey)) {
      const error = cidrAllowlistError(raw)
      if (error) {
        ElMessage.error(`「${row.description || row.settingKey}」${error}`)
        return
      }
      // 空输入 = 一律按私网拒绝；后端不接受空串，提交前归一为 []
      items.push({ key: row.settingKey, value: raw.trim() === '' ? '[]' : raw.trim() })
      continue
    }
    items.push({ key: row.settingKey, value: raw })
  }
  if (items.length === 0) return
  savingKeys.value = new Set([...savingKeys.value, category])
  try {
    await api.put('/system-settings/batch', { items })
    const clearedKeys = new Set(pendingClearKeys.value)
    pendingClearKeys.value = new Set()
    for (const item of items) {
      const row = rows.find((r: any) => r.settingKey === item.key)
      if (row) {
        if (row.isSecret === 1) {
          if (clearedKeys.has(row.settingKey)) {
            row.value = ''
            plainModel[row.settingKey] = ''
          } else if (item.value == null) {
            // 留空未修改，保留已设置标记
          } else {
            row.value = '******'
            plainModel[row.settingKey] = ''
          }
        } else {
          row.value = item.value ?? ''
          plainModel[row.settingKey] = item.value ?? ''
        }
      }
    }
    ElMessage.success('已保存，配置即时生效')
  } finally {
    const next = new Set(savingKeys.value)
    next.delete(category)
    savingKeys.value = next
  }
}

/** 用当前表单（未保存也可）探测 SMTP：host/port/secure/user/password/fromAddr 非空才作为 overrides 提交，
 * 留空项后端回落已存值；密码已标记清除且未填新值则拒绝。 */
async function testSmtpConnection() {
  if (!canWrite.value || testingSmtp.value) return
  const host = (plainModel[SMTP_KEYS.host] ?? '').trim()
  const port = (plainModel[SMTP_KEYS.port] ?? '').trim()
  const secure = (plainModel[SMTP_KEYS.secure] ?? '').trim()
  const user = (plainModel[SMTP_KEYS.user] ?? '').trim()
  const password = (plainModel[SMTP_KEYS.password] ?? '').trim()
  const fromAddr = (plainModel[SMTP_KEYS.fromAddr] ?? '').trim()
  if (pendingClearKeys.value.has(SMTP_KEYS.password) && !password) {
    ElMessage.error('密码已标记清除，请先填写新密码或取消清除后再测试')
    return
  }
  const payload: Record<string, string> = {}
  if (host) payload.smtpHost = host
  if (port) payload.smtpPort = port
  if (secure) payload.smtpSecure = secure
  if (user) payload.smtpUser = user
  if (password) payload.smtpPassword = password
  if (fromAddr) payload.fromAddr = fromAddr
  testingSmtp.value = true
  try {
    const data = await apiPost('/system-settings/test/smtp', payload)
    if (data?.ok) {
      ElMessage.success('测试邮件已发送至你的邮箱')
    } else {
      ElMessage.warning(data?.message || '连接失败')
    }
  } catch { /* 拦截器已提示失败 */ } finally {
    testingSmtp.value = false
  }
}

function isBooleanSetting(key: string | undefined | null) {
  return !!key && (key.endsWith('enabled') || BOOLEAN_KEYS.has(key))
}

/** 开关回显：兼容 true/'true' 与 1/'1'（存量 seed 行用 0/1，如 notify.email.smtpSecure）。 */
function isSwitchOn(key: string): boolean {
  const raw = (plainModel[key] ?? '').trim().toLowerCase()
  return raw === 'true' || raw === '1'
}

function modelSelectKeyType(key: string | undefined | null): 'text' | 'decision' {
  if (!key) return 'text'
  return MODEL_SELECT_KEYS.get(key) ?? 'text'
}

function isModelSetting(key: string | undefined | null) {
  return !!key && MODEL_SELECT_KEYS.has(key)
}

/** 按 key 类型选择模型下拉数据源：decision 走独立列表，其余沿用文本模型列表。 */
function modelOptionsFor(key: string | undefined | null): any[] {
  return modelSelectKeyType(key) === 'decision' ? decisionModels.value : models.value
}

/** 标题模型留空表示跟随当前会话所用模型；decision 留空关闭前置决策；其余模型项留空仍是系统默认模型。 */
function modelSelectPlaceholder(key: string | undefined | null): string {
  if (key === 'session.titleModelId') return '当前会话模型'
  if (modelSelectKeyType(key) === 'decision') return '留空关闭前置决策'
  return '默认模型'
}

/** 邮件 SMTP 设置 key：表单值与 test/smtp overrides 的映射口径集中在此。 */
const SMTP_KEYS = {
  enabled: 'notify.email.enabled',
  host: 'notify.email.smtpHost',
  port: 'notify.email.smtpPort',
  secure: 'notify.email.smtpSecure',
  user: 'notify.email.smtpUser',
  password: 'notify.email.smtpPassword',
  fromAddr: 'notify.email.fromAddr',
}

function isAgentSetting(key: string | undefined | null) {
  return !!key && AGENT_SELECT_KEYS.has(key)
}

/** MCP 工具加载模式：枚举值下拉，避免管理员手填拼错（后端仍会回落 working_set 兜底）。 */
function isMcpLoadModeSetting(key: string | undefined | null) {
  return key === 'mcp.loadMode'
}

/** 全局用户运行时模式：枚举下拉；后端保存前会预检容器运行时，失败则拒绝保存并提示原因。 */
function isRuntimeModeSetting(key: string | undefined | null) {
  return key === 'runtime.mode'
}

/** Git 凭据域策略（V187，技术方案 2026-11-06）：枚举下拉，避免管理员手填拼错（后端缺省/非法值回落 lenient）。 */
function isGitScopePolicySetting(key: string | undefined | null) {
  return key === 'gitToken.scopePolicy'
}

/** 自定义 HTTP 工具内网放行清单：CIDR JSON 数组多行编辑器，保存前按格式校验（后端同样强校验）。 */
function isCidrAllowlistSetting(key: string | undefined | null) {
  return key === 'tools.http.privateAllowlist'
}

const integrationRows = computed(() => settings.value.filter((item) => INTEGRATION_KEYS.has(item.settingKey)))

const categories = computed(() => {
  const seen = new Set<string>()
  const list: string[] = []
  for (const item of settings.value) {
    const category = item.category || '未分类'
    if (excludedFromCategoryCard(item.settingKey)) continue
    if (!seen.has(category)) {
      seen.add(category)
      list.push(category)
    }
  }
  return list
})

const settingsByCategory = computed(() => {
  const map: Record<string, any[]> = {}
  for (const item of settings.value) {
    if (excludedFromCategoryCard(item.settingKey)) continue
    const category = item.category || '未分类'
    if (!map[category]) map[category] = []
    map[category].push(item)
  }
  return map
})

interface TocSection {
  id: string
  label: string
  kind: 'company-sso' | 'ecp' | 'menu-visibility' | 'shell-env' | 'container-hosts' | 'container-rebuild' | 'git-default-credentials' | 'integration' | 'category' | 'cloud-approval'
  name: string
}

interface TocGroup {
  label: string
  sections: TocSection[]
}

/** 目录分组：按 TOC_GROUPS 声明过滤出实际有内容的条目（集成组依赖集成配置行存在，分类依赖后端返回该分类）。 */
const tocGroups = computed<TocGroup[]>(() => {
  const integrationVisible = integrationRows.value.length > 0
  const knownCategories = new Set(categories.value)
  const declaredCategories = new Set<string>()
  const groups: TocGroup[] = []
  for (const group of TOC_GROUPS) {
    const sections: TocSection[] = []
    for (const decl of group.sections) {
      if (decl.kind === 'integration' && !integrationVisible) continue
      if (decl.kind === 'category') {
        declaredCategories.add(decl.name)
        if (!knownCategories.has(decl.name)) continue
      }
      sections.push({
        kind: decl.kind,
        name: decl.name,
        id: decl.kind === 'category'
          ? `setting-cat-${decl.name}`
          : decl.kind === 'company-sso'
            ? 'setting-group-company-sso'
            : decl.kind === 'ecp'
              ? 'setting-group-ecp'
              : `setting-group-${decl.name}`,
        label: decl.kind === 'integration'
          ? (INTEGRATION_LABELS[decl.name] ?? decl.name)
          : decl.kind === 'company-sso'
            ? '公司 SSO'
            : decl.kind === 'ecp'
              ? 'ECP 飞书登录'
              : decl.kind === 'menu-visibility'
                ? '菜单可见性'
                : decl.kind === 'shell-env'
                  ? 'Shell 环境变量'
                  : decl.kind === 'container-hosts'
                    ? '容器域名解析'
                    : decl.kind === 'container-rebuild'
                      ? '容器管理'
                      : decl.kind === 'git-default-credentials'
                        ? 'Git 默认凭证'
                        : decl.kind === 'cloud-approval'
                          ? '云端智能审批'
                          : decl.name,
      })
    }
    if (sections.length > 0) groups.push({ label: group.label, sections })
  }
  const unknown = categories.value.filter((category) => !declaredCategories.has(category))
  if (unknown.length > 0) {
    groups.push({ label: '其他', sections: unknown.map((name) => ({ kind: 'category' as const, name, id: `setting-cat-${name}`, label: name })) })
  }
  return groups
})

/** 目录平铺条目：滚动跳转与高亮用。 */
const toc = computed(() => tocGroups.value.flatMap((group) => group.sections))

const locatorSections = computed(() =>
  tocGroups.value.flatMap((group) =>
    group.sections.map((section) => ({
      id: section.id,
      label: section.label,
      group: group.label,
      keywords: SECTION_KEYWORDS[section.id],
    })),
  ),
)

const locatorFields = computed(() =>
  buildSettingsLocatorFields({
    rows: settings.value,
    integrationGroups: INTEGRATION_GROUP_CATALOG,
    panelFields: PANEL_LOCATOR_FIELDS,
    coveredKeys: SPECIAL_KEYS,
  }),
)

const firstIntegrationName = computed(() => toc.value.find((section) => section.kind === 'integration')?.name ?? '')

/** 已展开的分组 label。各组独立展开/收起；滚动或搜索定位只补开当前组，不收起其他组。 */
const expandedGroups = ref<string[]>([])

function isGroupExpanded(label: string) {
  return expandedGroups.value.includes(label)
}

function toggleGroup(label: string) {
  expandedGroups.value = isGroupExpanded(label)
    ? expandedGroups.value.filter((item) => item !== label)
    : [...expandedGroups.value, label]
}

/** 补开一组。已展开时返回 false，避免滚动跟随把已经打开的组再滚一次。 */
function expandGroup(label: string) {
  if (label === '' || isGroupExpanded(label)) return false
  expandedGroups.value = [...expandedGroups.value, label]
  return true
}

/** 横盘高亮所在分组后自动展开该组（组内条目随之显示，高亮项滚入目录可视区）。 */
watch(
  () => tocGroups.value.find((group) => group.sections.some((section) => section.id === activeSection.value))?.label ?? '',
  (label) => {
    if (expandGroup(label)) ensureActiveItemVisible()
  }
)

/** 目录内滚动：把高亮条目/展开后的组滚入 .toc 的可滚动视口（只动目录，不牵连页面）。 */
function ensureActiveItemVisible() {
  nextTick(() => {
    const tocEl = document.querySelector('.toc')
    const itemEl = document.querySelector('.toc-item.active') ?? document.querySelector('.toc-group-header.expanded')
    if (!tocEl || !itemEl) return
    const box = tocEl.getBoundingClientRect()
    const item = itemEl.getBoundingClientRect()
    if (item.top < box.top) tocEl.scrollTop += item.top - box.top - 4
    else if (item.bottom > box.bottom) tocEl.scrollTop += item.bottom - box.bottom + 4
  })
}

/** 初始无滚动高亮时默认展开第一组，避免进来只见标题；用户手动收起后不强行恢复。 */
watch(
  () => tocGroups.value.length,
  (count) => {
    if (count > 0 && expandedGroups.value.length === 0 && activeSection.value === '') {
      expandedGroups.value = [tocGroups.value[0]!.label]
    }
  },
  { immediate: true }
)

function scrollToSection(id: string) {
  activeSection.value = id
  const el = document.getElementById(id)
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

/** 程序滚动期间忽略交叉观察，避免目录高亮被中间经过的分组抢走。 */
let locateLockUntil = 0
let flashTimer = 0

function locateSetting(hit: SearchHit) {
  activeSection.value = hit.sectionId
  const group = tocGroups.value.find((item) => item.sections.some((section) => section.id === hit.sectionId))
  if (group) expandGroup(group.label)
  locateLockUntil = Date.now() + 900
  nextTick(() => {
    const el = document.getElementById(hit.fieldId)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    document.querySelectorAll('.is-located').forEach((node) => node.classList.remove('is-located'))
    el.classList.add('is-located')
    window.clearTimeout(flashTimer)
    flashTimer = window.setTimeout(() => el.classList.remove('is-located'), 2400)
    ensureActiveItemVisible()
  })
}

let observer: IntersectionObserver | null = null

/** 监听各分组锚点进入可视区，高亮当前所在分组。 */
function setupObserver() {
  observer?.disconnect()
  const els = toc.value
    .map((item) => document.getElementById(item.id))
    .filter((el): el is HTMLElement => el != null)
  if (els.length === 0) return
  observer = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((e) => e.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
      if (visible.length > 0 && Date.now() >= locateLockUntil) {
        activeSection.value = (visible[0].target as HTMLElement).id
      }
    },
    { rootMargin: '-15% 0px -75% 0px', threshold: 0 }
  )
  for (const el of els) observer.observe(el)
}

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
  window.clearTimeout(flashTimer)
})

async function fetchAgents() {
  try {
    const data = await apiGet('/agents', { params: { includeDisabled: true } })
    agents.value = data || []
  } catch {
    // 失败保留上一次列表（拦截器已弹过错误条）：一次网络抖动不该清空下拉选项（OD-28）
    console.warn('[settings] agent 列表加载失败，保留现有选项')
  }
}

async function fetchModels() {
  // 文本与 decision 两路并行；任一失败只保留该路旧列表（拦截器已提示失败）
  const [textResult, decisionResult] = await Promise.allSettled([
    apiGet('/models/active'),
    apiGet('/models/active', { params: { modelType: 'decision' } })
  ])
  if (textResult.status === 'fulfilled') {
    models.value = textResult.value || []
  } else {
    console.warn('[settings] model 列表加载失败，保留现有选项')
  }
  if (decisionResult.status === 'fulfilled') {
    decisionModels.value = [...(decisionResult.value || [])].sort((a: any, b: any) =>
      String(a.name ?? '').localeCompare(String(b.name ?? ''), 'zh-CN')
    )
  } else {
    console.warn('[settings] decision model 列表加载失败，保留现有选项')
  }
}

async function fetchSettings() {
  loading.value = true
  try {
    const [{ data }] = await Promise.all([
      api.get('/system-settings'),
      fetchAgents(),
      fetchModels()
    ])
    settings.value = data || []
    settingsLoaded.value = true
    syncPlainModel()
    await nextTick(setupObserver)
  } catch { /* 拦截器已提示失败，吞掉避免误报页面异常 */ } finally {
    loading.value = false
  }
}

function agentLabel(agent: any) {
  const name = agent.isDefault ? `${agent.name}（默认）` : agent.name
  return agent.enabled === false ? `${name}（已停用）` : name
}

function modelLabel(model: any, key?: string | null) {
  if (modelSelectKeyType(key) === 'decision') {
    return model.modelId ? `${model.name}（${model.modelId}）` : model.name
  }
  return model.isDefault ? `${model.name}（默认）` : model.name
}

function hasUnsavedEdits(): boolean {
  if (pendingClearKeys.value.size > 0) return true
  for (const row of settings.value) {
    if (excludedFromCategoryCard(row.settingKey)) continue
    const current = plainModel[row.settingKey] ?? ''
    const baseline = row.isSecret === 1 ? '' : (row.value ?? '')
    if (current !== baseline) return true
  }
  return false
}

let firstActivation = true
onMounted(() => {
  void fetchSettings()
})

onActivated(() => {
  if (firstActivation) {
    firstActivation = false
    return
  }
  if (!hasUnsavedEdits()) {
    void fetchSettings()
    return
  }
  ElMessageBox.confirm('当前有未保存的修改，刷新将丢弃这些改动。', '未保存的修改', {
    confirmButtonText: '丢弃并刷新',
    cancelButtonText: '保留本地编辑',
    type: 'warning'
  })
    .then(() => {
      void fetchSettings()
    })
    .catch(() => {
      // 保留本地编辑，不覆盖 plainModel / pendingClearKeys
    })
})
</script>

<style scoped>
.card-header {
  display: flex;
  align-items: center;
  gap: 16px;
}

.card-heading {
  flex-shrink: 0;
}

.header-search {
  flex: 1;
  min-width: 220px;
  max-width: 420px;
  margin-left: auto;
}

.header-refresh {
  flex-shrink: 0;
}

.card-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--mao-ink);
}

.card-hint {
  margin-top: 4px;
  font-size: 13px;
  color: var(--mao-muted);
}

.settings-layout {
  display: grid;
  grid-template-columns: 168px minmax(0, 1fr);
  column-gap: 24px;
  align-items: start;
}

/* Element Plus 卡片默认 overflow: hidden / body auto，会把 sticky 目录关在卡片内使其失效；
   本页放开这两层，让 .toc 相对真正的页面滚动容器 .layout-content 粘滞 */
.page-card {
  overflow: visible;
}

.page-card > :deep(.el-card__header),
.page-card > :deep(.el-card__body) {
  overflow: visible;
}

.toc {
  position: sticky;
  top: 12px;
  width: 168px;
  max-height: calc(100vh - 200px);
  overflow-y: auto;
}

.toc-title {
  font-size: 12px;
  color: var(--mao-muted);
  margin-bottom: 8px;
  letter-spacing: 0.5px;
}

/* 分组目录：默认只显示分组标题行，展开的组内条目挂在分组自己的导轨线上，边界清晰 */
.toc-list {
  display: flex;
  flex-direction: column;
}

.toc-group + .toc-group {
  margin-top: 4px;
  border-top: 1px solid var(--mao-border);
  padding-top: 4px;
}

.toc-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--mao-ink);
  cursor: pointer;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  transition: background 0.15s;
}

.toc-group-header:hover {
  background: var(--mao-accent-bg);
}

.toc-chevron {
  font-size: 10px;
  color: var(--mao-muted);
  flex-shrink: 0;
  transition: transform 0.15s;
}

.toc-group-header.expanded .toc-chevron {
  transform: rotate(90deg);
}

.toc-group-items {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 2px 0 2px 13px;
  padding-left: 8px;
  border-left: 1px solid var(--mao-border);
}

.toc-item {
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--mao-muted);
  cursor: pointer;
  line-height: 1.5;
  transition: color 0.15s, background 0.15s;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.toc-item:hover {
  color: var(--mao-ink);
  background: var(--mao-accent-bg);
}

.toc-item.active {
  color: var(--mao-accent);
  background: var(--mao-accent-bg);
  font-weight: 600;
}

.settings-content {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.settings-content :deep(.setting-field) {
  scroll-margin-top: 16px;
  border-radius: 8px;
}

.settings-content :deep(.is-located) {
  outline: 2px solid var(--mao-accent);
  outline-offset: 3px;
  border-radius: 8px;
}

.setting-section {
  scroll-margin-top: 12px;
}

.integration-tip {
  border-radius: 8px;
}

/* 分类卡片：与 IntegrationConfigPanel 的 group-card 同款风格 */
.group-card {
  border-radius: 10px;
}

.group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.group-actions {
  display: flex;
  gap: 8px;
}

.group-title {
  font-weight: 600;
  font-size: 14px;
  color: var(--mao-ink);
}

.group-form :deep(.el-form-item) {
  margin-bottom: 16px;
}

.group-form :deep(.setting-field:last-child .el-form-item) {
  margin-bottom: 0;
}

.field-hint {
  font-size: 12px;
  color: var(--mao-muted);
  line-height: 1.4;
  margin-top: 2px;
}

.field-error {
  font-size: 12px;
  color: var(--el-color-danger);
  line-height: 1.4;
  margin-top: 2px;
}

.field-readonly {
  font-size: 14px;
  color: var(--mao-ink);
  padding: 6px 0;
}

@media (max-width: 768px) {
  .card-header {
    flex-wrap: wrap;
  }

  .header-search {
    order: 3;
    flex: 1 1 100%;
    max-width: none;
    margin-left: 0;
  }

  .header-refresh {
    margin-left: auto;
  }

  .settings-layout {
    grid-template-columns: 1fr;
    row-gap: 16px;
  }

  .toc {
    position: static;
    width: 100%;
    max-height: none;
  }

  .toc-list {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 6px;
  }

  /* 分组容器不占布局，让标题行与展开的条目在 chip 流里自然换行 */
  .toc-group {
    display: contents;
  }

  .toc-group + .toc-group {
    margin-top: 0;
    border-top: none;
    padding-top: 0;
  }

  .toc-group-items {
    flex-direction: row;
    flex-wrap: wrap;
    margin: 0 0 0 8px;
    padding-left: 0;
    border-left: none;
    gap: 4px;
  }
}
</style>
