# pi-bash-stuck-guard

Pi 扩展：监视**未设置 `timeout`** 的 `bash` 命令，运行满 90 秒后用分类器模型（默认 `opencode-go/jev-1.14`）判断它是否异常卡死，并按其裁决打断或放行。

## 安装

```bash
# 方式一：npm（推荐，发布后可用）
pi install npm:pi-bash-stuck-guard

# 方式二：GitHub 仓库直接安装
pi install git:github.com/tututuhehehe/pi-bash-stuck-guard
```

安装后首次启动时，扩展会自动在 `~/.pi/agent/bash-stuck-guard.json` 生成一份默认配置（该文件不存在时才写，已有则直接读取），之后改这个文件即可调参。确认你的供应商已登录可用的分类模型（默认 `opencode-go/jev-1.14`，备用 `opencode-go/gemini-decision-1`），然后重启 Pi 或 `/reload`。与本扩展重复接管 `bash` 工具的插件（如 `pi-bg-bash`）不要同时安装。

## 背景（为什么需要它）

Pi 内置 `bash` 工具**没有默认超时**：源码中 `timeout` 为可选参数，不传就没有定时器。命令范围过大（全盘 `find /`）、死循环、等待不存在的服务时，整个对话轮次会被无限阻塞，只能手动按 Esc。社区已多次为此提 issue：[earendil-works/pi#1335](https://github.com/earendil-works/pi/issues/1335)、[#8857](https://github.com/earendil-works/pi/issues/8857)、[#9785](https://github.com/earendil-works/pi/issues/9785)、[#9770](https://github.com/earendil-works/pi/issues/9770)、[#11674](https://github.com/earendil-works/pi/issues/11674)、[#12561](https://github.com/earendil-works/pi/issues/12561)。维护者在 #1335 明确表示核心不加默认超时，建议用扩展 / AGENTS.md 引导。本扩展即针对性的扩展层方案——比固定 120s 超时（如 `@cad0p/pi-bash-timeout`）多一层动态裁决。

## 行为规格

- **仅当模型没有传 `timeout` 参数时**，`bash` 调用才被本扩展接管监视。传了 `timeout` = 模型已表态，完全绕过（含显式传一个很大的值）。
- 命令运行满 **90 秒**（墙钟）时，触发一次分类判断（不是询价式的轮询）。
- 分类器通过 `ctx.modelRegistry.classify()` 调用 Jev（System One 决策模型），输入 `state` 控制在约 8KB 内：命令（最多 500 字符，截中段）、已运行时长、输出静默时长、累计输出量、**输出最后 30 行**（去 ANSI）。问题问法为：“这条命令已经执行超过很久了，判断是否异常、是否应该现在打断？”
- 分类器五选一裁决（闻的是“再等多久”）：
  - `kill_now`：立刻打断
  - `wait_120`：再等 120 秒后若未结束则打断（总约 210 秒）
  - `wait_210`：再等 210 秒后打断（总约 300 秒）
  - `wait_510`：再等 510 秒后打断（总约 600 秒）
  - `never`：不打断（仅当有证据表明它是已正常启动的服务/监视进程时；prompt 中已明确“单纯 while/sleep 循环不构成证据”）
- 等待期内命令**自然结束 = 成功**，什么都不处理。裁决返回时若命令已结束（竞态），整条裁决作废忽略。
- **重试/切换机制**：单次分类调用限时 5 秒（`classifyTimeoutMs`，实测 Jev 典型响应约 0.5 秒，5 秒是其 10 倍余量；失败基本是网络/鉴权类故障而非算得慢）。主模型超时、报错或低置信度（<0.5）时**立即切换到备用分类器**（`backupClassifier`，默认同 provider 的 `gemini-decision-1`，可在 JSON 里更换；设为 `null` 表示不启用备用）；备用也失败则等 `retryDelayMs`（默认 **30 秒**）后重复一轮「主 → 备」，最多 `maxRounds`（默认 2）轮。等待期间命令若已结束，不再重试；每次调用前重新拍状态快照。
- **兜底**：全部轮次失败后，从首次触发点再等 **300 秒**（总约 390 秒；分类尝试本身消耗的时间计入该窗口）强制打断，报错文案不提“分类器判定异常”，只说超过默认时限。
- **被打断后的报错文案**（写进工具结果，turn 继续）：
  - 分类器判异常：`命令被分类器模型判定异常，并在执行约 X 秒后打断。请反思该命令涉及的范围是否有误（…）。若你判断该命令本身没有问题，请重新执行该命令，并传入 timeout 参数设定执行时限（设置时限后将不再触发分类器模型的检查）。`
  - 超默认时限：`命令超过默认时限被打断：已执行约 X 秒仍未结束。本扩展对未设置 timeout 的命令施加默认时限兜底。若该耗时属合理，请重新执行该命令，并传入 timeout 参数设定执行时限（设置时限后将不再触发默认时限检查）。`
  - 错误结果带 `isError: true`，codemode 下的结构化结果与内置 `bash` 的 `readFullOutput` 语义对齐：输出 ≤1MiB 时 `output` 为完整内容、`truncated: false` 且不发路径字段；>1MiB 时头尾各半加省略标记、`truncated: true` 且带 `full_output_path`；`details` 透传内置截断信息。

## 适用范围与边界

- ✅ 内置 `bash` 工具（包括 codemode 脚本里的 `tools.bash()`——它走同一工具注册表，同样被监视）。
- ❌ `bg_run` 等其他工具不在本扩展职责内（它们各有自己的参数语义，如 `timeoutSeconds`）。
- ❌ 模型显式传了 `timeout` 的调用完全不触发——包括误传毫秒大值（如 `180000`）的情形，那是已知残余风险，只能靠人工 Esc 或 `pi-extend-timeout` 的 `/timeout` 命令救（本扩展按设计不处理大值钳制）。
- 前台启动 dev server 这类命令若分类器选 `never`，对话轮次仍会被占住，直到你按 Esc——这是“不打断”选项的本义。
- 用户按 Esc 的中止信号会被转发到自有控制器（Esc 始终有效），且文案会区分“用户中断”与“扩展打断”。
- 与 `rtk.ts` 等只做 `tool_call` 命令改写的扩展共存无冲突（扩展看到的是改写后的命令）。

## 实现机制（简述）

替换内置 `bash` 工具（官方支持路径：同名注册覆盖，spread 继承渲染器 / 参数 / 描述），`execute` 委托 `createBashToolDefinition(ctx.cwd)` 执行，但持有自有 `AbortController` 合并外层信号；监视路径上**剥掉传给内置执行的 `timeout`**，防止内置固定定时器短路分类器裁量。触发器在 `await` 委托执行期间并行运行，互不阻塞。按 `toolCallId` 隔离每个并行命令的状态；命令结束置 `settled` 并清定时器。

## 安装与卸载

已全局安装在 `~/.pi/agent/extensions/bash-stuck-guard/`（文件夹内：`index.ts` 入口、`prompt.json` 分类器 prompt、`README.md` 本文件；配置文件 `bash-stuck-guard.json` 按习惯放在 `~/.pi/agent/` 下，和 `settings.json`/`models.json` 等其他配置并排，见下节）。新开的 Pi 会话自动加载（子文件夹 `extensions/*/index.ts` 是官方自动发现布局，无需 `pi install`）。临时试用可：`pi -e ~/.pi/agent/extensions/bash-stuck-guard/index.ts`。禁用：把配置文件里 `enabled` 改为 `false`（下一次 bash 调用即生效，无需重启），或设环境变量 `PI_BASH_GUARD=0`，或删除该文件夹。

## Prompt 文件（`prompt.json`）

发给分类器模型的 prompt 单独放在同文件夹的 `prompt.json`，代码在每次分类时读取它装入变量后使用——**这是 prompt 的唯一来源**，代码里不再内置副本，你改这个文件就等于改真实请求，保存后下一次触发分类立即生效。文件缺失/损坏/字段不全时，分类按失败处理（主备都不可用 → 走触发点 +300 秒的默认兜底），不会悄悄用旧文案顶替。字段：`instructions`（判断要求全文）、`criteria`（五档选项的说明文本）。`wait_*` 三档的文本里用 `{waitSeconds}` 占位符，代码会用当前配置 `waitsMs` 的实际秒数替换——改等待间隔不用改 prompt 语义。

## 配置文件（JSON）

配置文件默认在 `~/.pi/agent/bash-stuck-guard.json`（与 Pi 其他配置同目录）。**首次启动自动初始化**：扩展加载时若该文件不存在，会把内置默认配置写入该路径（此后只有该文件缺失时才会写，绝不覆盖已有编辑）。查找顺序：环境变量 `PI_BASH_GUARD_CONFIG` 指定的路径 → `~/.pi/agent/bash-stuck-guard.json`（主位置，自动生成）→ 扩展同目录的 `bash-stuck-guard.json`（仅兼容回退）→ `~/.pi/bash-stuck-guard.json` → 内置默认值。**每次 bash 调用时都会现读文件**，改完保存立即对下一次调用生效，不需要重启或 `/reload`（工具描述里显示的触发秒数是注册时快照，那个要 reload 才刷新；单次调用内的配置在触发时取一份快照全程使用）。

优先级：**环境变量 > JSON 文件 > 内置默认值**。JSON 字段与默认值：

| JSON 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用监视 |
| `triggerMs` | `90000` | 运行满多久首次触发分类（ms） |
| `classifyTimeoutMs` | `5000` | 单次分类调用限时（ms） |
| `retryDelayMs` | `30000` | 每一轮（主+备都失败）之后的等待间隔（ms） |
| `maxRounds` | `2` | 最多轮数（每轮 = 主模型 + 备用模型各一次） |
| `confidenceMin` | `0.5` | 低于此置信度的裁决按失败处理并切换备用模型 |
| `defaultWaitMs` | `300000` | 全败兜底时在触发点之上再追加的存活时长（ms） |
| `waitsMs.wait_120` | `120000` | `wait_120` 档的实际等待（ms） |
| `waitsMs.wait_210` | `210000` | `wait_210` 档的实际等待（ms） |
| `waitsMs.wait_510` | `510000` | `wait_510` 档的实际等待（ms） |
| `classifier.provider` | `opencode-go` | 主分类器 provider（换模型改这里） |
| `classifier.model` | `jev-1.14` | 主分类器模型 ID |
| `backupClassifier.provider` | `opencode-go` | 备用分类器 provider；字段设为 `null` 可禁用备用 |
| `backupClassifier.model` | `gemini-decision-1` | 备用分类器模型 ID |

对应的环境变量覆盖（优先级高于 JSON）：`PI_BASH_GUARD=0|1`、`PI_BASH_GUARD_TRIGGER_MS`、`PI_BASH_GUARD_CLASSIFY_TIMEOUT_MS`、`PI_BASH_GUARD_RETRY_DELAY_MS`、`PI_BASH_GUARD_MAX_ROUNDS`（旧名 `PI_BASH_GUARD_MAX_ATTEMPTS` 仍作为别名有效）、`PI_BASH_GUARD_DEFAULT_WAIT_MS`、`PI_BASH_GUARD_WAITS_MS`（如 `"120000,210000,510000"`，顺序对应 wait_120/210/510）、`PI_BASH_GUARD_CLASSIFIER_PROVIDER`、`PI_BASH_GUARD_CLASSIFIER_MODEL`、`PI_BASH_GUARD_BACKUP_CLASSIFIER_PROVIDER`、`PI_BASH_GUARD_BACKUP_CLASSIFIER_MODEL`。另有 `PI_BASH_GUARD_DEBUG=1` 打开 stderr 调试日志（无对应 JSON 字段）。

## 验证记录（测试时用环境变量缩短了时间尺度，逻辑与默认值一致）

- 分类器不可用（模型 ID 不存在）：90 秒尺度换成 2 秒触发 → 3 次尝试全败 → 触发点 +3 秒（测试值）打断，默认时限文案正确，工具结果 `isError: true`。✅
- 持续产出的正常慢命令（循环打印 15 秒）：Jev 选 `wait_120`，命令在截止前自然结束，结果原样成功返回，未被打扰。✅
- 无限循环（`while true; do sleep 5; done`）：收紧 prompt 对 `never` 的证据要求后，Jev 选 `kill_now`（p=1.00），2 秒打断并给出分类器文案。✅（提醒：Jev 是语义判断模型，裁决质量对 prompt 措辞敏感，上线后建议观察一段时间再考虑微调。）
- 显式传 `timeout` 的调用：完全绕过监视（测试中模型传 `timeout: 40` 跑满 30 秒 `sleep`，扩展未介入）。✅
- JSON 配置驱动：把 `~/.pi/agent/bash-stuck-guard.json` 的 `triggerMs`/`defaultWaitMs`/`classifier` 改成测试值（2s 触发、bogus 模型、3s 兜底）后，兜底打断在 5 秒如期发生，证明配置确实从 JSON 读取。✅
- 优先级验证：同一 JSON 配置下用环境变量 `PI_BASH_GUARD_TRIGGER_MS=60000` 覆盖，5 秒命令全程未触发监视（env > JSON）。✅
- `enabled: false`（JSON）：`sleep 4` 全程未触发，无调试日志，命令原样完成。✅
- 全局自动加载（不带 `-e`）：在正常会话配置下触发日志正常打印，扩展确已生效。✅
- 文件夹布局（`extensions/bash-stuck-guard/{index.ts,bash-stuck-guard.json,prompt.json,README.md}`）自动发现：不带 `-e` 的正常会话中触发日志正常，子文件夹布局被 Pi 正确加载。✅
- `prompt.json` 单一来源：正常文件时日志显示 `using prompt.json instructions (507 chars)`；把 prompt 文件写坏后日志报 `parse failed … classification unavailable`，主备分类均不可用，最终按默认时限打断（不回退任何内置文案）。✅
- 大输出结构化结果：命令先输出 12000 行（108KB，超过内置 50KB 展示上限）再卡死被杀时，结构化 `output` 为完整的 108000 字符原始内容（无展示后缀）、`truncated: false` 且不发 `full_output_path`（与内置 ≤1MiB 语义一致），模型侧展示文本仍带内置的截断说明与被杀原因。✅
- 备用切换：主分类器设为不存在的模型 ID 时，立即切到备用 Jev 并由其判 `kill_now` 打断无限循环，分类器文案正确。✅
- 双模型超时兜底：把 `classifyTimeoutMs` 设为 50ms（远低于 Jev 实测约 0.5s 响应）使主、备各超时一次、共 2 轮 4 次尝试全败，5 秒（触发+测试值兜底）按默认时限文案打断。✅
- 分类延迟实测：Jev 三次采样 466/526/468ms、备用 `gemini-decision-1` 775ms，5 秒上限约为典型延迟的 10 倍。

## 已知局限

- Jev 本身可能误判（例如把无限循环当长驻服务）——已在 prompt 中对 `never` 加了证据门槛，但无法完全消除；它也不会返回命令的实际进展证明，只有输出尾巴与统计量。
- 命令输出的观测依赖内置工具的 `onUpdate` 节流快照（约 100ms 级），静默时长为近似值；无 `onUpdate` 的调用路径（如部分 codemode 场景）只有时长证据。
- 模型误传毫秒级大 `timeout` 时本扩展不触发（按“显式 timeout 即放行”的设计）。
