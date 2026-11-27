#!/usr/bin/env python3
"""静态验证设计契约、合成样例、关联约束与本地文档链接，不调用业务服务。"""
from __future__ import annotations

import importlib.metadata
import json
from pathlib import Path
import re
import sys

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate

ROOT = Path(__file__).resolve().parent.parent


def load(relative: str):
    return json.loads((ROOT / relative).read_text(encoding="utf-8"))


def unique(values, label):
    if len(values) != len(set(values)):
        raise ValueError(f"重复标识：{label}")


def semantic_snapshot(value, create):
    if value["runId"] != create["runId"] or value["taskId"] != create["taskId"] or value["generation"] != create["generation"]:
        raise ValueError("运行身份不一致")
    if value["result"] is None:
        return
    result = value["result"]
    if result["versions"]["modelPolicyId"] != create["modelPolicyId"]:
        raise ValueError("模型路由策略不一致")
    for key, expected in create["versions"].items():
        if result["versions"][key] != expected:
            raise ValueError(f"输入版本不一致：{key}")
    if len(result["candidates"]) > create["requestedCandidateCount"]:
        raise ValueError("候选数超出请求")
    issue_ids = [issue["issueId"] for issue in result["issues"]]
    evidence_ids = [item["evidenceId"] for item in result["evidence"]]
    unique(issue_ids, "issueId")
    unique(evidence_ids, "evidenceId")
    unique([c["candidateId"] for c in result["candidates"]], "candidateId")
    for candidate in result["candidates"]:
        messages = candidate["replyMessages"]
        message_ids = [m["messageId"] for m in messages]
        unique(message_ids, "messageId")
        if [m["order"] for m in messages] != list(range(1, len(messages) + 1)):
            raise ValueError("消息顺序不连续")
        coverage_ids = [c["issueId"] for c in candidate["coverage"]]
        unique(coverage_ids, "coverage.issueId")
        if set(coverage_ids) != set(issue_ids):
            raise ValueError("事项覆盖不完整或引用未知事项")
        for coverage in candidate["coverage"]:
            if not set(coverage["replyMessageIds"]).issubset(message_ids):
                raise ValueError("coverage 引用其他候选消息")
            if coverage["status"] in {"ANSWERED", "CLARIFY"} and not coverage["replyMessageIds"]:
                raise ValueError("已回答/追问缺少实际消息")
            if coverage["status"] in {"HANDOFF", "DEFERRED"} and not coverage["reason"]:
                raise ValueError("转人工/延后缺少原因")
        for message in messages:
            if not message["text"].strip():
                raise ValueError("空白正文")
            if not set(message["evidenceIds"]).issubset(evidence_ids):
                raise ValueError("消息引用不存在证据")


def main():
    spec = load("contracts/openapi.json")
    validate(spec)
    schemas = spec["components"]["schemas"]
    for schema in schemas.values():
        Draft202012Validator.check_schema(schema)
    operations = []
    for path, methods in spec["paths"].items():
        for method, operation in methods.items():
            if method not in {"get", "post", "put", "patch", "delete"}:
                continue
            operations.append(operation["operationId"])
            assert operation["x-token-audience"]
            assert operation.get("security", spec.get("security"))
            for name in re.findall(r"\{([^}]+)\}", path):
                assert any(p["name"] == name and p["in"] == "path" and p["required"] for p in operation.get("parameters", []))
    unique(operations, "operationId")
    fixtures = load("contracts/fixtures.json")
    results = []
    for case in fixtures["cases"]:
        schema = {"$ref": "#/components/schemas/" + case["schema"], "components": {"schemas": schemas}}
        validator = Draft202012Validator(schema, format_checker=FormatChecker())
        errors = [error.message for error in validator.iter_errors(case["value"])]
        if not errors and case["check"] == "semantic":
            try:
                semantic_snapshot(case["value"], fixtures["createReference"])
            except ValueError as exc:
                errors.append(str(exc))
        actual_valid = not errors
        if actual_valid != case["valid"]:
            raise AssertionError(f"样例不符：{case['name']}；{errors}")
        results.append({"name": case["name"], "expectedValid": case["valid"], "passed": True, "rejection": errors[0] if errors else None})
    manifest_schema = load("migration/intake-manifest.schema.json")
    Draft202012Validator.check_schema(manifest_schema)
    Draft202012Validator(manifest_schema, format_checker=FormatChecker()).validate(load("migration/intake-manifest.example.json"))
    broken = []
    checked = 0
    for doc in ROOT.rglob("*.md"):
        for target in re.findall(r"(?<!!)\[[^\]]*\]\(([^)]+)\)", doc.read_text(encoding="utf-8")):
            target = target.strip("<>").split("#", 1)[0]
            if not target or "://" in target or target.startswith("mailto:"):
                continue
            checked += 1
            if not (doc.parent / target).exists():
                broken.append({"file": str(doc.relative_to(ROOT)), "target": target})
    if broken:
        raise AssertionError(json.dumps(broken, ensure_ascii=False))
    print(json.dumps({"date": "2026-11-02", "scope": "设计静态验证；不代表接口实现、模型调用、故障恢复、性能或业务验收通过", "status": "PASSED", "pythonVersion": sys.version.split()[0], "reproduceCommand": f"{sys.executable} verification/verify_design.py", "openapi": "3.1.0", "operations": len(operations), "schemas": len(schemas), "fixtures": results, "manifest": "VALID_EMPTY_INTAKE_TEMPLATE", "localLinksChecked": checked, "dependencies": {name: importlib.metadata.version(name) for name in ["jsonschema", "openapi-spec-validator"]}, "notExecuted": ["Java/TypeScript代码实现与联调", "Mastra与PostgreSQL运行适配", "真实模型与新旧链路评测", "真实业务/数据迁入", "重启/租户/幂等/取消故障测试", "浏览器业务流程", "性能测试", "部署", "业务验收"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
