package cn.etarch.mao.app;

import android.webkit.WebView;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 返回手势 / 返回键的 Web 接管桥（2026-12-05 反馈）：
 * - 前端（TaskIndexPanel）挂载于会话页时 setEnabled({ enabled: true }) 并注册 backButton 监听；
 * - MainActivity 收到系统返回时若已启用，转发 backButton 给 JS，由前端决策：
 *   抽屉展开 → 面板内逐层回退（与面板 Esc 链一致）；停在会话页底层 → minimize() 退后台（对话不切换）；
 * - 未启用（设置页等其他路由 / 旧版 Web / 页面重载间隙）走原生默认：WebView 历史回退或退后台。
 *
 * 前端通过 window.Capacitor.Plugins.BackNav 访问（Capacitor 7 原生注入 runtime，无需额外 npm 依赖）。
 */
@CapacitorPlugin(name = "BackNav")
public class BackNavPlugin extends Plugin {

    /** 前端是否已接管返回（会话页面板挂载期间为 true） */
    private volatile boolean webEnabled = false;

    @PluginMethod
    public void setEnabled(PluginCall call) {
        webEnabled = call.getBoolean("enabled", false);
        call.resolve();
    }

    /** 页面即将整页重载时由 MainActivity 调用：旧 JS 即将失效，先收回接管权（新页面挂载后重新置位） */
    public void resetEnabled() {
        webEnabled = false;
    }

    public boolean isWebEnabled() {
        return webEnabled;
    }

    /** MainActivity 在系统返回时调用：通知已注册的前端监听器 */
    public void fireBackButton() {
        notifyListeners("backButton", new JSObject());
    }

    /** 原生默认返回：WebView 有历史则回退上一页，否则退到后台（与未启用时 MainActivity 的兜底一致）。 */
    @PluginMethod
    public void defaultBack(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null && webView.canGoBack()) {
                webView.goBack();
            } else if (getActivity() != null) {
                getActivity().moveTaskToBack(true);
            }
            call.resolve();
        });
    }

    /** 退到后台（singleTask 保活）：当前会话与页面状态原样保留，重开无需冷启动。 */
    @PluginMethod
    public void minimize(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (getActivity() != null) {
                getActivity().moveTaskToBack(true);
            }
            call.resolve();
        });
    }
}
