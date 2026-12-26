import { z } from "zod";
export const barcodeTypes = [
  "ean13",
  "ean8",
  "upc_a",
  "upc_e",
  "code128",
  "code39",
  "qr",
  "datamatrix",
  "manual",
] as const;
export const barcodeType = z.enum(barcodeTypes);
function check(code: string, length: number) {
  if (!/^\d+$/.test(code) || code.length !== length) return false;
  const sum = [...code.slice(0, -1)]
    .reverse()
    .reduce((n, c, i) => n + Number(c) * (i % 2 ? 1 : 3), 0);
  return (10 - (sum % 10)) % 10 === Number(code.at(-1));
}
export function validBarcode(code: string, type: string): boolean {
  if (!code || code.length > 160 || /[\x00-\x1f\x7f]/.test(code)) return false;
  if (type === "ean13") return check(code, 13);
  if (type === "ean8") return check(code, 8);
  if (type === "upc_a") return check(code, 12);
  if (type === "upc_e") {
    if (!/^[01]\d{7}$/.test(code)) return false;
    const [n, a, b, c, d, e, f, k] = code;
    const expanded = "012".includes(f)
      ? n + a + b + f + "0000" + c + d + e + k
      : f === "3"
        ? n + a + b + c + "00000" + d + e + k
        : f === "4"
          ? n + a + b + c + d + "00000" + e + k
          : n + a + b + c + d + e + "0000" + f + k;
    return check(expanded, 12);
  }
  if (type === "code39") return /^[0-9A-Z .$/+%-]+$/.test(code);
  if (type === "manual" && /^\d+$/.test(code)) {
    if (code.length === 13 || code.length === 12)
      return check(code, code.length);
    if (code.length === 8) return check(code, 8) || validBarcode(code, "upc_e");
  }
  return true;
}
