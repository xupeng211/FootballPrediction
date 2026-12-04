# FootballPrediction — AI 开发工作流权威

> 本文件是本仓库唯一的 operational workflow authority。最后复核：2026-08-21。
> 业务入口以 [README.md](README.md) 的 `Canonical Business Entrypoints` 为准；详细工作流见
> [docs/AGENT_WORKFLOW.md](docs/AGENT_WORKFLOW.md)。其他工作流文档只能解释背景或指向这两处，不能另行定义规则。

## 1. 安全边界

- 所有回复、注释和日志优先使用中文。
- 不直接修改 `main`，不在 `main` 上开发或提交。先确认 branch、worktree 和 dirty state。
- 新 feature branch/worktree 的基线必须明确取自最新 `origin/main`；不要从可能落后的本地 `main` 猜测基线。
- 保护用户已有修改；不得使用 `reset --hard`、`clean`、覆盖式 checkout、force-push 或删除未知工作。
- 先读后改、最小修改、只做当前任务范围内的变更。
- 默认在 `dev` 容器中运行 Node/Python 业务命令；数据库、网络抓取、raw 写入、训练、预测、backtest、模型激活和 migration apply 均需单独授权。
- 不使用模拟数据替代真实链路；不保存或打印完整 HTML、`raw_data` 或 `pageProps`。
- 数据入口使用 README 和 `docs/data/FOTMOB_CURRENT_STATE.md` 指定的 `make data-*` 安全门禁；不要直接运行 legacy production、harvest、backfill 或 discovery 入口。
- 新增模块、脚本、writer、mapping、migration 或数据合同前，先阅读 `docs/CAPABILITY_INDEX.md`，搜索既有 symbol 和调用者，并说明不能复用的原因。

## 2. 开始任务

开始任何写操作前，记录：

```text
PROJECT_ROOT=
CURRENT_BRANCH=
CURRENT_HEAD=
CURRENT_DIRTY_STATE=
BASE_SHA=
```

确认当前不是 `main`。若在 `main`，先创建 feature branch；若已有未提交修改，原样保护，不能为了切 branch 而覆盖它。优先使用现有 worktree；需要新 worktree 时先确认目标路径不含用户工作。

### 2.1 能力审计与 current-state 回流

任何可能改变长期业务能力、canonical 入口、能力状态、训练/评价行为、数据或模型合同、授权边界、主要 blocker 或里程碑结论的任务，在实现前必须先核对既有能力和当前战线，并在任务记录或 PR `Documentation Impact` 中声明：

```text
EXISTING_CAPABILITIES_REVIEWED=YES
CURRENT_MILESTONE_REVIEWED=YES
```

涉及长期业务能力或目标架构的任务还必须阅读
`docs/PROJECT_VISION.md`，并在任务记录或 PR `Scope` 中确认：

```text
VISION_ALIGNMENT_REVIEWED=YES
```

确认时至少判断：新能力对应 PROJECT_VISION 的哪一层、是否已有能力可以复用、是否是当前
战线的真实缺口，以及是否会制造 North Star 之外的无关系统。普通 typo / bugfix 若不改变
长期能力或目标架构，不要求修改 PROJECT_VISION 或填写上述判断。

任务结束前必须判断并填写：

```text
CAPABILITY_INDEX_UPDATE_REQUIRED=YES|NO
ACTIVE_MILESTONE_UPDATE_REQUIRED=YES|NO
PROJECT_STATUS_UPDATE_REQUIRED=YES|NO
README_ENTRYPOINT_UPDATE_REQUIRED=YES|NO
PROJECT_MAP_UPDATE_REQUIRED=YES|NO
PROJECT_VISION_UPDATE_REQUIRED=YES|NO
```

判断为 `YES` 时必须在同一 PR 回写对应的现有 current-state 文档；判断为 `NO` 时，PR `Documentation Impact` 必须给出具体原因，不能只写 `n/a`、`none`、`not needed`、`无需` 或同义空话。小型 typo / bugfix 若未改变能力、状态、入口、合同或 blocker，可以声明 `NO`，但仍须说明未改变的边界。具体映射和机器检查复用 `docs/DOCUMENTATION_GOVERNANCE.md` 与现有 `AI Workflow Gate`，不得创建第二套 PROJECT_MAP、ASSET_MAP 或 workflow authority。

## 3. 任务分类

Canonical Prematch Feature Frame 的已批准精确业务路径组合使用
`docs/data/CANONICAL_PREMATCH_FEATURE_FRAME_CONTRACT.md` 完成领域合同回流；
必须实际更新并如实声明该文档，不能借用其他合同、任意业务路径或跨领域混合变更。
具体有限路径集合由现有 `scripts/ops/helpers/documentation_backflow.py` 维护。
FotMob 单条终场赛果只为 `FP_FOTMOB_FINAL_RESULT_ASOF_OFFLINE` 的 CRITICAL
业务任务映射精确十一条路径。按准确 Git 修订核对 GD-A02 事实合同、模型时点合同和能力
索引的原位可见更新，并在 Documentation Impact 如实声明合同与能力均已变更。
本地预检和远端 PR 门禁共用专用锁定 Markdown 解析器，只在获批的 FotMob 和 Stage D
后续记账、历史消费凭证兼容、单次试采赔率投影、已保存响应补录、逐场补漏、同账期接续或下一账期接续工单比较文档时初始化。
范围合同须经现有门禁验证。删除、改名、空壳替代、混入其他路径均拒绝；正文语义仍由
正式独立审核判断。
Stage D 后续记账离线核验只为 `FP_STAGE_D_FORWARD_ACCOUNTING_OFFLINE` 的
CRITICAL 业务工单映射固定九条路径。准确提交内须原位更新 Stage D 领域合同、README、
能力索引、活动里程碑和项目状态的可见正文，并如实声明影响。只改标题、隐藏内容或空白
不能满足回流要求。专用门禁只由该工单的已验证 scope ID 或变更中的专用范围合同文件触发。
其他工单对共享源码或测试的改动沿用通用门禁。旧跨月映射与此次记账规则分别匹配。
Stage D 后续记账正式接入使用独立的 `FP_STAGE_D_FORWARD_ACCOUNTING_RUNTIME` CRITICAL
业务工单。它仅授权门禁固定的十一条普通文件路径，包括其专用范围合同，并同样要求上述
五份权威文档相对共同 Git 基线原位更新可见正文。工单 ID、范围引用和影响声明须匹配；
各 Stage D 工单分别按自身范围验收，正式接入映射本身不授予生产或供应商操作权限。
额度裁决原子发布仅为 `FP_STAGE_D_QUOTA_ADJUDICATION_ATOMIC_PUBLISH` 的 CRITICAL
业务工单识别三条精确路径。须在准确 Git 修订新增专用范围合同、原位修改既有实现和
回归测试，三条均为普通文件。门禁核对工单与 PR 引用，并要求文档影响各项为 no、
提供具体理由。该映射不授予真实执行权限。
历史消费凭证兼容仅匹配 `FP_STAGE_D_HISTORICAL_CONSUMPTION_MARKER_COMPAT` 的 CRITICAL
业务工单和四条固定路径。须新增专用范围合同，原位修改实现、回归测试和 Stage D 领域合同。
现有锁定解析器核对准确 Git 修订的可见合同正文变化，PR 须声明实际领域合同回流。
单次试采赔率投影仅匹配 `FP_STAGE_D_SINGLE_CAPTURE_PROJECTION` 的 CRITICAL 业务工单。
门禁固定九条路径，含新范围合同、三份赔率投影源码、一份回归测试和四份现有权威文档。
该业务工单的任务类型是 `source-code`，使用自己的同名范围合同。
Stage D 领域合同、能力索引、活动里程碑及项目状态须在准确 Git 修订原位更新可见正文。
工单须按四份文档声明实际影响。此映射只约束发布范围，正式补录与采集权限仍由原流程决定。
登记此映射的 `FP_STAGE_D_SINGLE_CAPTURE_PROJECTION_GATE` 是独立的
`workflow-governance`、CRITICAL 工单。其同名范围合同仅授权六条治理文件路径，
不能作为九条业务路径的发布依据。
已保存响应补录对应独立 `FP_STAGE_D_CAPTURE_BACKFILL` CRITICAL 业务工单。
范围为八条普通文件路径，新增补录入口、专项测试及同名范围合同，原位更新 README、
Stage D 领域合同、能力索引、活动里程碑和项目状态。门禁核对准确 Git 修订与五份
文档的可见正文。登记该映射的独立治理工单为 `FP_STAGE_D_CAPTURE_BACKFILL_GATE`，
其范围合同仅授权五条治理文件路径。正式补录须经原有 Owner 授权。
已保存响应逐场补漏仅匹配 `FP_STAGE_D_CAPTURE_SUPPLEMENT` CRITICAL 业务工单。
门禁固定三十六条普通文件路径，含原十九条路径、撤回登记与异机备份恢复的十二条路径，
共享备份输入枚举 `snapshotInputs.js`、受控采集专项测试 `stage_d_controlled_initialization.test.js`、
共享快照验证器 `snapshotVerifier.js` 及本地和 R2 的两份读取实现。
十二条中新增撤回清单模块、独立登记模块、登记入口和登记专项测试，原位修改异机备份及恢复
入口、共享快照写入与恢复实现、三份备份专项测试和备份领域合同。准确 Git 修订须更新 README、
两份 Stage D 领域合同、能力索引、活动里程碑和项目状态的可见正文。PR 须声明实际影响。
初始登记由 `FP_STAGE_D_CAPTURE_SUPPLEMENT_GATE` 完成。独立治理工单
`FP_STAGE_D_CAPTURE_SUPPLEMENT_SCOPE_EXTENSION` 在该映射中增加
`atomicPublisher.js`，用于在交易发布点复核补漏批准期限。该治理工单只允许修改自身合同及
四份治理文件。独立治理工单 `FP_STAGE_D_CAPTURE_SUPPLEMENT_AS_OF_SCOPE_GATE`
只在该业务映射增加 `asOfView.js`，供补漏报价的快照查询核验，治理变更限自身合同及四份治理文件。
独立治理工单 `FP_STAGE_D_CAPTURE_SUPPLEMENT_PRE_SEND_SCOPE_GATE` 只在该映射
增加 `stageDOperations.js` 和 `stage_d_operations.test.js`，用于在供应商请求前核验补漏撤回
留档是否阻断发布，并验证故障时无传输。治理变更限自身合同及四份治理文件。
独立治理工单 `FP_STAGE_D_CAPTURE_SUPPLEMENT_RECOVERY_SCOPE_GATE` 登记上述十二条路径，
治理变更限自身合同及四份治理文件。独立治理工单 `FP_STAGE_D_CAPTURE_SUPPLEMENT_BACKUP_SOURCE_SCOPE_GATE`
在同一业务映射增加 `snapshotInputs.js`，治理变更限自身合同及四份治理文件。
独立治理工单 `FP_STAGE_D_CAPTURE_SUPPLEMENT_CONTINUATION_SCOPE_GATE` 在同一映射增加既有的
受控采集专项测试，用于验证恢复后同账期和跨账期接续。治理变更限自身合同及四份治理文件。
独立治理工单 `FP_STAGE_D_CAPTURE_SUPPLEMENT_RESTORE_LIMIT_SCOPE_GATE` 在同一映射仅增加
`snapshotVerifier.js`、`localTransport.js` 和 `r2Transport.js`，供恢复读取撤回材料前及读取时核验字节上限。
治理变更限自身合同及四份治理文件。
正式补录、异机登记部署、真实备份及恢复激活须分别验收授权。
同账期接续只为独立 `FP_STAGE_D_SAME_PERIOD_CONTINUATION` CRITICAL 业务工单
识别固定九条普通文件路径。新增同名范围合同，原位更新两份记账源码、两份专项测试、
Stage D 领域合同、能力索引、活动里程碑和项目状态。门禁核对准确 Git 修订的四份
可见正文及工单影响声明。登记该映射的独立治理工单为
`FP_STAGE_D_SAME_PERIOD_CONTINUATION_GATE`，其合同仅授权五条治理文件路径。
发布范围登记不授予实际续跑、跨月或调度权限。
下一账期接续只为独立 `FP_STAGE_D_NEXT_PERIOD_CONTINUATION` CRITICAL 业务工单识别
固定九条普通文件路径。新增该工单范围合同，原位更新两份记账源码、两份专项测试、
Stage D 领域合同、能力索引、活动里程碑和项目状态。门禁核对准确 Git 修订的可见正文
和工单影响声明。独立登记工单 `FP_STAGE_D_NEXT_PERIOD_CONTINUATION_GATE` 的范围限
自身合同及四份治理文件。真实接续、供应商请求和调度仍须按原有流程判定及授权。
业务领域合同不等于工程工作流授权合同：实际修改治理逻辑仍须更新本文件及
`docs/AGENT_WORKFLOW.md`；Stage D 精确映射、未知领域拒绝、混合发布禁令及原有安全与审核要求不变。

### NORMAL

小 bug、局部业务逻辑、UI、文档、低风险 refactor 和不改变 DB/write/runtime 安全边界的普通功能。默认流程：

```text
feature branch/worktree → 实现 → make verify-targeted → commit/push → PR
→ required CI → owner merge decision → main Production Gate → DONE
```

NORMAL 必须有一份当前有效的独立 review，默认且确定性选择 `claude-code-deepseek`；Controller 可明确选择 Codex，绝不因基础设施故障静默 fallback。

### STRICT

DB/schema/write boundary、data ingestion、identity/auth/security、生产 runtime 语义、训练/模型激活、关键架构变化和高影响破坏性行为；无法由现有 path/task classifier 安全归类时也按 STRICT 处理。流程在 NORMAL 基础上增加：

```text
relevant/full validation → 一个 exact-head independent adversarial review → PR
```

STRICT 的唯一必需 primary independent reviewer 是 `codex-cli`；DeepSeek 只能作为 advisory，不能替代 Codex。
STRICT PR 还必须在 PR 正文提供最小 `Strict Review Evidence`：provider、结果、时间戳和被审查的完整 40 字符 SHA；required governance path 验证 evidence 是否存在、格式正确且绑定当前 PR HEAD，并用现有 task/path classifier 拒绝高风险变更声明为 NORMAL 来绕过 review。

### CRITICAL

改变 review authority、凭据/认证、生产授权、不可逆数据操作、模型生产决策或 fail-closed 控制的任务必须使用 CRITICAL。它要求同一 base/head/diff/mission/scope 上彼此独立的 `codex-cli` 与 `claude-code-deepseek` 两份 current receipt；任一缺失、NO_VERDICT、stale、无效或 P0/P1/P2 都 fail closed。P3 始终记录但不阻塞。不得隐式降级 class 或 fallback backend。

CRITICAL receipt 的 authority split 保持在现有 `ENGINEERING_INDEPENDENT_REVIEW` assurance model 内：本地 `agent-merge-ready`/Execution Controller 读取并验证 source tree 外的 owner-only physical receipts；GitHub required CI 不读取这些本地 external files，也不把 PR 正文自填的 provider/result 当作 receipt validity。远端 CI 只验证 exact PR HEAD、mission/workflow metadata、required checks 和最终 review-evidence contract；Owner/Controller 只有在本地双 receipt validation 与远端 required CI 均通过后才可 merge。这不提供 cryptographic 或 hostile-builder resistance。

DeepSeek canonical runner 的 `--retain-invocation` 模式保留本轮工作区、隔离运行目录及已安全写入的证据；旧调用默认清理行为不变。保留不构成审核结论；Controller 仍须验证原有 receipt，并在证明同一操作相关进程树停止之前不得消费该结论。停止不明时保留现场并拒绝后续派发；隔离运行目录中的未知内容按私有资料处理。

保留模式的 `client-effort.json` 记录绑定本次输入和会话的客户端推理强度观测。证据缺失或不匹配时记为 `UNKNOWN`。审核工具的明确输出上限错误归类为 `OUTPUT_TOKEN_LIMIT`，本轮仍为 `NO_VERDICT`。这些诊断字段不参与 receipt 验证或派发授权。

Receipt 的生成与结构/完整性验证只证明审核事实，不单独证明进程树停止或授予交付权限。通用 consumer 没有独立停止检查；集成方必须遵守“生成产物 → 同次整树证停及绑定原件核验 → 独立消费 → 后续派发”的既有前置条件，不能把 runner 退出或 receipt 出现当作停止证明。停止 UNKNOWN 必须保留现场、阻断消费及后续派发；具体已验证范围与局限见详细工作流的 DeepSeek Controller 保留模式章节。

Stage D 工单 `FP_STAGE_D_FORWARD_ACCOUNTING_RUNTIME` 的正式 DeepSeek 审核只接受受信 Controller
按本轮批准冻结的四块输入，第 2 块显式 low，其余使用隔离默认设置。派发及正式消费均需
Controller 先核验固定 Harness、业务 Git 来源及其注册的干净准确 BASE，再从该 BASE 导入工具。
读取凭据、启动捕获进程和消费原件前重新验证捕获程序来自 BASE 的固定普通 Git blob。
正式入口使用该受控上下文，通用 CLI 对此工单关闭。每块先核对同次监护器 ECHILD、
实际子进程与原始会话，再封存该块并允许下一块启动。完成四块才可能形成专用 v2 收据；
同一批准目录内的失败和已用额度保留。旧 v1 可按原规则作历史核验。治理补丁自身使用未修改
可信 BASE 上的原默认双审。Controller 的信任来源和具体接口见详细工作流。

DeepSeek 冻结源码输入合同 `frozen-git-source-context/v1` 仅用于
`FP_CANONICAL_CONTRACT_BACKFLOW_MINIMAL_FIX` 的固定已核实依赖。准备器只读准确
BASE/HEAD Git blob，validator 独立重建上下文及实际 Prompt 字节；完整 Diff、
分块覆盖与工具隔离不变。旧 v1 输入和 Receipt 含义保持，不追认旧结论。
本合同补丁须由候选外未修改 BASE 的原 canonical 双审与验证器独立验收；
测试不替代审核，正式发布、CI、Owner Merge 和合并后 Gate 仍须分别满足。

## 4. Canonical validation profiles

最终公开给 agent 的验证接口只有三种：

```bash
make verify-targeted   # NORMAL 的受影响测试和必要静态检查
make verify-pr         # 与 GitHub PR Production Gate 共享实现
make verify-strict     # STRICT 的 relevant/full、安全和完整性验证
```

`make verify-targeted`、`make verify-pr`、`make verify-strict` 是唯一公开的 validation profiles。
仓库已有的 `make test-unit`、`make test`、`make ci-local-pr`、`make workflow-pr-check` 等入口只保留兼容用途；其中 CI/PR 兼容入口委托 canonical profile，不得自行定义另一套失败语义。

验证分类必须保持清楚：

- `TEST`：证明代码行为正确。
- `STATIC CHECK`：证明格式、lint、类型或静态约束。
- `CI`：在可重复环境中执行 canonical PR 验证。
- `REVIEW`：STRICT 时判断语义、边界和失败场景。
- `GOVERNANCE CHECK`：只检查 branch/PR/HEAD/权限等流程状态，不替代测试或 review。

## 5. PR、review 和 merge

PR 使用唯一模板 [.github/pull_request_template.md](.github/pull_request_template.md)，正文至少包含：

```text
Summary / Scope / Tests / Risk / Rollback
```

`Scope` 必须说明 task type、变更路径和 runtime behavior 是否变化；还要声明 `Workflow class = NORMAL`、`STRICT` 或 `CRITICAL`；`Tests` 必须写实际命令及结果；`Risk` 必须说明副作用边界。实际 required backend/count 由 canonical policy evaluator 决定，receipt 不运行 review、不替代 TEST/CI。

PR 生命周期：

1. 在 feature branch/worktree 实现并运行匹配的 canonical profile。
2. commit 前检查 `git diff`、`git status` 和完整 HEAD；不要提交用户已有 dirty change。
3. push feature branch，创建或更新 PR；source change 后重新验证当前 PR HEAD。
4. GitHub `Environment / Proxy / Static / Unit Gate` 和 `Docker Build Validation` 是当前 ruleset 的 required checks；它们必须验证当前 PR HEAD。
5. owner 判断是否接受风险并合并。仓库远端 merge settings 已收敛为 Squash Merge；若 ruleset 的允许方法仍未同步，按真实 GitHub 状态报告并由 owner 处理。
6. 合并后使用 `make pr-post-merge-check` 核对 GitHub 记录的实际 merge SHA。传入的完整 SHA 必须与该 PR 的合并记录一致，且 `main` 的 `push` 事件必须为这个 SHA 产生成功的 Production Gate。

合并前只使用一个状态预检入口：

```bash
make pr-ready PR=<number>          # 只读 Git/GitHub 状态检查
make pr-ready PR=<number> JSON=1   # 机器可读证据
```

`pr-ready` 的 canonical implementation 是 `scripts/devops/pr_ready_check.py`。它只检查当前
feature worktree、PR 当前完整 HEAD、active ruleset 的 required checks 和该 HEAD 的 check runs；
它不跑测试、不执行 review、不生成 manifest/report、不修改 PR、不 merge、不清理 branch。
`pr-ready-check`、`pr-body-check` 和 `pr-merge-preflight` 仅是兼容别名，不能形成第二套 authority。
`pr-gate-local` 仍是本地静态 parity helper，不是 merge readiness 或 code review。

## 6. Exact-head 原则

- freshness、授权、review、CI 和 DONE 判断使用完整 40 字符 SHA；短 SHA 只能用于人类展示。
- repository / PR / review / CI / merge 的共享完整 SHA primitive 是 `scripts/devops/exact_head.py`；新增 freshness 判断时先复用它，不得另写前缀比较。
- review 只有在 `review_head == current_pr_head` 时有效；source change 自动使旧 review stale。
- STRICT PR 若缺少、格式错误、重复字段、绑定旧 SHA，或高风险/未知变更声明为 NORMAL，现有 required governance path 必须失败；这不新增 required check，也不把 PR 正文变成 review registry。
- required CI 只有在验证 SHA 等于当前 PR HEAD 时有效；历史 green run 不能授权新 HEAD。
- `PR merged + merge SHA identified + main Production Gate for exact merge SHA succeeds` 才能标记 `DONE`。

## 7. 明确禁止的副作用

未经逐项授权，不得执行 live fetch/detail fetch、浏览器采集、DB write、`raw_match_data` write、re-acceptance、rollback、schema migration apply、训练、预测、backtest 或模型激活。治理任务也不得用新增 report、manifest、phase snapshot、test-only 或 metadata-only 变更伪装 runtime 进展。

## 8. 真实入口和文档优先级

1. 本文件：唯一 operational workflow authority。
2. `docs/AGENT_WORKFLOW.md`：唯一 detailed workflow documentation，不得与本文件冲突。
3. `README.md`：业务 canonical entrypoints 和运行说明。
4. Git/GitHub/Actions：branch、HEAD、required checks 和 merge 的机器事实。
5. `.claude/`、`GEMINI.md` 和其他 agent skill/config：仅是 tooling、skill 或 agent-specific pointer，不能成为平行 project workflow authority。
6. 其他文档、历史 report、handover、archive：仅作背景，不能当作 current truth。

Claude Code 只保留 Claude-specific 的权限/工具差异；其他 agent 应直接阅读本文件。

## 9. DONE 定义

未完成以下任一项，不得声称任务完成：

- 当前 branch/worktree 和 dirty state 已核对，用户修改未被覆盖。
- 目标验证已按 NORMAL/STRICT 分类实际执行，并报告命令与 exit code。
- PR 的 required checks 对当前完整 HEAD 成功。
- STRICT 任务的 review 对当前 HEAD 有效，或明确记录不需要 review 的理由。
- STRICT 任务的机器检查能够证明 review evidence 绑定当前完整 PR HEAD。
- owner 已作出 merge decision。
- merge 后 main Production Gate 对实际 merge SHA 成功。
- 最终报告区分 `CONFIRMED`、`INFERRED` 和 `UNKNOWN`，没有把文档声明冒充机器强制。

若安全边界、授权或证据不足，停止在 `MERGE_READY`，明确 blocker，不用新的治理 artifact 掩盖它。

## 10. Agentic Engineering Workflow V1

每次进入仓库后，先读取本文件，再读取唯一详细合同
[`docs/AGENT_WORKFLOW.md`](docs/AGENT_WORKFLOW.md) 的
`Agentic Engineering Workflow V1` 部分，并明确当前角色：
`EXECUTION_CONTROLLER`、`BUILDER`、`INDEPENDENT_REVIEWER` 或
`CHIEF_ENGINEER`。机器合同与本地入口位于
`scripts/ops/helpers/agent_workflow_contract.py`、
`scripts/devops/agent_workflow_preflight.py`、
`scripts/devops/codex_independent_review.py`、
`scripts/devops/codex_review_receipt.py`、
`scripts/devops/codex_review_classification.py`、
`scripts/devops/codex_review_verdict.py`、
`scripts/devops/codex_review_wait.py` 和
`scripts/devops/agent_workflow.py`。

Builder 在当前 bounded mission 内必须自主完成实现、验证和同一 PR 的窄修复；lint、格式、当前 patch 引起的测试/CI、PR metadata、Documentation Impact、report/script lifecycle 以及 independent reviewer 的窄 finding，都不能单独成为停止理由。使用 `make agent-preflight PR_BODY=<path> MISSION_SCOPE_FILE=<path>` 先跑本地 governance gate；mission scope 必须是当前 mission 明确提供且纳入候选 HEAD 的 JSON 合同，缺失或 UNKNOWN 不得扩大为 allow-all。reviewer finding 修复后必须重新验证、重新 review，旧 exact-head receipt 自动失效。

required remote PR CI 也对每个 PR 执行同样的 per-mission scope enforcement：GitHub `Production Gate` 的 PR path 开启 `--enforce-agent-workflow-scope` 而**不**传 scope 文件，由 `scripts/ops/ai_workflow_gate.py` 从 PR 正文解析唯一的 `Mission scope contract` 引用，并且只接受 `docs/agentic/missions/<mission-id>.json` 这一允许根；合同字节从 exact `GATE_PR_HEAD_SHA` 的 commit object 读取，而不是从 `refs/pull/N/merge` checkout、base SHA、local main、其他 PR 或旧 artifact。PR 正文只能选择合同、不能提供授权内容，也不被当作文件系统路径或 shell 输入；引用缺失/空/多个/冲突、绝对路径、`..`、越出允许根、非普通跟踪文件、HEAD 上不存在、schema/合同无效、mission/task/workflow 不匹配都 fail-closed，`excluded_*` 仍优先于授权。`push` 与 `workflow_dispatch` 保持原有 diff-only / 显式 `base_sha` 语义，不要求也不推断 PR mission scope。

Builder 必须在需要扩大 mission scope、改变产品/架构或 protected invariant、跨越 Chief Engineer Gate、触碰当前合同显式排除的 Stage D/PR #1903/blocker/provider/production 路径、执行 destructive/secret/真实 provider 动作、绕过失败 CI、削弱 STRICT review 或 merge 自己 PR 时升级。Builder 可以提出 scope 变更，但不能静默把自己的 runtime override 当作授权；scope 变更必须作为当前 mission 的可审计合同变更并重新经过 exact-head validation。未知类别也按升级处理。

Independent reviewer 的 model 和 reasoning effort 必须在 canonical invocation 中显式 pin（当前 `REVIEW_MODEL=gpt-6.2-sol`、`REVIEW_REASONING_EFFORT=medium`），不得来自 user config、account default、catalog priority 或 environment；`--ignore-user-config` 必须保持有效。不存在自动 fallback：旧审核模型 `gpt-5.6-terra` 和 `gpt-6-astra` 不再被自动选中，只保留其历史证据含义，重新启用必须由 Controller/Owner 显式改 policy。receipt v2 记录从实际 executed argv 派生、并由 `command_sha256` 绑定的 `review_model`、`review_reasoning_effort`，以及从同一 resolved Codex binary 观察到的 `codex_cli_version`。receipt classification 只有三种：`VALID_CURRENT` 是唯一可作为当前 exact-head approval 的状态；`STALE_TOOLING` 表示内部一致的合法历史证据（wrapper、Codex CLI 或已审批 policy 之后合法升级，或早于 canonical auth/transport isolation 的 v1/v2 receipt），只能用于历史审计，**绝不能满足** `MERGE_READY=YES`、当前 STRICT approval 或当前 PR merge authorization；`INVALID` 表示证据本身不成立。`make agent-merge-ready` 只接受 `VALID_CURRENT`。

Canonical Codex reviewer authentication/transport is a separate lane: `make agent-review` fixes repo-external, project-controlled owner-only `CODEX_HOME`, requires its stored official ChatGPT authentication, uses the fixed `/usr/lib/chatgpt/resources/codex` executable (root-owned, executable, and not group/other-writable), and constructs a sanitized child environment. It must remove Builder auth/provider/base-url/custom-provider overrides (including `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `OPENAI_*`, CLIProxyAPI and caller-supplied `CODEX_HOME`) while retaining only generic network transport proxy and CA settings when required for official connectivity. It preflights these assertions before execution and fails closed; it never copies Builder credentials or falls back to Builder routing. Receipt v3 records only non-secret isolation facts, and current classification reuses the same fixed canonical resolver. Ordinary Builder Codex remains unchanged.

Independent reviewer 必须是新的 Codex 子进程/会话，运行于 exact-head 的 detached read-only worktree；Builder 的 reasoning 不能算 review，reviewer 不得修改、commit、push 或 merge。`make agent-review ...` 使用现有 Codex CLI 的 `codex exec --ephemeral --sandbox read-only`、stdin prompt、独立 schema 和 final-message 输出，并在 source tree 外生成 machine-readable receipt。receipt 必须绑定完整 base/head、diff hash、Codex invocation、fresh context、worktree clean-before/after、read-only sandbox、成功完成事件和原始输出；其中本地 hash/provenance 只是 integrity evidence，不是 cryptographic reviewer identity。项目 assurance model 是 `ENGINEERING_INDEPENDENT_REVIEW`，明确接受同一 OS uid 的恶意 Builder 理论上篡改本地 evidence 的 residual risk，不声称 hostile-builder resistance。`make agent-merge-ready ...` 只回答 `MERGE_READY=YES|NO`，永不 merge；YES 后必须停止并交回 Execution Controller 做 merge/gate 判断。

`make agent-review` 与 `make agent-review-wait` 都把 receipt 当作 verdict 的唯一 authority：直接调用 `scripts/devops/codex_independent_review.py run|wait` 时 exit `0` = 已审 PASS 且无 blocking finding，exit `3` = 已审 FAIL 或存在任何 blocking finding，exit `1` = 无法建立 verdict；经 `make` 调用时 GNU make 会把任何 recipe 失败统一报成 exit `2`，因此 `make agent-review` 与 `make agent-review-wait` 的保证是"exit 0 ⟺ PASS，非 0 ⟺ 不是 PASS"（`3` 与 `1` 在 make 这一层不可区分，这是 make 的语义，不是可以保留的信息），精确 verdict 一律取 stdout JSON 的 `status`/`review_result`/`blocking_findings`。stdout 的 `status` 只是 receipt verdict 的投影，不是独立结论。review lifecycle 必须在**一个**由 harness 持有的命令内完成：前台跑 `make agent-review`（已记录的 40 个 receipt 耗时 65–222 秒），预计超时才改用 harness 追踪的后台任务；`make agent-review-wait HEAD_SHA=<full SHA> EVIDENCE_DIR=<external dir>` 用于阻塞等待一个已经在跑的 review 并取回它的 verdict。不得用 `nohup … &` 之类的自脱离进程，也不得用 `pgrep -f` 判断 writer 存活（watcher 自己的命令行就匹配该 pattern），更不得等待一个 writer 并不产生的固定 receipt 文件名。`agent-review-wait` 只做数字 pid 存活探测（拒绝非正 pid：`0` 与负数指向进程组或全部可访问进程，无法指定 writer）、按 `codex-review-receipt-<head12>-*.json` 绑定 exact head、重算 payload integrity，并要求 evidence directory 为 owner-only（`0700`）、receipt 属于当前 uid 且为 owner-only（`0600`）——payload digest 是可重算的，任何能写入该目录的进程都能伪造自洽的 exact-head PASS，所以读取侧与写入侧共用同一条 owner-only 规则——并在超时、writer 退出、receipt 缺失、权限不满足或 head 不匹配时以显式失败状态结束，绝不静默交还控制权。同一个 head 可以有多轮 review（finding 修复后重审），因此 mtime 顺序不是身份：`run` 用 run id 标识本轮，它写在每份产物名里，`agent-review-wait` 只消费它正在等待的那一轮的 receipt——`RUN_ID` 显式给出时以它为准，未给出时取该 head 最新 writer record 记录的 run id；属于其它轮次的 receipt 会被列出但永不被当作本轮 verdict 消费（即使它是 PASS、即使它更新），两种方式都拿不到轮次时才退回 mtime 最新并在 `detail` 里声明轮次未被指定；run id 必须是 canonical 小写 hex，非法值与无法规范化的 `HEAD_SHA` 都在开始等待前以结构化失败（exit `1`，`--json` 时 stdout 仍是一行 JSON）结束，不是 traceback。pid 不是身份：`run` 在启动时把自己 pid 与 `/proc` start time 写成 `codex-review-writer-<head12>-<runid>.json`，`agent-review-wait` 默认绑定这条已记录身份并逐次核对 start time（被复用的 pid 判为已退出），调用方也可用 `WRITER_PID`/`WRITER_STARTTIME` 显式指定——两者必须成对给出，只给 pid 时唯一可用的 start time 就是该 pid 自己提供的，等于把被复用的 pid 当作基线，因此这种未绑定身份在开始等待前即以 exit `1` 拒绝；没有可校验身份时不得把"没有探针"当成"writer 已死亡"。


### 百分比显示试点的有限冻结输入（本地候选，待独立验收）

`frozen-git-source-context/percent-v1` 仅绑定
`FP_QUALITY_MARKDOWN_PERCENT_20261105`，不是旧 v1 或历史证据升级。
planner、runner、validator 从相同准确 HEAD 的三个普通 Git blob 提供完整 JS 文件：
`CanonicalPrematchFeatureQualityDiagnostics.js`（统计、renderer、报告构造及 JSON/hash）、
`StableValue.js`（稳定序列化/hash）、`canonical_prematch_feature_frame.js`（diagnose 调用和双输出）。
精确路径固定在现有 planner；不做 JS 文本截取。完整 canonical diff 绑定 BASE→HEAD，
只允许 diagnostics、对应业务单测、本 mission JSON 和领域合同四路径；完整 HEAD 加完整差异
可核对旧实现，调用者及 hash 文件不能随本任务改变。未改动的 Frame/GdA01 内部不因本合同
被宣称已重新审核；若 finding 需要其定义，停止并提出具体上下文缺口，不能猜测通过。

实际 final prompt 逐块派发前校验；40,000-byte prompt、32,000-byte diff、64 chunks、
原 argv/工具隔离/receipt/停止 UNKNOWN 规则不变。试点缺失上下文、非 chunk receipt、
来源/差异不符或容量不足均拒绝。未来业务候选产生后仍须核算完整实际输入，不能用
离线 scope/doc fixture 的块数代替。新 mission 文件仅有精确四路径领域回流映射；
必须真实修改领域合同并如实声明 Documentation Impact，未知领域和治理混合继续拒绝。

本次接入修复自身为独立 CRITICAL mission，不能借用试点身份或产生业务成果。
候选外未修改 BASE 不认识 percent-v1，不能承诺其原验证器支持新合同；候选测试/验证器
不构成正式双审。Owner 需先决定是否采纳该有限输入合同，并依据可信 Git 在候选外
独立重建来源、完整 diff、实际 prompt 和容量。原 canonical 双审、独立性、finding 等级、
认证、模型及最终 Merge 权限不变；未解决独立验收前不得发布或启动业务试点。


### 本次接入修复的固定手工 packet（采纳、执行与消费责任）

`fixed-repair-packets/v1` 仅支持
`FP_PERCENT_PILOT_INPUT_ADMISSION_REPAIR_20261105` 与准确 BASE
`714ee95ebbd34aca3182697aab7348a0d4965af3`。固定表位于
`docs/agentic/review_inputs/FP_PERCENT_PILOT_INPUT_ADMISSION_REPAIR_20261105.json`，
由 `percent_repair_packets.py` 按表读取普通 Git blob、完整 AST 定义和装饰器。
不是任意 mission/path 的自动依赖发现或分组。表本身及生成端/消费端源码必须实际被
两岗审核，不使用开发者 PASS、另一岗结论或跨会话摘要补齐源码。

每包拥有固定问题、完整 diff 连续范围及自己的必要源码；完整 diff 无缺口、无截断。
manifest 绑定表和每包源码上下文摘要，全部最终 backend prompt 在首次派发前检查
40,000 bytes、每包 diff 32,000 bytes、总数 64；原 positional argv、无工具隔离、
模型、schema、finding 门槛、保留与停止 UNKNOWN 规则不变。缺包/错绑/超限/无结论不能通过。

`percent_repair_input.py` 使用另一份 Git/AST 实现重建表、覆盖、manifest 和完整 prompt，
不调用候选生成器产生预期答案；原 chunk validator 将真实 executed argv/raw/final/session
与其比较。旧 BASE 本身不认识新合同；替换点必须显式列出，不能声称旧 validator 原样支持。
该 consumer 仍是开发者待审源码，不是第二名独立审核员。

任何真实模型请求都须先取得 Owner 明确批准。可信 Controller 负责在派发前核对批准
对应的准确 HEAD/tree、scope、输入、有限权威、调用范围和停止边界；不能自行批准费用、
扩大授权，或以最终双审/CI/Merge 门槛代替收费执行前的 Owner 批准。

准备阶段的 PENDING 申请是当时的快照；后续针对准确目标的 Owner 决定和外部记录，
用于核实该次是否已获有限采纳及执行批准。保留 PENDING 文件名不自动否定后续批准，
也绝不自动授予执行权限。HEAD/tree、scope、表/adapter/consumer、overlay、来源、prompt
或执行边界变化时，须停止后续派发并重新核定适用性，不能沿用一次批准作为永久许可。

已有 runner 核对准确目标、Git 中的 scope、隔离工作区和外部证据位置；planner/reader
核对普通 Git blob、表和来源绑定、完整 diff 覆盖、manifest 与最终输入容量；validator
核对实际 argv、prompt、raw/final、session 及结论绑定。可信 Controller 另须通过原监督/
停止校验取得同次整树停止证明，并完成绑定原件核对，再独立消费及派发后续操作。
这些检查各有实际范围；普通 runner、selector 和低层 validator 不鉴定 Owner 的自然语言
决定。合同禁止未经批准调用，不等于每条 CLI 都已机器拒绝未经批准调用；CLI 技术上
可调用也不构成绕过可信 Controller 的正式执行路径。

低层函数通过或 receipt 有效，只能支持其实际核验范围；候选代码调用自己的 validator
不会取得正式可信消费权威。精确冻结副本只有经 Owner 有限采纳，并由可信 Controller
在相应阶段完成上述批准、目标、输入、权威及停止/原件前置核对，才可用于正式执行/
消费。候选外可信 BASE overlay 复用原 `deepseek_receipt_evidence`、外层 receipt/schema、
原 backend/认证与结论语义；离线准备副本本身不授予这一权威。

收费执行许可、审核事实有效性和后续发布/合并许可分别判断。本合同只用于本 repair
的有限 bootstrap，不采纳任意业务输入，不续跑或升级旧证据，也不宣称逐入口自动授权
或完全自主业务交付。两岗独立、exact-head、两份真实独立 current 结论、P0/P1/P2 阻断、
P3 记录不阻断、同次整树停止与原件绑定、测试/CI、独立 Harness 验收及 Owner 最终 Merge
要求均保持；停止 UNKNOWN 时保留现场并拒绝消费及后续派发。
