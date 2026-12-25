---
name: orchestrator-board
description: Inspect BB coordinator chats by board column or project, change a chat's board assignment, and diagnose the Orchestrator Board plugin.
---

# Orchestrator Board

Run these commands in the local BB CLI.

```sh
bb orchestrator-board list [--project PREFIX] [--column wait|work|pause] [--json]
bb orchestrator-board project <thread> <PREFIX|auto>
bb orchestrator-board doctor
```

- Use `list --json` for automation. `wait` means waiting for the owner, `work` means working or within the idle grace period, and `pause` means paused. Read `complete`, `stale`, and `sources` before using the counts. An incomplete result with no matches does not confirm an empty board. `waitVisibleCount`, `waitCollapsedCount`, and `waitResolvedCount` count visible waiting chats, the older group, and the reviewed group. A reviewed card carries `resolution` with the last reviewed movement (`seen`) and mark time (`at`).
- For a reviewed waiting chat with no open request, use **Разобрано** next to the preview in the board UI. The mark is shared across devices and clears on new activity. **Вернуть в ожидание** clears it manually from the reviewed group.
- Use `project` when asked to assign a coordinator chat to a tracker prefix on the board. `auto` clears the override and restores the automatic project derived from BB. This changes the board assignment only.
- Use `doctor` when the board is stale, incomplete, or unavailable. It reports BB and SDK versions, source health, and snapshot freshness. A nonzero exit indicates an unavailable or incompatible source or another incomplete check.
