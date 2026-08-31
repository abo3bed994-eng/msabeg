import type { ProductUnit } from "@/context/AppContext";

export function getDefaultMinimum(unit: ProductUnit | string | undefined): number {
  return unit === "kilo" ? 20 : 100;
}

export function minimumUnitLabel(unit: ProductUnit | string | undefined): string {
  return unit === "kilo" ? "كغ" : "متر";
}
