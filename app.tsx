import { definePluginApp, experimental_useRpcQuery, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "./src/board-contract.ts";
import { Board } from "./ui/Board.tsx";
import "./ui/board.css";

function useBadge() {
  const { data, error } = experimental_useRpcQuery({ contract: rpcContract, method: "badge", input: {} });
  const connection = useRealtimeConnectionState();
  if (!data?.count) return null;
  const stale = data.stale || !!error || connection !== "connected";
  return {
    count: data.count,
    tone: stale ? "warning" as const : "neutral" as const,
    label: `Ждёт меня: ${data.count}${stale ? " · Данные устарели" : ""}`,
  };
}

export default definePluginApp(bb => {
  bb.slots.navPanel({
    id: "board",
    title: "Orchestrator Board",
    icon: "ListTodo",
    path: "board",
    experimental_useBadge: useBadge,
    component: Board,
  });
});
