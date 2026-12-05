### 前端（桌面 / Web / 安卓）

- **修复安卓返回手势接管未生效（0.0.541 引入）**：壳内原生 bridge 的 `BackNav.addListener` 是同步返回 `{ remove }` 对象（非 Promise，见 JSExport 生成的插件 API），前端按 npm 版 core 的 Promise 写法调用 `.then()`，同步 TypeError 被 catch 吞掉——监听未注册、`setEnabled` 未置位，返回手势仍走原生兜底直接退后台。改为 `Promise.resolve` 兼容「同步对象 / Promise」两种形态；e2e 伪插件同步改为壳内真实形态，防止这类回归。修好后抽屉展开时返回逐层回退列表、抽屉收起时退后台保活当前会话（0.0.541 的目标行为）。
