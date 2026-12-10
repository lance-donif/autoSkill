# 仓库脚本

本页覆盖仓库检查、本地 DSH 驱动、离线素材下载和 Windows x64 打包。浏览器中的对齐测量另见[网格线探针](./gridlines/README.md)。

## 接口

- 审查工具提供 `files`、`view`、`search`、`check`。仓库检查可用 `--changed` 选择增量检查。[code-review.mjs:main] [check-rules.mjs:main]
- DSH 驱动提供 `serve`、`call`、`prompt`、`stop`，编程接口返回调用函数、关闭函数和会话信息。[dsh-harness.mjs:main] [dsh-harness.mjs:startHarness]
- Linux 素材下载支持 x64、arm64，Windows 素材下载针对 x64。Windows 打包入口接受 `--assets`、`--output` 和可选的 `--zip`。[fetch-linux-assets.mjs:main] [fetch-windows-assets.mjs:main] [build-windows-bundle.mjs:main]

## 不变量

- 包清单、锁文件和服务端回退版本必须一致。审查工具要求目标真实路径在指定根目录内。[check-rules.mjs:checkVersionParity] [code-review.mjs:sourcePath]
- DSH 控制端口绑定本机 IPv4 回环地址，就绪探测同时核对服务名和实例标识。[dsh-harness.mjs:serve] [dsh-harness.mjs:startHarness]
- 素材下载目录必须在仓库外。Windows 打包使用新输出目录并校验锁文件与归档摘要。[fetch-linux-assets.mjs:main] [fetch-windows-assets.mjs:main] [build-windows-bundle.mjs:checkSources] [build-windows-bundle.mjs:build]

## 副作用

- 下载工具联网获取素材并写入 `download-sources.json`。打包工具解压归档、启动冒烟检查子进程并写出离线包及摘要清单。[fetch-linux-assets.mjs:main] [fetch-windows-assets.mjs:main] [build-windows-bundle.mjs:build]
- 审查规则在独立 Node 子进程运行。DSH 驱动创建工作目录、启动仪表盘，并向 `harness-transcript.jsonl` 追加已识别工具的参数与结果。[code-review.mjs:runRuleIsolatedAsync] [dsh-harness.mjs:startHarness]

## 覆盖范围与验证

接口、不变量和副作用只覆盖上述六个脚本。其余脚本及 review_rules 目录的独立侦察受并发配额限制，尚待核验。

在仓库根目录运行 `npm test`。
