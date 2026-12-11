# pi-bash-stuck-guard

[English](README.md) | 简体中文

Pi 扩展：监视**没有设置 `timeout`** 的 `bash` 命令。命令运行超过 90 秒还没结束时，交给分类器模型（默认 Jev）判断它是不是卡死了，并决定立刻打断、再等一会儿、还是放行。避免 `find /`、死循环、等待不存在的服务这类命令把对话无限期挂住。

传了 `timeout` 的命令完全不受影响；`bg_run` 等其他工具不在管辖内。

## 安装

```bash
# 方式一：npm
pi install npm:pi-bash-stuck-guard

# 方式二：GitHub
pi install git:github.com/tututuhehehe/pi-bash-stuck-guard
```

安装后重启 Pi（或 `/reload`）。不要与同样接管 `bash` 的插件（如 `pi-bg-bash`）同时装。

前置条件：你的供应商里要能调用分类模型，默认用 `opencode-go/jev-1.14`，备用 `opencode-go/gemini-decision-1`（在配置文件里改）。

## 配置

配置文件在 `~/.pi/agent/bash-stuck-guard.json`，**首次启动时自动生成默认配置**（不用手动创建），改完保存即对下一次命令生效。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 是否启用 |
| `triggerMs` | `90000` | 运行满多久开始判断（毫秒） |
| `classifyTimeoutMs` | `5000` | 单次调用分类模型的限时（毫秒） |
| `retryDelayMs` | `30000` | 主备都失败后，等多久重试下一轮 |
| `maxRounds` | `2` | 最多几轮（每轮 = 主模型 + 备用模型各一次） |
| `confidenceMin` | `0.5` | 置信度低于此值视为失败，切备用 |
| `defaultWaitMs` | `300000` | 所有分类都失败时，触发点后再等多久强制打断 |
| `waitsMs.wait_120` | `120000` | 「再等一阵」第一档的等待时长 |
| `waitsMs.wait_210` | `210000` | 第二档 |
| `waitsMs.wait_510` | `510000` | 第三档 |
| `classifier.provider/model` | `opencode-go` / `jev-1.14` | 主分类器（想换模型改这里） |
| `backupClassifier.provider/model` | `opencode-go` / `gemini-decision-1` | 备用分类器；设为 `null` 表示不启用备用 |

优先级：环境变量 > 配置文件 > 内置默认值。常用环境变量：`PI_BASH_GUARD=0`（关）、`PI_BASH_GUARD_TRIGGER_MS`、`PI_BASH_GUARD_CLASSIFY_TIMEOUT_MS`、`PI_BASH_GUARD_RETRY_DELAY_MS`、`PI_BASH_GUARD_MAX_ROUNDS`、`PI_BASH_GUARD_DEFAULT_WAIT_MS`、`PI_BASH_GUARD_CLASSIFIER_PROVIDER/MODEL`、`PI_BASH_GUARD_BACKUP_CLASSIFIER_PROVIDER/MODEL`。调试日志：`PI_BASH_GUARD_DEBUG=1`。

判断用的完整 prompt 在扩展文件夹的 `prompt.json` 里（唯一来源，直接改文本即可，下次触发分类就生效；文件写错时分类会失效并走默认时限兜底，不会崩）。

## 行为

- 命令满 90 秒触发一次判断，分类器选一档：
  - **立刻打断**；
  - 再等 120 / 210 / 510 秒，到期还没结束才打断（等待期内自己跑完就算成功，不处理）；
  - 不打断，放行到自然结束（只应发生在有明确证据表明命令是正在正常服务的长驻进程时）。
- 主分类器超时/报错/低置信 → 立刻切备用模型；两轮都失败 → 触发点 +300 秒强制打断。
- 被打断后工具结果会告诉 Agent：命令跑太久了、可能有问题，请反思范围；如果命令本身没问题，就重新执行并加上 `timeout` 参数（加了时限就不再触发本扩展）。
- 特殊情况：命令开头的 `sleep`（如 `sleep 600`、`sleep 10 && make`）会把触发时间后推相应的时长，主动等待不被中途判定——开头链里简单的字面量 `cd`（如 `cd repo && cd sub && sleep 600`）只在计算时跳过——同样只在计算时跳过的精确整段还有裸 `:`/`true`、六种精确 `set` 写法（`-e`、`-u`、`-eu`、`-ue`、`-o pipefail`、`-euo pipefail`）和带裸八进制掩码的 `umask`；这些仅影响计时、不扩大 never-finish 豁免（`set -eu; tail -f log` 仍受监视）。但动态的 `cd "$(...)"` 或任何其他前置命令（`echo`、赋值、其他 `set` 形式等）都会截断这条链，`while` 循环里的 `sleep` 按正常时间判断。特别地，中段的 `sleep`（`A && sleep 120 && B`）不产生后推：整条调用的耗时无法证明 A 已经跑完，所以需要分别限时或重试的慢步骤请分开运行，或者给整条命令传 `timeout`。永远不会自然结束的命令只在从开头运行它们时才完全豁免监视：跟随模式的 `tail -f` 独立运行、位于初始管道，或仅前置 trivial 的 `cd`/有限 `sleep` 时豁免；`watch`、`sleep infinity` 仅在最开头时豁免。后面才出现的 `tail -f` 不会豁免前面的步骤（`A && tail -f log` 在 A 可能还没跑完时仍受监视）。服务/构建测试/轮询类命令会在分类器输入中带上类别提示，让裁决考虑其正常耗时与输出模式。

## 卸载

```bash
pi remove npm:pi-bash-stuck-guard   # npm 安装的
# 或删除 ~/.pi/agent/extensions/bash-stuck-guard/（手动安装的）
```

也可以把配置里 `enabled` 改为 `false` 临时停用。

## License

MIT
