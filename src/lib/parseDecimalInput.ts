/**
 * Lee el número que escribe el encuestador. En español el decimal va con coma
 * y `parseFloat("6,5")` devuelve 6 sin avisar, así que se aceptan los dos
 * separadores. Un separador único es el decimal; si aparecen los dos, el
 * último es el decimal y el otro separa miles. Devuelve `undefined` si el
 * texto no es un número completo, en lugar de guardar solo su comienzo.
 */
export function parseDecimalInput(text: string): number | undefined {
  const compact = text.replace(/\s/g, "");
  const match = /^([+-]?)([\d.,]+)$/.exec(compact);
  if (!match) return undefined;
  const [, sign, digits] = match;

  const decimalIndex = Math.max(digits.lastIndexOf(","), digits.lastIndexOf("."));
  let normalized = digits;

  if (decimalIndex !== -1) {
    const decimal = digits[decimalIndex];
    const thousands = decimal === "," ? "." : ",";
    const hasBoth = digits.includes(thousands);
    const repeated = digits.indexOf(decimal) !== decimalIndex;

    if (repeated) {
      // «1.234.567»: el mismo separador varias veces solo puede separar miles.
      if (hasBoth || !isGroupedByThousands(digits, decimal)) return undefined;
      normalized = digits.split(decimal).join("");
    } else {
      const integerPart = digits.slice(0, decimalIndex);
      if (hasBoth && !isGroupedByThousands(integerPart, thousands)) return undefined;
      normalized = `${integerPart.split(thousands).join("")}.${digits.slice(decimalIndex + 1)}`;
    }
  }

  if (!/\d/.test(normalized)) return undefined;
  const value = Number(`${sign}${normalized}`);
  return Number.isFinite(value) ? value : undefined;
}

function isGroupedByThousands(text: string, separator: string): boolean {
  const [first, ...groups] = text.split(separator);
  return /^\d{1,3}$/.test(first) && groups.length > 0 && groups.every((g) => /^\d{3}$/.test(g));
}
