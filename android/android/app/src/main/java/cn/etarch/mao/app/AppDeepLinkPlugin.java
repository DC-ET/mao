package cn.etarch.mao.app;

import android.content.Intent;
import android.net.Uri;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 会话深链插件（技术方案 2026-12-26 §4.5）：把 mao://tasks/{sessionId} 交给前端打开指定会话。
 *
 * 冷启动与热启动都会走到 {@link #handleOnNewIntent(Intent)}：Capacitor 7.6.8 的 BridgeActivity.load()
 * 在 onCreate 末尾自己调 onNewIntent(getIntent())，Bridge.onNewIntent 再分发给各插件，所以
 * MainActivity 只需注册本插件，不必覆写 onNewIntent 或另递启动意图（那样冷启动会投递两次）。
 *
 * 事件用 retainUntilConsumed=true：页面还没注册监听（冷启动 / 整页重载间隙）时由 Bridge 保留，
 * addListener 时补发；已有监听则立即送达。这是 Capacitor 为「事件先于监听到达」提供的内建机制，
 * 不需要自写暂存 / 拉取。页面整页重载时 Bridge.reset() 会先清空监听，间隙里到达的链接同样被保留。
 *
 * 契约只认 mao://tasks/{id}：mao://return（登录回跳）等其余链接不命中，行为与现状一致（只回到前台）。
 * 前端通过 window.Capacitor.Plugins.AppDeepLink 访问（Capacitor 7 原生注入 runtime，无需额外 npm 依赖）。
 */
@CapacitorPlugin(name = "AppDeepLink")
public class AppDeepLinkPlugin extends Plugin {

    /** 与 desktop/electron/appDeepLink.cjs、desktop/src/utils/appDeepLink.ts 字面相同 */
    private static final Pattern SESSION_LINK = Pattern.compile("^mao://tasks/([1-9][0-9]{0,15})$");

    /** 冷启动（onCreate → onNewIntent(getIntent())）与热启动（onNewIntent）共用。 */
    @Override
    protected void handleOnNewIntent(Intent intent) {
        String sessionId = parseSessionId(intent);
        if (sessionId == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("sessionId", sessionId);
        notifyListeners("openSession", data, true);
    }

    /**
     * 对链接原串跑契约正则。
     * 不用 getPathSegments() 逐段判定：Android 的 Uri 解析会吞掉尾斜杠、对 scheme / host 做大小写归一，
     * 三端结果会漂移。
     */
    static String parseSessionId(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) {
            return null;
        }
        Uri data = intent.getData();
        if (data == null) {
            return null;
        }
        Matcher matcher = SESSION_LINK.matcher(data.toString());
        return matcher.matches() ? matcher.group(1) : null;
    }
}
