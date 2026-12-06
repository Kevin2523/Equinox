# Plan de Migración Segura de `SECRETO_MFA` (SEC-04)

## Contexto y Riesgo Actual
Actualmente, `derivarClaveCifradoMfa()` en [`src/utilidades/mfa.ts`](../src/utilidades/mfa.ts) deriva la clave AES-256-GCM usando `process.env.SECRETO_MFA` y, cuando esta variable está vacía (valor por defecto en `compose.yml` y `.env.production.example`), hace fallback a `obtenerSecretoJwt()`.

**Impacto de cambiar `SECRETO_MFA` directamente en producción:**
Si `SECRETO_MFA` se define o cambia de golpe en producción sin re-cifrar los registros existentes, `descifrarSecretoMfa()` fallará (tag GCM inválido) para todos los superadministradores que ya tengan `mfaSecretoCifrado` almacenado con `SECRETO_JWT`.

## Estrategia de Migración Sin Tiempo de Inactividad (Zero-Downtime)

### Fase 1: Soporte Dual de Lectura (Despliegue de Código)
1. Introducir soporte opcional de clave anterior (`SECRETO_MFA_ANTERIOR` o fallback controlado a `obtenerSecretoJwt()` solo para **descifrado**).
2. En `descifrarSecretoMfa(carga)`:
   - Intentar descifrar primero con la clave derivada de `SECRETO_MFA`.
   - Si falla la verificación GCM y existe clave legada (`SECRETO_JWT` cuando antes no había `SECRETO_MFA`), intentar descifrar con la clave legada.
3. En `cifrarSecretoMfa(secretoBase32)`:
   - Cifrar siempre con `SECRETO_MFA` (nunca con el fallback).

### Fase 2: Generación de `SECRETO_MFA` y Re-cifrado en Producción
1. Generar un secreto aleatorio independiente de al menos 32 bytes (ej. `openssl rand -hex 32`) y configurarlo en el entorno de producción (`SECRETO_MFA`).
2. Ejecutar un script CLI de migración (ej. `npm run admin:rotar-clave-mfa`) que, dentro de una transacción:
   - Lea todos los usuarios con `mfaSecretoCifrado IS NOT NULL`.
   - Descifre cada secreto usando la clave legada (`SECRETO_JWT`) y lo vuelva a cifrar con `SECRETO_MFA`.
   - Verifique el descifrado con `SECRETO_MFA` antes de hacer `COMMIT`.
3. Verificar en BD y logs que todos los superadministradores activos autentican TOTP correctamente tras el re-cifrado.

### Fase 3: Retiro del Fallback Legado
1. Una vez confirmado que el 100% de los registros `mfaSecretoCifrado` fueron re-cifrados con `SECRETO_MFA`:
   - Eliminar el fallback a `obtenerSecretoJwt()` en `derivarClaveCifradoMfa()`.
   - Exigir `SECRETO_MFA` no vacío (longitud mínima recomendada: 32 caracteres) al arrancar cuando `ENTORNO=produccion`.
   - Actualizar `.env.production.example` y `compose.yml` para documentar `SECRETO_MFA` como obligatorio en producción.

## Verificación Previa a Producción
- Probar el script de re-cifrado en staging o contra un backup restaurado en entorno aislado.
- Confirmar que los códigos de respaldo (`mfaCodigosRecuperacionHash`) no se ven afectados (usan hash SHA-256 independiente, no cifrado simétrico).
