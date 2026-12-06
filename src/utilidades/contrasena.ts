import { z } from "zod";

export const POLITICA_CONTRASENA = {
  minLongitud: 12,
  maxLongitud: 72,
  maxBytesUtf8: 72,
} as const;

export const MENSAJE_POLITICA_CONTRASENA =
  "La contraseña debe tener entre 12 y 72 caracteres (máximo 72 bytes), incluir al menos un número y un símbolo.";

export const MENSAJE_POLITICA_CONTRASENA_RESTABLECIMIENTO =
  "Tu contraseña actual no cumple con la política de seguridad vigente (mínimo 12 caracteres, al menos un número y un símbolo). Por seguridad, debes restablecerla mediante un enlace de recuperación antes de iniciar sesión.";

export const CODIGO_RESTABLECIMIENTO_REQUERIDO = "RESTABLECIMIENTO_CONTRASENA_REQUERIDO";

const REGEX_NUMERO = /\d/;
const REGEX_SIMBOLO = /[^\p{L}\p{N}\s]/u;

export interface ResultadoValidacionContrasena {
  valida: boolean;
  errores: Array<"LONGITUD_MINIMA" | "LONGITUD_MAXIMA" | "SIN_NUMERO" | "SIN_SIMBOLO">;
}

/**
 * Evalúa si una contraseña cumple con la política de seguridad vigente:
 * entre 12 y 128 caracteres, al menos un número y al menos un símbolo.
 */
export function evaluarPoliticaContrasena(contrasena: string): ResultadoValidacionContrasena {
  const errores: ResultadoValidacionContrasena["errores"] = [];
  if (typeof contrasena !== "string" || contrasena.length < POLITICA_CONTRASENA.minLongitud) {
    errores.push("LONGITUD_MINIMA");
  }
  if (
    typeof contrasena === "string" &&
    (contrasena.length > POLITICA_CONTRASENA.maxLongitud ||
      Buffer.byteLength(contrasena, "utf8") > POLITICA_CONTRASENA.maxBytesUtf8)
  ) {
    errores.push("LONGITUD_MAXIMA");
  }
  if (typeof contrasena !== "string" || !REGEX_NUMERO.test(contrasena)) {
    errores.push("SIN_NUMERO");
  }
  if (typeof contrasena !== "string" || !REGEX_SIMBOLO.test(contrasena)) {
    errores.push("SIN_SIMBOLO");
  }
  return {
    valida: errores.length === 0,
    errores,
  };
}

export function cumplePoliticaContrasena(contrasena: string): boolean {
  return evaluarPoliticaContrasena(contrasena).valida;
}

export function validarContrasenaNuevaPolitica(contrasena: string): string {
  if (!cumplePoliticaContrasena(contrasena)) {
    throw new Error(MENSAJE_POLITICA_CONTRASENA);
  }
  return contrasena;
}

export const esquemaContrasenaNueva = z
  .string()
  .min(POLITICA_CONTRASENA.minLongitud, MENSAJE_POLITICA_CONTRASENA)
  .max(POLITICA_CONTRASENA.maxLongitud, MENSAJE_POLITICA_CONTRASENA)
  .refine((val) => Buffer.byteLength(val, "utf8") <= POLITICA_CONTRASENA.maxBytesUtf8, {
    message: MENSAJE_POLITICA_CONTRASENA,
  })
  .refine((val) => REGEX_NUMERO.test(val), {
    message: MENSAJE_POLITICA_CONTRASENA,
  })
  .refine((val) => REGEX_SIMBOLO.test(val), {
    message: MENSAJE_POLITICA_CONTRASENA,
  });
