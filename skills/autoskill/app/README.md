# 应用目录

CLI 和仪表盘分别以 Node.js 进程和浏览器模块为入口。

## 子目录与入口

- [CLI 入口](./autoskill/main.mjs)导出 `main`。直接运行入口文件时，程序使用它的返回值设置进程退出码。[autoskill/main.mjs:isMainModule]
- [HTTP 服务](./autoskill/server/app.mjs)通过 `serve` 监听选定的主机和端口。[autoskill/server/app.mjs:serve]
- [仪表盘页面](./ui/index.html)加载 `/js/main.js`，并提供导航栏、主视图和状态消息的挂载位置。[ui/index.html:#view]
