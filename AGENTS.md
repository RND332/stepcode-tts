# Agent instructions

## Engineering workflow

For work that touches more than one file, changes a called signature, makes a design choice, or investigates an unknown bug or performance issue, read the installed `poteto-mode` skill before planning or editing. Use `.agents/skills/poteto-mode/SKILL.md` when present, otherwise `~/.agents/skills/poteto-mode/SKILL.md`. Follow its matched playbook. The user can also invoke it with `/skill:poteto-mode`.

Use the shared pstack skills under `~/.agents/skills`, or the project overrides under `.agents/skills` and `.stepcode/skills`. If one is missing, run `python3 scripts/check-pstack.py` and follow `docs/pstack.md`.

Before any delegation, read `.stepcode/pstack-models.md`. Use only the model IDs recorded there. pstack does not override StepCode's consent rules. Workflows still require an explicit workflow opt-in, and scheduled work still requires an explicit scheduling request.

Translate pstack's Cursor and Claude Code tool names to the tools available in StepCode:

| pstack name | StepCode tool |
| --- | --- |
| Read | `read_file` |
| Write, Edit | `write_file`, `edit_file`, `apply_patch` |
| Glob, Grep | `find_files`, `search_files` |
| Bash | `run_command` |
| Task, Agent | `subagent` |
| TodoWrite, TaskCreate, TaskUpdate | `task_create`, `task_update`, `task_list` |
| AskUserQuestion | `clarify_user` |
| WebSearch, WebFetch | `search_web`, `browse__execute` |
| Skill | Read the skill's `SKILL.md`, or ask the user to invoke `/skill:<name>` |

Use `general` for pstack's `poteto-agent`, `review` for `comment-sicko`, `explore` for read-only investigation, and `planner` for read-only planning. ScheduleWakeup and `/loop` have no automatic equivalent here. Keep long work in the active turn unless the user explicitly requests a goal or cron job.

## Project scope

Read `README.md` for the product scope. This project implements a Step Code text-to-speech extension using StepFun `stepaudio-3-tts`. Keep changes scoped to that feature and its tests.
