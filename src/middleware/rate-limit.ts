import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Request, Response } from "express";
import { hooksPruebas, estanHooksHabilitados } from "../utilidades/hooks-pruebas.js";

export interface EntradaRateLimit {
  cuenta: number;
  expiraEn: number;
}

export interface ResultadoIncrementoRateLimit {
  permitido: boolean;
  cuenta: number;
  expiraEn: number;
}

export interface AlmacenRateLimit {
  incrementar(clave: string, ventanaMs: number, limiteMax: number, capacidadMax: number): Promise<ResultadoIncrementoRateLimit> | ResultadoIncrementoRateLimit;
  consultar(clave: string): Promise<EntradaRateLimit | null> | EntradaRateLimit | null;
  reiniciarClave(clave: string): Promise<void> | void;
  reiniciarTodo(): Promise<void> | void;
  tamano(): number;
  detener(): void;
}

/**
 * Almacén acotado en memoria por proceso.
 */
export class AlmacenMemoriaRateLimit implements AlmacenRateLimit {
  private almacenes = new Map<string, EntradaRateLimit>();
  private intervaloLimpieza: NodeJS.Timeout | null = null;

  constructor() {
    this.intervaloLimpieza = setInterval(() => {
      this.limpiarExpiradas();
    }, 60000);
    this.intervaloLimpieza.unref();
  }

  limpiarExpiradas(): void {
    const ahora = hooksPruebas.obtenerAhora().getTime();
    for (const [clave, entrada] of this.almacenes.entries()) {
      if (entrada.expiraEn <= ahora) {
        this.almacenes.delete(clave);
      }
    }
  }

  detener(): void {
    if (this.intervaloLimpieza) {
      clearInterval(this.intervaloLimpieza);
      this.intervaloLimpieza = null;
    }
  }

  tamano(): number {
    return this.almacenes.size;
  }

  reiniciarClave(clave: string): void {
    this.almacenes.delete(clave);
  }

  reiniciarTodo(): void {
    this.almacenes.clear();
  }

  consultar(clave: string): EntradaRateLimit | null {
    const ahora = hooksPruebas.obtenerAhora().getTime();
    const entrada = this.almacenes.get(clave);
    if (!entrada || entrada.expiraEn <= ahora) {
      if (entrada) this.almacenes.delete(clave);
      return null;
    }
    return entrada;
  }

  incrementar(
    clave: string,
    ventanaMs: number,
    limiteMax: number,
    capacidadMax: number
  ): ResultadoIncrementoRateLimit {
    const ahora = hooksPruebas.obtenerAhora().getTime();
    let entrada = this.almacenes.get(clave);

    if (!entrada || entrada.expiraEn <= ahora) {
      if (this.almacenes.size >= capacidadMax) {
        this.limpiarExpiradas();
      }
      if (this.almacenes.size >= capacidadMax) {
        let claveEvictar: string | null = null;
        let expiraEvictar = Infinity;
        let primeraExpiracion = ahora + ventanaMs;

        for (const [claveExistente, vigente] of this.almacenes.entries()) {
          primeraExpiracion = Math.min(primeraExpiracion, vigente.expiraEn);
          // Solo evictar entradas no bloqueadas para evitar evasión de bloqueos activos por saturación
          if (vigente.cuenta < limiteMax && vigente.expiraEn < expiraEvictar) {
            expiraEvictar = vigente.expiraEn;
            claveEvictar = claveExistente;
          }
        }

        if (claveEvictar !== null) {
          this.almacenes.delete(claveEvictar);
        } else {
          return { permitido: false, cuenta: limiteMax + 1, expiraEn: primeraExpiracion };
        }
      }

      entrada = { cuenta: 1, expiraEn: ahora + ventanaMs };
      this.almacenes.set(clave, entrada);
      return { permitido: true, cuenta: 1, expiraEn: entrada.expiraEn };
    }

    if (entrada.cuenta >= limiteMax) {
      return { permitido: false, cuenta: entrada.cuenta, expiraEn: entrada.expiraEn };
    }

    entrada.cuenta++;
    return { permitido: true, cuenta: entrada.cuenta, expiraEn: entrada.expiraEn };
  }
}

/**
 * Almacén distribuido opcional sobre Redis/Valkey (RESP2 sin dependencias externas).
 * Se activa cuando `REDIS_URL` está definida en el entorno.
 */
export class AlmacenRedisRateLimit implements AlmacenRateLimit {
  private readonly url: URL;
  private readonly prefijo: string;

  constructor(redisUrl: string, prefijo = "equinox:rl:") {
    this.url = new URL(redisUrl);
    this.prefijo = prefijo;
  }

  tamano(): number {
    return 0;
  }

  detener(): void {
    // Conexiones efímeras por comando o bajo demanda; sin timers persistentes
  }

  private async ejecutarComandos(comandos: string[][]): Promise<Array<string | number | null>> {
    const puerto = Number(this.url.port || (this.url.protocol === "rediss:" ? 6380 : 6379));
    const host = this.url.hostname || "127.0.0.1";
    const password = this.url.password ? decodeURIComponent(this.url.password) : "";
    const username = this.url.username ? decodeURIComponent(this.url.username) : "";

    const todos: string[][] = [];
    if (password) {
      todos.push(username ? ["AUTH", username, password] : ["AUTH", password]);
    }
    todos.push(...comandos);

    const payload = todos
      .map((cmd) => `*${cmd.length}\r\n${cmd.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join("")}`)
      .join("");

    return new Promise((resolve, reject) => {
      const socket =
        this.url.protocol === "rediss:"
          ? tlsConnect({ host, port: puerto })
          : netConnect({ host, port: puerto });

      let buffer = Buffer.alloc(0);
      const resultados: Array<string | number | null> = [];
      let resuelto = false;

      const timer = setTimeout(() => {
        if (!resuelto) {
          resuelto = true;
          socket.destroy();
          reject(new Error("Timeout al conectar con Redis para rate limit"));
        }
      }, 2000);

      socket.on("connect", () => {
        socket.write(payload);
      });

      socket.on("data", (chunk: Buffer) => {
        if (resuelto) return;
        buffer = Buffer.concat([buffer, chunk]);

        while (resultados.length < todos.length) {
          if (buffer.length === 0) break;
          const tipo = buffer[0];
          const finLinea = buffer.indexOf("\r\n", 1);
          if (finLinea === -1) break;

          if (tipo === 0x2b /* '+' */) {
            resultados.push(buffer.subarray(1, finLinea).toString("utf8"));
            buffer = buffer.subarray(finLinea + 2);
          } else if (tipo === 0x3a /* ':' */) {
            resultados.push(Number(buffer.subarray(1, finLinea).toString("utf8")));
            buffer = buffer.subarray(finLinea + 2);
          } else if (tipo === 0x2d /* '-' */) {
            const msgError = buffer.subarray(1, finLinea).toString("utf8");
            clearTimeout(timer);
            resuelto = true;
            socket.destroy();
            reject(new Error(`Error Redis: ${msgError}`));
            return;
          } else if (tipo === 0x24 /* '$' */) {
            const len = Number(buffer.subarray(1, finLinea).toString("utf8"));
            if (!Number.isInteger(len) || len < -1) {
              clearTimeout(timer);
              resuelto = true;
              socket.destroy();
              reject(new Error("Longitud RESP2 inválida"));
              return;
            }
            if (len === -1) {
              resultados.push(null);
              buffer = buffer.subarray(finLinea + 2);
            } else {
              const inicioDatos = finLinea + 2;
              const finDatos = inicioDatos + len;
              if (buffer.length < finDatos + 2) break;
              resultados.push(buffer.subarray(inicioDatos, finDatos).toString("utf8"));
              buffer = buffer.subarray(finDatos + 2);
            }
          } else {
            clearTimeout(timer);
            resuelto = true;
            socket.destroy();
            reject(new Error(`Prefijo RESP2 no soportado: ${String.fromCharCode(tipo)}`));
            return;
          }
        }

        if (resultados.length >= todos.length && !resuelto) {
          clearTimeout(timer);
          resuelto = true;
          socket.end();
          resolve(password ? resultados.slice(1) : resultados);
        }
      });

      socket.on("close", () => {
        if (!resuelto) {
          clearTimeout(timer);
          resuelto = true;
          reject(new Error("Conexión Redis cerrada antes de completar la respuesta"));
        }
      });

      socket.on("error", (err) => {
        if (!resuelto) {
          clearTimeout(timer);
          resuelto = true;
          reject(err);
        }
      });
    });
  }

  async consultar(clave: string): Promise<EntradaRateLimit | null> {
    const k = `${this.prefijo}${clave}`;
    const [val, ttl] = await this.ejecutarComandos([
      ["GET", k],
      ["PTTL", k],
    ]);
    if (!val) return null;
    const cuenta = Number(val);
    const ttlMs = typeof ttl === "number" && ttl > 0 ? ttl : 60000;
    return { cuenta, expiraEn: Date.now() + ttlMs };
  }

  async reiniciarClave(clave: string): Promise<void> {
    await this.ejecutarComandos([["DEL", `${this.prefijo}${clave}`]]);
  }

  async reiniciarTodo(): Promise<void> {
    // En Redis no ejecutamos FLUSHDB por seguridad; solo las claves conocidas se reinician por clave.
  }

  private static readonly SCRIPT_INCREMENTAR_LUA =
    "local c = redis.call('INCR', KEYS[1]); " +
    "local t = redis.call('PTTL', KEYS[1]); " +
    "if c == 1 or t < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); t = tonumber(ARGV[1]); end; " +
    "return c .. ':' .. t";

  async incrementar(
    clave: string,
    ventanaMs: number,
    limiteMax: number,
    _capacidadMax: number
  ): Promise<ResultadoIncrementoRateLimit> {
    const k = `${this.prefijo}${clave}`;
    const [respuesta] = await this.ejecutarComandos([
      ["EVAL", AlmacenRedisRateLimit.SCRIPT_INCREMENTAR_LUA, "1", k, String(ventanaMs)],
    ]);
    if (typeof respuesta !== "string" || !respuesta.includes(":")) {
      throw new Error("Respuesta inválida de Redis en incremento atómico");
    }
    const [cuentaStr, ttlStr] = respuesta.split(":");
    const cuenta = Number(cuentaStr);
    const ttlMs = Number(ttlStr);
    if (!Number.isFinite(cuenta) || !Number.isFinite(ttlMs)) {
      throw new Error("Valores numéricos inválidos de Redis en incremento atómico");
    }
    const ahora = Date.now();
    return {
      permitido: cuenta <= limiteMax,
      cuenta,
      expiraEn: ahora + Math.max(1, ttlMs),
    };
  }
}

export function crearAlmacenRateLimitPredeterminado(prefijo = "equinox:rl:"): AlmacenRateLimit {
  const redisUrl = (process.env.REDIS_URL || "").trim();
  if (redisUrl && process.env.NODE_ENV !== "test") {
    return new AlmacenRedisRateLimit(redisUrl, prefijo);
  }
  return new AlmacenMemoriaRateLimit();
}

export class LimitadorMemoria {
  private readonly almacen: AlmacenRateLimit;
  private almacenRespaldo: AlmacenMemoriaRateLimit | null = null;
  private capacidadPrueba: number | null = null;

  constructor(
    private readonly ventanaMs: number,
    private readonly limiteMax: number,
    private readonly mensajeError: string = "Demasiadas solicitudes. Por favor intente más tarde.",
    private readonly maxClaves: number = 5000,
    private readonly identificador?: string,
    almacenPersonalizado?: AlmacenRateLimit
  ) {
    this.almacen = almacenPersonalizado ?? crearAlmacenRateLimitPredeterminado(
      identificador ? `equinox:rl:${identificador}:` : "equinox:rl:"
    );
  }

  private obtenerRespaldo(): AlmacenMemoriaRateLimit {
    if (this.almacen instanceof AlmacenMemoriaRateLimit) {
      return this.almacen;
    }
    if (!this.almacenRespaldo) {
      this.almacenRespaldo = new AlmacenMemoriaRateLimit();
    }
    return this.almacenRespaldo;
  }

  limpiarExpiradas(): void {
    if (this.almacen instanceof AlmacenMemoriaRateLimit) {
      this.almacen.limpiarExpiradas();
    }
    this.almacenRespaldo?.limpiarExpiradas();
  }

  detener(): void {
    this.almacen.detener();
    this.almacenRespaldo?.detener();
  }

  tamano(): number {
    return this.almacen.tamano();
  }

  reiniciar(): void {
    if (estanHooksHabilitados()) {
      void this.almacen.reiniciarTodo();
      this.almacenRespaldo?.reiniciarTodo();
    }
  }

  async reiniciarClave(clave: string): Promise<void> {
    await this.almacen.reiniciarClave(clave);
    this.almacenRespaldo?.reiniciarClave(clave);
  }

  configurarCapacidadPrueba(capacidad: number | null): void {
    if (!estanHooksHabilitados()) return;
    if (capacidad !== null && (!Number.isInteger(capacidad) || capacidad < 1 || capacidad > this.maxClaves)) {
      throw new Error("Capacidad de prueba inválida");
    }
    this.capacidadPrueba = capacidad;
  }

  private obtenerCapacidad(): number {
    return estanHooksHabilitados() ? this.capacidadPrueba ?? this.maxClaves : this.maxClaves;
  }

  async verificarBloqueado(clave: string): Promise<{ bloqueado: boolean; retryAfterSeg?: number }> {
    let entrada: EntradaRateLimit | null;
    try {
      entrada = await this.almacen.consultar(clave);
    } catch (err) {
      console.error("[RATE_LIMIT] Error al consultar almacén; usando respaldo en memoria:", err);
      entrada = this.obtenerRespaldo().consultar(clave);
    }
    const ahora = hooksPruebas.obtenerAhora().getTime();
    if (!entrada || entrada.expiraEn <= ahora) {
      return { bloqueado: false };
    }
    if (entrada.cuenta >= this.limiteMax) {
      return {
        bloqueado: true,
        retryAfterSeg: Math.max(1, Math.ceil((entrada.expiraEn - ahora) / 1000)),
      };
    }
    return { bloqueado: false };
  }

  async registrarIntento(clave: string): Promise<ResultadoIncrementoRateLimit> {
    try {
      return await this.almacen.incrementar(clave, this.ventanaMs, this.limiteMax, this.obtenerCapacidad());
    } catch (err) {
      console.error("[RATE_LIMIT] Error al registrar intento; usando respaldo en memoria:", err);
      return this.obtenerRespaldo().incrementar(clave, this.ventanaMs, this.limiteMax, this.obtenerCapacidad());
    }
  }

  private rechazar(res: Response, expiraEn: number, ahora: number) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((expiraEn - ahora) / 1000))));
    if (this.identificador && estanHooksHabilitados()) {
      res.setHeader("X-RateLimit-Id", this.identificador);
    }
    return res.status(429).json({ error: this.mensajeError });
  }

  limitar(generarClave: (req: Request) => string) {
    return async (req: Request, res: Response, next: () => void) => {
      const ahora = hooksPruebas.obtenerAhora().getTime();
      let clave = "desconocida";
      try {
        clave = generarClave(req);
        const resultado = await this.almacen.incrementar(
          clave,
          this.ventanaMs,
          this.limiteMax,
          this.obtenerCapacidad()
        );
        if (!resultado.permitido) {
          return this.rechazar(res, resultado.expiraEn, ahora);
        }
        next();
      } catch (err) {
        console.error("[RATE_LIMIT] Error en almacén de rate limit; usando respaldo en memoria:", err);
        try {
          const respaldo = this.obtenerRespaldo().incrementar(
            clave,
            this.ventanaMs,
            this.limiteMax,
            this.obtenerCapacidad()
          );
          if (!respaldo.permitido) {
            return this.rechazar(res, respaldo.expiraEn, ahora);
          }
          next();
        } catch {
          return this.rechazar(res, ahora + this.ventanaMs, ahora);
        }
      }
    };
  }
}
