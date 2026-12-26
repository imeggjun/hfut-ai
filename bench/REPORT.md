# HFUT AI 项目 Review 与小样本模型基准报告

日期：2026-12-26（北京时间）
审阅对象：`/Users/lee/Codex/nomal/hfut-webvpn`（`package.json` 版本 **0.2.0**，无 `.git`）
实测环境：macOS arm64、Node.js 22、Google Chrome；本地代理 `127.0.0.1:8787`

> 重要前提：审阅目录是 0.2.0，但评测时正在运行的守护进程是 **0.2.1**，来自
> `/Users/lee/devops/dsh/nomal/hfut-webvpn`（PID 17569，01:24 启动，`loggedIn: true`）。
> 因此「代码 Review」针对 0.2.0 副本；「模型实测」通过正在运行的 0.2.1 代理访问学校真实平台。
> 两者差异本身也是本次 Review 的发现之一。

> **后续更新（2026-12-26）**：唯一维护基线已统一为
> `/Users/lee/devops/dsh/nomal/hfut-webvpn`，并同步到原审阅目录的普通副本；当前版本 **0.2.5**。
> 0.2.1 已修复 P1-1（登录后自动收起窗口并转后台无窗口运行）；0.2.2 进一步修复
> 「手动关闭登录窗口后仍被等待循环或轮询请求反复拉起」的问题：关闭后暂停自动弹窗，
> 只有显式点击登录/切换窗口才重新打开；0.2.3 修复残留 Chrome 占用 Profile 导致后续启动退出、
> 端口文件丢失后无法重连的问题，并让 `http://127.0.0.1:8787/login` 自动唤起专用登录窗口。
> 0.2.4 增加模型列表请求并发合并、瞬时 401/网络失败重试与最近成功列表兜底，并让额度接口连续 403 后退避 5 分钟。
> 0.2.5 过滤 `sk-`/`pk-`/`rk-` 形态及与当前 API Key 相同的模型 ID，并清理了 Magpie 配置/缓存中历史误存的密钥型模型条目。
> P1-2（额度接口 403）与 P1-3（流式偶发截断）属于平台侧或独立问题，
> 本次未改动；模型评测分数来自 0.2.0/0.2.1 时期，结论不变。

---

## 一、结论先行

1. **项目整体架构清晰、安全边界设计得好**：只监听 `127.0.0.1`、校验 Host/Origin、不导出 Cookie、
   不读 Keychain、日志不记请求头/查询串/响应体、网关加密参数只放内存。`npm test` 14/14 通过，
   本地模拟端到端主流程通过。
2. **0.2.0 存在可复现的真实缺陷**：`npm run test:e2e` 的窗口模式测试稳定失败
   （`window-mode-e2e.mjs:251`，401 !== 200）。浏览器关闭后 0.2.0 清掉了内存中的网关 key/iv，
   下一次请求被当作未登录并触发重新登录。0.2.1 的改动表明该问题已被修复。
3. **额度/用量功能在当前真实环境不可用**：`node bin/hfut-ai.mjs usage` 返回 401（CLI 根本不发 API Key）；
   带 Key 调 `/v2/billing/me` 又返回 **403 `API key does not have permission to access management features`**。
   README 中「额度卡片会显示」与 `usage` 命令的可用性目前不成立，BENCHMARK.md 也承认 0.2.0 的额度卡片
   尚未在真实环境复测。
4. **流式响应偶发正文截断，非流式稳定**：试跑中 GLM-5.3 与 GLM-5.3-Flash 的流式 JSON 都缺失末尾
   `"}]}` 且无 finish_reason/usage；同一批请求改用非流式后四个模型均 100% 返回完整正文和 usage。
   结构化输出建议用非流式，或在客户端做「无 finish_reason / 无 `[DONE]`」完整性重试。
5. **小样本评测（36 题 × 4 模型）**：主轮 `max_tokens=8192` 原始自动评分为
   DeepSeek 33/36、GLM-5.3-Flash 30/36、Qwen3.8-Flash 29/36、GLM-5.3 27/36。
   但失败项里混有 **题目标签错误**、**8192 截断** 与 **上游超时**，不能直接当作能力排名。
   人工审计标签并复测截断题后，**DeepSeek-V4.1-Flash 在 34 道有效题上全对**；
   GLM-5.3 默认 max 思考档在平台输出上限内频繁截断，但 `reasoning_effort=low` 可大幅缓解；
   Qwen3.8-Flash 答完的题准确率高，但有 3 道 GPQA 在 240s 内未返回。
6. **官方分数不能直接对照**：四个模型的官方模型卡主要公布的是 **Agent / 工具调用 / 长上下文 harness**
   成绩（Terminal-Bench、DeepSWE、HLE w/ tools、GDPval 等），普通聊天 API 无法用几十万 token 复现；
   官方静态基准只有少数可对齐（主要是 GPQA Diamond），且样本量 7 题时单题就是 14.3 个百分点，
   只能做方向性核对，不能下统计显著的结论。

---

## 二、项目 Review

### 2.1 已验证通过的部分

| 检查 | 结果 | 说明 |
| --- | --- | --- |
| `npm test` | **14/14 通过** | Wengine URL 转换、目标拼接、额度报告解析、Magpie 插件钩子、代理同源校验、源码隐私检查 |
| `node test/mock-e2e.mjs` | **通过** | 本地模拟网关的登录、SSE、gzip、重启复用、过期重登、日志脱敏、stop 清理等 13 项检查 |
| 真实平台连通 | **通过** | `GET /v1/models` 返回 4 个模型：DeepSeek-V4.1-Flash、GLM-5.3、GLM-5.3-Flash、Qwen3.8-Flash |
| 真实推理 | **通过** | 四模型非流式均正常返回正文与 usage（约 0.4–2s 的短问答） |

### 2.2 问题清单（按优先级）

#### P1-1：0.2.0 浏览器断连后自动恢复失败，下一次请求 401（已复现）

- 位置：`src/session.mjs:218-230`（`disconnected` 清空 `gatewayKey/gatewayIv`）、`src/session.mjs:499-516`
  （`getGatewayKeys` 抛 `wengine_keys_missing`）、`src/proxy.mjs:320-323`（捕获后 `markAuthRequired` + 弹登录）、
  `test/window-mode-e2e.mjs:246-252`（断言 200）。
- 复现：`npm run test:e2e` 的 `window-mode-e2e.mjs` 连续 2 次在 `[4]` 之后失败：
  `AssertionError: 401 !== 200`。场景是可见窗口模式关闭 Chrome 后，代理应自动恢复后台无窗口模式；
  实际因内存 key/iv 被清空且 `authState.ok` 仍为 true，下一请求直接走 `wengine_keys_missing` → 401。
- 对比：`/Users/lee/devops/dsh/nomal/hfut-webvpn` 的 0.2.1 已增加 `_waitForCdpClose`、真实 headless 检测、
  `switching` 状态等改动（`git show --stat 7817665`），针对的正是这类模式切换/断连问题。
- 建议：以 0.2.1 为基线同步；为「浏览器被手动关闭/崩溃」补回归测试，并在断连时不要清空可复用的登录态，
  或自动重启 headless 后再判断登录。

#### P1-2：额度/用量读取在当前真实环境不可用

- 位置：`bin/hfut-ai.mjs:111-124`（`fetchLocalJson` 只发送 `accept`，**不带 Authorization**）、
  `bin/hfut-ai.mjs:301-322`（`usage` 调 `/v2/billing/me`、`/v2/billing/me/usage-overview?days=30`、`/v2/my-models?page=-1`）；
  `src/magpie-plugin.mjs:264-310`（先不带 Key，401 后带 Key 重试）、`src/magpie-plugin.mjs:471-474`。
- 实测（2026-12-26，真实登录 + Magpie 中现有 Key）：
  - `node bin/hfut-ai.mjs usage` → `本地代理返回 HTTP 401`
  - `curl /v2/billing/me`（无 Authorization）→ `401 Invalid authentication credentials`
  - 同上（`Authorization: Bearer <AI4S Key>`）→ `403 API key does not have permission to access management features`
- 影响：README 的「今日 Token / 近 30 天 / 分模型用量」卡片和 `usage` 命令目前均不可用；
  `platform.mjs` 的解析逻辑只有单元测试（mock 数据），没有真实接口集成测试，所以测试全绿掩盖了接口权限问题。
- 建议：先确认平台管理接口要求的凭据类型（是否要管理 Key、额外 scope 或仅浏览器会话）；
  若需要 Key，CLI 的 `fetchLocalJson` 应支持从环境变量/参数注入；在真实环境补一次集成测试，
  并在 README/BENCHMARK 中如实标注「受平台权限/接口变更影响可能不可用」。

#### P1-3：流式响应偶发正文截断（不仅是缺 usage）

- 位置：流式链路 `src/session.mjs:112-143`（页面 `fetch` 读取流并逐块回传）、`src/proxy.mjs` 透传；
  也可能是上游/网关行为，项目无法完全控制。
- 证据：4 道 `if-lite` 试跑（`stream:true`、`max_tokens:8192`）时，GLM-5.3 与 GLM-5.3-Flash 的 JSON
  均停在中途 `... "tags": ["AI", "工科", "合肥`（缺 `"}]}`），`finish_reason=null`、无 usage；
  随后用非流式复测四模型 2/2 均完整返回 JSON 与 usage；完整 36 题主评测（非流式）未出现正文截断。
- 影响：对 JSON、代码块、结构化输出等尾部敏感场景，流式调用会把「传输不完整」误当「模型答错」；
  本次试跑中 GLM 的 `if-json` 就直接因此判错。
- 建议：文档明确「需要完整结构化输出时优先 `stream:false`」；客户端对 `finish_reason===null` 或
  无 `[DONE]` 的结束做重试/补全（或至少向用户提示回答可能不完整）。

#### P2-1：长思考 / 高并发下浏览器进程异常，进行中的请求全部 502

- 实测：评测 Qwen GPQA 难题期间（3 个并发长请求 + 1 个探测请求在飞），02:10:42 守护日志出现 4 条
  `502 (page.evaluate: Target page, context or browser has been closed)`，4 个进行中请求同时失败。
  随后 0.2.1 自动恢复（`/__hfut/status` 仍为 `loggedIn:true, browserMode:headless`），新请求正常；
  但旧请求已经 502，客户端必须重试。Qwen 的 `gpqa-077/101/125` 在 240s 超时内未返回，属于同批次高负载/长请求问题。
- 建议：评测/批量调用降低并发（1–2）、为长请求设置合理超时与重试、关注 Chrome 内存/渲染进程日志；
  Magpie 侧对 502 的「浏览器已重启」情况给出明确可重试提示。

#### P2-2：版本漂移与文档不一致

- 现象：`/Users/lee/Codex/nomal/hfut-webvpn` 是 0.2.0 且不是 git 仓库；实际运行的是
  `/Users/lee/devops/dsh/nomal/hfut-webvpn` 的 0.2.1（git 干净，最新提交 `7817665 fix: auto-close login window and run proxy headless`）。
- `BENCHMARK.md` 写「0.2.0 `npm run test:e2e` 连续 3 次全部通过」，但本目录 0.2.0 实测稳定失败；
  `README.md` 也还是「登录成功后窗口停在平台页面」的旧行为描述，而 0.2.1 已改为自动关闭窗口、后台无头运行。
- 建议：明确唯一发布源，将 0.2.1 的修复和 README 同步回审阅目录；删除/归档重复工作副本，避免测试与运行版本错位。

#### P2-3：日额度重置时间可能按 UTC 而非北京时间计算

- 位置：`src/platform.mjs:36-44`。`dayWindow(usageDay)` 用 `new Date(`${usageDay}T00:00:00.000Z`)`
  把平台返回的 `YYYY-MM-DD` 当 UTC 零点，再 +24h 作为 `resetsAt`。
- 风险：若平台 `usage_day` 是北京时间的自然日，页面按本地时区展示的重置时间会变成次日 08:00，而不是 00:00。
  本次因额度接口不可用无法在真实数据上确认，属于代码层面的合理怀疑；建议按平台时区解析并补单测。

#### P3-1：模型元数据硬编码

- 位置：`src/magpie-plugin.mjs:327-348`。四个 `seedModels` 都写死 `context: 128000`、`output: 8192`、
  `tool_call: true`；`provider.models` 只在平台返回字段里有 `context_length/context_window/max_context_length`
  时才更新上下文，输出上限不变。
- 实测：平台可接受 `max_tokens: 16384`（GLM-5.3 复测时 `finish_reason=length`，`completion_tokens=16384`）；
  说明 8192 至少不是所有场景的硬上限。工具调用能力也未经真实函数调用验证。建议从平台元数据读取，
  取不到时在 UI/文档标注为保守默认。

#### P3-2：测试覆盖缺口

- 无 `hfut-ai usage` CLI 的集成测试、无真实 `/v2/billing/*` 权限/错误分支测试、无流式「正文完整性」回归、
  无浏览器进程崩溃后的 502 重试测试；隐私检查（`test/wengine.test.mjs`）只扫描 `bin/`、`src/`
  的少量关键字，能防明显回归但不能证明「没有读取 Cookie/Keychain」。

### 2.3 安全设计核对（正面）

- 代理只绑定 `127.0.0.1`（`server.listen(port, '127.0.0.1')`），拒绝 `--host`。
- `hostAllowed` 只允许 `127.0.0.1/localhost/[::1]`（含端口形式）；`corsOrigin` 只允许同端口 loopback Origin，
  其他网页发起的跨域请求 403。
- 转发前删除 `host/cookie/origin/referer/content-length` 及 hop-by-hop 头；`set-cookie` 不回传；
  日志只记方法、路径、状态码、耗时，不记查询串/头/响应体。
- 不读日常 Chrome 的 Cookie 数据库，不使用 Keychain，不自动填学校密码；API Key 只从请求头透传、不落盘；
  Wengine 的 key/iv 登录后从 `/user/info` 取得，仅保存在 Node 进程内存。

---

## 三、模型 Benchmark 方案

### 3.1 目标与取舍

在有限 token / 有限时间内回答三个问题：

1. 四个模型的**基础静态能力**（知识、推理、数学、代码、中文、格式遵循）是否有明显差距？
2. 我们的实测能否与**官方公布的分数**对上？对不上是模型差距还是口径/预算/平台问题？
3. 日常接入 Magpie / 本地代理时，应该怎么选模型、怎么设置参数？

因此没有复刻官方 Agent / 工具类大基准（单题就可能需要数万 token、工具环境、128k–1M 上下文，无法在「有限 token」内完成），
而是选择**可自动判分、来源公开、题量小但覆盖广**的 36 题：

| 类别 | 来源 | 题量 | 判分 | 能否对照官方 |
| --- | --- | --- | --- | --- |
| GPQA-Diamond | `fingertap/GPQA-Diamond`（官方 Diamond 的公开镜像，答案已与 `Wanfq/gpqa` 的 Correct Answer 字段逐题核对） | 8 | 选项字母精确匹配 | 可以（DS/Qwen；GLM-5.3 为二次引用；GLM-5.3-Flash 未公布） |
| MMLU-Pro | `TIGER-Lab/MMLU-Pro` test，8 个学科各取 1 题 | 8 | 选项字母精确匹配（A–J） | 仅 DS 有 base 5-shot 分数，口径不同 |
| C-Eval | `ceval/ceval-exam` test，6 个科目各取 1 题 | 6 | 选项字母精确匹配 | 仅 DS 有 base 5-shot 分数，口径不同 |
| MATH-500 | `HuggingFaceH4/MATH-500` test，4 题（level 2–5） | 4 | 最终答案规范化/数值比较 | 仅 DS 有 base 4-shot MATH 分数，口径不同 |
| HumanEval | `openai/human-eval`，6 题（0/22/32/53/89/114） | 6 | 提取代码块 + 官方单元测试本地执行 | 仅 DS 有 base 0-shot 分数，口径不同 |
| IF-lite（自建） | 自建 4 个可程序化检查的指令遵循任务：严格 JSON、恰好 20 个汉字、逐行小写列表、`<ans>` 标签 | 4 | 规则检查 | 无官方对应（Qwen 的 IFBench 不可直接对照） |

**抽样与可复现性**：所有题目的索引/科目固定，原始题面、标准答案、测试代码保存在 `bench/dataset.json`。
数据集来源与官方分数来源记录在 `bench/official-scores.json`。

### 3.2 运行参数

- 模型：`DeepSeek-V4.1-Flash`、`GLM-5.3`、`GLM-5.3-Flash`、`Qwen3.8-Flash`
- 接口：`http://127.0.0.1:8787/v1`（实际运行的 0.2.1 本地代理 → 学校平台）
- 评分模式：**非流式**（保证正文完整和 usage 统计）；主轮 `temperature=0`、`max_tokens=8192`、并发 3
- 速度探针：独立流式请求，固定问题「只回答一个数字：1+1等于几？」，每模型 1 次热身 + 3 次正式测，串行
- 主轮评测时间：2026-12-26 凌晨；结果文件 `bench/results-2026-12-26.json`
- 复测：DeepSeek 截断题 `max_tokens=16384`；GLM-5.3 截断题 `max_tokens=16384`；
  GLM-5.3/GLM-5.3-Flash 的 GPQA 另测 `reasoning_effort=low`（`bench/results-2026-12-26-retry-*.json`、
  `bench/results-2026-12-26-glm-low-gpqa.json`）
- 可统计 token：主轮约 **24.6 万**（DeepSeek 46.7k、GLM-5.3 90.6k、GLM-5.3-Flash 69.7k、Qwen 38.5k）+
  复测/低档位补测约 **10.6 万** ≈ **35.1 万 token**（约占平台每日 1 亿上限的 0.35%；超时中止的请求未计入）。

### 3.3 标准答案人工审计（重要）

小样本评测的最大风险是「答案标签本身错」。本次逐题核对后发现 3 个必须披露的问题：

1. **`gpqa-149` 存疑/官方解释自相矛盾**：题目只给了太阳 Fe、Mg 丰度，未给 Si；官方解释在 Star_1 用太阳 Si≈7.5，
   在 Star_2 又用太阳 Si≈7.0，得到 12.6。四个模型都独立用 `[Si/H] = [Mg/H] - [Mg/Si]` 与 `[Si/Fe]+[Fe/H]`
   推导得 `10^0.6 ≈ 3.9`，一致选 B。该题在**审计口径中剔除**。
2. **`mmlupro-7687` 数据源标签错误**：Statement 1「环同态单射 iff 核为 {0}」为真，Statement 2「Q 是 R 的理想」为假，
   正确选项应是 **A. True, False**；数据源 key 却是 **H. False, True**。四个模型都选 A（数学上正确）。
   该题在**审计口径中剔除**。
3. **`mmlupro-866` 法律题有争议**：取财后为逃跑推人是否构成普通法抢劫，不同辖区/教材有差异；数据源 key 为 D，
   GLM-5.3-Flash 与 Qwen 选 G。该题保留在原始分，审计时给出「严格口径」参考。

此外，GPQA 抽样 8 题的标签已逐题对照官方风格镜像 `Wanfq/gpqa` 的 `Correct Answer` 字段（选项字母与内容一致）。

---

## 四、测试结果

### 4.1 主轮原始自动评分（36 题，`max_tokens=8192`）

| 模型 | 总得分 | GPQA 8 | MMLU-Pro 8 | C-Eval 6 | MATH 4 | HumanEval 6 | IF-lite 4 | 完成 token | 截断/超时 | 中位总耗时/题 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| DeepSeek-V4.1-Flash | **33/36 (91.7%)** | 6/8 | 7/8 | 6/6 | 4/4 | 6/6 | 4/4 | 46,748 | 1 截断 | 1.62 s |
| GLM-5.3-Flash | **30/36 (83.3%)** | 4/8 | 6/8 | 6/6 | 4/4 | 6/6 | 4/4 | 69,695 | 3 截断 | 8.78 s |
| Qwen3.8-Flash | **29/36 (80.6%)** | 4/8 | 6/8 | 6/6 | 4/4 | 5/6 | 4/4 | 38,516 | 3 超时 | 5.46 s |
| GLM-5.3 | **27/36 (75.0%)** | 4/8 | 6/8 | 5/6 | 4/4 | 4/6 | 4/4 | 90,573 | 7 截断 | 7.28 s |

> 「中位总耗时/题」是并发 3、非流式下的端到端耗时，含排队与平台负载影响，不等同于单请求首字延迟；
> 首字/生成速度见 4.3 的串行流式探针。

**主轮失败项分类：**

- **真实答错（去掉存疑题后）**：
  - DeepSeek：无（唯一非截断错误 `gpqa-149`、`mmlupro-7687` 均为上述标签问题）。
  - GLM-5.3：`ceval-clinical_medicine-3`（答 B，key D）。
  - GLM-5.3-Flash：`mmlupro-866`（答 G，key D，争议题）。
  - Qwen：`mmlupro-866`（答 G）、`humaneval-32`（AssertionError，代码数值解错误）。
- **8192 截断（仅思考、无最终正文，`finish_reason=length`）**：
  - DeepSeek：`gpqa-125`（1 题）。
  - GLM-5.3：`gpqa-077`、`gpqa-101`、`gpqa-125`、`gpqa-149`、`mmlupro-866`、`humaneval-32`、`humaneval-89`（7 题）。
  - GLM-5.3-Flash：`gpqa-077`、`gpqa-101`、`gpqa-125`（3 题）。
- **240s 超时**：Qwen3.8-Flash 的 `gpqa-077`、`gpqa-101`、`gpqa-125`（3 题，均无返回）。
- **共同现象**：四个模型在 `gpqa-149` 全部答 B、在 `mmlupro-7687` 全部答 A——正是两道标签有问题的题，
  反而说明它们推理一致且正确；若不审计标签，会误以为「四模型都弱」。

### 4.2 复测与审计后的结果

对截断项用 `max_tokens=16384` 复测；GLM 两模型另用 `reasoning_effort=low` 补测 GPQA 8 题。

| 模型 | 主轮原始 | 复测合并（原始标签） | 审计后（剔除 2 道标签问题题，34 题） | 已作答中的正确率¹ | 说明 |
| --- | ---: | ---: | ---: | ---: | --- |
| DeepSeek-V4.1-Flash | 33/36 (91.7%) | **34/36 (94.4%)** | **34/34 (100%)** | 34/34 (100%) | `gpqa-125` 用 16384 后正确（7,352 completion tokens）；另两错为标签问题 |
| GLM-5.3-Flash | 30/36 (83.3%) | 30/36 (83.3%) | **30/34 (88.2%)** | 30/31 (96.8%) | 3 道 GPQA 在 8192 截断；另 1 道真实错（争议题） |
| Qwen3.8-Flash | 29/36 (80.6%) | 29/36 (80.6%) | **29/34 (85.3%)** | 29/31 (93.5%) | 3 道 GPQA 超时未答；另 2 道真实错 |
| GLM-5.3 | 27/36 (75.0%) | **28/36 (77.8%)** | **28/34 (82.4%)** | 28/29 (96.6%) | 16384 复测仅救回 `humaneval-89`；5 题仍 `length` 截断；1 题真实错 |

¹ 「已作答」= 排除 2 道标签问题题、以及 8192/16384 截断或超时无最终答案的题；用来估计模型在能正常结束时答对的比例。

**复测细节**：

- DeepSeek `gpqa-125`：8192 时 reasoning 32,413 字符、正文空；16384 时 31.6s 完成，答案 A 正确，7,352 completion tokens。
- GLM-5.3 的 7 道截断题用 16384 复测：`humaneval-89` 13.1s 完成并正确；其余 5 题（`gpqa-077/101/125`、`mmlupro-866`、`humaneval-32`）
  全部用到 16,384 completion tokens 仍 `finish_reason=length`（耗时 100–177s），说明默认 max 思考档在难题上会极长，
  平台输出上限内无法收尾；`gpqa-149` 复测仍答 B（争议题）。
- `reasoning_effort=low` 的 GPQA 补测（8 题）：
  - GLM-5.3：**5/8 原始，剔除争议题后 5/7 (71.4%)**，8 题总 completion tokens 仅 **2,867**（约 360/题），无截断。
  - GLM-5.3-Flash：**6/8 原始，剔除争议题后 6/7 (85.7%)**，总 completion tokens **3,422**，无截断。
  - 对比默认 max：GLM-5.3 4/7（3 题截断），GLM-5.3-Flash 4/7（3 题截断）。**low 档在有限预算下反而更可用**。

### 4.3 速度探针（串行流式，1 次热身 + 3 次正式测，固定问题「1+1」）

| 模型 | 首 Token 中位 | 首条正文中位 | 总耗时中位 | completion tokens 中位 | 生成速度中位 | 备注 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| DeepSeek-V4.1-Flash | **247.6 ms** | **305.9 ms** | **315.9 ms** | 26（估算） | 82.9 tok/s（估算） | 上游流式未返回 usage，token/速度按字符数估算 |
| GLM-5.3 | 595.3 ms | 1,234.7 ms | 1,266.1 ms | 52 | 69.9 tok/s（平台） | 3 次均正常 |
| GLM-5.3-Flash | 1,068.3 ms | 1,660.8 ms | 1,765.5 ms | 45（估算） | 25.5 tok/s（估算） | 流式 usage 缺失；1 次正文为空但 reasoning 完整 |
| Qwen3.8-Flash | 1,429.7 ms | 1,856.0 ms | 1,863.6 ms | 33 | 74.3 tok/s（平台） | **3 次正式测中 2 次 240s 超时**，中位仅基于 1 次成功，稳定性差 |

> 这是极短问题的单并发结果，主要反映网关排队、首字和思考长度；不能代表长文生成或高并发。
> 与项目 `BENCHMARK.md` 的 12-25 晚间数据相比，DeepSeek 本次更快（0.25–0.32s vs 约 1.1s），
> 说明网络/平台负载波动大；Qwen 本次出现明显超时，而 12-25 记录为最稳，需按当时平台状态看待。

### 4.4 与官方分数对比

官方数据来源与完整抄录见 `bench/official-scores.json`（2026-12-26 从 Hugging Face 模型卡抓取）。

#### 可直接对照的静态基准：GPQA-Diamond

| 模型 | 官方 GPQA Diamond | 我们的 GPQA（审计后 7 题） | 对比结论 |
| --- | ---: | ---: | --- |
| DeepSeek-V4.1-Flash | **90.9%**（instruct，最大 reasoning effort，temp 1.0 / top_p 0.95） | 7/7 = **100%**（复测后）；主轮 6/7 = 85.7% | 方向一致，7 题样本无显著差异；官方为 198 题完整集，固定 temp=0 也不同 |
| GLM-5.3 | **88.1%**（来自 DeepSeek-V4.1-Flash 官方对比表，非 GLM 自家卡；HLE 42.0 同业引用） | 默认 max：**4/7 = 57.1%**（3 题截断）；`low`：**5/7 = 71.4%** | 低于官方，但主要因默认 max 思考在 8192–16384 内未完成 + 小样本；low 档接近但仍有差距，不能据此判定官方造假 |
| GLM-5.3-Flash | 官方卡**未公布** GPQA 静态分数（只公布 6 项 Agent/工具基准） | 默认 max：4/7；`low`：**6/7 = 85.7%** | 无官方静态分数可对；low 档表现不错 |
| Qwen3.8-Flash | **91.7%**（官方公开卡为 `Qwen3.8-Flash-Next`；平台名为 `Qwen3.8-Flash`，是否同一快照未验证） | 已作答 4/4 = **100%**；3 题 240s 超时，整体 4/7 = 57.1% | 答完的题与官方一致；超时是吞吐/平台稳定性问题，不是答错；命名对应关系需平台确认 |

**统计提醒**：GPQA 审计后只有 7 题，单题 = 14.3pp。例如 DeepSeek 7/7 的 95% Wilson 区间约为 [64.6%, 100%]；
GLM-5.3 `low` 档 5/7 的区间约为 [35.9%, 91.8%]——在这个样本量下，7/7 与 5/7 的差距并不显著。
因此上表只能做方向性核对，不能声称「实测 100% > 官方 90.9%」或「GLM 实测远低于官方」。

#### 仅 DeepSeek 有官方静态分的其他项（口径不同，仅作参考）

| 基准 | DeepSeek 官方（base 模型） | 我们的结果（instruct，0-shot 小样本） | 能否对比 |
| --- | ---: | ---: | --- |
| MMLU-Pro | 74.1（EM，5-shot base） | 审计后 7/7 | 否：base vs instruct、5-shot vs 0-shot、全量 vs 8 题 |
| C-Eval | 92.1（EM，5-shot base） | 6/6 | 否：同上 |
| Machine MATH | 61.1（EM，4-shot base，全量 MATH） | MATH-500 4/4 | 否：base vs instruct、子集不同 |
| HumanEval | 79.4（Pass@1，0-shot base） | 6/6（instruct 0-shot） | 否：base vs instruct、6 题 vs 164 题 |

#### 官方主力是 Agent/工具基准，本次无法复现

| 模型 | 官方关键成绩（节选，均为官方模型卡） |
| --- | --- |
| DeepSeek-V4.1-Flash | Terminal-Bench 2.1 **90.6**、DeepSWE v1.1 **74.2**、NL2Repo **64.0**、CyberGym **88.1**、AutomationBench **54.8**、ALE **31.8**、HLE w/ tools **63.9**、HLE **36.8** |
| GLM-5.3 | Terminal-Bench 2.1 **88.2**、DeepSWE v1.1 **66.9**、NL2Repo **58.0**、CyberGym **84.5**、AutomationBench **48.2**、ALE **28.5**、HLE w/ tools **62.5**、GDPval-AA v2 **1769** |
| GLM-5.3-Flash | Terminal-Bench 2.1 **84.3**、DeepSWE v1.1 **63.4**、ALE **26.3**、AutomationBench **48.8**、HLE w/ tools **55.3**、GDPval-AA v2 **1773** |
| Qwen3.8-Flash-Next | GPQA **91.7**、HLE **35.9**、LiveCodeBench v6 **91.9**、IFBench **81.3**、DeepSWE 1.1 **58.7**、SWE-bench Pro **62.5**、ALE **24.3 / 51.2**、Toolathlon **73.5** |

这些分数需要官方 harness（Claude Code / mini-SWE-agent 等）、工具调用、128K–1M 上下文、多轮交互与大量 token；
本次 36 题、35 万 token 的纯聊天 API 小样本**不能验证也不能否定**它们。反过来，官方这些高分也不应被理解为
「普通聊天/短问答一定比对手强」——本次静态小样本中，四模型在中文知识、基础数学、指令遵循上都很稳，
差异更多体现在**思考长度、延迟、平台稳定性和长题截断**。

---

## 五、综合结论与建议

### 5.1 模型怎么选

1. **综合首选：DeepSeek-V4.1-Flash**。本次静态小样本审计后 34/34 全对，速度最快的探针（TTFT 约 0.25s、总耗时约 0.32s），
   36 题总消耗约 4.6 万 token（约 1.3k/题），非流式稳定、无超时。唯一需要注意：8192 预算下极少数高难题可能截断，
   关键任务可给到 16384。
2. **GLM-5.3-Flash：速度/成本的折中，但必须控制思考档位**。默认 max 档在 GPQA 上 3/8 截断、单题可超 130s；
   `reasoning_effort=low` 下 GPQA 6/7、总耗时大多 4–17s、8 题仅 3.4k token，日常问答/轻 Agent 更实用。
   基础 C-Eval、MATH、HumanEval、IF-lite 全对。
3. **GLM-5.3：本次最不推荐在默认档位直接跑难题**。默认 max 思考极长（4/8 GPQA 答完，5 题到 16384 仍截断；
   36 题耗 11.9 万 token 仍只拿 28/36）；`reasoning_effort=low` 后 GPQA 5/7、速度与 token 均大幅改善。
   如果平台上能显式设置 `reasoning_effort`，建议默认用 `low` 或 `high` 并配超时；否则把它留给离线复杂任务。
4. **Qwen3.8-Flash：短问答快、准确率高，但本次遇到明显长尾超时**。C-Eval 6/6、MATH 4/4、IF-lite 4/4，
   已作答题目正确率 93.5%；但 3 道 GPQA 在 240s 内无返回（同批 GLM 虽然截断但能在 100s 左右返回），
   且速度探针 3 次正式测有 2 次超时。适合短问答/轻量调用；长难题需加超时/重试或换模型。
5. **四模型共同点**：中文 C-Eval（除 GLM-5.3 一题）、MATH-500 4 题、IF-lite 4 题全部满分；
   基础代码 HumanEval 除 Qwen 一题外都过。**不要用官方 Agent 榜单的差距去替代自己的实际场景测试**。

### 5.2 Review 修复优先级

1. **同步到 0.2.1 或合并其修复**，解决 0.2.0 浏览器断连后 401 的问题；统一唯一 git 仓库与发布源。
2. **修复/核实额度功能**：确认 `/v2/billing/*` 所需凭据与权限；CLI `usage` 支持注入 API Key；
   增加真实接口集成测试；在确认前把 README 的额度承诺改为「受平台接口/权限影响」。
3. **为流式结构化输出加完整性保护**：检测 `finish_reason=null` / 无 `[DONE]` / JSON 不完整时重试，
   或在文档中明确结构化输出用非流式；把本次流式截断案例加入回归测试。
4. **长请求与并发保护**：浏览器崩溃后旧请求会 502，客户端需重试；建议文档给出推荐并发（1–2）与超时；
   排查 Chrome 进程崩溃是否由大量长连接/内存导致。
5. **修正日窗口时区**（`platform.mjs` 的 UTC 假设）并从平台元数据读取模型的真实输出/上下文上限，而非硬编码 8192/128k。

### 5.3 可复现文件

- `bench/dataset.json`：36 题固定测试集（含来源、标准答案、评分类型、`audit` 标注）
- `bench/official-scores.json`：官方模型卡分数与 URL、评测设置说明
- `bench/run.mjs`：基准运行器（需 `HFUT_AI4S_API_KEY` 环境变量；Key 只放在 Authorization 头中，不落盘）
- `bench/results-2026-12-26.json`：主轮 36 题 × 4 模型原始记录、usage、摘要、速度探针
- `bench/results-2026-12-26-retry-deepseek.json`、`bench/results-2026-12-26-retry-glm53.json`、`bench/results-2026-12-26-glm-low-gpqa.json`：复测/低档位补测

复现命令（先确保本地代理运行且已登录）：

```bash
export HFUT_AI4S_API_KEY='在 AI4S 平台创建的 Key'
node bench/run.mjs --concurrency 3 --out bench/results-$(date +%F).json
# GLM 低思考档位只测 GPQA：
node bench/run.mjs --models GLM-5.3,GLM-5.3-Flash --category gpqa \
  --reasoning-effort low --skip-speed --out bench/results-glm-low-gpqa.json
```

### 5.4 未验证 / 局限

- 主测试使用正在运行的 **0.2.1** 代理（0.2.0 有自动恢复缺陷，不适合直接做整轮评测）；Codex 副本 0.2.0 未做修复。
- 官方分数抄录于 2026-12-26 的公开模型卡；平台上的 `Qwen3.8-Flash` 是否等于 `Qwen3.8-Flash-Next` 未验证；
  `DeepSeek-V4.1-Flash` 是否含 1214 更新未在平台标识。官方可能随时更新模型卡。
- 题量小（36 题，GPQA 有效 7 题、MATH 4 题），置信区间宽；不能作为统计显著的能力排名。
- GLM-5.3 的 5 道高难题在 16384 输出预算下仍截断，未能获得其「无预算限制」的答案；已用 `reasoning_effort=low` 给出可用性参考，
  但 low 档结果不能与官方 max 档直接对比。
- Qwen 的 3 道 GPQA 在评测时 240s 超时，未能确认是模型思考过长、平台吞吐下降还是上游连接问题；
  因此同时报告「按预算计分」与「已作答正确率」。
- 速度探针是 1+1 极短问题、串行单请求；Qwen 当时不稳定、GLM-5.3-Flash 流式缺 usage，速度数字只能作量级参考。
