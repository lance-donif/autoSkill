# Blood 重写构建与跨平台切换说明（单 CLI 架构 · Linux / Windows）

## 1. 架构决策：单一 CLI（移除 `dsh` 插件双套架构）

- Blood 重写版 **不再维护 `dsh` 插件与 CLI 两套入口/桥接**，仅保留 **单一 CLI**（`autoskill_bin` + `autoskill_cli`）。
- 原有的 `autoskill_auth`、`autoskill_ipc`、`autoskill_http_core` 与 `autoskill_outbox` 仅服务于本地 CLI 守护进程 / 环回 API / 作业恢复，不承担 `dsh` 插件宿主桥接。

## 2. 当前环境已验证范围

- 工具链：Blood `0.0.23`（`#304e45c1`，`/tmp/blood-home`）+ **Debian `clang-16` 16.0.6 / `lld-16`**
- 当前状态：
  - `blood check` → **`ok: check`**
  - `blood test --engine vm` → **全绿**
  - `BLOOD_CC=clang-16 blood test --engine native` → **全绿（见 `计划.md` 最新计数）**
  - `blood build --release` → **`ok: built autoskill_bin.main -> /tmp/autoskill-blood`（100K 原生 x86_64 ELF，已实测运行）**
  - ~~`blood-rewrite/scripts/verify-parity.mts`~~（已于 R54 移除，`blood-rewrite/` 实现 JS/TS/Python 清零）

## 3. 在 Parity 与重写中实际发现并记录的缺陷

| 位置 | 问题 | Blood 侧处理 |
| --- | --- | --- |
| `knowledge-sync.mts:38-39` | `SECRET_PATTERNS[0]` 先把 `Authorization: Bearer` 替换为 `[REDACTED]`，破坏了 `Bearer` 前缀，导致 `SECRET_PATTERNS[1]` 漏掉后续 JWT（实测输出 `[REDACTED] eyJhbGciOiJIUzI1NiJ9.test`） | `autoskill_knowledge` 独立按完整令牌/前缀脱敏，避免正则替换顺序相互破坏 |
| `candidate-publication-core.mts:44-52` | TS 允许 `Recorded` / `Flaky` / `Blocked` 跳过 `Verified` 直接升至 `Stable` | `autoskill_stability` 收紧状态图，强制先经过 `Verified` |
| `autoskill_codegen.escape_js_string`（开发期捕获） | 字节切片误切 UTF-8 多字节字符触发 Blood VM `utf8_boundary` 陷阱 | 改为 `.replace()` / `.floor_char_boundary()` |

## 4. 常用命令（自动探测 `clang-16`+）

```bash
cd blood-rewrite
./scripts/check.sh check    # 类型与效果检查
./scripts/check.sh test     # VM 引擎测试
./scripts/check.sh native   # Clang-16 原生引擎测试
./scripts/check.sh build    # 编译原生 release 二进制到 /tmp/autoskill-blood
./scripts/check.sh gate     # check + lint + vm + native 全量门禁
```

## 5. 仍待完成项（诚实边界）

1. **真实外部 I/O 适配**：待接入 `pkg/bsqlite`、`pkg/http`、OS 原生锁与 CDP 浏览器驱动层。
2. **Windows 目标机实测**：Blood `v0.0.21+` 为实验性 Windows 支持，需在 Windows runner 上验证编译、路径盘符/UNC 规范化、ACL/DPAPI 与 Job Object 子进程树回收。
3. **安全与密码学边界**：Blood `0.0.23` 属 pre-alpha，密码学/TLS 未经第三方审计；生产环境对外 TLS 终止建议由反向代理或成熟系统组件承担。
