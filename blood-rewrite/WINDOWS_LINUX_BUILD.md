# Blood 重写构建与跨平台切换说明（单 CLI 架构 · Linux / Windows）

## 1. 架构决策：单一 CLI（移除 `dsh` 插件双套架构）

- Blood 重写版 **不再维护 `dsh` 插件与 CLI 两套入口/桥接**，仅保留 **单一 CLI**（`autoskill_bin` + `autoskill_cli`）。
- 原有的 `autoskill_auth`、`autoskill_ipc`、`autoskill_http_core` 与 `autoskill_outbox` 仅服务于本地 CLI 守护进程 / 环回 API / 作业恢复，不承担 `dsh` 插件宿主桥接。

## 2. 编译器与依赖

固定 Blood `0.0.23`，官方包按 `package.lock` 使用 `f3fc22cb0beab5bef698feaf274a7d472deb61af`。首次检出在 `blood-rewrite` 执行 `blood pkg fetch`。编译器、标准库和仓库内 `skills/blood` 必须同版。Linux 需要 Clang 16 以上，R60 本地使用 Debian Clang 19。Windows 需要原生 x64 的 Clang、lld-link、MSVC C++ Build Tools、Windows SDK 和 PowerShell 7。

## 3. 在 Parity 与重写中实际发现并记录的缺陷

| 位置 | 问题 | Blood 侧处理 |
| --- | --- | --- |
| `knowledge-sync.mts:38-39` | `SECRET_PATTERNS[0]` 先把 `Authorization: Bearer` 替换为 `[REDACTED]`，破坏了 `Bearer` 前缀，导致 `SECRET_PATTERNS[1]` 漏掉后续 JWT（实测输出 `[REDACTED] eyJhbGciOiJIUzI1NiJ9.test`） | `autoskill_knowledge` 独立按完整令牌/前缀脱敏，避免正则替换顺序相互破坏 |
| `candidate-publication-core.mts:44-52` | TS 允许 `Recorded` / `Flaky` / `Blocked` 跳过 `Verified` 直接升至 `Stable` | `autoskill_stability` 收紧状态图，强制先经过 `Verified` |
| `autoskill_codegen.escape_js_string`（开发期捕获） | 字节切片误切 UTF-8 多字节字符触发 Blood VM `utf8_boundary` 陷阱 | 改为 `.replace()` / `.floor_char_boundary()` |

## 4. 构建与复现

### Linux

```bash
cd blood-rewrite
blood pkg fetch
./scripts/check.sh gate
./scripts/check.sh build "$PWD/autoskill-blood"
./autoskill-blood version
```

### Windows x64

在已初始化 Visual Studio x64 工具链的 PowerShell 7 中从仓库根目录运行。下载官方 `blood-0.0.23-windows-x86_64.zip` 并按发行版校验 SHA-256。保持 `blood.exe` 与 `std-store` 的相对位置，将可执行文件所在目录加入 PATH。

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Get-Command blood.exe, clang.exe, lld-link.exe
$env:GIT_CONFIG_COUNT='2'
$env:GIT_CONFIG_KEY_0='core.autocrlf'
$env:GIT_CONFIG_VALUE_0='false'
$env:GIT_CONFIG_KEY_1='core.longpaths'
$env:GIT_CONFIG_VALUE_1='true'
Set-Location blood-rewrite
blood --version
blood pkg fetch
blood check
blood test
blood test --engine vm --seeds 0:50 -k 'pbt:'
blood lint
blood build autoskill_bin.main --release --target windows-x64 -o ..\skills\autoskill\autoskill-blood.exe
.\scripts\verify-windows.ps1 -SkillDir ..\skills\autoskill
```

`blood test` 自动分配引擎。强制全仓 `--engine native` 会拒绝使用 Tape 的测试并返回退出码 2。编译时使用包入口符号或在 `crates/autoskill_bin` 中直接 `blood build --release`。不要把源文件名当成入口符号。

`verify-windows.ps1` 在临时副本中检查 CMD、Windows PowerShell 5.1、PowerShell 7 的版本输出与错误退出码，再通过含中文、空格、超过 260 字符的目录验证本机 HTTP、bsqlite 写入和独立 CLI 进程回读。CMD 入口在标签处执行程序，避免在括号块中提前展开 `%ERRORLEVEL%`。Windows 入口支持同目录、`AUTOSKILL_BLOOD_BIN` 和 PATH。

## 5. 实测记录与验收范围

| 环境 | 证据与结果 |
| --- | --- |
| R59 原生 Windows | [Actions 作业 160906873312](https://github.com/lance-donif/autoSkill/actions/runs/52040194964/job/160906873312) 运行 Blood `0.0.23 #5451f8f8`，报 `official dependency bsqlite path cannot be verified against repository workspace.blood; run blood pkg fetch`，测试实际执行 0 条。R60 增加依赖获取，逐命令检查退出码，移除已删除的 Python 桥接文件打包步骤。 |
| R59 Linux CI | [Actions 作业 160906873067](https://github.com/lance-donif/autoSkill/actions/runs/52040194964/job/160906873067) 找不到 `clang-16` 与 `lld-16`。R60 改用发行版提供的 Clang 与 LLD。 |
| R60 Linux | Blood 0.0.23，Clang 19，工作区 89/89，VM 属性测试 9 组各 50 个种子，check 和 lint 退出码 0。 |
| R60 Windows 目标 | 在 Linux 运行 `blood build autoskill_bin.main --emit ir --target windows-x64 -o ir-win`。路径测试覆盖盘符、UNC、扩展前缀。原生链接、运行和入口测试以 Windows 作业为准。 |
| R60 Windows x64 | [Actions 160915599729](https://github.com/lance-donif/autoSkill/actions/runs/52042908062/job/160915599729) 在原生 Windows 通过 89 项测试、9 组各 50 个种子、release 链接、三种命令行入口和长路径重启检查。 |
| R78 19ad1af | [Actions 52062658609](https://github.com/lance-donif/autoSkill/actions/runs/52062658609) 两个平台都在 lint 阶段失败。76 条循环内复制、9 条宽泛错误捕获、1 个未使用局部变量。 |
| 865be24 | [Windows x64 161011348991](https://github.com/lance-donif/autoSkill/actions/runs/52072831918/job/161011348991) 和 [Linux 161011349332](https://github.com/lance-donif/autoSkill/actions/runs/52072831918/job/161011349332) 均成功。Windows 原生 162/162、属性测试 9 组各 50 例、release、CMD 和两种 PowerShell、中文长路径与 bsqlite 重启都已通过。 |
| a5b3632 | [Windows x64 161012366429](https://github.com/lance-donif/autoSkill/actions/runs/52073149943/job/161012366429) 与 [Linux 161012366814](https://github.com/lance-donif/autoSkill/actions/runs/52073149943/job/161012366814) 均成功。Windows 校验 11 个依赖，包含官方 http 包和传递依赖。162/162、9 组各 50 例、release 和既有 Windows 入口检查均通过。此时尚未在 CLI 中调用该客户端。 |
| bb399c8 录制 | [Windows x64 161015351016](https://github.com/lance-donif/autoSkill/actions/runs/52074096445/job/161015351016) 和 [Linux 161015351343](https://github.com/lance-donif/autoSkill/actions/runs/52074096445/job/161015351343) 成功。Windows 166/166、10 组各 50 例、release、三个命令行入口、含中文的录制与撤销、重复结束、长路径数据库重启通过。官方客户端默认拒绝明文和私网请求，CLI 将例外限定在固定环回地址和单次请求。|
| 35915eb 回放 | [Windows x64 161017069311](https://github.com/lance-donif/autoSkill/actions/runs/52074637748/job/161017069311) 和 [Linux 161017069074](https://github.com/lance-donif/autoSkill/actions/runs/52074637748/job/161017069074) 都打印了 `Browser replay OK`，随后作业以 1 失败。最后一个负例按约定返回 1，PowerShell 把它留在 `$LASTEXITCODE`。保留对负例、失败原因、入库结果的断言，在所有校验和清理成功后显式返回 0。|

真实 SMB 共享需要两台机器或配置共享和凭据的 Windows 主机。用单独测试目录验证 `serve` 写入后 `context` 回读，同时检查另一用户无权读取。不可将纯路径测试当作 SMB、NTFS ACL 或 DPAPI 测试。当前数据库写锁由官方 bsqlite 在 Windows 上使用 LockFileEx。未引入 DPAPI。进程树回收还需在 Windows 下验证超时后子进程和孙进程均退出。Blood 0.0.23 的 Windows 支持为实验性，密码学和 TLS 未经第三方审计。
