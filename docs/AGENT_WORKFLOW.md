# Agent Workflow — Detailed Reference

> 状态：current / permanent。`AGENTS.md` 是唯一 operational authority；本文件只解释其规则、示例和异常处理，不创建第二套 policy。

## 1. 设计边界

工作流只有四种 authority：

| Authority | 责任 | 不负责 |
| --- | --- | --- |
| TEST | 证明代码行为正确 | 决定是否合并 |
| CI | 在可重复环境执行验证 | 替代 review 或 owner |
| REVIEW | STRICT 任务判断语义、边界和失败场景 | 运行全部测试或决定合并 |
| OWNER | 接受风险并决定 merge | 伪造测试、review 或 HEAD 证据 |

脚本可以编排这些步骤，但不能成为第五种 correctness authority。Git/GitHub/Actions 是状态事实来源；Markdown 只描述规则，不保存 workflow state、SHA、review state 或 CI state。

## 2. 任务分类

NORMAL 适合局部、低风险变更。STRICT 适合一般 DB/schema/write、ingestion 与生产 runtime 变更。CRITICAL 用于 review/merge authority、credential/auth、生产授权、破坏性或难回滚操作、production model decision、Stage D live authority 与 fail-closed controls；无法由现有 task/path classifier 安全分类时 fail closed，并在 PR `Risk` 说明原因。

NORMAL：

```text
branch/worktree → implementation → make verify-targeted → commit/push
→ PR → required CI → owner decision → squash/approved merge policy
→ main Production Gate exact merge SHA → DONE
```

STRICT：

```text
branch/worktree → base/head snapshot → implementation
→ make verify-strict → PR → required CI
→ one exact-head independent adversarial review
→ fix findings and revalidate current HEAD (CI + new review)
→ owner decision → main Production Gate exact merge SHA → DONE
```

Review policy source of truth is `scripts/devops/review_policy.py`: NORMAL requires one DeepSeek review by default (an explicit Codex selection is allowed); STRICT requires one Codex review; CRITICAL requires both Codex and DeepSeek reviews. Backend infrastructure failure is NO_VERDICT and never silently changes backend. Both CRITICAL receipts must bind the identical base/head/diff/mission/scope; P3 is surfaced but non-blocking. When the DeepSeek logical review is transported as multiple chunks, the chunks are one logical reviewer: the manifest, full byte coverage and trusted chunk evidence are validated as one aggregate receipt. No individual chunk is required to receive the entire diff, and this does not add a reviewer or a remote-attestation requirement.
STRICT PR 使用一个最小、provider-neutral 的 `Strict Review Evidence` contract 绑定 review target 与当前完整 PR HEAD。V1 的本地 pre-review 阶段可暂时声明 `Result=PENDING`；它永远不能让 PR merge-ready，也不能通过最终 required remote governance CI。真正的独立 Codex receipt 产生后，Builder 将其更新为 `PASS` 或 `FINDINGS_RESOLVED`。现有 required governance path 同时复用 task/path classifier，拒绝高风险变更用 NORMAL 声明绕过 review；evidence 字段重复或多列也 fail-closed。它不运行 reviewer、不生成 manifest、不决定 merge；GitHub Codex Review 仍是 advisory。

## 3. 验证 profile

WF02 目标是把公开入口收敛为：

```bash
make verify-targeted
make verify-pr
make verify-strict
```

profile 的边界：

- `verify-targeted`：受影响测试、必要 static check 和最小 targeted regression；快反馈，不宣称完整 CI。
- `verify-pr`：通过 `scripts/devops/validation_profiles.py pr` 调用现有 PR gatekeeper；GitHub PR 的
  `Run Gatekeeper` 步骤调用同一个 profile implementation，required failure 必须返回非零。

### Pre-push ref 删除

本地 pre-push Gatekeeper 按 Git 提供的 ref-update 输入分类事务。仅当至少一条更新存在且全部
使用全零 local object ID 表示删除时，才进入纯 ref 删除维护路径并跳过不适用的源代码质量检查。
空输入、解析失败以及删除与更新混合的事务均按完整源代码 push 门禁处理；不存在通用 bypass。
- `verify-strict`：通过同一 dispatcher 调用现有 push/full gate（覆盖率、完整性、安全和 runtime
  smoke）；只用于 STRICT，不把昂贵检查默认施加给 NORMAL。

`ci-local`、`ci-local-pr` 和 `workflow-pr-check` 只是兼容别名，委托 `verify-pr`，不再吞掉失败或维护另一套测试矩阵。旧的 `test` / `test-unit` 是底层测试入口，不是新的 workflow authority；Agent 默认只选择上述三个 profile。

旧 `npm`/`make` 入口可以作为 alias 或 internal implementation，但不得各自维护另一套 test semantics。弃用入口在没有 caller inventory 前只标记，不直接删除。

## 4. PR 模板和内容

唯一默认模板是 `.github/pull_request_template.md`，正文五个部分：

```markdown
## Summary
## Scope
## Tests
## Risk
## Rollback
```

内容必须是实际事实：命令、exit code、覆盖范围、runtime 影响和回滚办法。`Scope` 必须包含 `Workflow class = NORMAL`、`STRICT` 或 `CRITICAL`。STRICT/CRITICAL 的 evidence 只包含 version、task type、provider、reviewed full SHA、result 和带时区 timestamp；完整 SHA 必须等于当前 PR HEAD。普通 PR 不生成空 finding、manifest、snapshot 或 phase report。高风险路径需要的授权信息只在该 PR 的 `Risk` 之外按模板提示增加，不为 NORMAL 增加状态机式正文。

### 4.1 Current-state documentation backflow

`AGENTS.md` 的 2.1 是操作要求；具体文档映射由
`docs/DOCUMENTATION_GOVERNANCE.md` 维护，二者不创建新的 authority。涉及长期能力或状态的任务开始前要声明
`EXISTING_CAPABILITIES_REVIEWED=YES` 和 `CURRENT_MILESTONE_REVIEWED=YES`；结束前要判断
`CAPABILITY_INDEX_UPDATE_REQUIRED`、`ACTIVE_MILESTONE_UPDATE_REQUIRED`、
`PROJECT_STATUS_UPDATE_REQUIRED`、`README_ENTRYPOINT_UPDATE_REQUIRED` 和
`PROJECT_MAP_UPDATE_REQUIRED`。涉及长期能力或目标架构时，还要先阅读
`docs/PROJECT_VISION.md` 并确认 `VISION_ALIGNMENT_REVIEWED=YES`：说明能力对应的目标层、
可复用资产、当前缺口和是否偏离 North Star。结束时同时判断
`PROJECT_VISION_UPDATE_REQUIRED`。普通 bugfix 若不改变长期语义，不要求修改 vision。
PR 的 `Documentation Impact` 以 yes/no 字段表达这些判断。

现有 `AI Workflow Gate` 会根据少量稳定 changed-path 分类检查：能力变化是否回写
`docs/CAPABILITY_INDEX.md`，里程碑变化是否回写 `docs/ACTIVE_MILESTONE.md`，canonical
入口变化是否同时回写 `README.md` 与能力索引，blocker 变化是否回写
`docs/PROJECT_STATUS.md`，以及仓库结构/authority navigation 变化是否回写
`docs/PROJECT_MAP.md`。如果 PR 改变 North Star、target architecture 或将 vision 中的能力
推进到新的 maturity 状态，必须回写 `docs/PROJECT_VISION.md`；vision 的正向声明不能用
no-update reason 绕过。没有改变长期语义的 bugfix（包括 vision=no）可以填写具体 no-update
reason；空泛理由会失败。

## 5. Review freshness

review 记录必须绑定完整 PR HEAD。有效性不依赖 reviewer 口头说 PASS，而依赖：

```text
reviewed_full_sha == current_pr_head_full_sha
```

source change、rebase、amend 或 force-push 后，旧 review 自动视为 stale；必须重新 review 或明确降级为 advisory。现有 `ai_workflow_gate.py --block-matrix` 路径在 STRICT PR 上拒绝缺失、格式错误、重复字段、声明绕过或 stale evidence，不新增第三个 required check。GitHub Codex Review 当前是可选 second opinion，不是 required check，也不等于 approval。

## 6. CI 和 merge freshness

当前 GitHub ruleset 观察到的 required checks 是：

```text
Environment / Proxy / Static / Unit Gate
Docker Build Validation
```

规则可能由 owner 在 GitHub 上改变；报告时以 ruleset API 和实际 run 为准。PR source change 必须产生验证新 HEAD 的 run，不能复用历史 green run。merge 后必须记录实际 merge SHA，并确认 main push Production Gate 验证同一完整 SHA；仅有 PR green 或“已 merged”不算 DONE。

合并后验收使用 `make pr-post-merge-check PR=<number> MERGE_COMMIT=<full SHA> BRANCH=<name>`。
工具以 GitHub 返回的该 PR 的 `mergeCommit.oid` 为准。传入值缺失、不是完整 SHA 或与合并记录不符时，
立即阻断该提交的 CI 验收。工具只查询该完整 SHA 在 `main` 上的 `push` Production Gate，
并再次核对返回的事件、分支、完整提交和最终结论。保留 PR 号、CI run ID 及这三项来源信息作为交付证据。

完整 SHA 的共享实现是 `scripts/devops/exact_head.py`。`pr_ready_check.py`、CI event
ref helper 和 post-merge evidence check 必须通过这个 primitive 做 freshness/authority
比较；任何同前 7 位但完整 SHA 不同的值都必须判为 stale 或不匹配。

## 7. `pr-ready` 的职责

唯一的 merge-readiness 状态预检是：

```bash
make pr-ready PR=<number>
make pr-ready PR=<number> JSON=1
```

其 canonical implementation 是 `scripts/devops/pr_ready_check.py`。它只读 Git/GitHub 当前状态并失败关闭，检查：

- PR 为 open、非 draft、目标为 default branch，且有基本 title/body；
- 当前 worktree 在 feature branch、branch 与 PR head branch 相同、无 dirty path；
- 本地 HEAD 与 PR HEAD 是相同的完整 40 字符 SHA；
- active ruleset 为 default branch 声明的每一个 required status check，都以相同完整 SHA 成功完成。

它不重跑测试、不重跑 review、不生成 audit package/manifest、不把 SHA/run ID 写入 PR body、不修改 PR、不 merge、不清理 branch。它是 `GOVERNANCE CHECK`，不是 TEST、CI 或 REVIEW。

历史 `pr-body-check`、`pr-merge-preflight` 和 `pr-ready-check` 路径只委托该实现；不能再维护自己的判断逻辑。`pr-gate-local` 是本地 PR gate parity helper，负责静态/安全扫描，不是 merge readiness，也不替代 GitHub required CI。`ai_workflow_gate.py` 仍由 CI 调用，负责 PR 内容和危险变更治理检查，但不是 reviewer。

## 8. 异常处理

- Docker 不可用：报告环境 blocker，不绕过容器限制运行业务命令。
- required test 失败：保留非零 exit，修复或停止；不得把 advisory 命令命名为 `ci`/`verify`。
- PR HEAD 改变：重新计算 exact-head 状态并使旧 review/CI 结果失效。
- GitHub API 无权限：标记 `UNKNOWN`，不把缺失数据当作 green 或 approval。
- 文档与机器状态冲突：以 Git/GitHub/Actions 为准，修正文档时保留证据，不创建新的平行规则。
- 不能安全完成 runtime change：No-Go；不得用 report、manifest、test-only 或 phase metadata 伪装进展。

## 9. 证据格式

每个阶段至少记录 branch、base SHA、head SHA、changed files、命令和 exit code、GitHub PR/run、验证 SHA、remaining risks 和 deferred items。判断使用三种标签：

- `CONFIRMED`：机器输出、文件引用或 GitHub API 直接证明。
- `INFERRED`：由多个证据推断，但没有单一强制点。
- `UNKNOWN`：证据不足或权限不可用。

最终报告必须把 TEST、STATIC CHECK、REVIEW、CI、GOVERNANCE CHECK 分开，不能统称“验证”。

## 10. 变更与回滚

workflow 收敛按 WF01–WF06 分阶段完成。每阶段独立 branch/commit/PR，先通过本阶段 acceptance 再进入下一阶段；前四阶段不大规模重写 `scripts/devops/gatekeeper.sh`。任何阶段发现真实 caller、远端规则或生产风险与旧假设不符，应记录 `AUDIT_ASSUMPTION_CHANGED`，停止危险 cleanup，保留 UNKNOWN 项。

### 冻结 Git 源码上下文输入合同

`frozen-git-source-context/v1` 在既有分块通道中，仅为
`FP_CANONICAL_CONTRACT_BACKFLOW_MINIMAL_FIX` 提供已核实的11个顶层定义。
固定路径/符号列表位于 `deepseek_review_chunks.py`，不是调用者自选路径接口。
每个定义保留完整原始行、BASE/HEAD commit、blob、文件/片段 SHA256 和行范围；
相同定义去重但保留两个版本身份，BASE 无定义明确记录，HEAD 缺失/歧义拒绝。
上下文 JSON 加入每块 Prompt，重新规划 Diff 分块以保留全部原始字节。
仍受40,000字节 Prompt、32,000字节 Diff 和64块上限约束，派发前检查所有 Prompt；
缺失、越权、非普通Git文件、不可解析、超限或覆盖缺口拒绝，绝不截断。

版本字段和上下文摘要绑定于既有 manifest/provenance；
validator 从独立 Git 对象重新构建上下文、分块和完整 Prompt，并逐字节对比
实际执行 argv 与证据。不新增 Receipt schema，不改变旧合同字节或历史含义。
缺少版本的真实旧输入仍按原 v1 校验，不能把新版本 Prompt 降级伪装成旧输入。
Reviewer 的 Read/Glob/Grep/网络/写入权限不开放，聚合、双审和 Gate 规则不变。

此补丁的独立审核须由未修改可信 BASE 的原 runner/validator 完成，
不得以候选新 validator 自证；双PASS后仍需独立发布许可、远端CI、Owner Merge
及合并后 Production Gate，才能用于后续治理依赖与业务审核。

## 11. Agentic Engineering Workflow V1（当前 canonical contract）

本节把 Builder、reviewer 和 controller 的职责固化为可执行合同。它服务于
“一次 bounded mission 内自主闭环，merge 前停止”的工程目标；不改变 Stage D
业务合同、provider 配额、request accounting、identity、transaction authority 或生产授权。

### 11.1 角色与权限边界

| Role | 必须做 | 明确不能做 |
| --- | --- | --- |
| `EXECUTION_CONTROLLER` | 定义 bounded mission、protected invariants、审阅 `MERGE_READY` 证据并作最终 merge/gate 判断 | 不把 Builder 的自证当作 Chief Engineer Gate；不要求每个窄修复逐步确认 |
| `BUILDER` | 实现、测试、维护同一 PR；自主修复当前 mission 内 CI/preflight/reviewer finding；在每次 HEAD 变化后重跑验证 | 不自授予 independent review；不 merge；不跨 mission/gate/provider/production 边界 |
| `INDEPENDENT_REVIEWER` | 新 Codex process/session/context，在 exact HEAD 的 detached read-only worktree 做 adversarial review，输出 receipt | 不修改 Builder tree、commit、push、merge 或静默修复 finding；不把 Builder reasoning 当证据 |
| `CHIEF_ENGINEER` | 独立接受/拒绝重大项目 Gate | 不被 merge-level code review 或 PR green 替代 |

### 11.2 Builder 自主修复决策模型

共享机器合同是 `scripts/ops/helpers/agent_workflow_contract.py`；未知类别默认
`ESCALATE`。以下类别在当前 mission 内可以 `AUTO_REMEDIATE`：

- compile/syntax、lint、format、当前 patch 引起的 test/integration failure 和 CI failure；
- Task type、Workflow class、Documentation Impact、PR body schema；
- report/script lifecycle、governance preflight、growth-freeze 触发的窄修复；
- 当前 mission 直接归因的 reviewer 窄 defect、缺失 negative test、准确描述当前变更所需的文档修正。

以下类别必须 `ESCALATE`：scope expansion、新产品要求或架构决定、Chief Engineer Gate、protected invariant 语义、显式排除 blocker、quota/request-accounting/identity/transaction-authority 语义、provider/production mutation、真实请求、destructive action、secret、security broad design、CI bypass、STRICT weakening 或 self-merge。

Builder 的动作循环为：

```text
bounded mission
  → local preflight (`make agent-preflight`)
  → target validation (`make verify-targeted` / `make verify-pr` / `make verify-strict`)
  → commit/push/update PR
  → current-head required CI
  → fresh independent Codex review
  → blocking in-scope finding? Builder 修复并使旧 receipt/CI freshness 失效
  → new exact HEAD: local validation + CI + fresh review
  → CI terminal green AND clean exact-head review
  → `make agent-merge-ready`
  → STOP AT MERGE GATE，交回 Execution Controller
```

`make agent-preflight PR_BODY=<path> MISSION_SCOPE_FILE=<path>` 的静态结果与 CI 的
`AI Workflow Gate` 共用 `validate_pr_metadata()`、现有 `pr_authorization_matrix.py`、
`strict_review_evidence.py`、`governance_growth_gate.py` 和 lifecycle helpers。路径
授权不属于永久 workflow policy；它来自当前 bounded mission 提供的、已纳入候选
HEAD 的 `schemas/agentic/mission_scope.schema.json` 合同（通常放在
`docs/agentic/missions/<mission-id>.json`）。合同必须明确 mission ID、task/workflow、
authorized/excluded paths or prefixes、protected invariants 和 forbidden side effects；
缺失、无效或空授权一律 fail-closed，exclude 优先且匹配按目录边界执行。当前 mission
的 preflight 会验证这个文件的字节与待审 exact HEAD 一致；不会把另一个 mission 的
路径列表当作默认值。远端 required PR gate 同样对每个 PR 强制该 PR 自己的 mission
scope（见 §11.5）；merge readiness 和 reviewer 会再次读取同一 scope contract。
PR context、GitHub ruleset 和 required check runs 仍只能由 `make pr-ready PR=<number>`
读取。

Canonical Prematch Feature Frame 的有限业务领域映射复用
`scripts/ops/helpers/documentation_backflow.py`：只有其中列明的诊断模块、既有 frame CLI、
直接测试及明确伴随文档/mission 路径可以使用
`docs/data/CANONICAL_PREMATCH_FEATURE_FRAME_CONTRACT.md` 作为权威业务合同回流。
该合同文档必须实际位于当前变更中、被正确声明，且 `contract changed=yes`；
仅在 PR 正文填写路径不算更新。Stage D 保持其独立精确映射；未知合同、其他业务源码、
Canonical 与 Stage D 或工程工作流混合继续 fail-closed，不提供通用路径豁免。
修改映射治理逻辑本身仍属于工程工作流合同变更，必须回流到 `AGENTS.md` 和本文；
这不改变 mixed governance/business 禁令、Owner 权限、CRITICAL 双审、Receipt、Source Binding、
费用或远端发布/合并授权。业务候选与独立导航文档的发布依赖仍须明确。

Stage D 后续记账离线核验使用独立的 `FP_STAGE_D_FORWARD_ACCOUNTING_OFFLINE`
CRITICAL 业务工单。固定九条路径包含既有 cycle 入口、后续记账核验模块、专项测试、该工单
范围合同，以及 Stage D 领域合同、README、能力索引、活动里程碑和项目状态。门禁核对
准确 Git 修订、经过验证的 scope 和普通文件的原位可见正文变化，并要求声明全部五份
文档及合同、能力、入口、里程碑和当前阻断的影响。专用门禁仅在变更包含该工单的范围
合同文件，或已验证 scope 的工单 ID 匹配时触发。触发后路径缺失、额外路径或错工单均
拒绝。其他工单单独改动后续记账源码或测试时，按通用规则核验文档回流。
正文比较复用下述锁定 Markdown 解析器，拒绝仅有标题、隐藏内容或空白的改动，也拒绝
增加原始 HTML 标记。解析器不可用或解析失败时拒绝此映射。正文是否准确反映
业务变化由独立审核判断。这项映射对应离线核验阶段，真实采集、生产启用与发布仍适用
原授权流程。

正式接入工单 `FP_STAGE_D_FORWARD_ACCOUNTING_RUNTIME` 单独映射十一条普通文件路径。
五份既有权威文档以及该工单自己的范围合同，伴随受控初始化入口、
`stageDOperations.js`、`stageDForwardAccounting.js` 及受控初始化与后续记账的两份单测。
业务 scope 须为 `source-code`、`CRITICAL`，逐项列出十一条授权路径。门禁仅按变更中的
专用范围合同路径或已验证的工单 ID 选择映射，核对 PR 的同一工单引用。HEAD 的十一条路径
均须是普通 Git 文件。相对共同祖先标为修改的文件必须在祖先中已经存在且为普通文件，
标为新增的文件必须在祖先中缺席。正式接入工单声明导航和项目愿景均未变化；
每项影响声明的错误提示标明适用工单。五份权威文档须在
准确 HEAD 相对共同 Git 祖先有可见正文更新，在 Documentation Impact 逐项声明，并确认
能力、入口、里程碑、当前阻断、领域合同及权威文档回流的影响。正式接入与离线工单分别
核对精确路径；其他工单修改共享运行时或测试仍沿用其适用规则。

额度裁决原子发布专项 `FP_STAGE_D_QUOTA_ADJUDICATION_ATOMIC_PUBLISH` 的路径固定为
其新增 scope JSON、`src/infrastructure/market_evidence/stageDOperations.js` 和
`tests/unit/market_evidence/stage_d_quota_adjudication.test.js`。同一预检及 PR 门禁
仅凭已验证的工单 ID 或变更中的专项 scope 路径选择此规则。范围必须是
`source-code`、`CRITICAL`，逐项授权三条路径，PR 引用须一致。相对准确 Git
共同祖先，旧实现和测试须为原位修改的普通文件，scope 须新增为普通文件。缺项、
额外路径、改名和类型替换均拒绝。Documentation Impact 各项为 no，并说明这次
写入时序修复沿用既有额度语义、入口及授权合同。无需初始化锁定 Markdown 解析器。
完整验证、独立双审、发布和合并仍按 CRITICAL 流程执行。

历史消费凭证兼容专项 `FP_STAGE_D_HISTORICAL_CONSUMPTION_MARKER_COMPAT` 使用独立
CRITICAL 业务范围。只接受新增的同名 scope JSON、原位修改的 `stageDOperations.js`、
`tests/unit/market_evidence/stage_d_controlled_initialization.test.js` 和 Stage D
领域合同。按已验证工单 ID 或变更中的专用 scope 触发，核对 PR 引用、逐文件授权、
准确 Git 基线及 HEAD 的普通文件。领域合同须在原位置更新可见正文，使用现有锁定
Markdown 解析器。Documentation Impact 声明合同和权威文档确实更新，唯一回流文档为
Stage D 领域合同。门禁继续拒绝未映射路径、混合发布及违规授权。

Stage D 单次试采赔率投影仅映射 `FP_STAGE_D_SINGLE_CAPTURE_PROJECTION` 的九条路径。
范围为 `source-code`、`CRITICAL`。工单须新增自身范围合同，并原位修改
`stageDOperations.js`、`prospectiveBatch.js`、`theOddsApiAdapter.js`、受控初始化单测、
Stage D 领域合同、能力索引、活动里程碑及项目状态。门禁按已验证工单 ID 或变更中的专用
范围文件触发，核对完整文件集合、逐项授权、准确 Git 修订及四份文档的可见正文。
Documentation Impact 声明领域合同、能力、里程碑和当前阻断与四份权威文档均有更新，
入口、导航和愿景沿用既有合同。单次采集和正式补录各自沿用独立授权及验收。
登记该映射的工程工单 `FP_STAGE_D_SINGLE_CAPTURE_PROJECTION_GATE` 独立发布，
分类为 `workflow-governance`、`CRITICAL`。其同名范围合同仅授权六条治理文件路径。
上述九条业务路径由业务候选中的 `FP_STAGE_D_SINGLE_CAPTURE_PROJECTION` 同名范围合同授权。

Stage D 已保存响应补录的 `FP_STAGE_D_CAPTURE_BACKFILL` 限定八条路径，分类为
`source-code`、`CRITICAL`。新增自身范围合同、`scripts/ops/stage_d_capture_backfill.js`
及同名业务测试。原位更新 README、Stage D 领域合同、能力索引、活动里程碑和项目状态。
门禁从准确共同 Git 基线和 HEAD 检查普通文件、增改状态和五份文档的可见正文。
Documentation Impact 确认新入口、领域合同、能力、里程碑和当前阻断的影响。
登记该映射的 `FP_STAGE_D_CAPTURE_BACKFILL_GATE` 为独立 CRITICAL 治理工单，范围限于
其自身合同与四个治理文件。补录业务工单及实际写入分别验收和批准。

Stage D 已保存响应逐场补漏使用 `FP_STAGE_D_CAPTURE_SUPPLEMENT`，分类为
`source-code`、`CRITICAL`。登记的三十六条路径包括原十九条路径、十二条撤回登记与备份恢复
路径、共享的 `snapshotInputs.js`、受控采集专项测试 `stage_d_controlled_initialization.test.js`、
快照验证器和两份快照传输实现。十二条路径新增撤回清单模块、独立登记模块、登记入口和登记专项测试，原位修改异机备份
与恢复入口、共享快照写入与恢复实现、三份备份测试和备份领域合同。
`atomicPublisher.js` 用于待审核业务代码在原子写入前复核批准期限。
`asOfView.js` 用于待审核业务代码核验单项赔率、胜平负和时间线查询的补漏快照。
`stageDOperations.js` 和 `stage_d_operations.test.js` 用于在供应商请求前检查撤回留档的
发布就绪状态，并验证留档故障时未发出请求。实际写入时仍须在写锁内复核留档状态。
门禁仅按已验证的工单 ID 或变更中的专用范围文件触发，核对普通文件、增改状态、
同工单 PR 引用及准确共同 Git 基线与 HEAD。README、两份 Stage D 领域合同、能力索引、
活动里程碑和项目状态均须有可见正文更新。Documentation Impact 须确认领域合同、
能力、里程碑、入口、当前阻断和六份权威文档的回流。
初始登记工单为 `FP_STAGE_D_CAPTURE_SUPPLEMENT_GATE`。扩展发布范围使用独立的
`FP_STAGE_D_CAPTURE_SUPPLEMENT_SCOPE_EXTENSION` 工单，分类为 `workflow-governance`、
`CRITICAL`，其同名范围合同仅授权五条治理文件路径。登记查询入口使用独立
`FP_STAGE_D_CAPTURE_SUPPLEMENT_AS_OF_SCOPE_GATE` 工单，分类仍为 `workflow-governance`、
`CRITICAL`，其同名范围合同也仅授权五条治理文件路径。采集入口和专项测试的登记使用独立的
`FP_STAGE_D_CAPTURE_SUPPLEMENT_PRE_SEND_SCOPE_GATE` 工单，分类及五条治理路径边界相同。
撤回登记与备份恢复的十二条业务路径由独立治理工单
`FP_STAGE_D_CAPTURE_SUPPLEMENT_RECOVERY_SCOPE_GATE` 登记，分类和五条治理路径边界相同。
共享备份输入枚举由 `FP_STAGE_D_CAPTURE_SUPPLEMENT_BACKUP_SOURCE_SCOPE_GATE` 登记，分类和
五条治理路径边界相同。后续业务变更须保留通用备份输入的拒绝规则，仅在受控备份入口核验部署
身份、账本来源和目标后，才允许读取该部署明确指定的备份输入。
受控采集专项测试由 `FP_STAGE_D_CAPTURE_SUPPLEMENT_CONTINUATION_SCOPE_GATE` 登记，分类和
五条治理路径边界相同。该测试用隔离备份、恢复和假传输核验接续，不改变正式采集授权。
共享快照验证器和本地、R2 两份读取实现由 `FP_STAGE_D_CAPTURE_SUPPLEMENT_RESTORE_LIMIT_SCOPE_GATE`
登记，分类和五条治理路径边界相同。待交付业务代码在读取撤回留档前核对清单的文件及累计大小，
本地和 R2 读取都按清单大小执行实际字节上限，恢复写入时继续采用同一限制。
真实请求、正式补录、异机登记部署、真实备份及恢复激活各自另经 Owner 批准。

Stage D 同账期接续使用独立的 `FP_STAGE_D_SAME_PERIOD_CONTINUATION` CRITICAL
业务工单。范围为 `source-code`，须新增同名工单合同，原位更新 `stageDOperations.js`、
`stageDForwardAccounting.js`、受控初始化及后续记账两份单测、Stage D 领域合同、
能力索引、活动里程碑和项目状态。门禁仅按经验证的工单 ID 或变更中的同名范围文件
识别该工单，要求恰好九条普通文件路径及同工单 PR 引用。准确 Git 修订内的四份
权威文档须原位更新可见正文，Documentation Impact 声明合同、能力、里程碑、
当前阻断及这四份文档的影响。登记规则的独立治理工单
`FP_STAGE_D_SAME_PERIOD_CONTINUATION_GATE` 限自身合同与四条治理文件路径，
实际续跑仍须另行验收和批准。

Stage D 下一账期接续使用独立 `FP_STAGE_D_NEXT_PERIOD_CONTINUATION` CRITICAL
业务工单。新增其同名范围合同，原位更新同样两份记账源码、两份专项测试、领域合同、
能力索引、活动里程碑和项目状态。门禁按已验证的工单 ID 或新增的范围文件识别，
核对当前准确 Git 修订的九条固定路径、同工单 PR 引用、四份领域回流的可见正文及影响声明。
`FP_STAGE_D_NEXT_PERIOD_CONTINUATION_GATE` 仅负责登记这套发布范围，其合同限自身
及四份治理文件。真实接续及调度沿用独立验收及 Owner 授权。

FotMob 单条终场赛果仅映射 `FP_FOTMOB_FINAL_RESULT_ASOF_OFFLINE` 的
CRITICAL 业务任务及机器规则列明的精确十一条路径。现有 scope 绑定负责核对任务和
分类，路径集合由门禁固定。业务候选须在准确提交中原位更新 GD-A02 事实合同、模型时点
合同及能力索引，并申报 `contract=yes`、`capability=yes` 和三份权威文档。
门禁用共享 Git 变更事实和准确 Git blob 核对，拒绝删除、改名、替换成非常规文件、只改注释
和只有标题或空白的替代。正文的业务正确性由独立审核核对。
`make agent-preflight` 和 Production Gate 的 PR 入口使用同一宿主 Python 解析器，
版本及 wheel 哈希由 `scripts/devops/fotmob_markdown_requirements.txt` 锁定。
获批的 FotMob、Stage D 后续记账、历史消费凭证兼容、单次试采赔率投影、已保存响应补录、同账期及下一账期接续
映射进入 Git 正文比较时才用宿主
`python3 -m pip` 安装到当前检出目录的
`.venv/fotmob-markdown/`。离线环境可通过 `FP_FOTMOB_MARKDOWN_WHEELHOUSE`
提供锁定 wheel 的本地目录。直接运行 Python 检查默认只读已安装目录。
公开验证 profile 的 dev 入口同样允许相关测试在首次使用时安装此锁。离线验证的
wheel 目录须对 dev 容器可见。当前 PR 和 push 完整 profile 的 Python 测试集合
不包含 FotMob 正文比较单测，PR 的正式比较由其后的宿主机门禁执行。
缺少依赖、版本不符或解析失败时，文档检查明确拒绝。
比较依据标准 Markdown token 中的正文和字面代码，排除标题及显式隐藏内容。
隐藏规则覆盖 HTML 注释、`hidden` 和脚本、样式、模板元素。CSS 和浏览器布局由人工核对。
本地工作区预检只有在精确提交能证明上述内容时才可建立这条映射。映射本身不授予采集、
发布或合并权限。

### 11.3 Codex independent reviewer 与 receipt

canonical runner 是 `scripts/devops/codex_independent_review.py run`（receipt 证据读取与内部
一致性证明在 `scripts/devops/codex_review_receipt.py`，三态分类在
`scripts/devops/codex_review_classification.py`，verdict 的 exit-status 投影与 receipt 的命名/读取规则在
`scripts/devops/codex_review_verdict.py`，阻塞式等待与 writer 存活/轮次身份绑定在
`scripts/devops/codex_review_wait.py`），入口为
`make agent-review BASE_SHA=<full SHA> HEAD_SHA=<full SHA> MISSION_ID=<id> MISSION_SCOPE_FILE=<path> EVIDENCE_DIR=<external dir>`。
它必须：

1. 在 exact reviewed commit 创建 detached worktree；
2. 用新的通用 `codex exec` 子进程，通过 stdin 传入审查合同，带 `--sandbox read-only`、
   `--ignore-user-config`、`--ephemeral`、显式 pinned `-m <REVIEW_MODEL>`、显式
   `-c model_reasoning_effort="<REVIEW_REASONING_EFFORT>"`、`--json`、
   `--output-schema` 和独立 `--output-last-message`；review prompt 自带 exact base/head，
   不依赖 Builder 上下文，也不复用 persisted Builder session；
3. canonical Codex lane 由 runner 唯一的 isolation constructor 强制使用 repo 外、owner-only 的 project-controlled `CODEX_HOME` 与其官方 ChatGPT stored authentication；它固定使用 `/usr/lib/chatgpt/resources/codex`，要求该 root-owned executable 不可 group/other 写入，并清除 Builder 的 `CODEX_API_KEY`、`CODEX_ACCESS_TOKEN`、`OPENAI_*`、CLIProxyAPI/provider/base-url routing 和 caller `CODEX_HOME`，但保留通用 HTTP(S)/SOCKS proxy 与 CA transport settings。启动前必须安全检查 dedicated state=0700、auth file=0600、`codex login status` 显示 ChatGPT，或 fail-closed；
4. 把 raw JSONL、final normal-review JSON 和 receipt 写到 source tree 之外的 owner-only evidence directory；
5. 只从 Codex `thread.started`、唯一成功的 `turn.completed`、唯一已完成的
   `agent_message`、final schema、当前 Git diff 和文件 hash 派生 receipt；raw
   completed message 必须与 `--output-last-message` 字节内容一致，且 exit code 为 0；
   不接受 Builder 传入的 PASS/count/invocation 结论；
6. review 结束检查 detached worktree 仍 clean；任何缺失、非零退出、非 JSON、写入或 context collision 都 fail-closed。

receipt schema 是 `schemas/agentic/codex_review_receipt.schema.json`，至少绑定：schema/contract version、
`assurance_model=engineering_independent_review`、明确的 same-uid residual-risk 标记、Codex engine/role、
base SHA、reviewed full HEAD、完整 diff SHA-256、mission、开始/结束时间、P0–P3 counts、blocking count、
result、finding summaries、Builder/reviewer context IDs、fresh/separate context、read-only isolation、
clean-before/after、raw/final output hashes 和 receipt payload integrity hash。

**Reviewer model provenance（v1.1）。** 当前审批 policy 是 `REVIEW_MODEL=gpt-6.2-sol`、
`REVIEW_REASONING_EFFORT=medium`。两者必须出现在 canonical invocation 的 argv 中：`-m gpt-6.2-sol` 和
`-c model_reasoning_effort="medium"`。不允许依赖 user config default、account default、catalog priority、
implicit CLI default 或 environment-selected default；`--ignore-user-config` 必须保持有效。builder 若无法从
command 中解析出这两个 selector，runner 直接 fail-closed，不做任何 fallback。

pin 是唯一的 reviewer identity，不存在把退役模型当作自动 fallback 的机制：fallback 会让实际执行的 model 取决于
runtime availability，并让 receipt 记录一个并非已审批 policy 的 provenance。按旧 pin 产生的 receipt 仍是真实
历史证据，但分类为 `STALE_TOOLING`，永远不能满足当前 exact-head approval；它的 bytes 不被改写。更换 model 是
Controller / Owner 的显式 policy 决定，并作为一个 bounded mission 走同一套 exact-head review 与 merge gate。

receipt v2 因此在 `provenance.reviewer_command` 记录完整 executed argv（由 `command_sha256` 绑定），并新增
`model_provenance` 块：`review_model`、`review_reasoning_effort`、`codex_cli_version`，三者都从实际执行的
argv 或从同一 resolved Codex binary 的 `--version` 观察派生（`model_source=codex_exec_model_flag`、
`reasoning_effort_source=codex_config_override`、`cli_version_source=observed_codex_version_stdout`、
`derived_from_recorded_command=true`）。Builder 自报的 JSON 字段不构成证据：validation 重新解析 command、
重新观察 CLI version，并要求 `command_sha256` 与记录 argv 重算一致——model 或 effort 一旦被改写，
command hash 必然改变，receipt 立刻失效。v1 legacy receipt 无法记录 argv，因此它的 `command_sha256`
仍会按冻结的 v1 invocation 形状（不含 model selector 的旧 argv）从 receipt 自己记录的执行路径重算：
旧证据的内部一致性检查不因 model pinning 而消失，伪造的 64 位十六进制 hash 仍算 tamper，而非历史漂移。
v2 还会把记录 argv 与 receipt 其余 evidence 绑定：`--output-schema`、`--output-last-message` 的取值必须等于
receipt 记录的对应路径，argv[0] 必须等于 `codex_binary`。一个自身 hash 自洽、却指向别处的 argv 是与
evidence 矛盾的 tamper，而不是可以由 `REVIEW_POLICY_DRIFT` 解释掉的合法 policy 变化。

**三态 classification。** `validate` / `classify` 输出正交的两个轴：`classification` 与 `integrity`。

- `VALID_CURRENT`：receipt 内部一致、绑定当前 exact base/head/diff/scope/challenge，且当前 toolchain
  （wrapper blob、Codex binary、CLI version、pinned model/effort、canonical command）与实际一致。这是唯一
   可以作为当前 exact-head approval 的状态；`make agent-merge-ready` 只接受它。当前 Codex binary 由 runner
   使用的同一个固定 `canonical_codex_binary` resolver 独立解析，不读取 Builder 的 PATH 或 `CODEX_CLI_PATH`，而不是回读
   receipt 记录的执行路径：canonical executable 变化或不可用时，旧 receipt 立刻降级为
  `STALE_TOOLING`（`CODEX_BINARY_DRIFT`），不会因为旧路径的 hash/version 仍自洽而继续冒充当前 review。
- `STALE_TOOLING`：receipt 内部一致且 `INTEGRITY=INTACT`，但被记录的工具链或 policy 之后发生了合法变化
  （wrapper 升级、Codex CLI/binary 升级，或早于 canonical auth/transport isolation 的 v1/v2 legacy receipt），或者 review worktree
  已不可用。合法升级也可能把 Codex CLI 装到新路径并删除旧 executable：receipt 记录的 executable 不再
  可用时用 `CODEX_BINARY_UNAVAILABLE`、当前 Codex CLI 完全无法解析时用 `CODEX_BINARY_UNRESOLVED`，
  两者都表示“记录的工具链无法被证明仍是当前 toolchain”，都只降级为 `STALE_TOOLING`，不构成 tamper。
  receipt 缺少 `codex_binary` 字段或该字段不是有效 SHA-256 evidence 属于自相矛盾，仍是 `INVALID`。canonical invocation 的 `--output-schema` 指向该临时 worktree，因此 worktree 被正常清理后，
  历史 schema 改为核对 reviewed exact commit 中的 blob，而不是已消失的文件；receipt 仍是合法历史证据，
  但**绝不能**满足 `MERGE_READY=YES`、当前 STRICT approval 或当前 PR merge authorization。schema 因
  其他原因缺失、或存在但与 reviewed commit 不一致，仍然是 `INVALID` / `TAMPERED`。worktree 不可用只
  免除对实际 Git HEAD 的现场核对：receipt 自己记录的 `worktree_head_sha` 与 `reviewed_head_sha` 必须
  始终一致，与 worktree 是否存在无关，两者矛盾仍是 `INVALID` / `TAMPERED`。
- `INVALID`：证据对它自称的 target 不成立——文件或 hash 被改动、base/head/diff/scope/mission 不匹配、
  receipt 声称的 model 或 effort 与 command 矛盾、记录的 CLI version 与 invocation 证据不同。

`validate` 仍会重新计算 exact HEAD/diff、重新解析 raw/final output、核对 invocation/completion 事件、确认
review worktree 仍是 exact-head 且 clean，并检查 receipt/evidence 不在 source tree 且为 owner-only。
`classify --historical-audit` 只做只读分类并总是 exit 0，用于回看旧 receipt，不产生 approval：它有意跳过
current-HEAD freshness 比较，因此即使 receipt 的每个字段仍与已安装 toolchain 一致，也只会得到
`STALE_TOOLING` 与 `HISTORICAL_AUDIT_NO_CURRENT_APPROVAL`，`current_approval_eligible` 恒为 false。
`VALID_CURRENT` 只能由真正执行过 exact-head 比较的路径产生。

这里的 hash 是可审计的 integrity check，不是 cryptographic reviewer identity；同一 OS uid 的恶意 Builder
理论上仍可能改写本地 evidence，这是 Owner 选择的 residual risk。简单缺失/错误/自相矛盾的 PASS JSON 仍会
fail-closed，但本工作流不声称抵抗恶意同 UID 伪造。

P0/P1/P2 均阻塞，P3 不阻塞；这比当前 STRICT provider-neutral evidence 更具体但不削弱 STRICT。reviewer 只写适合普通 code review 的 finding，不写隐藏推理。

### 11.3.1 Review lifecycle：单命令阻塞与 verdict 传播

`run` 与 `wait` 都把 receipt 当作 verdict 的唯一 authority，并把它写进 process exit status：`0` = 已审 PASS
且无 blocking finding，`3` = 已审 FAIL 或存在任何 blocking finding，`1` = 无法建立 verdict（receipt 缺失、
不可读、integrity 不匹配、head 不匹配、writer 异常退出或超时）。`run` 写完 receipt 后回读该文件、重算
payload digest，再按 receipt 自己的 `review_result`/`blocking_findings` 决定退出状态与 stdout 的 `status`：
stdout 的 `status` 只是 receipt verdict 的投影，不是独立结论。**规则：read receipt，不 read stdout**；任何
`status`/PASS 字样都不构成 verdict。

canonical 的 review lifecycle 形状是**单命令阻塞**：

1. `make agent-review BASE_SHA=… HEAD_SHA=… MISSION_ID=… MISSION_SCOPE_FILE=… EVIDENCE_DIR=…`：
   前台运行即阻塞到 receipt 写完，退出状态就是 verdict。已记录的 40 个 receipt 观测耗时 65–222 秒、
   中位数约 110 秒，普通情况下完全落在单次工具调用上限内。
2. 只有预计超过该上限时才改用 harness 追踪的后台任务。无论哪种，review 的整个生命周期都必须留在
   **一个**由 harness 持有的命令里。

一旦在 review 启动后把控制权交还出去，就必须有人在 review 结束时把控制权带回来；这条路径不允许用自己
写的 watcher 实现：

- `nohup … &` 之类的自脱离进程对 harness 不可见——没有 handle 就没有完成事件；
- `pgrep -f <pattern>` 不能用来判断 writer 是否还活着：watcher 自己的命令行就包含该 pattern，probe 永远
  匹配到自己，"writer 已退出"分支永远不可达；
- receipt 文件名由 writer 决定：`codex-review-receipt-<head12>-<runid>.json`，不存在固定名。

`make agent-review-wait HEAD_SHA=<full SHA> EVIDENCE_DIR=<external dir> [TIMEOUT_SECONDS=<n>] [POLL_INTERVAL=<seconds>] [RUN_ID=<runid>] [WRITER_PID=<pid> WRITER_STARTTIME=<ticks>] [JSON=1]`
是这条路径的 canonical 实现。它按 `codex-review-receipt-<head12>-*.json` 轮询 evidence directory，把状态
显式外化（`PARENT_WAITING` / `REVIEW_RUNNING` / `REVIEW_FINISHED` / `REVIEW_FAILED` / `RECEIPT_MISSING` /
`PARENT_CONTINUING`），并且：

- receipt 的 `reviewed_head_sha` 必须等于 `HEAD_SHA`；不等即拒绝该 receipt 并以 exit `1` 立即失败，而不是
  继续等待；
- 重算 `integrity.receipt_payload_sha256`，因此被改写或被写了一半的 receipt 不会被当成 PASS；
- evidence directory 必须是 owner-only（`0700`）、receipt 必须属于当前 uid 且为 owner-only（`0600`），
  否则以 exit `1` 拒绝。payload digest 是**可重算**的，只能证明 receipt 内部自洽；任何能在该目录里建文件的
  进程都能伪造一份自洽的 exact-head PASS，因此"谁能写这个目录"才是 verdict 的边界。读取侧与写入侧
  （`_ensure_private_directory`）共用同一条 owner-only 规则；
- 同一个 head 可以被 review 多次（finding 修复后重审），因此**一个 head 上的多份 receipt 属于不同的
  review round，mtime 顺序不是身份**。round 由 run id 标识，它写在每一份产物的文件名里
  （`codex-review-receipt-<head12>-<runid>.json`、`codex-review-writer-<head12>-<runid>.json`）。`wait`
  只消费它正在等待的那一轮的 receipt：`--run-id`（经 `make` 为 `RUN_ID`）显式给出时以它为准；未给出时取
  该 head 最新 writer record 所记录的 run id。属于其它 round 的 receipt 会被列在
  `receipts_from_other_rounds` 里并**永不**被当作本轮 verdict 消费——即使它是 PASS、即使它的 mtime 更新、
  即使被等待那一轮的 writer 已经退出。两种方式都拿不到 round 时才退回 mtime 最新者，并在 `detail` 里明确
  写出"round 未被指定、由 mtime 决定"。`--run-id` 在 review 启动前就已知，因此需要完全消除"旧 round 的
  receipt 在新 round 的产物出现之前被看到"这一窗口时，应当在 `run` 与 `wait` 两端都显式给出同一个 run id。
  run id 的合法形状是 canonical 小写 hex（1–64 位）；其它值在开始等待前以 exit `1` 拒绝。
- pid 不是身份：writer 在启动时把**自己**的 pid 与 `/proc/<pid>/stat` 的 start time 写进 evidence
  directory 的 `codex-review-writer-<head12>-<runid>.json`，`wait` 默认绑定这条**已记录**的身份并逐次核对
  start time，因此被复用的 pid 会被判为 writer 已退出，而不是被当成原 writer 一直等到超时。调用方也可以
  用 `--pid` / `--pid-starttime` 显式给出自己要观察的 writer（经 `make` 则是 `WRITER_PID` /
  `WRITER_STARTTIME`）；start time 必须来自真正的 writer 进程，`/proc/<pid>/stat` field 22 即为该值。
  `--pid` 必须是正整数：`0` 与负数指向进程组或全部可访问进程，无法指定 writer，一律在开始等待前以 exit `1`
  拒绝。**`--pid` 必须与 `--pid-starttime` 成对给出**：只给 pid 时，唯一可用的 start time 就是该 pid 自己
  提供的，等于把被复用的 pid 当作基线并掩盖真 writer 的退出，因此这种未绑定身份同样在开始等待前以 exit `1`
  拒绝（`WRITER_PID` 单独给出时同理）。identity record 只是存活提示、不是证据，它不携带任何 verdict；无法
  校验的记录（缺失、不可读、pid 非正、绑定到别的 head）等同于"没有探针"，而不是"writer 已死亡"。
- `--pid` 只做数字 pid 存活探测，并核对 start time 以识别 pid 复用；没有可用身份时不以"没有探针"推断死亡；
  被拒绝的等待不会在 JSON 里报出任何 writer pid（`writer_pid=null`、`writer_identity_source="none"`），
  因为它从未被接受为身份。
- 超时、writer 退出、receipt 缺失或不可读都是**显式失败状态**并以 exit `1` 结束，绝不静默交还控制权。
- **非法输入是结构化失败，不是 traceback**：无法规范化成完整 40 位 SHA 的 `--head-sha`、非法 `--run-id`
  都在报告机制建立之后被拒绝——exit `1`、`state=REVIEW_FAILED`、`status=FAIL`，加 `--json` 时 stdout 仍是
  一行 JSON（`head_sha` 原样回显调用方给出的值）。调用方不需要、也不应该去解析 stderr 上的栈。

状态行是机器可读契约：未加 `--json` 时进度走 stdout，加 `--json` 时改走 stderr，因此 stdout 始终只有
一行 JSON。Builder 仍然可以在 bounded mission 内自修 CI/reviewer 的窄 finding；本节的退出状态只是让
"review 已经给出阻断性 finding"这件事无法被误读成 PASS，不放宽任何 review 强度。

经 `make` 调用时要注意 GNU make 的行为：recipe 失败会让 make 统一返回 exit `2`，因此 `make agent-review`
与 `make agent-review-wait` 只保证"exit 0 ⟺ 已审 PASS 且无 blocking finding"，非 0 既可能是 FAIL 也可能是
基础设施错误（`3` 与 `1` 在 make 这一层不可区分，这是 GNU make 的语义，不是本工作流可以保留的信息）。
`make agent-review-wait` 的 help 文本按此描述，不再声称 make 保留精确的 `0/3/1`。需要精确区分 `0`/`3`/`1`
时应直接调用 `python3 scripts/devops/codex_independent_review.py run|wait …`，其 exit code 就是 verdict；
两种调用方式的 stdout JSON 都始终带有 `status`、`review_result`、`blocking_findings`、`finding_counts_by_severity`
（`wait` 另带 `review_run_id` / `receipts_from_other_rounds`），因此机器可读的结论不依赖 exit code 的粒度。

### Stage D 第二块的受控低强度审核

适用工单为 `FP_STAGE_D_FORWARD_ACCOUNTING_RUNTIME`。Owner 批准准确候选、独立账号/路线、
一次审核、最多四次 Claude 启动及费用边界后，候选外 Controller 先从可信 Git 重建、核对全部
四块及 prompt，并将准确 BASE/HEAD/tree/diff/mission/scope、manifest 和每块摘要固定到批准。
Controller 持有唯一批准目录、专用审核证据目录和 run id。它必须从独立验收过的固定工具修订
加载本仓库 runner/validator 和既有 Harness 监护器；业务候选之外的任意目录本身不能建立信任。
本治理变更自身先由未修改 BASE 的原默认两岗审核。未来业务候选改基线后重新核准全部身份。

Controller 先在仓库外开启空白进程，使用批准的系统 Python、`-I -B`、干净环境及可信依赖，
分别绑定已登记的 Harness 和业务仓库 Git common directory、业务候选和已批准 BASE。以下启动段
由外部 Controller 固定并在导入任何 Harness 或仓库模块之前执行。启动段必须从 Controller 单独冻结、已验收的版本加载；不得临时从候选工作区提取并执行。
五个绝对路径或修订形参依次
为监督器 checkout、其可信 Git common directory、Builder checkout、业务仓库可信 Git common
directory、业务已批准 BASE。这些值来自 Controller 已核验的工单，不能从候选/收据提供的配置读取。

<!-- stage-d-controller-bootstrap -->
```python
import hashlib
import os
from pathlib import Path
import subprocess
import sys

def require(value):
    if not value:
        raise RuntimeError("unverified Stage D Controller tool origin")

def git(root, *args):
    return subprocess.check_output(
        ["/usr/bin/git", "--no-optional-locks", "--no-replace-objects",
         "-c", "core.fsmonitor=false", "-C", str(root), *args],
        env={"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1",
             "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0"})

def admitted_tools(supervisor, supervisor_git, candidate, project_git, base):
    require(sys.flags.isolated and sys.dont_write_bytecode)
    require(not any(n.split(".")[0] in {"harness", "scripts"} for n in sys.modules))
    require(all(p.is_absolute() and p.resolve(strict=True) == p
                for p in (supervisor, supervisor_git, candidate, project_git)))
    for checkout, common in ((supervisor, supervisor_git), (candidate, project_git)):
        require(Path(os.fsdecode(git(checkout, "rev-parse", "--path-format=absolute",
                                     "--git-common-dir")).strip()) == common)
    revision = "f280615b10a44cc361ecc8cf01e86048d509acae"
    require(git(supervisor, "rev-parse", "HEAD").decode().strip() == revision)
    require(not git(supervisor, "status", "--porcelain=v1", "--untracked-files=all"))
    registration = git(supervisor, "worktree", "list", "--porcelain").decode().split("\n\n")
    require(any(r.splitlines()[:3] == [f"worktree {supervisor}", f"HEAD {revision}", "detached"]
                for r in registration))
    # 包括 ignored 文件在内的源码树按 Git 对象核实，拒绝额外的可导入文件与符号链接。
    expected = set()
    for row in git(supervisor, "ls-tree", "-rz", revision, "--", "src").split(b"\0"):
        if not row:
            continue
        meta, relative = row.split(b"\t", 1)
        mode, kind, oid = meta.split()
        path = supervisor / os.fsdecode(relative)
        require(mode in (b"100644", b"100755") and kind == b"blob"
                and path.is_file() and path.resolve(strict=True) == path)
        data = path.read_bytes()
        require(hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data,
                             usedforsecurity=False).hexdigest() == oid.decode())
        expected.add(path)
    entries = tuple((supervisor / "src").rglob("*"))
    require(not any(p.is_symlink() for p in entries))
    require({p for p in entries if not p.is_dir()} == expected)
    sys.path.insert(0, str(supervisor / "src"))
    from harness.adapters import FootballPredictionAdapter
    adapter = FootballPredictionAdapter()
    trusted = adapter._trusted_base_checkout(str(candidate), base)
    # 这里才导入项目模块。该已有 resolver 已校验 registered/detached/clean、
    # 同一 Git 仓库和全部 scripts 文件的集合、类型、模式及原始 Git blob。
    sys.path.insert(0, str(trusted))
    from scripts.devops.deepseek_low_effort import ToolOrigin
    origin = ToolOrigin(candidate, base, trusted, supervisor)
    origin.capture(base)
    return origin
```
<!-- end-stage-d-controller-bootstrap -->

执行和消费使用各自的新进程，重新进行上述装载。将 `admitted_tools(...)` 返回的
`origin` 放入该次 `LowReview`，同时从已核验的 Harness 导入监护器和停止校验器。受控入口只接受该修订原生的
`LocalRuntime` 实例方法和停止校验函数。
每次读取凭据前、实际启动和读取原件时再次核对固定捕获程序路径及 BASE blob。只要
受信 BASE 未包含正式试点能力、Builder 混入已加载模块、工具版本不同或物理文件不一致，
该路径即关闭。保障范围为现有同 UID 工程独立模型，仍由 Owner/Controller 独立授权实际执行。

Controller 用 `deepseek_low_effort.LowReview` 提供上述批准、Harness
`LocalRuntime._supervised_review_step` 与 `validate_supervised_stop`，调用现有
`claude_deepseek_independent_review.run_review(args, pilot=...)` 的保留模式。只有第二块
子进程出现 `CLAUDE_CODE_EFFORT_LEVEL=low`。每块都记录实际客户端强度、唯一会话、真实
子进程的 pid/starttime、工作目录和准确命令。凭据只在受控执行链的内存和子进程环境中使用；
监督 transcript 仅收到先过滤凭据的结果与非敏感字段。客户端内部续写、服务端设置和账单另行核实。

Controller 的批准目录对整轮及每块分别独占写入启动标记。目录由可信 Controller 与 Owner
原决定唯一绑定，本仓库的独占文件只防止同一目录内的重复使用。Controller 须先独立查验同次
停止原件、进程日志、实际返回的原文、隔离设置和私有会话 trace，再封存该块；缺失、混用、
停止未知或输出触顶时保留现场，阻断后续派发。所有阶段沿用 P0/P1/P2 阻断、P3 留档的规则。

独立消费使用独立加载的同一可信工具与批准原件，调用既有
`agent_workflow.merge_ready_command(args, pilot=...)`。external reader 在读取收据版本和
分块声明之前根据预期业务工单选择策略。专用 `independent-review-receipt/stage-d-low-v2`
必须重新核验四块及原始 trace/stop 证据。没有 Controller 上下文的普通 runner/merge-ready
对该工单关闭；其他工单继续原 v1 路径。旧版本拒绝新收据。低层 v1 规则可历史复核，
策略汇总 CLI 只消费经核验事实。普通 Make/CLI 及原有 Harness adapter 没有接线提供本轮批准，
不能用于正式试点。候选外可信 Controller 的装载、账号、预算和自然语言决定仍需另行核定。

### DeepSeek Controller 保留模式

`claude_deepseek_independent_review.py --retain-invocation` 保留本轮 detached worktree、隔离运行目录及已安全写入的原件；无此参数的既有调用保持原清理行为。保留目录可能包含工具运行产生的未知内容，按 owner-only 私有资料处理，不作为可公开的审核输出。超时或故障时没有写入的内存输出不重建，失败不产生新的审核 PASS。Controller 必须先确认同一操作的完整进程树停止并保存绑定原件，再按现有 canonical validator 消费 receipt；停止 UNKNOWN 保留现场、阻断依赖派发。此模式不改变 Provider、模型、独立性、review 结论或 exact-head 收据标准。

保留模式下，每次 Claude 调用的私有 HOME 可以留下 `client-effort.json`。适配器从唯一、权限受限且大小受限的客户端会话记录核对工作目录、提交内容和会话身份，只保留推理强度枚举、摘要及匹配的会话标识。多种强度记录为 `MIXED`。缺记录、绑定失败或无法写入摘要时按 `UNKNOWN` 处理。该字段反映 Claude Code 客户端记录的强度，供应商服务端设置与账单仍需各自证据。Controller 在同次整树证停后读取这些诊断记录。

Claude 返回符合已知格式的输出上限错误时，runner 报告 `CLI_RUNTIME_FAILURE:OUTPUT_TOKEN_LIMIT` 并停在 `NO_VERDICT`。上下文超限、普通审核文字和模糊错误仍按各自原有分类处理。诊断不改变调用参数、自动续写、fallback、审核门槛或正式收据格式。

Receipt 生成及原 schema/完整性验证证明审核事实，不单独证明进程树停止，也不单独授予交付权限。通用 consumer 本身没有独立停止检查；集成方必须先完成上述 Controller 前置条件，不能把 runner 退出、receipt 出现或目录清理当作整树停止。受管顺序是：**生成产物 → 同次整树证停及绑定核验 → 独立消费 → 后续派发**；停止 UNKNOWN 时必须保留现场、阻断消费及后续派发。绑定原件由 Controller 保存，不因此改变 receipt 协议或原 validator。

已核实的任务级 Controller 在 `supervised` 中先由既有监护器收回后代、核验同次 ECHILD 与 operation/argv/进程身份，再由 `lane` 启动原 classifier/consumer；后续岗位还需前岗有效 PASS 和配置检查通过。这是该受管路径的防护，不是所有外部集成都已认证安全；同 UID 残余风险也不免除普通停止错误与 UNKNOWN 的阻断义务。

可复查的无模型合成验证绑定如下（不构成真实 Provider 或生产认证）：

- 被测源码：BASE `a65464d1e5de498a072ed9a8fdf69ce46bcc04c5`、HEAD `dc7423487a8908d873d82000c6b8c2e083d8b7d4`；合成 mission `FIXTURE_CANONICAL_WIRING`、合成 HEAD `ab7ee84c66c5a27151d468291e328b40809c3d06`。
- 主进程退出、receipt 已存在而子孙仍存活时，受管路径先收回后代再消费；停止 UNKNOWN 故障注入阻断消费与后续派发，真实 ECHILD 原件另存。使用真实 Controller/监护器与 BASE consumer，模型、认证及 backend 边界为替身；并非真实不可停止进程测试。
- 刻意省略 Controller 证停步骤时，BASE 默认清理路径与 HEAD retain 路径的公开 review-policy 均可提前接受审核证据。整体 merge gate 为 NO 不消除这项局限；清理目录也不证明停止。retain 现场仍可能被未停后代修改。
- 证据身份：任务 Controller SHA256 `c5ac774aa5be01b41d62033b969805029ae5cf1482439fe073ad4c9c7414a7cb`；五场景结果 `PROBE_RESULTS.json` SHA256 `f9907447428819ec65231b472bdaec5bf1dc1161ad52b960bfde7e26150084b6`。摘要给出验证场景及范围，hash 仅绑定 Owner 持有的仓库外私有原件，不意味着原件已公开或可凭 hash 重建。

上述验证当轮真实 DeepSeek 未启动；受管离线验证不替代正式 exact-head canonical 审核，也不撤销已有 P1/FAIL。新 Git 版本仍须取得适用的正式审核与交付证据。

### 11.4 Exact-head 与 merge readiness

所有 freshness 使用 `scripts/devops/exact_head.py` 的完整 40 位 SHA primitive：

```text
CURRENT_PR_HEAD != REVIEWED_HEAD_SHA  →  REVIEW_VALID=NO
CURRENT_PR_HEAD != CI_HEAD_SHA        →  CI_VALID=NO
```

`scripts/devops/agent_workflow.py merge-ready` / `make agent-merge-ready` 只读地要求：

```text
MISSION_SCOPE_VALID=YES
LOCAL_REQUIRED_CHECKS=PASS
REMOTE_REQUIRED_CI_TERMINAL_GREEN=YES（有 PR context 时）
INDEPENDENT_REVIEW_PRESENT=YES
INDEPENDENT_REVIEW_RESULT=PASS
RECEIPT_CLASSIFICATION=VALID_CURRENT
RECEIPT_INTEGRITY=INTACT
MODEL_PROVENANCE_VALID=YES
BLOCKING_FINDINGS=0
REVIEWED_HEAD_SHA=CURRENT_PR_HEAD_SHA
PROTECTED_INVARIANTS=PASS
FORBIDDEN_SIDE_EFFECTS=NO
REQUIRED_PR_GOVERNANCE=PASS
```

`MISSION_SCOPE_VALID=YES` 只表示当前 changed paths 通过实际 mission contract；它不从
mission ID、PR title 或 Builder prose 推断授权。`PROTECTED_INVARIANTS=PASS` 与
`FORBIDDEN_SIDE_EFFECTS=NO` 既是必需声明，也必须与当前 exact-head、mission-scope 和
已验证 local preflight 推导出的机器状态一致；调用者单独自报 PASS/NO 不能覆盖缺失或
失败的机器证据。任何 `UNKNOWN`、failed/stale receipt、
PENDING review、缺少 PR context 或缺少 protected-invariant evidence 都返回
`MERGE_READY=NO`。review receipt 必须被分类为 `VALID_CURRENT`：`STALE_TOOLING` 只在历史审计中
有意义，`CURRENT_PR_REVIEW + STALE_TOOLING` 永远得到 `MERGE_READY=NO`，不得把旧证据转换成当前 PASS。命令没有 merge API、push、commit
或 cleanup 分支；`MERGE_READY=YES` 只产生
`READY_FOR_EXECUTION_CONTROLLER_MERGE_REVIEW=YES`，随后必须停止。

### 11.5 CI enforcement 与 staged review

GitHub `Production Gate` 的 PR AI Workflow Gate 开启
`--enforce-agent-workflow-contract` 与 `--enforce-agent-workflow-scope`，所以 required
remote CI 始终要求有效的最终 STRICT review evidence，并验证 Task type / Workflow
class / Documentation Impact / lifecycle，同时对每个 STRICT/agentic PR 强制该 PR 自己的
mission scope。

**Per-mission scope enforcement（F-03-A）。** PR path 不传 `--mission-scope-file`；gate
自己解析出唯一的 tracked 合同：

```
PR body 的 `## Scope` 表 → 唯一 `Mission scope contract` 引用
  → 引用必须是 docs/agentic/missions/<mission-id>.json（唯一允许的根）
  → 从 exact `GATE_PR_HEAD_SHA` 的 commit object 读取合同字节
  → 合同 schema / mission ID / task type / workflow class 与 PR 元数据绑定
  → 用 canonical 的 validate_mission_scope() 校验全部 changed paths
```

PR body 只能“选择”哪一份 tracked 合同；它绝不能提供授权内容，也不是文件系统路径。
因此 `actions/checkout` 检出的 `refs/pull/N/merge` 不会被当成授权来源：合同字节来自
`GATE_PR_HEAD_SHA` 这个 commit 本身，而不是 checkout、base SHA、local main、其他 PR
或旧 artifact。引用缺失/空/多个/冲突、绝对路径、`..`、越出允许根、非普通跟踪文件、
HEAD 上不存在、JSON/合同无效、mission/task/workflow 不匹配一律 fail-closed；
`excluded_*` 仍然优先于授权，前缀匹配仍按目录边界，空授权仍然 fail-closed。gate 会在
stdout 打印 `REMOTE_SCOPE_*` 机器证据行（reference、exact head SHA、合同 sha256、
schema/mission match、`REMOTE_SCOPE_CHANGED_PATH_AUTHORIZATION`），使绿色 run 可以被
证明真的执行了新行为，而不是碰巧通过。

`push` 与 `workflow_dispatch` 事件保持各自的 diff-only / 显式 `base_sha` 语义，不开启
scope enforcement，也不会伪造 PR mission context；所有 PR 正文只能作为不可信输入
解析，绝不执行、绝不传给 shell，Git 只以 argv 形式调用。

review 完成后 PR body 的 strict evidence 必须改为 Codex、PASS/FINDINGS_RESOLVED
和当前 exact HEAD；`agent-merge-ready --pr` 会再次以 `allow_pending=false` 校验当前
PR body。source change 自动使旧 evidence stale，新 HEAD 必须重新 CI + review。远端
required checks 仍由 GitHub ruleset/API 产生，`pr-ready` 不替代 TEST、CI 或 REVIEW。

CRITICAL 的 physical receipt authority 仍属于本地 `agent-merge-ready`/Execution Controller：
它必须分别消费并验证当前 exact-head 的 Codex 与 DeepSeek receipt。GitHub required
Production Gate 不读取 source tree 外的 owner-only receipt directory，也不声称通过
PR metadata 对 receipt payload、provider execution 或 hostile-builder resistance 做远端
证明；它只负责 exact PR HEAD、mission/workflow metadata、required tests/static/governance
checks 和 provider-neutral 最终 evidence contract。Owner/Controller 只有在本地双 receipt
validation 与远端 required CI 同时通过时才可 merge。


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
