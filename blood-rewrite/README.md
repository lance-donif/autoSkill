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
