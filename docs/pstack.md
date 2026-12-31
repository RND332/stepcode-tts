# pstack integration

This project uses pstack through the shared Agent Skills installation. StepCode has no native pstack hook or `poteto-agent` registration, so the standing instruction in `AGENTS.md` replaces the session hook. This is the upstream-documented path for runtimes without a native pstack integration.

## Setup

pstack needs Node.js 20 or later for the `open-pstack` installer.

```bash
npx open-pstack --only skills
python3 scripts/check-pstack.py
```

The installer links skills into `~/.agents/skills`. It leaves existing files, directories, and links in place. The check also accepts project skills in `.agents/skills` or `.stepcode/skills`, which take precedence in StepCode.

The current machine already had the required shared skills. This change does not vendor or modify them.

## Use

Start a non-trivial task with:

```text
/skill:poteto-mode <task>
```

The project instruction also loads `poteto-mode` for work that crosses files, changes a called signature, makes a design choice, or investigates an unknown bug or performance issue. Explicit user instructions take precedence.

Before delegation, read `.stepcode/pstack-models.md`. The configured IDs were checked against the available StepCode catalog on 2026-12-31. Update that file only with IDs shown by `/model` or the `models` tool.

## StepCode mapping

| pstack name | StepCode equivalent |
| --- | --- |
| `Read` | `read_file` |
| `Write`, `Edit` | `write_file`, `edit_file`, `apply_patch` |
| `Glob`, `Grep` | `find_files`, `search_files` |
| `Bash` | `run_command` |
| `Task`, `Agent` | `subagent` |
| `TodoWrite`, `TaskCreate`, `TaskUpdate` | `task_create`, `task_update`, `task_list` |
| `AskUserQuestion` | `clarify_user` |
| `WebSearch`, `WebFetch` | `search_web`, `browse__execute` |
| `Skill` | Read `SKILL.md`, or use `/skill:<name>` |
| `poteto-agent` | `general` |
| `comment-sicko` | `review` |

StepCode does not provide pstack's session hook, custom subagent types, ScheduleWakeup, or `/loop`. Use the standing instruction and mapped tools. Keep long work in the active turn unless the user explicitly requests a goal or cron job.

All configured models use the `step` provider. Panels can vary the model, but they cannot provide vendor diversity. Say so when a review conclusion depends on that diversity.

## Validate

```bash
python3 scripts/check-pstack.py
```

The check verifies the required skills, their frontmatter, the model-role sheet, and the project pointers. It does not execute pstack playbooks or prove that a model accepts a delegated task.

To check a different skill installation:

```bash
PSTACK_SKILLS_DIR=/path/to/skills python3 scripts/check-pstack.py
```

## Canonical sources

Read on 2026-12-31. Commit IDs pin the documentation used for this integration.

- [pstack README](https://github.com/cursor/plugins/blob/aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb/pstack/README.md), commit `aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb`. pstack uses `/poteto-mode` as its main entry point and `/setup-pstack` for model choices.
- [pstack runtime reference](https://github.com/michael-denyer/pstack-claude/blob/1cfcdd5f2018b70571ddc17b6d8f69276438e34e/docs/reference.md#shared-skills-installation), commit `1cfcdd5f2018b70571ddc17b6d8f69276438e34e`. Skills-only installs use `npx open-pstack --only skills`; runtimes without hooks need an explicit request or a standing instruction.
- [StepCode skills documentation](https://github.com/stepfun-ai/Step-Code/blob/d99406c32f192c2fddeee0cb2db3f32635ce8b86/packages/coding-agent/docs/skills.md), commit `d99406c32f192c2fddeee0cb2db3f32635ce8b86`. StepCode discovers shared and project Agent Skills and exposes them as `/skill:<name>`.
- [StepCode README](https://github.com/stepfun-ai/Step-Code/blob/1fe2d7863e9619d28bab59590b1cc71da708165f/README.md#getting-started), commit `1fe2d7863e9619d28bab59590b1cc71da708165f`. StepCode reads `AGENTS.md` for project guidance.

Canon verdict: follow the shared-skills installation and standing-instruction path. A native pstack plugin or hook bundle is not used because the StepCode declarative plugin format does not support those integration points.
