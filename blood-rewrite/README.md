# autoSkill Blood Rewrite Workspace

本目录存放 `autoSkill` 在 `feat/blood-rewrite` 分支上的 Blood（`0.0.23`）渐进式重写组件。

## 工具链与官方 Skill

- Blood 编译器：优先使用 `PATH` 中的 `blood`，若不存在则回退 `/tmp/blood-home/bin/blood`。
- 官方 Agent Skill：`../skills/blood/SKILL.md` 与 `../skills/blood/references/{errors,language,traps}.md`。
- 标准库/包签名大文件（`std.sig` / `pkg.sig`）未提交进仓库，本地可在 `/tmp/blood-home/toolchains/v0.0.23/share/skill/` 查阅或运行 `blood guide std`。

## 常用命令

```bash
# 工作区测试（自动选用原生或 VM 引擎）
./scripts/check.sh test

# 完成门禁（类型与所有权检查、lint、工作区测试和 50 种子属性测试）
./scripts/check.sh gate

# 直接运行单包测试
/tmp/blood-home/bin/blood test --engine vm crates/<pkg>
```

## 关键约束

- 本工作区遵循“**先通过测试，再逐步替换**”原则；每个新组件必须先在 `blood test --engine vm` 下通过。
- Blood `0.0.23` 属 pre-alpha，Windows 支持为实验阶段，加密/TLS 未经审计；不要在生产密钥/TLS 上依赖未经审计的预发布原语。
- 语法铁律：参见 `../skills/blood/SKILL.md`（仅 `//`/`///` 注释、无 `let mut`、无尾分号、显式 `pub`/`priv`、`fn f(x: T) -> U needs { S } fails { E }`）。

## 本机录制 CLI

先在一个终端启动 `autoskill-blood serve 8787`。另一个终端在同一用户下运行下面的命令。Windows 使用 `autoskill.cmd` 或 `.\autoskill.ps1` 替换可执行文件名。服务端口有变时，给客户端设置 `AUTOSKILL_PORT`。服务端要求鉴权时，给两个进程设置相同的 `AUTOSKILL_HOST_TOKEN`，不要把令牌放在命令行。

```text
autoskill-blood record start r1 shop checkout "Checkout smoke"
autoskill-blood record step r1 goto http://127.0.0.1:8792/
autoskill-blood record step r1 assert_visible css body
autoskill-blood record status shop
autoskill-blood record stop r1
```

`record help` 列出动作和定位器。每个步骤只写入录制会话，`record undo r1` 撤销最后一条记录，`record cancel r1` 丢弃进行中的整次录制。撤销不会回滚浏览器或业务数据。`stop` 与 `finish` 返回同一份脚本，重复结束不会重新建用例。生成脚本后仍须执行并核验断言。记录中的输入值会进入本地库和脚本，请勿直接传入口令。

客户端通过 Blood 官方 `http` 单次访问 IPv4 环回地址，请求限时 10 秒，响应最多 8 MiB。退出码 0 表示请求成功，1 表示服务拒绝或输出失败，2 表示参数或环境变量有误，3 表示连接或读取失败。连接失败后，先用 `record status` 确认状态，避免重复写入步骤。

## 在 Chromium 中回放

在能解析仓库锁定版本 `playwright-core` 的工作目录中运行。使用 Node 24+，通过 `AUTOSKILL_BROWSER_PATH` 指向本机 Chrome、Edge 或 Chromium 可执行文件，也可以使用 Playwright 已安装的 Chromium。先启动本机服务并完成上面的录制。

```text
autoskill-blood replay shop checkout checkout_run_1
```

每次使用新的运行 ID。命令按项目和用例选择最新的完成记录。首步必须是 HTTP 或 HTTPS 导航，最后一步必须是断言。客户端只用校验过的步骤重新编译脚本，忽略库里的脚本字符串。通过 Node 标准输入传入脚本，子进程只接收运行浏览器需要的环境变量。单个浏览器操作默认超时 15 秒，进程上限 120 秒。

只有执行完脚本、关闭浏览器并确认结果写回才返回 0。断言失败返回 1，记录的原因不包含页面文本。无断言、未完成的录制和无效参数返回 2，本机服务通信失败返回 3。服务拒绝重复运行 ID 时不会启动浏览器。回放会执行真实操作，仅对获准的测试环境使用。
