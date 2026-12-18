# AntigravityRegionFix

**简体中文** | [English](README.en.md)

绕过 Antigravity 客户端的「Sorry, this account is ineligible to use Antigravity / not available in your location」页面。

Windows / Antigravity 2.x 桌面客户端补丁，已实测 **2.36.0**、**2.40.0** 与 **2.41.1**。

> **免责声明**：本项目是基于客户端行为的本地技术研究，不含任何账号、凭据或服务端绕过。它只修正客户端对 `loadCodeAssist` 响应的解析判定，不改变 Google 的额度、订阅或服务端权限。请自行确认所在地区的法律法规与 Google 服务条款，风险自负。脚本不联网上传任何数据。

> **出处**：本项目源自 [pppopipupu/AntigravityRegionFix](https://github.com/pppopipupu/AntigravityRegionFix) —— 主脚本同名、28888 本地代理、`dist/patchProxy.js` 注入方式（`require("./patchProxy")`）与 `app-src`/`app.asar.bak` 命名均沿用其设计。我们在其上重写了打包与自检逻辑、补了 `--verify` 体检，并适配了 2.40.0 的 asar 结构变化（见 [§10](#10-与上游版本的差异)）。
>
> 上游仓库目前未附许可证文件。本仓库以 MIT 发布**仅指本仓库新增与重写的部分**；如原作者对任何内容有异议，请提 Issue，我们会立即调整或下线。

---

## 1. 现象

登录 Google 账号后，客户端停在黑色页面：

```
Sorry, this account is ineligible to use Antigravity
Your current account is not eligible for Antigravity,
because it is not currently available in your location.
```

点「Continue with different account」换号无效，挂代理无效。

---

## 2. 为什么这是客户端判定问题（实测证据）

用本仓库的代理拦下语言服务器发往 `daily-cloudcode-pa.googleapis.com` 的 `loadCodeAssist` 请求，**HTTP 200**，响应体（gzip 解压后）关键字段如下：

```json
{
  "currentTier": { "id": "standard-tier", "name": "Antigravity", "...": "..." },
  "allowedTiers": [ { "id": "standard-tier", "isDefault": true } ],
  "cloudaicompanionProject": "aicode-consumers",
  "ineligibleTiers": [
    { "reasonCode": "UNSUPPORTED_LOCATION", "tierId": "free-tier", "tierName": "Antigravity" }
  ],
  "paidTier": { "id": "g1-pro-tier", "name": "Google AI Pro" }
}
```

三条结论：

1. 被地区拦截的**只有 `free-tier`**（免费档）；
2. 付费档 `standard-tier` 出现在 `allowedTiers` 里且是默认档，**服务端并未禁止该账号使用**；
3. 状态码是 **200**，不是 403/400 —— 任何「把 403 改成 200」的做法都打不中。

客户端拿到这份 JSON 后，因为 `ineligibleTiers` 非空，直接走不合格分支并把档位置空。语言服务器日志可以对照：

| 时刻 | 日志 |
| --- | --- |
| 打补丁前 | `[auth-status] reason=ineligible rpc=get_auth_status valid=false` |
| 打补丁后 | `[auth-status] rpc=get_auth_status valid=true` |

所以修复点是：**让客户端看不到那条 `ineligibleTiers` 记录**。

---

## 3. 工作原理

```
Antigravity.exe
   └─ language_server.exe  --cloud_code_endpoint http://127.0.0.1:28888
            │
            ├─→ 127.0.0.1:28888（本机代理，本脚本注入）
            │        └─→ daily-cloudcode-pa.googleapis.com   ← 只在这一层改写 loadCodeAssist
            │
            └─→ generativelanguage.googleapis.com           ← 不受影响，直连
```

脚本对 `resources/app.asar` 做四处最小改动：

| 位置 | 改动 |
| --- | --- |
| `dist/lsDefaults.js` | `LS_CLOUD_CODE_ENDPOINT` 指向 `http://127.0.0.1:28888` |
| `dist/main.js` | 第 2 行插入 `require("./patchProxy")`（早于单实例锁） |
| `dist/patchProxy.js` | 新增：本地代理，只改写请求路径为 `loadCodeAssist` 的 HTTP 200 JSON 响应；其余路径、状态码、内容类型与流式响应原样透传 |
| `dist/regionfix-config.json` | 新增：保存 `rewrite` 策略与端点模式（`ccpa`/`both`） |

脚本不注入任何页面/preload 钩子，也不修改认证或用户字段。其余未打包（`unpacked`）条目、以及 asar 内全部业务代码保持原样。未打包条目数随版本变化（2.36.0 为 377 条、2.40.0 为 378 条），脚本重打包后会断言条目数与原版一致，并逐字节验证所有未打包文件未被改动；不一致就中止并保留原 `app.asar`。

本地代理还会对 `GET`/`HEAD` 与只读 RPC 的 `POST`（`loadCodeAssist`、`fetchUserInfo`、`listExperiments`、`fetchAvailableModels`、`retrieveUserQuotaSummary`）在网络传输错误（例如代理/TUN 链路重置 TLS 握手时的 `ECONNRESET`）时重试：最多 3 次尝试、间隔 250 ms。非只读 `POST` 不会重放，HTTP 错误状态码原样透传而不重试。

---

## 4. 使用

**要求**：Windows、Node.js ≥ 22.12（`@electron/asar` 4.x 的要求）、Antigravity 已安装并可正常登录。打包依赖已在 `package.json` / `package-lock.json` 中精确锁定，请在脚本目录执行一次 `npm ci` 完成安装；脚本不会在运行期下载依赖。

```bat
:: 1. 在脚本目录安装锁定版本的打包依赖（仅这一步需要联网）
npm ci

:: 2. 完全退出 Antigravity（含托盘图标），确认任务管理器里没有 Antigravity.exe / language_server.exe
:: 3. 在脚本目录执行
node patch-antigravity.js

:: 4. 启动 Antigravity 并登录 —— 正常情况下直接进入工作区
```

脚本会自动定位 `%LOCALAPPDATA%\Programs\antigravity\resources`；装在别处时用 `--resources-path` 指定。

脚本按**自身所在目录**查找配套模块 `regionfix-proxy.js`，所以可以从任意目录用绝对路径调用，例如 `node D:\tools\antigravity-regionfix\patch-antigravity.js`。

已实测版本：**Antigravity 2.36.0 / 2.40.0 / 2.41.1（Windows x64）**。2.36.0 与 2.40.0 完整跑过「打补丁 → 启动 → `get_auth_status valid=true`」；2.41.1 完整跑过「打补丁 → 启动 → language_server 走本地 28888 代理 → 请求返回 200 → 正常登录」。

### 参数

| 参数 | 说明 |
| --- | --- |
| `--resources-path <dir>` | 客户端 `resources` 目录 |
| `--endpoints=ccpa` | 默认。只重定向 `cloud_code_endpoint`（实测可用，改动最小） |
| `--endpoints=both` | 同时重定向 `api_server_url` 到 28889（未做端到端验证） |
| `--rewrite=v1` | 默认。删掉 `ineligibleTiers` |
| `--rewrite=v2` | 再把当前档位换成不需要自备 GCP 项目的 `free-tier`（v1 无效时试） |
| `--rewrite=off` | 纯直通 + 记录日志，不改上游响应（仅取证） |
| `--verify` | 只体检，不改文件 |
| `--rollback` | 用 `app.asar.bak` 还原 |
| `--help` | 帮助 |

### 体检与回滚

```bat
node patch-antigravity.js --verify
node patch-antigravity.js --rollback
```

`--verify` 会打印当前端点、注入状态、改写策略、备份情况、补丁状态与进程状态。只有状态健康或确认为原版时退出码为 `0`；清单/状态未知、存在未完成事务或进程状态无法确认时退出码为 `2`。客户端升级替换 asar 后，旧备份会被归档并为新版本创建新备份；清单哈希不一致时脚本拒绝复用备份。

---

## 5. 日志

默认写入 `%APPDATA%\Antigravity\logs\regionfix-proxy.log`（单文件超过 8MB 自动轮转 `.1`）。日志异步写入，不阻塞 Electron 主进程。

- 默认：只记录请求/响应元数据（方法、去掉查询串的路径、状态码、字节数、耗时），不记录请求头和正文。
- `AGY_REGIONFIX_LOG_BODY=1`：额外记录截断后的请求/改写正文预览；正文可能含敏感数据，仅在排查问题时开启。
- `dir=rewrite`：发生改写时记录改写前后的大小与结果。
- `dir=rewrite-limit` / `dir=upstream-error` / `dir=upstream-timeout` / `dir=res-error`：明确记录失败。

默认模式不记录任何请求头；开启正文日志时也只附加正文预览。

---

## 6. 常见问题

**Q：补丁打完了，还是显示地区限制页？**
先 `--verify` 看「改写策略」是否为 `v1`；再试 `--rewrite=v2` 重打。仍然不行说明该版本把判定搬到了别处（例如服务端签名或另一个 RPC），需要重新抓 `regionfix-proxy.log` 分析。

**Q：打完补丁启动白屏 / 崩溃？**
先 `--rollback` 还原，再把日志发出来。脚本通过带事务日志的替换流程更新 `app.asar`，失败会恢复原版。

**Q：提示端口 28888 被占用？**
还有 Antigravity 或上一次的 `language_server.exe` 在跑。全部结束后重试；代理自身遇到端口占用只记录日志、不会让客户端崩掉。默认只监听 28888（`--endpoints=ccpa`）；`--endpoints=both` 才会同时监听 28889。

**Q：客户端升级后失效了？**
升级会换掉 `app.asar`，补丁随之消失。重新执行一次 `node patch-antigravity.js` 即可（备份绑定客户端版本与 SHA-256 清单，旧备份会另存，不会拿旧版本覆盖新版本）。

**Q：会动我的账号或额度吗？**
不会。脚本只改客户端本地文件；登录、配额、订阅仍由 Google 服务端决定。本脚本不解决「账号本身没有可用额度」的问题。

---

## 7. 文件

```
patch-antigravity.js   打补丁 / 体检 / 回滚（需与下面的模块同目录）
regionfix-proxy.js     运行时代理，会被复制进 app.asar 的 dist/patchProxy.js
package.json           精确锁定的打包依赖（@electron/asar）
package-lock.json      含完整性哈希的完整依赖树
README.md              中文说明（仓库首页）
README.en.md           英文说明
README.zh-CN.md        中文说明的旧链接跳转页
LICENSE                MIT 许可证
```

脚本的运行时输出为中文；`--help` 同时提供中英双语两段帮助。

---

## 8. 已知边界

- 只对「地区判定写在 `loadCodeAssist` 响应里」的版本有效；若 Google 改变判定位置，需要重新分析。
- 不解除任何服务端配额；免费档额度耗尽、账号无订阅权限等情况本脚本无能为力。
- `--endpoints=both` 未做端到端验证，默认不用。
- 客户端每次自动更新都会覆盖补丁，需要重跑。
- 代理只改写 `loadCodeAssist` 的 HTTP 200 JSON 响应，不注入页面钩子，不修改认证/用户字段。
- 本版本仅为手动工具：不安装常驻监视器、计划任务或开机启动项，也不会在后台自动结束 Antigravity 或重打补丁；计划中的 `--watch` / `--auto` 模式不在本次发布范围内，客户端升级后请手动重新运行。

## 9. 许可证

MIT，见 [LICENSE](LICENSE)。

再次说明归属：上游 [pppopipupu/AntigravityRegionFix](https://github.com/pppopipupu/AntigravityRegionFix) 未附许可证文件，其原始代码的权利仍归原作者。本仓库的 MIT 声明覆盖我们新增与重写的部分（打包校验、体检、文档、代理模块实现），不构成对上游代码的再授权。

---

## 10. 与上游版本的差异

| 能力 | 上游版本 | 本仓库 |
| --- | --- | --- |
| 目标平台 | Windows / macOS / Linux | Windows（其他平台未验证，不声称支持） |
| Antigravity 2.40.0 | 未适配（asar 多出根级 `icon.ico`，重打包会丢未打包标记） | 已适配并实机验证 |
| Antigravity 2.41.1 | 未适配 | 已适配并实机验证（打补丁 → 启动 → 本地代理返回 200 → 正常登录） |
| 重打包自检 | 无 | 断言未打包条目数、端点、注入点必须与原版一致，不一致就中止并保留原 `app.asar` |
| 备份策略 | 单个 `app.asar.bak` | 绑定客户端版本与 SHA-256 清单；损坏或不匹配的备份会阻止打补丁/回滚 |
| 体检 | 无 | `--verify` 打印端点、注入状态、策略、备份、补丁状态、进程状态 |
| 改写策略 | 固定一套 | `--rewrite=v1/v2/off`，`v1` 默认 |
| 事务安全 | 原地覆盖 | 隔离暂存、事务日志提交、未完成事务自动恢复 |
| 取证日志 | 无 | 默认只记元数据；正文预览需 `AGY_REGIONFIX_LOG_BODY=1` |
| 失效时定位 | 只能看界面 | 日志能区分「HTTP 状态变了」「判定搬到别的 RPC」「客户端没走代理」 |

一句话：**上游是能跑通的 PoC，这一版把「跑不通时怎么判断」和「换版本后怎么不出错」补上了。**
