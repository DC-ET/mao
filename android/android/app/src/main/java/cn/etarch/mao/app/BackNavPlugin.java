package cn.etarch.mao.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 返回手势 / 返回键的 Web 接管桥（2026-12-05 反馈）：
 * - 前端在移动断点下左侧任务抽屉展开时调用 setDrawerOpen({ open: true })；
 * - MainActivity 收到系统返回时若 drawerOpen 为真，改发 backButton 事件给 JS，
 *   由前端在任务面板内逐层回退（分组详情 → 工作区列表 → 收抽屉，与面板 Esc 链一致）；
 * - 抽屉收起 / 旧版 Web 未置位时不接管，原生走 WebView 历史回退或退后台（双向兼容）。
 *
 * 前端通过 window.Capacitor.Plugins.BackNav 访问（Capacitor 7 原生注入 runtime，无需额外 npm 依赖）。
 */
@CapacitorPlugin(name = "BackNav")
public class BackNavPlugin extends Plugin {

    /** 左侧任务抽屉是否展开（移动断点）；仅该状态下系统返回交给 JS 接管 */
    private volatile boolean drawerOpen = false;

    @PluginMethod
    public void setDrawerOpen(PluginCall call) {
        drawerOpen = call.getBoolean("open", false);
        call.resolve();
    }

    public boolean isDrawerOpen() {
        return drawerOpen;
    }

    /** MainActivity 在系统返回时调用：通知已注册的前端监听器 */
    public void fireBackButton() {
        notifyListeners("backButton", new JSObject());
    }
}
