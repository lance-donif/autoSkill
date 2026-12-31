# autoSkill 离线交付与运维演练 Runbook

本文档面向离线/内网目标机部署、验收、升级、回退与内网 AI 边界验证。所有步骤均基于单一 Blood 包架构（`autoskill_bin` + `bsqlite` + `http` + `agent-browser`），不依赖 Dify、向量模型或外网 CDN。

## 1. 分包与许可说明（`runtime` vs `verify`）

### 1.1 运行时包（`runtime`）
供目标机日常离线运行，仅包含以下组件：

- `autoskill` / `autoskill.exe`：单一 Blood 主程序（锁定 Blood `0.0.28` 与 `package.lock` 中 7 个官方依赖包），无 `.cmd`/`.ps1`/`.sh` 包装壳，支持零环境变量自定位同级资产及 `autoskill skills list|get` 内置手册。
- `vendor/<platform>/bin/agent-browser(.exe)`：原生浏览器控制 CLI（Apache-2.0），经 CDP 连接目标机浏览器。
- `vendor/<platform>/bin/rg(.exe)`：ripgrep（MIT OR Unlicense），供 UTF-8 Markdown 知识库直接检索。
- `vendor/<platform>/node/`：Node.js 运行时（MIT，`engines.node >= 24.15.0`），供报告导出等轻量脚本使用。
- 根目录仅保留 DSH 插件必需文件与目录（`package.json`、`cordis.patch.yml`、`icon.svg`、`plugin/`、`locale/`）及唯一自包含目录 **`autoSkill/`**（整目录可单独拷走直接作为独立 Skill 使用）。
- `autoSkill/` 内包含：`SKILL.md`（精简发现入口）、`autoskill`（Linux 原生 ELF）或 `autoskill.exe` + `vcruntime140.dll`（Windows 原生 PE）、`setup-linux.sh`（Linux 权限检查）、`marrow_run(.exe)`、`vendor/<platform>/`（`node`、`agent-browser`、`rg`）、`frontend/`、`references/`、`scripts/`、`models/captcha/captcha-ctc.pt2`（SHA-256: `afc92dfb2b1decdeaff6cfac8c055e6a758d8d537f84f84d5fff28b7acb6c305`）。
- 压缩包内不打包 `README.md`、`THIRD_PARTY_NOTICES.txt`、`SHA256SUMS.txt` 或 `node_modules/`；`SHA256SUMS.txt` 作为 GitHub Release 独立附件发布。

**明确排除出运行时包**：
- `autoSkill/models/captcha/captcha-ctc.onnx`（原始训练导出模型，已移除）
- `autoSkill/models/captcha/convert_onnx_to_pt2.py`（离线转换脚本，已移除）
- `skills/blood/`（Blood 开发指南文档）
- `autoSkill/examples/`（本地靶场与示例，仅用于验证/演示）
- `formal/`、`tests/`、`scripts/`（验证与门禁脚本）

### 1.2 验证工具包（`verify`）
仅供验收/CI 机器使用，与运行时包分离交付：
- `TASK_TOOLS`：`@informalsystems/quint`、`fast-check`、`z3-solver`
- 仓内 `formal/`、`tests/`、`scripts/`、`skills/blood/`、`autoSkill/examples/`

### 1.3 外部专有依赖、许可与平台矩阵
- **浏览器外置声明**：`google-chrome` / Chromium 为专有外置依赖，**不可随离线包再分发**。目标机需自行预装，并通过 `AUTOSKILL_BROWSER_PATH` 指定绝对路径；`agent-browser` 运行时必须设置 `AGENT_BROWSER_SKIP_DOWNLOAD=1`。
- **根级许可证状态**：当前仓库根目录无 `LICENSE` 文件，`package.json` 暂标注 `"license": "UNLICENSED"`，**待仓库所有者确认版权主体与 SPDX 标识**。验证码模型目录包含 `MIT`（`LICENSE`）、`Apache-2.0`（`PaddleOCR-LICENSE`）及训练数据集声明（`NOTICE.md`：`CC BY 4.0` / `CC0 1.0` / `Apache-2.0`）。
- **平台验证状态**：
  - `Linux x86_64`：**已实测**（真断网 `unshare -rnm` 隔离验证通过）。
  - `Linux ARM64`：**待验证**（当前无原生环境，须在 ARM64 实机或 CI runner 复跑）。
  - `Windows x64`：**待验证**（当前无原生环境，须在 Windows x64 实机或 CI runner 复跑）。

## 2. 断网验证脚本使用

```bash
export AUTOSKILL_BLOOD_BIN=/path/to/autoskill-blood
export AUTOSKILL_BROWSER_CLI_BIN=/path/to/agent-browser
export AUTOSKILL_BROWSER_PATH=/usr/bin/google-chrome
export TASK_TOOLS=/path/to/autoskill-task-tools

bash scripts/verify-offline.sh --out-dir /tmp/t11-offline-out
```

- 环境变量 `AUTOSKILL_NET_ISOLATION` 支持 `auto`（默认，优先 `unshare -rnm`，次选 `docker --network=none`，两者皆不可用则 fail-closed）、`unshare`、`docker`、`none`。
- **`AUTOSKILL_NET_ISOLATION=none` 仅用于排查**：报告会明确标记 `isolation_status: "unisolated"`、`verdict: "UNISOLATED_NOT_PASSED"`、`passed: false` 并以非零码退出，不得用于验收。
- 产出物：
  - `offline-verify-report.json`（隔离模式、缓存前后文件数、公网探针结果、`strace`/可选 `iptables` 汇总、数据库回退摘要、内网 AI 边界结果、静态检查与平台矩阵）
  - `outbound-block-log.jsonl`（负向探针、`strace` 非回环 `AF_INET`/`AF_INET6` `connect()` 与可选 `iptables` DROP 计数）
  - `manifest.json`（`runtime` vs `verify` 分包、`package.lock` 7 包锁定信息、`TASK_TOOLS`、`captcha-ctc.pt2` SHA-256、`google-chrome` 外置声明）
  - `SHA256SUMS`（可用 `sha256sum -c SHA256SUMS` 校验）

## 3. 安装 → 业务链路 → 升级 → 回退演练步骤

### 3.1 安装与基线校验
```bash
# 1. 校验交付物完整性
sha256sum -c /path/to/SHA256SUMS

# 2. 解压至目标目录并准备独立数据目录
mkdir -p /opt/autoskill/data
export AUTOSKILL_DATA_DIR=/opt/autoskill/data
export AUTOSKILL_BLOOD_BIN=/opt/autoskill/autoskill-blood
export AGENT_BROWSER_SKIP_DOWNLOAD=1
export NO_PROXY=127.0.0.1,localhost,::1

# 3. 环境自检（无 marrow_run 时 has_captcha_runtime 为 false 不阻塞核心链路）
"$AUTOSKILL_BLOOD_BIN" --version
"$AUTOSKILL_BLOOD_BIN" doctor "$AUTOSKILL_DATA_DIR"
```

### 3.2 核心业务链路冒烟
```bash
"$AUTOSKILL_BLOOD_BIN" project add off_proj "离线验收项目" "http://127.0.0.1:18080"
"$AUTOSKILL_BLOOD_BIN" case add-api off_proj c_health "健康检查" GET "http://127.0.0.1:18080/health" 200 "ok"
"$AUTOSKILL_BLOOD_BIN" kb upsert off_proj "domain" "登录规则" "离线测试知识条目 off_kb_token"
"$AUTOSKILL_BLOOD_BIN" kb search off_proj "off_kb_token"
```

### 3.3 升级前快照与 `db verify` digest
```bash
# 记录基线 state_digest
"$AUTOSKILL_BLOOD_BIN" db verify --data-dir "$AUTOSKILL_DATA_DIR"

# 停服后快照二进制与数据目录
cp -a "$AUTOSKILL_BLOOD_BIN" "${AUTOSKILL_BLOOD_BIN}.prev"
mkdir -p "$AUTOSKILL_DATA_DIR/backups"
SNAP="$AUTOSKILL_DATA_DIR/backups/autoskill.pre-upgrade.db"
cp -f "$AUTOSKILL_DATA_DIR/autoskill.db" "$SNAP"
SNAP_SHA="$(sha256sum "$SNAP" | awk '{print $1}')"
DIGEST_PRE="$("$AUTOSKILL_BLOOD_BIN" db verify --data-dir "$AUTOSKILL_DATA_DIR" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).state_digest)')"
cat > "${SNAP}.manifest.json" <<EOF
{
  "schema_version": 3,
  "checkpoint_id": "pre_upgrade",
  "backup_sha256": "$SNAP_SHA",
  "pre_state_digest": "$DIGEST_PRE"
}
EOF
```

### 3.4 执行升级迁移（`db migrate --checkpoint`）
```bash
# 替换为新版本二进制后执行影子迁移（已是 v3 时幂等返回 idempotent: true）
"$AUTOSKILL_BLOOD_BIN" db migrate --data-dir "$AUTOSKILL_DATA_DIR" --checkpoint upgrade_cp_1
"$AUTOSKILL_BLOOD_BIN" db verify --data-dir "$AUTOSKILL_DATA_DIR"
```

### 3.5 失败回退（停服 → `db rollback --backup` → 回切 `.prev`）
```bash
# 1. 确保 serve 与 worker 已完全停止（无活跃写入者）
# 2. 从已校验备份与 manifest 回滚数据库（自动校验 backup SHA-256 与恢复后 state_digest）
"$AUTOSKILL_BLOOD_BIN" db rollback --backup "$SNAP" --data-dir "$AUTOSKILL_DATA_DIR"

# 3. 切回前一版本二进制
mv -f "${AUTOSKILL_BLOOD_BIN}.prev" "$AUTOSKILL_BLOOD_BIN"

# 4. 校验回退后 digest 与升级前完全一致
DIGEST_POST="$("$AUTOSKILL_BLOOD_BIN" db verify --data-dir "$AUTOSKILL_DATA_DIR" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).state_digest)')"
test "$DIGEST_PRE" = "$DIGEST_POST" && echo "DIGEST_ALIGNED: $DIGEST_POST"
```

> 若同时涉及知识库 Markdown 文件变更，应同步恢复 `projects/` 全目录备份，切勿仅回滚 `autoskill.db`。

## 4. 内网 AI 独立验证配置

默认模式为 `AUTOSKILL_AI_MODE=off`（零网络调用）。接入经授权的内网 OpenAI 兼容服务时，须单独验证：

| 环境变量 | 说明 | 经 `plugin/index.js` 转发 |
|---|---|---|
| `AUTOSKILL_AI_MODE` | `off`（默认）或 `intranet_openai` | 是 |
| `AUTOSKILL_AI_BASE_URL` | 内网端点 URL（禁止携带查询密钥、默认仅允许回环/RFC1918/ULA） | 是 |
| `AUTOSKILL_AI_ALLOWED_HOSTS` | 逗号分隔的内网主机白名单（例如 `llm.internal`） | 是 |
| `AUTOSKILL_AI_MODEL` | 模型名称 | 是 |
| `AUTOSKILL_AI_TIMEOUT_MS` | 单次请求超时（毫秒） | 是 |
| `AUTOSKILL_AI_API_KEY` | **仅从服务端进程环境直接读取** | **否（严禁经插件透传）** |

验证要点：
1. `AUTOSKILL_AI_MODE=off` 时对本地 mock 服务端零命中（0 hits）。
2. `AUTOSKILL_AI_MODE=intranet_openai` 指向回环 mock 时返回 `"source": "ai_assisted"`。
3. `AUTOSKILL_AI_MODE=intranet_openai` 指向公网地址时：
   - 未放行白名单：策略拒绝并回退 `"source": "rules_fallback"`（`ai_url_rejected`）。
   - 断网隔离下即便放行白名单：内核拒连并回退 `"source": "rules_fallback"`。
4. 若同时启用降级开关，插件允许通过白名单透传：`AUTOSKILL_STORE_MODE`、`AUTOSKILL_VERSION_READ_MODE`、`AUTOSKILL_EVIDENCE_VIEW_MODE`、`AUTOSKILL_TASK_WORKER_MODE`。
