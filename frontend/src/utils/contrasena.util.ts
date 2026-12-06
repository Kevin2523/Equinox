export const POLITICA_CONTRASENA = {
  minLongitud: 12,
  maxLongitud: 72,
  maxBytesUtf8: 72,
} as const;

const REGEX_NUMERO = /\d/;
const REGEX_SIMBOLO = /[^\p{L}\p{N}\s]/u;

export function cumplePoliticaContrasena(contrasena: string): boolean {
  if (typeof contrasena !== 'string') return false;
  if (
    contrasena.length < POLITICA_CONTRASENA.minLongitud ||
    contrasena.length > POLITICA_CONTRASENA.maxLongitud ||
    new TextEncoder().encode(contrasena).length > POLITICA_CONTRASENA.maxBytesUtf8
  ) {
    return false;
  }
  return REGEX_NUMERO.test(contrasena) && REGEX_SIMBOLO.test(contrasena);
}
