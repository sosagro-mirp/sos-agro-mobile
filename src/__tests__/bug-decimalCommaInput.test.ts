import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDecimalInput } from "../lib/parseDecimalInput";

describe("parseDecimalInput", () => {
  it.each([
    ["6,5", 6.5],
    ["6.5", 6.5],
    ["0,75", 0.75],
    [",5", 0.5],
    ["-74,1234", -74.1234],
    ["800", 800],
    ["0", 0],
    [" 12 ", 12],
  ])("lee %p como %p", (text, expected) => {
    expect(parseDecimalInput(text)).toBe(expected);
  });

  it.each([
    ["6,", 6],
    ["6.", 6],
  ])("a medio escribir, %p vale %p", (text, expected) => {
    expect(parseDecimalInput(text)).toBe(expected);
  });

  it.each([
    ["1.500,5", 1500.5],
    ["1,500.5", 1500.5],
    ["1.234.567", 1234567],
    ["1.234.567,8", 1234567.8],
  ])("acepta separador de miles en %p", (text, expected) => {
    expect(parseDecimalInput(text)).toBe(expected);
  });

  it.each(["", "-", ",", ".", "abc", "6,5 ha", "1,2,3", "1.2.3", "12.34,5", "1,5.000,2"])(
    "no inventa un número a partir de %p",
    (text) => {
      expect(parseDecimalInput(text)).toBeUndefined();
    },
  );
});

describe("campos numéricos", () => {
  it.each(["NumericInput", "NumericWithUnitInput", "GpsCoordinateInput"])(
    "%s lee el texto con parseDecimalInput y no con parseFloat",
    (component) => {
      const source = readFileSync(
        join(__dirname, "..", "components", "inputs", `${component}.tsx`),
        "utf8",
      );
      expect(source).toContain("parseDecimalInput(text)");
      expect(source).not.toContain("parseFloat");
    },
  );
});
