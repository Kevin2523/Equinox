import { z } from "zod";

/**
 * Verifica que una URL utilice exclusivamente protocolo http: o https:
 * y no incluya credenciales embebidas (user:pass@).
 */
export function esUrlHttpSegura(val: string): boolean {
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const urlHttpSegura = z
  .string()
  .trim()
  .url()
  .max(2048)
  .refine(esUrlHttpSegura, "Solo se permiten URLs HTTP o HTTPS sin credenciales");
