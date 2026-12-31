#!/usr/bin/env python3

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_SKILLS = (
    "poteto-mode",
    "setup-pstack",
    "how",
    "why",
    "architect",
    "tdd",
    "unslop",
    "principle-laziness-protocol",
    "principle-prove-it-works",
    "principle-sequence-verifiable-units",
)
REQUIRED_ROLES = (
    "feature, refactoring",
    "bug-fix, perf-issue",
    "judgment and prose",
    "arena runners",
    "architect runners",
    "interrogate reviewers",
)
MODEL_ID = re.compile(r"^[a-z0-9][a-z0-9-]*/[A-Za-z0-9._-]+$")


def frontmatter(path):
    text = path.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        return {}
    end = text.find("\n---", 4)
    if end == -1:
        return {}
    values = {}
    for line in text[4:end].splitlines():
        key, separator, value = line.partition(":")
        if separator:
            values[key.strip()] = value.strip().strip("\"'")
    return values


def skill_roots():
    configured = os.environ.get("PSTACK_SKILLS_DIR")
    if configured:
        candidates = [Path(configured).expanduser()]
    else:
        candidates = [
            ROOT / ".agents" / "skills",
            ROOT / ".stepcode" / "skills",
            Path.home() / ".agents" / "skills",
        ]
    seen = set()
    for candidate in candidates:
        resolved = candidate.resolve()
        if resolved not in seen and candidate.is_dir():
            seen.add(resolved)
            yield candidate


def check_skills(errors):
    roots = list(skill_roots())
    if not roots:
        errors.append("no skill directory found; run npx open-pstack --only skills")
    for name in REQUIRED_SKILLS:
        matches = [root / name / "SKILL.md" for root in roots]
        path = next((item for item in matches if item.is_file()), None)
        if path is None:
            errors.append(f"missing skill: {name}")
            continue
        values = frontmatter(path)
        if values.get("name") != name:
            errors.append(f"{path}: frontmatter name must be {name}")
        if not values.get("description"):
            errors.append(f"{path}: frontmatter description is required")
        else:
            print(f"ok skill: {name} ({path})")


def check_models(errors):
    path = ROOT / ".stepcode" / "pstack-models.md"
    if not path.is_file():
        errors.append(f"missing model configuration: {path}")
        return
    roles = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        role, separator, value = line.partition(":")
        if not separator:
            errors.append(f"{path}: invalid role line: {raw_line}")
            continue
        roles[role.strip()] = [item.strip() for item in value.split(",")]
    for role in REQUIRED_ROLES:
        if role not in roles:
            errors.append(f"{path}: missing role: {role}")
    for role, models in roles.items():
        if not models or any(not MODEL_ID.fullmatch(model) for model in models):
            errors.append(f"{path}: invalid model ID for role: {role}")
    if not errors:
        print(f"ok models: {sum(len(models) for models in roles.values())} role assignments")


def check_pointers(errors):
    path = ROOT / "AGENTS.md"
    if not path.is_file():
        errors.append(f"missing project instructions: {path}")
        return
    text = path.read_text(encoding="utf-8")
    for pointer in ("poteto-mode/SKILL.md", ".stepcode/pstack-models.md", "docs/pstack.md"):
        if pointer not in text:
            errors.append(f"{path}: missing pointer: {pointer}")
    if not errors:
        print("ok pointers: AGENTS.md")


def main():
    errors = []
    check_skills(errors)
    check_models(errors)
    check_pointers(errors)
    if errors:
        for error in errors:
            print(f"error: {error}", file=sys.stderr)
        return 1
    print("pstack integration is ready")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
