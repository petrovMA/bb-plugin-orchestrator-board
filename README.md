# Orchestrator Board

Orchestrator Board is a BB plugin that shows open coordinator chats across projects. The navigation badge counts chats waiting for the owner and excludes the older and reviewed groups. The board supports status and project filters, title search, and a card menu for changing the board project or archiving a chat.

## Installation

The plugin requires BB 0.52.0 or later and an enabled `orchestrator` plugin with a compatible work database. BB Tasks supplies project prefixes and names. The plugin pins `@get-bb/plugin-sdk` 0.6.255.

Install from GitHub.

```sh
bb plugin install https://github.com/petrovMA/bb-plugin-orchestrator-board
```

Alternatively, run these commands from a local plugin checkout.

```sh
npm ci
bb plugin build
bb plugin install .
```

Open **Orchestrator Board** in the BB navigation menu. Run `bb orchestrator-board doctor` to check the sources and snapshot.

## Board

- **Waiting for me** includes open questions and requests, followed by idle chats after 30 seconds without active work. An open request takes priority over all other states.
- **Working** includes running turns and chats with active delegations, helpers, releases, background agents, or workflows. The brief idle grace period also appears here.
- **Paused** includes failed turns and idle chats whose latest delegation ended in a quota limit, stalled, or failed after the last successful coordinator turn, with no replacement delegation.

Use the status switch above the project chips to show all open chats (**Все**), those waiting for you (**Ждут меня**), working (**В работе**), or paused (**На паузе**). A selected status fills the board with that column alone. Status and project filters work together and title search applies on top of both: status counts follow the selected project, and project counts follow the selected status. **Все** includes the **Давно без движения** and **Разобрано** groups. The **Ждут меня** count covers chats outside both groups. The choice is kept in the page address and in the browser. Statuses update automatically while the page is open, and the time of the last check is shown next to **Обновить**.

When source data is unavailable, the board keeps the last known state and marks it as stale. Waiting chats older than `staleDays` without an open request are grouped under **Давно без движения**. The default is three days. Change it in the plugin settings or with `bb plugin config orchestrator-board set staleDays 3`.

After reviewing a waiting chat with no open request, click **Разобрано** next to its preview. The card moves to the collapsed **Разобрано** group below older chats. The group shows when the chat was reviewed and offers **Вернуть в ожидание** to return it to waiting. BB stores the mark across devices and clears it when a new turn, request, or worker activity occurs.

Open **Действия чата** to change the chat's board project or archive it. BB can archive related chats together. The board asks for confirmation if it detects active work or cannot verify whether work is active. **Вернуть** (Undo) is available for 10 seconds.

## CLI

```sh
bb orchestrator-board list [--project PREFIX] [--column wait|work|pause] [--json]
bb orchestrator-board project <thread> <PREFIX|auto>
bb orchestrator-board doctor
```

`list` reads the same snapshot as the board, reports the reviewed count, and marks reviewed cards. With `--json`, see `waitResolvedCount` and the card’s `resolution` field. `project` changes the board assignment, and `auto` restores the automatic choice based on the chat's BB project. `doctor` reports source health and snapshot freshness.

The plugin reads the orchestrator database in read-only mode. An incompatible schema appears in `doctor` and leaves the last known cards marked as stale. Chat data stays inside BB.

## License

MIT, see [LICENSE](LICENSE).

- [Русская версия](README.ru.md)
- [Specification](docs/spec.md)
- [Architecture decision](docs/adr/0003-orchestrator-board.md)
- [Acceptance criteria](docs/acceptance.md)
