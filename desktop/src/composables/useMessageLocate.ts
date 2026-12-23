import { nextTick, onMounted, onUnmounted, ref, watch, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { fetchSessionMessagePage } from '../api/session-messages'
import { useSessionStore } from '../stores/session';
import { mapCompactionEvents, mapMessagesWithFileChanges } from '../utils/chatMessage';
import { scrollElementToMessage } from '../components/search/search-highlight';

export const LOCATE_FLASH_KEY = Symbol('locateFlash');

export interface LocatedMessagePage {
  messages?: Array<Record<string, unknown>>;
  hasMore?: boolean;
  nextBeforeMessageId?: number | null;
  hasNewer?: boolean;
  nextAfterMessageId?: number | null;
  compactionEvents?: Array<Record<string, unknown>>;
}

export function newestUserMessageId(messages: Array<{ id?: string; role?: string }>): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && messages[i].id) return String(messages[i].id);
  }
  return null;
}

/**
 * 只有 locateSessionId 等于本面板会话时才消费定位参数。
 * 消息已在列表里则只滚动；否则用 aroundMessageId 整表替换，不用尾部合并。
 */
export function useMessageLocate(options: {
  sessionId: () => string | null | undefined;
  container: Ref<HTMLElement | undefined | null>;
  /** 定位前回调：跳到某条历史消息属于「显式暂停跟随」，避免后续内容增长把视野拽回底部 */
  onLocate?: () => void;
  /** 滚到命中消息之后：静默把视口下方的后续轮次补上 */
  afterLocate?: () => void;
}) {
  const route = useRoute();
  const router = useRouter();
  const sessionStore = useSessionStore();
  const flashId = ref<string | null>(null);
  let flashTimer: number | null = null;
  let consuming = false;

  function flash(messageId: string) {
    options.onLocate?.()
    flashId.value = messageId;
    if (flashTimer != null) window.clearTimeout(flashTimer);
    flashTimer = window.setTimeout(() => {
      if (flashId.value === messageId) flashId.value = null;
    }, 2000);
    void nextTick(() => {
      scrollElementToMessage(options.container.value, messageId);
      requestAnimationFrame(() => options.afterLocate?.());
    });
  }

  async function consume() {
    const messageId = route.query.locateMessageId;
    const locateSessionId = route.query.locateSessionId;
    const current = options.sessionId();
    if (typeof messageId !== 'string' || messageId === '' || typeof locateSessionId !== 'string') return;
    if (current == null || locateSessionId !== String(current)) return;
    if (consuming) return;
    consuming = true;
    const query = { ...route.query };
    delete query.locateMessageId;
    delete query.locateSessionId;
    try {
      await router.replace({ path: route.path, query });
      const existing = sessionStore.getMessages(current).some((message) => String(message.id) === messageId);
      if (existing) {
        flash(messageId);
        return;
      }
      const { data } = await fetchSessionMessagePage(
        locateSessionId,
        { aroundMessageId: messageId, roundLimit: 5 },
        { skipErrorToast: true },
      );
      const page = (data ?? {}) as LocatedMessagePage;
      const { messages, allChanges } = mapMessagesWithFileChanges(page.messages ?? []);
      const hasNewer = page.hasNewer === true;
      sessionStore.setHistoryAnchored(current, hasNewer);
      sessionStore.setMessages(current, messages);
      sessionStore.setFileChanges(current, allChanges);
      if (Array.isArray(page.compactionEvents)) {
        sessionStore.setCompactionEvents(current, mapCompactionEvents(page.compactionEvents));
      }
      sessionStore.setMessagePageState(
        current,
        page.hasMore === true,
        page.nextBeforeMessageId != null ? String(page.nextBeforeMessageId) : null,
      );
      sessionStore.setMessageNewerState(
        current,
        hasNewer,
        hasNewer
          ? (page.nextAfterMessageId != null ? String(page.nextAfterMessageId) : newestUserMessageId(messages))
          : null,
      );
      flash(messageId);
    } catch {
      // 定位失败时留在当前列表，不把错误当成搜索失败
    } finally {
      consuming = false;
    }
  }

  watch(
    () => [route.query.locateMessageId, route.query.locateSessionId, options.sessionId()] as const,
    () => { void consume(); },
  );
  onMounted(() => { void consume(); });
  onUnmounted(() => {
    if (flashTimer != null) window.clearTimeout(flashTimer);
  });

  // flash 一并暴露：吸顶问题条等面板内定位与全局搜索跳转同构（onLocate → pauseFollow + nextTick 滚动 + 2s 自清），
  // 勿在调用侧重造定时器
  return { flashId, flash };
}
