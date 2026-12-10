# 项目 QA 兼容入口

## 接口

在技能包目录运行 `node scripts/qa.mjs <command> [project] [extra]`。命令包括项目初始化、校验、覆盖率统计、API 回放、用例导入和报告导出。模块也导出 `runApi`、`reportProject`、`exportProject` 以及项目存储接口。[qa.mjs:main] [qa.mjs:runApi]

## 不变量

- `doctor` 可省略项目目录，其余命令先将项目路径解析为绝对路径。[qa.mjs:main]
- `coverage` 先校验项目，仅在需求数大于零且全部覆盖时返回 0。运行 `run-api` 时，只要有一条结果的状态不等于 `Pass`，退出码就是 2。[qa.mjs:dispatchProjectCommand]

## 副作用

- `save-cases` 读取指定的 JSON 文件，调用项目存储接口保存用例。`export` 和 `report` 分别调用项目导出和报告生成函数。[qa.mjs:dispatchProjectCommand]
- `doctor` 向标准输出写入诊断结果，检测项为假时也返回 0。[qa.mjs:main]

## 验证

在仓库根目录运行 `npm test`。
