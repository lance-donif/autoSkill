// Host conventions for autoSkill v3. They live outside the portable skill so the CLI contract stays clean,
// and they describe only what this host actually provides: three tools over one data root.
export const hostGuidance = `本宿主提供三个 autoSkill 工具，数据目录固定为插件配置的那一个，不要另设 AUTOSKILL_WORKSPACE：

- autoskill_read：只读。resource=state 看项目/用例/运行/定时巡检/浏览器会话/交付物快照；cases 看用例文件清单与 AST 门禁结果；case_states 看每个用例最近一次运行的状态；run 与 report 需要 run_id；另有 specs、bugs、schedules、load_tests。
- autoskill_task：改变状态。project.init 写 autoskill.yaml；spec.write 生成 Spec 与 14 列 Excel；run.start 冷启执行（通过即从 draft 晋级到 verified）；run.cancel 协作式取消；schedule.add/toggle/remove 管理定时巡检；sync.export 导出单 ZIP。
- autoskill_browser：直通本机 Playwright 会话。open/navigate、snapshot -i/-c、click、fill、press、wait、eval（不是 evaluate）、get url/title/text、screenshot、tab list/new/select/close、close、captcha auto <输入框@ref>、auth-transfer <地址B>。

用法约定：
1. 不确定当前有什么就先 autoskill_read(resource="state")；state.initialized 为 false 时用 project.init 建项目，不要凭空假设环境或用例。
2. 用例是标准 Playwright Python 函数（test_<id>(ctx)），写在 cases/draft 下；禁止写死域名端口，用 ctx.ui_url()、ctx.api_url()、ctx.var()、ctx.secret()；UI 与 API 共享同一 BrowserContext 登录态。
3. run.start 是异步的：拿到 run_id 后用 autoskill_read(resource="run") 轮询，state 为 completed/failed/cancelled 才是终态；需要防重复提交时带 request_id。
4. 报告在运行完成时一次性生成，用 autoskill_read(resource="report") 取三份文件的路径、字节数与 SHA-256；下载走侧边栏或 /api/autoskill.report。
5. 看页面用 snapshot -i（控件）与 snapshot -c（正文），不要用截图读页面或读验证码；截图只用于留证，screenshot 支持 --ref/--selector/--full-page/--path。
6. 同一任务保持同一个浏览器 session（省略 session 即复用当前 DSH 会话），普通失败不关闭重开；连续两次相同错误先排查原因，记录阻塞并继续不依赖它的功能。
7. 定时巡检由看板进程自己按时钟执行；schedules 里的 next_run_at 与 scheduler 状态是真实值，不要替它另建宿主待办或周期任务。
8. 预期保护：运行失败时只允许调整定位器或前置等待，严禁修改业务断言去迎合缺陷；真实失败保留在 bugs 与运行记录里。`;
