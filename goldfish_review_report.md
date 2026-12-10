# autoSkill Swarm 独立审查 · 第5轮

Status: resolved

四个视角均 completed。设计、代码、实施各返回 3 项 Major，去重共 8 项；结构提出 2 项 Nit（第 124–130 行标题和列名、第 177–183 行 Chromium 前提）。全部 PROPOSE FIX 并采纳。连续干净轮次为 0；达到五轮上限。未决的设计修订 0 项，本轮修改尚未经下一轮独立复核。 审查对象 d1f39182，第 1–189 行。审查结论基于静态阅读，以下修订按用户授权采纳。

### 第5轮审查修订

| 工作路径 | 实施规则 | 回归判据 |
| --- | --- | --- |
| 回放结果丢失（design_critic-5-1；98、165） | 业务动作已开始但结果未持久化时，恢复原回放标识。若无法从目标系统核实效果则记录受阻，待核对后继续。 | Mock 创建后在结果落盘前中断，再恢复和重送，创建计数仍为一。 |
| 项目默认目标（design_critic-5-2；90、94–96） | Swarm 用工作项绑定的目标生成候选级回放配置，项目默认目标只由明确的项目配置操作写入。 | 同一空配置项目向不同回环端口提交；退回首候选后项目配置不变，两份回放各自访问绑定目标。 |
| 运行详情（design_critic-5-3；119、141、149） | 运行读取服务与 autoskill_read 的 run 入口在列出结果或返回单项详情前，按可信会话校验团队、候选版本和证据读取权限。 | B 读 A 的列表和详情均得不到证据，A 的指定 verifier 可读。 |
| 降级候选正文（codebase_details-5-1；138、147） | Swarm 候选正文和版本关联记录均保存于旧消费者枚举范围之外，升级恢复时按原身份重新关联。 | 无回放 ID 的 Swarm 候选跨降级保留；旧版普通会话生成报告时不合并、不回放、不发布该候选。 |
| 回放后计划同步（codebase_details-5-2；143） | runner.mjs 的团队回放记录证据后跳过默认计划同步，仅有效审结事务更新明确绑定的计划行。 | 走生产 runner.execute，在 verifier 暂停时核对原工作簿字节和计划行不变。 |
| 原生报告读取（codebase_details-5-3、implementation_readiness-5-3；145、149） | HostService.read 在解析显式或默认报告时核对入口团队和会话，在生成元数据、reportFiles 或 present 参数前拒绝越界请求。 | 其他团队拿不到元数据及路径；共享协调者从 A 历史入口省略报告编号仍取得 A 的三份文件。 |
| 普通提交竞争编号（implementation_readiness-5-1；94、160） | 项目中所有新用例入口共用取号和预留临界区，包括普通和 Swarm 提交。 | 普通与 Swarm 同时创建，编号不同，各自候选与回放归属正确。 |
| 普通会话补验（implementation_readiness-5-2；98、121、138、165） | 普通请求在合并、恢复和入队前仅选择无团队归属的候选与回放，兼容已有普通用例数据。 | 普通报告完成后，团队暂存的删除用例仍待验，回放计数为零、Mock 数据仍在。 |

---

# autoSkill Swarm 独立审查 · 第4轮

Status: resolved

四视角均 completed。实施、代码、设计各 3 项 Major，结构 2 项 Nit。全部采纳；结构修订见静默提醒正反用例，以及按主题归并第三轮规则。连续干净轮次 0。 审查对象 b750aeba，第 1–185 行。审查结论基于静态阅读，以下修订按用户授权采纳。

### 第4轮审查修订

| 工作路径 | 实施规则 | 回归判据 |
| --- | --- | --- |
| 绑定计划（implementation_readiness-4-1、design_critic-4-2，Major；原 96、168 行） | Swarm 保存时仅记录明确绑定的计划行。审证通过或确认缺陷时，按当前版本幂等写回正式计划；无绑定时跳过项目计划进度，有绑定仅查绑定目录。 | 暂停、退回和迟到回调均不改计划和导出；无绑定的回执不含旧计划编号或下一步。 |
| 正式版本（implementation_readiness-4-2，Major；原 94–96 行） | 更新正式用例时记录基线版本，发布临界区比较该版本，冲突时保留证据并退回核对。 | 两队从同一版本修改同例，后批准方不能覆盖另一团队已发布的版本。 |
| 报告请求与回执（implementation_readiness-4-3、codebase_details-4-1，Major；原 98、135、151 行） | report.build 携带团队运行标识，服务端按可信协调者绑定验证；缺失或歧义时先返回选择提示。plugin/host-journal.mjs 的 Swarm 回执路径、锁、查询均包含团队运行标识。 | 同一协调者两次调用共用请求号并重启，反向查询仍分别取得原团队三份文件；为 A 出报告时 B 回放计数不变。 |
| 模型侧回执（codebase_details-4-2，Major；原 96、119、130 行） | plugin/host-tools.mjs 按团队回执状态 pending_review、候选及回放标识渲染“待独立审证”，工具说明区分单会话发布与团队审证。 | 通过原生工具执行并渲染成功回放，验证显示待审、无重录指示、回放计数为一。 |
| 新旧回放消费者（codebase_details-4-3，Major；原 122、136、179 行） | 生命周期 E2E 的队列消费者使用生产关联查询识别两种记录，仅降级子场景运行旧消费者。 | 新版产出证据，旧版不发布 Swarm 候选，恢复新版后仅发布一次。 |
| 跨团队账号占用（design_critic-4-1，Major；原 90、153 行） | 共享服务按目标系统及账号原子登记占用，所有团队的录制、即时回放与恢复补验共用记录，按持有者释放。 | 两轮同时申请同一 Mock 账号，仅一方开始登录；确认释放后另一轮继续。 |
| 交付下载（design_critic-4-3，Major；原 120、134 行） | plugin/host-routes.mjs 与 plugin/host-service.mjs 在返回字节前校验可信宿主会话、入口团队、报告持久归属。 | B 请求 A 的 Excel 与 Markdown 均取不到内容；共享协调者从 A 历史入口可取原件。 |

---

# autoSkill Swarm 独立审查 · 第3轮

Status: resolved

design_critic 与 implementation_readiness 均 completed，各返回 3 项 Major；structural 与 codebase_details 两次均遇 429，not run。去重后 4 项 Major，均为 PROPOSE FIX。连续干净轮次 0。 审查对象 29c24763，第 1–176 行。审查结论基于静态阅读，以下修订按用户授权采纳。

### 第3轮审查修订

| 工作路径 | 实施规则 | 回归判据 |
| --- | --- | --- |
| 旧计划推断（design_critic-3-1、implementation_readiness-3-1；原第 118、132 行） | case-submission.mjs 的提交内核只采用团队工作项明确绑定的计划行，无绑定时跳过项目活动计划推断。 | 旧计划只剩一条不同标题、预期相反的未执行项时，团队提交沿用自己的预期；旧计划状态不变，工作簿仍引用团队证据。 |
| 唯一登录位（design_critic-3-2、implementation_readiness-3-2；原第 94–96、133 行） | 发布临界区按项目原子复核正式登录身份与版本，同步确定用例和认证配置的归属。其他账号竞争失败时保留证据并标记受阻。 | 从空配置并发批准两个账号，仅胜方成为正式登录；另一团队不得借用其账号继续回放。 |
| 审证身份（design_critic-3-3；原第 94、118 行） | 写入前依据宿主可信会话绑定核对本项指定 verifier，且宿主会话不同于提交者；与版本检查在同次状态提交完成。 | worker 自审被拒后仍待审，指定 verifier 提交相同结论才可发布。 |
| 遗失回执（implementation_readiness-3-3；原第 135 行） | 服务端将团队、成员、请求标识和候选关联随提交持久化。host-operations.mjs 和 host-service.mjs 的恢复路径按该键查询服务端并重建回执。 | 候选落盘后丢弃响应，宿主重启后重送应找回原候选、新草稿完整、回放仅一次。 |

---

# autoSkill Swarm 设计独立评审 · 第二轮

Status: resolved

第二轮 7 项修订已全部采纳，实施位置和逐项验收判据见[第二轮修订](docs/designs/autoskill-swarm.md#服务端与宿主集成回归)。本轮静态审查覆盖 [修订设计](docs/designs/autoskill-swarm.md) 第 1–162 行，Git 文件对象 `c290d605be0a7cb9e13bdfaa2615ccc55401ecc9`。第一轮报告保留在本文后半部分。此轮未执行 DSH 实机验证。

| 评审 | 状态 | 发现数 |
| --- | --- | --- |
| design_critic | completed | 4 |
| codebase_details | completed | 4 |
| implementation_readiness | completed | 4 |
| structural | not run | 首次及重试均返回 429，未取得报告 |

三份报告共 12 条发现，合并为 7 项，其中 1 项 Blocker、6 项 Major。首轮关于发布时机与报告范围的规则已写入文档；在登录回执、清单及交付路径仍有遗漏。本轮不满足干净轮次要求，连续干净轮次为 0。下列记录保留本轮审查时的依据和建议。

## Blocker · 延迟发布与现有登录回执冲突

- 编号：design_critic-2-1（Blocker）、implementation_readiness-2-1（Blocker）、codebase_details-2-1（Major）。位置：[设计第 94–98、119、135 行](docs/designs/autoskill-swarm.md#L94)。
- 依据与影响：server/app.mjs:2817–2821 依据 published_ids 判定通过，3176–3181 可能将未发布登录重新暂存。暂停 verifier 后，已通过回放的候选可能更换标识并重复补验。
- PROPOSE FIX：第 4 步区分回放完成与发布完成。按原候选绑定的回放记录返回待审证；登录候选已回放时复用原标识。暂停 verifier 再补验，断言候选和回放标识不变、执行次数为一次。同时覆盖首次可重做失败时的 discard 分支，确保 verifier 能查看原始失败证据。

## Major · 跨成员浏览器绑定校验太迟

- 编号：codebase_details-2-2。位置：[设计第 44、78、118、134 行](docs/designs/autoskill-swarm.md#L44)。
- 依据与影响：host-service.mjs:371–375 采用显式 session；server/app.mjs:2940–2945 优先按 browser_session 读取草稿。同队 A 可能在保存前就操作了 B 的页面。
- PROPOSE FIX：在执行浏览器动作及读取提交草稿前校验持久的成员、工作项版本和浏览器绑定。测试 A 显式选 B 的浏览器进行动作与提交，要求 B 的页面、草稿、候选数均保持原值。

## Major · 清单仍可能跨团队互相勾选

- 编号：codebase_details-2-3、design_critic-2-2、implementation_readiness-2-2。位置：[设计第 80、86、98、121、138 行](docs/designs/autoskill-swarm.md#L80)。
- 依据与影响：test-scope.mjs:37–54 按项目保存清单；server/app.mjs 按项目勾选和查询未测项。两支团队各自的第 1 项可能互相覆盖。
- PROPOSE FIX：将团队运行范围传入登记、勾选、恢复及报告缺口查询。验收同项目双团队同条目号、不同原始预期，B 提交后 A 仍未测且预期不变；保留普通单会话的登记语义。覆盖同名条目自动补勾和重启后的清单恢复；将 test-scope.mjs 列入实施计划。

## Major · 业务用例可能引用另一团队的未发布登录

- 编号：codebase_details-2-4、design_critic-2-3。位置：[设计第 90、94–98、119、139 行](docs/designs/autoskill-swarm.md#L90)。
- 依据与影响：candidate-publication.mjs:530–539 在项目中找最近的暂存登录；case-submission.mjs:448–451 和 server/app.mjs 登录去重、延后回放路径使用此候选。
- PROPOSE FIX：给未发布登录依赖绑定团队运行、账号和候选版本，在依赖构建、去重和延迟回放判断时同时校验。B 先暂存登录，A 使用另一 Mock 账号，核对依赖和证据归属。还应检验已发布登录的账号匹配规则，沿用项目唯一登录约束时明确多账号受限条件。

## Major · 同名需求的后一次交付可能覆盖前一轮工作簿

- 编号：design_critic-2-4。位置：[设计第 121、129–130、137–138 行](docs/designs/autoskill-swarm.md#L121)。
- 依据与影响：task-reports.mjs:745–752、delivery-layout.mjs:134–138、346–359 和 deliverables.mjs:209–213 按需求选择目录并可覆写固定名称的 Excel，旧报告可能打开新数据。
- PROPOSE FIX：为不同团队运行保留独立交付目录；同一需求名交付两次，再从前轮报告打开工作簿，逐行验证并核对三份文件的归属。

## Major · 重复提交可能消费下一条浏览器草稿

- 编号：implementation_readiness-2-3。位置：[设计第 94、118、134 行](docs/designs/autoskill-swarm.md#L94)。
- 依据与影响：host-service.mjs:248–256 允许草稿提交绕过原回执。取号幂等不能防止旧请求重新读取已改变的浏览器草稿。
- PROPOSE FIX：在读取或消费草稿前按团队、成员与请求标识查原回执，同键不同载荷返回冲突。开始下一条录制后重送前一提交，验证原回执、新草稿和回放次数。

## Major · 降级后旧消费者可能提前发布在途 Swarm 候选

- 编号：implementation_readiness-2-4。位置：[设计第 96、118、147 行](docs/designs/autoskill-swarm.md#L96)。
- 依据与影响：旧版 candidate-publication.mjs:284–307 按 run-links 找回候选并发布。若沿用兼容格式，降级后到达的回调可能绕开独立审证。
- PROPOSE FIX：明确降级前排空在途 Swarm 回调或隔离其链接的实施路径，保留普通单会话续跑。测试降级后收到迟到的登录回放：正式库及认证配置不得出现未经审证的版本。

---

# autoSkill Swarm 设计独立评审 · 第一轮

Status: resolved

11 项修订均已获采纳并写入设计。以下位置及差异描述以原评审版本为准。

目标为 [正式设计](docs/designs/autoskill-swarm.md)，版本 `d4a71e3`，范围为第 1–147 行。四个独立评审均完成，读取了各自角色、指定标准、设计全文及四份基线文件。静态审查，未执行 DSH 实机验证。

| 评审 | 标准 | 状态 | 原始发现数 |
| --- | --- | --- | --- |
| design_critic | 功能规格 | completed | 4 |
| structural | 功能规格 | completed | 3 |
| implementation_readiness | 实施就绪 | completed | 5 |
| codebase_details | 实施就绪 | completed | 4 |

合并重复发现后共 11 项，含 2 项 Blocker、9 项 Major。各 ID 保留原评审等级。本轮尚未满足干净轮次条件，本轮修订已应用，下一轮独立复审待确认。基线为 `plugin/COMPATIBILITY.md`、`plugin/host-service.mjs`、`skills/autoskill/app/autoskill/case-submission.mjs` 和 `tests/swarm-full-lifecycle-e2e.test.mjs`。下文以文件名引用的生产模块位于 `skills/autoskill/app/autoskill/`。

## Blocker · 独立审证前可能已发布正式用例

- 编号 `design_critic-1-1`。同项合并 codebase_details-1-1（Blocker）、structural-1-1（Major）、implementation_readiness-1-1（Blocker）。
- 设计位置：[第 74–75、86–92、113–115 行](docs/designs/autoskill-swarm.md#L74)。
- 依据与影响：candidate-publication.mjs:299–307 回放后调用 publish 和 publishAuthInternal；生命周期测试第 633、662 行在提交返回时检查 published_ids。审证退回时，其他任务可能已引用该用例或登录配置。
- PROPOSE FIX：在保存与审证一节明确：Swarm 保存时仍冷回放，结果先挂在该版候选上。独立审证通过后对同一版幂等发布；退回保留证据，修订另起版本。暂停 verifier 时直接检查正式用例和认证配置；普通单会话保留原发布时机。

## Blocker · 生成 A 的报告可能触发 B 的回放

- 编号 `codebase_details-1-2`。同项合并 implementation_readiness-1-2（Blocker）。
- 设计位置：[第 86、112、115、123–124 行](docs/designs/autoskill-swarm.md#L86)。
- 依据与影响：server/app.mjs:3355–3372 按项目先补验再生成报告。case-submission.mjs:1060–1071 按项目合并或恢复候选。即使最后过滤报告，也可能已经操作了另一团队的业务数据。
- PROPOSE FIX：在合并、恢复、空闲自动验真、剩余项查询及报告生成入口传递同一团队运行和候选范围。构造同项目 A、B 各有暂存候选，仅 A 出报告，断言 B 的回放数和业务数据均不变。

## Major · 旧回复无法唯一定位所属团队

- 编号 `design_critic-1-2`。
- 设计位置：[第 15、46、50、111、114 行](docs/designs/autoskill-swarm.md#L15)。
- 依据与影响：同一个协调者宿主会话可连续产生两轮独立调用，而计划只写按会话定位。
- PROPOSE FIX：让回复入口携带持久团队运行标识，切换时校验会话归属。同一对话连开两轮再点击各自的入口，分别恢复对应消息、成员及阅读位置。

## Major · 改派后的迟到审证缺少版本检查

- 编号 `design_critic-1-3`。
- 设计位置：[第 78、92、112–113、123 行](docs/designs/autoskill-swarm.md#L78)。
- 依据与影响：旧 verifier 结论可以引用真实提交，却已不属于当前负责人或当前候选。
- PROPOSE FIX：提交审证结论时原子核对团队、工作项、指派版本和当前候选版本。过期结论仅追加到原提交历史；检验当前工作项、正式库与报告均不变。

## Major · 延迟回放缺少审证和最终交付顺序

- 编号 `design_critic-1-4`。
- 设计位置：[第 74、86、90、113、115 行](docs/designs/autoskill-swarm.md#L74)。
- 依据与影响：暂存会返回空 run_id。现有 report.build 能先补验随即生成报告，此时 verifier 可能尚未读到证据。
- PROPOSE FIX：将补验结果就绪、唤醒 verifier、审结、最终交付分开。若仍受阻，在报告中保留原因。恢复或重复请求应复用同次补验，验收执行次数和报告引用的结论。

## Major · 并发保存时可能取得同一用例编号

- 编号 `codebase_details-1-3`。
- 设计位置：[第 78、112–113、122 行](docs/designs/autoskill-swarm.md#L78)。
- 依据与影响：case-submission.mjs:595–600、932–958 的取号与加锁暂存分离，批内预留集合不能覆盖两个独立请求。串行提交验收覆盖不到该窗口。
- PROPOSE FIX：把跨请求取号和预留纳入同一原子写入，并保持重试幂等。两名 worker 同时保存不同新用例，核对编号不同、证据分别挂回原提交。

## Major · 现有 E2E 不能证明跨成员隔离

- 编号 `codebase_details-1-4`。
- 设计位置：[第 116、120–122、140–141 行](docs/designs/autoskill-swarm.md#L116)。
- 依据与影响：tests/swarm-full-lifecycle-e2e.test.mjs:512–516 共用同一宿主身份；浏览器夹具已有按会话区分上下文的能力。
- PROPOSE FIX：明确建立协调者、两名 worker、verifier 四个宿主身份。分别从两个独立浏览器草稿读回 mock-A 和 mock-B，并断言提交归属。

## Major · 唤醒、额度暂停和静默提醒缺少接入步骤

- 编号 `structural-1-2`。同项合并 implementation_readiness-1-5（Major，另需明确静默判据和提醒去重）。
- 设计位置：[第 106–116、128–132 行](docs/designs/autoskill-swarm.md#L106)。
- 依据与影响：补充验收写明行为，实施表未分配接收事件、恢复状态和检测停滞的职责。
- PROPOSE FIX：把三种宿主能力加入第一步探测。在适配器记录事件来源和暂停原因，验收同一事件只提醒一次、待命收到提及后恢复，并记录无法观测的宿主信号。

## Major · 同账号互斥缺少可执行的调度判据

- 编号 `structural-1-3`。
- 设计位置：[第 20–24、42、90、116、133 行](docs/designs/autoskill-swarm.md#L20)。
- 依据与影响：即时冷回放可能挤下同账号录制成员，错开操作未规定冲突如何识别和释放。
- PROPOSE FIX：在工作项记录账号资源及互斥条件，由协调者将冲突的录制与登录回放串行化，确认释放后再派发。用单点登录 Mock 场景验证冲突组串行、独立组仍可并行。

## Major · 缺少区分重复投递和同会话第二次调用的实机取证

- 编号 `implementation_readiness-1-3`。
- 设计位置：[第 42、110–112、120 行](docs/designs/autoskill-swarm.md#L42)。
- 依据与影响：第一步只区分 Skill 和父团队。两次独立调用与同次重送的会话标识可能相同。
- PROPOSE FIX：将同一会话内一次调用重送、两次独立调用并列记录。仅在证实宿主标识具备相应区分能力后确定唯一键；无法区分时把宿主能力记为受阻。

## Major · 提交在途时改派，回放结束可能推进错误版本

- 编号 `implementation_readiness-1-4`。
- 设计位置：[第 73–78、112–113 行](docs/designs/autoskill-swarm.md#L73)。
- 依据与影响：领取阶段的原子检查不覆盖 A 已保存、改派 B、A 的冷回放才结束这一顺序。
- PROPOSE FIX：提交及回放回调绑定指派与候选版本。迟到回调可记入历史；更新当前任务状态时须再比较版本。新增该交错顺序的测试，与迟到审证分开验收。
