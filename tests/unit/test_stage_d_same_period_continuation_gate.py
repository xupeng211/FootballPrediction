"""账期接续工单的发布范围与文档回流回归。

lifecycle: permanent
"""

import json

import pytest

from scripts.ops.helpers import git_change_helpers
from scripts.ops.helpers.agent_workflow_contract import MissionScope
from scripts.ops.helpers.documentation_backflow import check_documentation_backflow
from tests.unit.test_fotmob_final_result_documentation_backflow import _commit, _git, _write
from tests.unit.test_stage_d_forward_accounting_backflow import _body

_MISSIONS = ("FP_STAGE_D_SAME_PERIOD_CONTINUATION", "FP_STAGE_D_NEXT_PERIOD_CONTINUATION")
_DOCS = {
    "docs/data/STAGE_D_CONTINUOUS_OPERATIONS_CONTRACT.md",
    "docs/CAPABILITY_INDEX.md",
    "docs/ACTIVE_MILESTONE.md",
    "docs/PROJECT_STATUS.md",
}
_EXISTING = _DOCS | {
    "src/infrastructure/market_evidence/stageDOperations.js",
    "src/infrastructure/market_evidence/stageDForwardAccounting.js",
    "tests/unit/market_evidence/stage_d_controlled_initialization.test.js",
    "tests/unit/market_evidence/stage_d_forward_accounting.test.js",
}


@pytest.mark.parametrize("mission", _MISSIONS, ids=("same-period", "next-period"))
@pytest.mark.parametrize(
    ("variant", "expected"),
    [
        ("valid", None),
        ("extra", "exact nine mission paths"),
        ("unchanged-document", "changed visible document body"),
        ("wrong-reference", "PR scope reference"),
        ("no-impact", "requires 'Capability changed?' = yes"),
    ],
)
def test_stage_d_continuation_backflow(tmp_path, monkeypatch, mission, variant, expected):
    scope_path = f"docs/agentic/missions/{mission}.json"
    paths = _EXISTING | {scope_path}
    scope = MissionScope.from_mapping(
        {
            "schema_version": "agentic-mission-scope/v1",
            "mission_id": mission,
            "task_type": "source-code",
            "workflow_class": "CRITICAL",
            "authorized_paths": sorted(paths),
            "authorized_prefixes": [],
            "excluded_paths": [],
            "excluded_prefixes": [],
            "excluded_tokens": [],
            "protected_invariants": ["保留旧账与原授权防重放记录。"],
            "forbidden_side_effects": ["不得启动实际采集。"],
        }
    )
    monkeypatch.setattr(git_change_helpers, "ROOT_HELPER", tmp_path)
    _git(tmp_path, "init", "-q")
    for file_path in _EXISTING:
        _write(tmp_path, file_path, "原有的受控单次采集。\n")
    base = _commit(tmp_path, "Continuation base")
    for file_path in _EXISTING:
        content = "同账期接续只允许单次新授权。\n"
        if variant == "unchanged-document" and file_path == "docs/PROJECT_STATUS.md":
            content = "原有的受控单次采集。\n\n<!-- 更新说明 -->\n"
        _write(tmp_path, file_path, content)
    _write(tmp_path, scope_path, json.dumps(scope.to_dict()))
    if variant == "extra":
        _write(tmp_path, "README.md", "未授权的额外入口。\n")
        paths = paths | {"README.md"}
    head = _commit(tmp_path, "Continuation candidate")
    body = _body(
        mission,
        entrypoint="no",
        capability="no" if variant == "no-impact" else "yes",
        updated_docs=", ".join(sorted(_DOCS)),
    )
    if variant == "wrong-reference":
        other_mission = next(candidate for candidate in _MISSIONS if candidate != mission)
        body = body.replace(scope_path, f"docs/agentic/missions/{other_mission}.json")
    errors = check_documentation_backflow(
        body, paths, mission_scope=scope, base_ref=base, head_ref=head
    )
    if expected is None:
        assert errors == []
    else:
        assert any(expected.lower() in error.lower() for error in errors), errors
