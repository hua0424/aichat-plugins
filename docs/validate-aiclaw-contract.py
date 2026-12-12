"""Validate the design examples and wire contract offline. Requires jsonschema 4."""
import json
import re
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker


DOCS = Path(__file__).resolve().parent


def check(condition, message):
    if not condition:
        raise ValueError(message)


def variants(schema, field):
    return {branch["properties"][field]["const"] for branch in schema["oneOf"]}


def verify_paths(contract):
    operation_ids = set()
    for path, methods in contract["paths"].items():
        path_fields = set(re.findall(r"{(\w+)}", path))
        for method, operation in methods.items():
            op = operation["operationId"]
            declared = {p["name"] for p in operation["parameters"] if p["in"] == "path" and p["required"]}
            check(declared == path_fields, f"{method} {path}: path parameters")
            check(op not in operation_ids, f"Duplicate operationId {op}")
            operation_ids.add(op)
            check("default" in operation["responses"], f"{op}: missing error response")
            for alternative in operation["security"]:
                check(alternative.keys() <= contract["components"]["securitySchemes"].keys(), f"{op}: security scheme")
    return len(operation_ids)


def verify_examples(contract, schemas):
    examples = {}
    checker = FormatChecker()
    for case in contract["x-golden-fixtures"]:
        name = case["name"]
        check(name not in examples, f"Duplicate fixture {name}")
        examples[name] = case
        schema = {"$ref": f"#/components/schemas/{case['schema']}", "components": contract["components"]}
        validator = Draft202012Validator(schema, format_checker=checker)
        error = next(validator.iter_errors(case["value"]), None)
        check((error is None) == case["valid"], f"{name}: {error.message if error else 'expected rejection'}")

    covered = [f["value"] for f in examples.values() if f["valid"] and f["schema"] == "CoreEvent"]
    check({e["name"] for e in covered} == variants(schemas["CoreEvent"], "name"), "Missing positive event fixture")
    accepted = [f["value"] for f in examples.values() if f["valid"] and f["schema"] == "Result"
                and f["value"]["status"] == "accepted"]
    check({r["op"] for r in accepted} == variants(schemas["Command"], "op"), "Missing typed success receipt")
    return examples


def verify_retry(examples):
    def value(name):
        return examples[name]["value"]

    items = value("timeline-stream-reset")["items"]
    parent = value("retry-failed")["retryOfRunId"]
    failed_reply = next(i for i in items if i["kind"] == "reply" and i["runId"] == parent)
    origin = failed_reply["triggerMessageId"]
    first_message = next(i for i in items if i["id"] == origin)
    target = next(t for t in first_message["executions"] if t["clawId"] == failed_reply["clawId"])
    body = value("retry-failed")
    check((target["latestRunId"], target["latestRunStatus"], target["generation"], target["clawId"]) ==
          (parent, "failed", body["generation"], body["clawId"]), "Retry cannot be constructed from the timeline")
    child = next(i for i in items if i.get("retryOfRunId") == parent)
    for field in ("clawId", "generation", "triggerMessageId"):
        check(child[field] == failed_reply[field], f"Child reply changed {field}")
    check(child["attempt"] == failed_reply["attempt"] + 1, "Attempt did not advance")
    final_message = [i for i in items if i["id"] == origin][-1]
    final_target = next(t for t in final_message["executions"] if t["clawId"] == child["clawId"])
    check((final_target["latestRunId"], final_target["latestRunStatus"]) == (child["runId"], child["status"]),
          "Latest attempt is unreachable from the refreshed timeline")
    check(all(a["seq"] < b["seq"] for a, b in zip(items, items[1:])), "Timeline out of order")


def verify_reconciliation(contract, examples):
    cases = contract["x-reconciliation-cases"]
    seen = set()
    for case in cases:
        original, probe, result = (examples[case[k]]["value"] for k in ("original", "probe", "expected"))
        check(probe["original"] == original and probe["type"] == "receipt.probe", "Probe changed the original command")
        check((result["commandId"], result["op"]) == (original["commandId"], original["op"]), "Receipt correlation")
        code = result.get("error", {}).get("code")
        project = {"COMMAND_EXPIRED": "not_started", "OUTCOME_UNKNOWN": "unknown"}.get(code)
        if result["status"] == "accepted":
            project = "accepted"
        check(project == case["project"] and case["starts"] == 0, "Unexpected reconciliation expectation")
        seen.add(project)
    check(seen == {"not_started", "unknown", "accepted"}, "Missing receipt outcome")


def main():
    contract = json.loads((DOCS / "aiclaw-host-v1-contract.json").read_text(encoding="utf-8"))
    design = (DOCS / "aiclaw-host-v1-design.md").read_text(encoding="utf-8")
    handoff = (DOCS / "aiclaw-host-v1-review-handoff.md").read_text(encoding="utf-8")
    schemas = contract["components"]["schemas"]
    for schema in schemas.values():
        Draft202012Validator.check_schema(schema)
    refs = re.findall(r'"\$ref":\s*"#/components/schemas/([^"]+)"', json.dumps(contract))
    check(set(refs) <= schemas.keys(), "Missing local schema reference")
    check(set(schemas["ErrorCode"]["enum"]) == contract["x-error-codes"].keys(), "Error code mismatch")
    client, host = (variants(schemas[k], "op") for k in ("ClientCommand", "Command"))
    check(host == client | {"run.start"} and "run.start" not in client and len(client) == 9, "Command boundary")
    paths = verify_paths(contract)
    examples = verify_examples(contract, schemas)
    frames = [json.loads(m) for m in re.findall(r"~~~json\n([^~]+?)\n~~~", design)]
    check(frames == [f["value"] for f in examples.values() if f["name"].startswith("design-frame-")],
          "Design frames differ from the contract")
    verify_retry(examples)
    verify_reconciliation(contract, examples)
    for content in (handoff, design):
        check(contract["info"]["version"] in content, "Document version differs")
        for href in re.findall(r"\[[^\]]+\]\(([^)]+)\)", content):
            if "://" not in href and not href.startswith("#"):
                check((DOCS / href.split("#")[0]).is_file(), f"Missing document {href}")
    print(f"{len(schemas)} schemas, {paths} HTTP operations, {len(examples)} fixtures, "
          f"{len(frames)} matching design frames, timeline retry chain and 3 receipt scenarios passed.")


if __name__ == "__main__":
    main()
