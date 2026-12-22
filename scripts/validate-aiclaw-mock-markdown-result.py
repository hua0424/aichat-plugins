"""Check the fixed mock Markdown wire examples and document links offline."""

import hashlib
import json
from pathlib import Path
import re


ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
FIXTURES_DIR = ROOT / "tests" / "fixtures"
SPEC = DOCS / "aiclaw-mock-markdown-result-v1.md"
FIXTURES_PATH = FIXTURES_DIR / f"{SPEC.stem}-examples.json"
FIXTURES = json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))
PROTOCOL = "aiclaw.mock.markdown-result.v1"


def sha256(value):
    return hashlib.sha256(value).hexdigest()


def canonical_wire(value):
    try:
        text = value.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return False
    return not text.startswith("\ufeff") and "\r" not in text


def check_vectors():
    bodies = {}
    for vector in FIXTURES["resultVectors"]:
        text = "a" * vector.get("prefixAsciiA", 0) + vector["text"]
        body = text.replace("\r\n", "\n").encode("utf-8", errors="strict")
        assert canonical_wire(body), vector["case"]
        size = len(body)
        content_hash = sha256(body)
        kind = "TEXT" if size <= 262144 else "MARKDOWN_ATTACHMENT"
        preimage = (
            b"COMPLETED\n" + body
            if kind == "TEXT"
            else f"COMPLETED\nMARKDOWN_ATTACHMENT\n{size}\n{content_hash}".encode("ascii")
        )
        assert (size, content_hash, kind, sha256(preimage)) == (
            vector["byteSize"], vector["contentSha256"], vector["kind"], vector["resultDigest"]
        ), vector["case"]
        bodies[vector["case"]] = body

    assert bodies["crlf"] == bodies["lf"]
    assert len(bodies["inline-max"]) == 262144
    assert len(bodies["first-attachment"]) == 262145
    for case, raw_hex in FIXTURES["invalidBytesHex"].items():
        assert not canonical_wire(bytes.fromhex(raw_hex)), case
    return bodies


def check_http(bodies, spec):
    upload = FIXTURES["upload"]
    publish = FIXTURES["publish"]
    download = FIXTURES["download"]
    body = bodies[upload["bodyVector"]]
    headers = upload["headers"]
    attachment = upload["response"]
    result = publish["response"]
    run_id = result["runId"]
    attachment_id = attachment["attachmentId"]

    assert FIXTURES["protocol"] == headers["X-AIClaw-Protocol"] == PROTOCOL
    assert download["headers"]["X-AIClaw-Protocol"] == PROTOCOL
    assert publish["headers"]["X-AIClaw-Protocol"] == PROTOCOL
    assert (upload["method"], upload["path"]) == (
        "PUT", f"/api/v2/mock/plugin/runs/{run_id}/markdown-result"
    )
    assert headers["Content-Type"] == "text/markdown; charset=utf-8"
    assert headers["Content-Length"] == str(attachment["byteSize"]) == str(len(body))
    assert headers["X-Content-SHA256"] == attachment["contentSha256"] == sha256(body)
    assert (publish["method"], publish["path"]) == (
        "POST", f"/api/v2/plugin/runs/{run_id}/result"
    )
    assert publish["body"] == {
        "connectionEpoch": headers["X-Connection-Epoch"],
        "state": "COMPLETED",
        "result": {"kind": "MARKDOWN_ATTACHMENT", "body": {"attachmentId": attachment_id}},
    }
    assert result["terminal"] is True and result["state"] == "COMPLETED"
    assert (download["method"], download["path"]) == (
        "GET", f"/api/v2/mock/messages/{result['replyMessageId']}/attachments/{attachment_id}/content"
    )
    assert bodies[download["bodyVector"]] == body
    download_headers = download["responseHeaders"]
    for key in ("Content-Type", "Content-Length", "X-Content-SHA256"):
        assert download_headers[key] == headers[key]
    assert download_headers["Content-Disposition"] == 'attachment; filename="result.md"'
    assert download_headers["Cache-Control"] == "private, no-store"
    assert upload["status"] == publish["status"] == download["status"] == 200

    cases = set()
    for scenario in FIXTURES["scenarios"]:
        case = scenario["case"]
        assert case not in cases and scenario["operation"] in {"upload", "publish", "download"}
        cases.add(case)
        assert scenario["change"], case
        status = scenario["status"]
        if status == 200:
            assert scenario["expect"], case
        else:
            assert any(
                line.startswith(f"| {status} ") and f"`{scenario['code']}`" in line
                for line in spec.splitlines()
            ), case


def check_links(doc):
    text = doc.read_text(encoding="utf-8")
    for link in re.findall(r"\]\(([^()\s]+)\)", text):
        if "://" in link:
            continue
        path, _, anchor = link.partition("#")
        target = doc.parent / path if path else doc
        assert target.is_file(), (doc.name, link)
        if anchor:
            headings = re.findall(r"^#+ (.+)$", target.read_text(encoding="utf-8"), re.M)
            slugs = [re.sub(r"[^\w -]", "", heading.lower()).replace(" ", "-") for heading in headings]
            assert anchor in slugs, (doc.name, link)


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run this validator with Python assertions enabled.")
    spec = SPEC.read_text(encoding="utf-8")
    assert PROTOCOL in spec
    assert f"(../tests/fixtures/{FIXTURES_PATH.name})" in spec
    check_http(check_vectors(), spec)
    for doc in (
        SPEC, ROOT / "README.md", DOCS / "aiclaw-server-v2-design.md",
        DOCS / "aiclaw-server-v2-verification.md", DOCS / "aiclaw-server-v2-handoff.md",
        DOCS / "aiclaw-host-adapter-design.md", DOCS / "aiclaw-host-adapter-quickstart.md",
        DOCS / "aiclaw-host-markdown-acceptance.md",
    ):
        check_links(doc)
    print("OK: 4 digest vectors, 4 invalid encodings, 3 wire examples, 15 scenarios and document links")
