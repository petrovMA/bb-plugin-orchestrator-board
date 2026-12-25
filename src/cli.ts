import { parseArgs } from "node:util";
import { PLUGIN_CLI_OUTPUT_MAX_BYTES } from "@get-bb/plugin-sdk";
import type { PluginCliRegistration, PluginCliResult } from "@get-bb/plugin-sdk";
import { column, prefix, projectInput } from "./board-contract.ts";
import type { BoardService } from "./board-service.ts";
import { isResolved, present } from "./rules.ts";

const name = "orchestrator-board";
const usage = {
  list: "list [--project PREFIX] [--column wait|work|pause] [--json]",
  project: "project <thread> <PREFIX|auto>",
  doctor: "doctor",
};
const terminal = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
const diagnostic = (code: string, json: boolean): PluginCliResult => ({
  exitCode: 1, [json ? "stdout" : "stderr"]: json ? JSON.stringify({ ok: false, code }) + "\n" : `Ошибка: ${code}\n`,
});

export function cli(board: Pick<BoardService, "list" | "project" | "doctor">, now = Date.now): PluginCliRegistration {
  return {
    name, summary: "Доска координаторов", rendersHelp: true,
    commands: Object.entries(usage).map(([name, line]) => ({ name, usage: line, summary: line })),
    async run(argv) {
      const [command, ...args] = argv;
      const json = command === "list" && args.includes("--json");
      if (!command || argv.includes("--help") || argv.includes("-h")) {
        return { exitCode: 0, stdout: Object.values(usage).map(line => `bb ${name} ${line}\n`).join("") };
      }
      if (!Object.hasOwn(usage, command)) return diagnostic("unknown-command", json);
      let parsed;
      try {
        parsed = parseArgs({ args, strict: true, allowPositionals: true, options: command === "list"
          ? { project: { type: "string" }, column: { type: "string" }, json: { type: "boolean" } } : {} });
      } catch { return diagnostic("invalid-arguments", json); }
      try {
        if (command === "project") {
          const [threadId, project] = parsed.positionals;
          const input = projectInput.safeParse({ threadId, project });
          if (!input.success || parsed.positionals.length !== 2) return diagnostic("invalid-arguments", false);
          const result = await board.project(input.data);
          return result.ok ? { exitCode: 0, stdout: `${terminal(result.project.prefix ?? result.project.name)}\n` }
            : diagnostic(result.code, false);
        }
        if (parsed.positionals.length) return diagnostic("invalid-arguments", json);
        if (command === "doctor") {
          const result = await board.doctor();
          return { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result, null, 2) + "\n" };
        }
        const filter = column.optional().safeParse(parsed.values.column);
        const project = prefix.optional().safeParse(parsed.values.project);
        if (!filter.success || !project.success) return diagnostic("invalid-arguments", json);
        const current = await board.list();
        const { cards, ...status } = present(current, now(), current.staleDays, { column: filter.data, project: project.data });
        const safeCards = cards.map(({ preview, previewStatus, ...card }) => card);
        const ok = current.complete || cards.length > 0;
        const message = current.updatedAt === null ? "Первый снимок ещё не готов" :
          current.stale ? "Данные неполные или устарели" : "Снимок обновлён";
        const stdout = (json ? JSON.stringify({ ...status, ok, cards: safeCards }) : [
          `${message}. Ревизия: ${current.revision}. Обновлено: ${current.updatedAt === null ? "—" : new Date(current.updatedAt).toISOString()}.`,
          `Ждёт меня: ${status.waitVisibleCount}. Давно без движения: ${status.waitCollapsedCount}. Разобрано: ${status.waitResolvedCount}. Не классифицировано: ${status.unclassifiedCount}.`,
          Object.entries(status.sources).map(([key, source]) => `${key}: ${source.status}`).join("; "),
          ...cards.map(card => terminal([
            card.threadId, card.column, card.project.prefix ?? card.project.name, card.title,
            `${Math.max(0, Math.floor((now() - card.columnSince) / 1000))} с`,
            `агентов: ${card.activeAgentCount ?? "неизвестно"}`, card.reason,
            isResolved(card) ? `Разобрано · ${new Date(card.resolution!.at).toISOString()}` : null,
            card.stale ? "данные устарели" : null,
          ].filter(Boolean).join(" · "))),
          ...(ok && !cards.length ? ["Нет карточек."] : []),
        ].join("\n")) + "\n";
        if (Buffer.byteLength(stdout) > PLUGIN_CLI_OUTPUT_MAX_BYTES) {
          return { exitCode: 1, [json ? "stdout" : "stderr"]: (json
            ? JSON.stringify({ ok: false, code: "output-too-large", hint: "Укажите --project или --column" })
            : "Вывод слишком велик. Укажите --project или --column.") + "\n" };
        }
        return { exitCode: ok ? 0 : 1, stdout };
      } catch { return diagnostic("operation-unavailable", json); }
    },
  };
}
