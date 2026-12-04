"""已保存响应补录及逐场补漏的文件动作与文档门禁。

lifecycle: permanent
"""

from dataclasses import replace
import json

import pytest

from scripts.ops.helpers import git_change_helpers
from scripts.ops.helpers.agent_workflow_contract import MissionScope
from scripts.ops.helpers.documentation_backflow import check_documentation_backflow
from scripts.ops.helpers.stage_d_quota_atomic_backflow import (
    STAGE_D_BOUNDED_BACKFLOWS,
    validate_stage_d_bounded_backflow,
)
from tests.unit.test_fotmob_final_result_documentation_backflow import _commit, _git, _write
from tests.unit.test_stage_d_forward_accounting_backflow import _body

_MISSION = "FP_STAGE_D_CAPTURE_BACKFILL"
_SPEC = next(spec for spec in STAGE_D_BOUNDED_BACKFLOWS if spec.mission_id == _MISSION)
_CLI = "scripts/ops/stage_d_capture_backfill.js"
_SCOPE = MissionScope.from_mapping(
    {
        "schema_version": "agentic-mission-scope/v1",
        "mission_id": _MISSION,
        "task_type": "source-code",
        "workflow_class": "CRITICAL",
        "authorized_paths": sorted(_SPEC.paths),
        "authorized_prefixes": [],
        "excluded_paths": [],
        "excluded_prefixes": [],
        "excluded_tokens": [],
        "protected_invariants": ["既有事务门禁继续适用。"],
        "forbidden_side_effects": ["不得发出供应商请求。"],
    }
)


@pytest.mark.parametrize("preexisting", [False, True])
def test_backfill_gate_requires_new_entrypoint_and_existing_docs(
    tmp_path, monkeypatch, preexisting
):
    monkeypatch.setattr(git_change_helpers, "ROOT_HELPER", tmp_path)
    _git(tmp_path, "init", "-q")
    for document in _SPEC.authority_docs:
        _write(tmp_path, document, "已知状态。\n")
    if preexisting:
        _write(tmp_path, _CLI, "// 文件已经存在。\n")
    base = _commit(tmp_path, "Backfill base")
    for file_path in _SPEC.paths:
        _write(tmp_path, file_path, "已补偿的状态说明。\n")
    head = _commit(tmp_path, "Backfill change")
    checked_docs = []

    def visible_update(base_ref, head_ref, document):
        assert (base_ref, head_ref) == (base, head)
        checked_docs.append(document)
        return True

    body = _body(_MISSION)
    result = validate_stage_d_bounded_backflow(
        _SPEC,
        body,
        set(_SCOPE.authorized_paths),
        _SCOPE,
        base,
        head,
        document_has_update=visible_update,
    )
    if preexisting:
        assert result == [
            "Stage D retained capture backfill requires in-place edits and the specified new files"
        ]
        assert checked_docs == []
    else:
        assert result == []
        assert set(checked_docs) == set(_SPEC.authority_docs)
        assert validate_stage_d_bounded_backflow(
            _SPEC,
            body,
            set(_SCOPE.authorized_paths),
            replace(_SCOPE, mission_id=f"{_MISSION}_GATE"),
            base,
            head,
            document_has_update=visible_update,
        ) == ["Stage D retained capture backfill requires its validated CRITICAL eight-file scope"]


_SUPPLEMENT_MISSION = "FP_STAGE_D_CAPTURE_SUPPLEMENT"
_SUPPLEMENT_SCOPE_PATH = f"docs/agentic/missions/{_SUPPLEMENT_MISSION}.json"
_SUPPLEMENT_BACKUP_DOC = "docs/data/STAGE_D_BLOCKER_3_BACKUP_TOOLING_CONTRACT.md"
_SUPPLEMENT_DOCS = {
    _SUPPLEMENT_BACKUP_DOC,
    "README.md",
    "docs/data/STAGE_D_CONTINUOUS_OPERATIONS_CONTRACT.md",
    "docs/ACTIVE_MILESTONE.md",
    "docs/CAPABILITY_INDEX.md",
    "docs/PROJECT_STATUS.md",
}
_SUPPLEMENT_PUBLISHER = "src/infrastructure/market_evidence/atomicPublisher.js"
_SUPPLEMENT_AS_OF_VIEW = "src/infrastructure/market_evidence/asOfView.js"
_SUPPLEMENT_PRE_SEND = "src/infrastructure/market_evidence/stageDOperations.js"
_SUPPLEMENT_PRE_SEND_TEST = "tests/unit/market_evidence/stage_d_operations.test.js"
_SUPPLEMENT_PRE_SEND_PATHS = {_SUPPLEMENT_PRE_SEND, _SUPPLEMENT_PRE_SEND_TEST}
_BACKUP_SOURCE = "src/infrastructure/market_evidence/backup/snapshotInputs.js"
_RESTORE_LIMIT_PATHS = {
    "src/infrastructure/market_evidence/backup/localTransport.js",
    "src/infrastructure/market_evidence/backup/r2Transport.js",
    "src/infrastructure/market_evidence/backup/snapshotVerifier.js",
}
_CONTINUATION_TEST = "tests/unit/market_evidence/stage_d_controlled_initialization.test.js"
_RECOVERY_EXISTING = {
    "scripts/ops/stage_d_r2_backup_live.js",
    "scripts/ops/stage_d_r2_restore_live.js",
    "src/infrastructure/market_evidence/backup/restoreExecutor.js",
    "src/infrastructure/market_evidence/backup/snapshotWriter.js",
    "tests/unit/market_evidence/backup/r2_full_generation_harness.test.js",
    "tests/unit/market_evidence/backup/restore_executor.test.js",
    "tests/unit/market_evidence/backup/snapshot_writer.test.js",
}
_RECOVERY_REGISTRY = "src/infrastructure/market_evidence/stageDWithdrawalRegistry.js"
_RECOVERY_NEW = {
    "scripts/ops/stage_d_withdrawal_registry.js",
    "src/infrastructure/market_evidence/stageDWithdrawalInventory.js",
    "tests/unit/market_evidence/stage_d_withdrawal_registry.test.js",
    _RECOVERY_REGISTRY,
}
_RECOVERY_PATHS = _RECOVERY_EXISTING | _RECOVERY_NEW | {_SUPPLEMENT_BACKUP_DOC}
_SUPPLEMENT_EXISTING = {
    *_SUPPLEMENT_DOCS,
    *_RECOVERY_EXISTING,
    _BACKUP_SOURCE,
    *_RESTORE_LIMIT_PATHS,
    _CONTINUATION_TEST,
    _SUPPLEMENT_AS_OF_VIEW,
    _SUPPLEMENT_PUBLISHER,
    *_SUPPLEMENT_PRE_SEND_PATHS,
    _CLI,
    "src/infrastructure/fixture_universe/FixtureUniverse.js",
    "src/infrastructure/market_evidence/authorityReader.js",
    "src/infrastructure/market_evidence/prospectiveBatch.js",
    "src/infrastructure/market_evidence/theOddsApiAdapter.js",
    "src/infrastructure/market_evidence/transactionContract.js",
    "tests/unit/market_evidence/stage_d_capture_backfill.test.js",
}
_SUPPLEMENT_MODULE = "src/infrastructure/market_evidence/stageDCaptureSupplement.js"
_SUPPLEMENT_NEW = _RECOVERY_NEW | {
    _SUPPLEMENT_SCOPE_PATH,
    _SUPPLEMENT_MODULE,
    "src/infrastructure/market_evidence/stageDCaptureSupplementContract.js",
}
_SUPPLEMENT_PATHS = _SUPPLEMENT_EXISTING | _SUPPLEMENT_NEW


def _commit_supplement(tmp_path, scope, variant):
    _git(tmp_path, "init", "-q")
    existing = _SUPPLEMENT_EXISTING - {
        "new-as-of-view": {_SUPPLEMENT_AS_OF_VIEW},
        "new-pre-send-test": {_SUPPLEMENT_PRE_SEND_TEST},
        "new-snapshot-writer": {"src/infrastructure/market_evidence/backup/snapshotWriter.js"},
        "new-backup-source": {_BACKUP_SOURCE},
        "new-continuation-test": {_CONTINUATION_TEST},
        **{f"new-restore-limit:{file}": {file} for file in _RESTORE_LIMIT_PATHS},
    }.get(variant, set())
    for file_path in existing:
        _write(tmp_path, file_path, "已保存响应的原有补录规则。\n")
    if variant == "modified-new-module":
        _write(tmp_path, _SUPPLEMENT_MODULE, "// 该模块在基线中已存在。\n")
    if variant == "modified-new-registry":
        _write(tmp_path, _RECOVERY_REGISTRY, "// 该登记模块在基线中已存在。\n")
    base = _commit(tmp_path, "Supplement base")
    removed = {
        "missing-module": {_SUPPLEMENT_MODULE},
        "missing-publisher": {_SUPPLEMENT_PUBLISHER},
        "missing-as-of-view": {_SUPPLEMENT_AS_OF_VIEW},
        "missing-pre-send": {_SUPPLEMENT_PRE_SEND},
        "missing-pre-send-test": {_SUPPLEMENT_PRE_SEND_TEST},
        "missing-backup-source": {_BACKUP_SOURCE},
        "missing-continuation-test": {_CONTINUATION_TEST},
        "pre-send-path-set": _SUPPLEMENT_PRE_SEND_PATHS,
        "legacy-path-set": _RECOVERY_PATHS,
        **{f"missing-restore-limit:{file}": {file} for file in _RESTORE_LIMIT_PATHS},
        **{f"missing-recovery:{path}": {path} for path in _RECOVERY_PATHS},
    }.get(variant, set())
    added = {
        "extra-governance": {"AGENTS.md"},
        "extra-business-path": {"src/infrastructure/market_evidence/transactionStore.js"},
    }.get(variant, set())
    paths = (_SUPPLEMENT_PATHS - removed) | added
    for file_path in paths:
        if variant == "nonregular-module" and file_path == _SUPPLEMENT_MODULE:
            (tmp_path / file_path).symlink_to("authorityReader.js")
            continue
        if variant == "nonregular-registry" and file_path == _RECOVERY_REGISTRY:
            (tmp_path / file_path).symlink_to("authorityReader.js")
            continue
        content = "已有发布记录可按缺失场次追加证据。\n"
        if file_path == _SUPPLEMENT_SCOPE_PATH:
            content = json.dumps(scope.to_dict())
        if variant == "comment-only" and file_path == "docs/PROJECT_STATUS.md":
            content = "已保存响应的原有补录规则。\n\n<!-- 记录补漏 -->\n"
        if variant == "backup-contract-comment-only" and file_path == _SUPPLEMENT_BACKUP_DOC:
            content = "已保存响应的原有补录规则。\n\n<!-- 记录恢复准入 -->\n"
        _write(tmp_path, file_path, content)
    return base, _commit(tmp_path, "Supplement candidate"), paths


@pytest.mark.parametrize(
    ("variant", "expected"),
    [
        ("valid", None),
        ("missing-backup-source", "exact thirty-six mission paths"),
        ("missing-continuation-test", "exact thirty-six mission paths"),
        ("extra-governance", "exact thirty-six mission paths"),
        ("extra-business-path", "exact thirty-six mission paths"),
        ("missing-module", "exact thirty-six mission paths"),
        ("missing-publisher", "exact thirty-six mission paths"),
        ("missing-as-of-view", "exact thirty-six mission paths"),
        ("missing-pre-send", "exact thirty-six mission paths"),
        ("missing-pre-send-test", "exact thirty-six mission paths"),
        ("pre-send-path-set", "exact thirty-six mission paths"),
        ("legacy-path-set", "exact thirty-six mission paths"),
        *(
            (f"missing-recovery:{path}", "exact thirty-six mission paths")
            for path in sorted(_RECOVERY_PATHS)
        ),
        ("legacy-scope", "validated CRITICAL thirty-six-file scope"),
        *(
            (f"missing-restore-limit:{file}", "exact thirty-six mission paths")
            for file in sorted(_RESTORE_LIMIT_PATHS)
        ),
        *(
            (f"new-restore-limit:{file}", "in-place edits and the specified new files")
            for file in sorted(_RESTORE_LIMIT_PATHS)
        ),
        ("new-as-of-view", "in-place edits and the specified new files"),
        ("new-pre-send-test", "in-place edits and the specified new files"),
        ("modified-new-module", "in-place edits and the specified new files"),
        ("new-snapshot-writer", "in-place edits and the specified new files"),
        ("new-backup-source", "in-place edits and the specified new files"),
        ("new-continuation-test", "in-place edits and the specified new files"),
        ("modified-new-registry", "in-place edits and the specified new files"),
        ("nonregular-registry", "regular tracked files"),
        (
            "backup-contract-comment-only",
            f"changed visible document body: {_SUPPLEMENT_BACKUP_DOC}",
        ),
        ("nonregular-module", "regular tracked files"),
        ("comment-only", "changed visible document body: docs/PROJECT_STATUS.md"),
        ("other-mission", "retained capture backfill requires its exact eight mission paths"),
        ("other-reference", "PR scope reference"),
        ("entrypoint-impact-missing", "requires 'Canonical entrypoint changed?' = yes"),
    ],
)
def test_supplement_requires_its_own_scope_and_committed_backflow(
    tmp_path, monkeypatch, variant, expected
):
    scope = replace(
        _SCOPE,
        mission_id=_SUPPLEMENT_MISSION,
        authorized_paths=tuple(
            sorted(
                _SUPPLEMENT_PATHS - _RECOVERY_PATHS
                if variant == "legacy-scope"
                else _SUPPLEMENT_PATHS
            )
        ),
    )
    monkeypatch.setattr(git_change_helpers, "ROOT_HELPER", tmp_path)
    base, head, paths = _commit_supplement(tmp_path, scope, variant)
    body = _body(
        _SUPPLEMENT_MISSION,
        entrypoint="no" if variant == "entrypoint-impact-missing" else "yes",
        updated_docs=", ".join(sorted(_SUPPLEMENT_DOCS)),
    )
    if variant == "other-reference":
        body = body.replace(_SUPPLEMENT_SCOPE_PATH, _SPEC.scope)
    errors = check_documentation_backflow(
        body,
        paths,
        mission_scope=_SCOPE if variant == "other-mission" else scope,
        base_ref=base,
        head_ref=head,
    )
    if expected is None:
        assert errors == []
    else:
        assert any(expected in error for error in errors), errors
