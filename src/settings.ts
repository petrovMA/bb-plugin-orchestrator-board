export const descriptors = {
  staleDays: { type: "number" as const, label: "Дней до перемещения в «Давно без движения»", default: 3 },
};

export function staleDays(value: number) {
  return Number.isSafeInteger(value) && value > 0 ? value : descriptors.staleDays.default;
}
