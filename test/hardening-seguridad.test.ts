import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Request, Response } from "express";
import {
  AlmacenMemoriaRateLimit,
  AlmacenRedisRateLimit,
  LimitadorMemoria,
} from "../src/middleware/rate-limit.js";
import { hooksPruebas } from "../src/utilidades/hooks-pruebas.js";
import { urlHttpSegura } from "../src/utilidades/validacion.js";

async function ejecutar() {
  const entornoPrevio = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";

  try {
    console.log("1. Validando esquema urlHttpSegura (logoUrl / sitioWeb)...");
    const invalidos = [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://ejemplo.com/logo.png",
      "vbscript:msgbox(1)",
      "https://usuario:secreto@ejemplo.com/logo.png",
      "https://usuario@ejemplo.com/logo.png",
      "http://admin:1234@localhost:8080/logo.png",
      `https://ejemplo.com/${"a".repeat(2048)}`,
      "no-es-una-url",
      "   ",
    ];
    for (const entrada of invalidos) {
      const res = urlHttpSegura.safeParse(entrada);
      assert.equal(res.success, false, `Debió rechazar URL insegura/inválida: ${entrada.slice(0, 60)}`);
    }

    const validos = [
      "https://cdn.ejemplo.com/logos/equinox.png",
      "http://localhost:8080/logo.svg",
      "https://ejemplo.com/ruta?a=1&b=2",
    ];
    for (const entrada of validos) {
      const res = urlHttpSegura.safeParse(entrada);
      assert.equal(res.success, true, `Debió aceptar URL válida: ${entrada}`);
    }

    const conEspacios = urlHttpSegura.safeParse("  https://cdn.ejemplo.com/logo.png  ");
    assert.equal(conEspacios.success, true);
    assert.equal(conEspacios.data, "https://cdn.ejemplo.com/logo.png");
    console.log("   ✔ Validación de URLs peligrosas, credenciales, trim y válidas OK");

    console.log("2. Validando AlmacenMemoriaRateLimit: saturación sin DoS global, sin evasión y expiración...");
    const almacenMem = new AlmacenMemoriaRateLimit();
    const base = new Date("2026-01-01T00:00:00.000Z");
    try {
      hooksPruebas.fijarReloj(base);
      const capacidad = 10;
      const limite = 3;
      const ventana = 60_000;

      // Bloquear una clave legítimamente por exceso de intentos
      for (let i = 0; i < limite; i++) {
        assert.equal(almacenMem.incrementar("atacante-bloqueado", ventana, limite, capacidad).permitido, true);
      }
      assert.equal(almacenMem.incrementar("atacante-bloqueado", ventana, limite, capacidad).permitido, false);

      // Saturar el resto de la capacidad con claves nuevas de 1 intento
      for (let i = 0; i < 50; i++) {
        const res = almacenMem.incrementar(`ruido-${i}`, ventana, limite, capacidad);
        assert.equal(res.permitido, true, `Clave nueva ruido-${i} no debe sufrir DoS global`);
        assert.ok(almacenMem.tamano() <= capacidad, "El tamaño del Map debe mantenerse acotado");
      }

      // Verificar que el atacante bloqueado NO pudo evadir su bloqueo mediante saturación
      assert.equal(
        almacenMem.incrementar("atacante-bloqueado", ventana, limite, capacidad).permitido,
        false,
        "La clave bloqueada no debe ser evictada por claves de ruido"
      );

      // Verificar expiración
      hooksPruebas.fijarReloj(new Date(base.getTime() + ventana));
      assert.equal(
        almacenMem.incrementar("atacante-bloqueado", ventana, limite, capacidad).permitido,
        true,
        "Tras expirar la ventana, la clave debe volver a permitirse"
      );
    } finally {
      hooksPruebas.fijarReloj(null);
      almacenMem.detener();
    }
    console.log("   ✔ AlmacenMemoriaRateLimit saturación, anti-evasión y expiración OK");

    console.log("3. Validando AlmacenRedisRateLimit: EVAL atómico, concurrencia y fragmentación TCP RESP2...");
    const contadoresRedis = new Map<string, { cuenta: number; expiraEn: number }>();
    const comandosObservados: string[] = [];
    let fragmentarRespuesta = false;

    const escribirResp = (socket: net.Socket, raw: string) => {
      if (!fragmentarRespuesta) {
        socket.write(raw);
        return;
      }
      const bytes = Buffer.from(raw, "utf8");
      let offset = 0;
      const enviarTrozo = () => {
        if (offset >= bytes.length || socket.destroyed) return;
        const fin = Math.min(offset + 2, bytes.length);
        socket.write(bytes.subarray(offset, fin));
        offset = fin;
        if (offset < bytes.length) {
          setTimeout(enviarTrozo, 2);
        }
      };
      enviarTrozo();
    };

    const server = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        while (buf.includes("\r\n")) {
          if (!buf.startsWith("*")) break;
          const lineas = buf.split("\r\n");
          const argc = Number(lineas[0].slice(1));
          if (lineas.length < 1 + argc * 2 + 1) break;

          const args: string[] = [];
          let idx = 1;
          for (let i = 0; i < argc; i++) {
            idx++; // $len
            args.push(lineas[idx++]);
          }
          buf = lineas.slice(idx).join("\r\n");

          const cmd = args[0].toUpperCase();
          comandosObservados.push(cmd);
          if (cmd === "EVAL") {
            const clave = args[3];
            const ventanaMs = Number(args[4]);
            const ahora = Date.now();
            let entrada = contadoresRedis.get(clave);
            if (!entrada || entrada.expiraEn <= ahora) {
              entrada = { cuenta: 1, expiraEn: ahora + ventanaMs };
            } else {
              entrada.cuenta++;
            }
            contadoresRedis.set(clave, entrada);
            const ttl = Math.max(1, entrada.expiraEn - ahora);
            const payload = `${entrada.cuenta}:${ttl}`;
            escribirResp(socket, `$${Buffer.byteLength(payload)}\r\n${payload}\r\n`);
          } else {
            escribirResp(socket, "-ERR comando no soportado en mock\r\n");
          }
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as net.AddressInfo;
    const redisAlmacen = new AlmacenRedisRateLimit(`redis://127.0.0.1:${addr.port}`, "test:rl:");

    try {
      const resultados = await Promise.all(
        Array.from({ length: 12 }, () => redisAlmacen.incrementar("concurrente", 30_000, 5, 100))
      );
      const permitidos = resultados.filter((r) => r.permitido).length;
      const bloqueados = resultados.filter((r) => !r.permitido).length;
      assert.equal(permitidos, 5);
      assert.equal(bloqueados, 7);
      assert.ok(comandosObservados.every((c) => c === "EVAL"), "Debe usar EVAL atómico sin INCR/PEXPIRE separados");

      // Probar fragmentación TCP byte a byte / trozos de 2 bytes en RESP2
      fragmentarRespuesta = true;
      const frag1 = await redisAlmacen.incrementar("fragmentado", 45_000, 3, 100);
      const frag2 = await redisAlmacen.incrementar("fragmentado", 45_000, 3, 100);
      assert.equal(frag1.cuenta, 1);
      assert.equal(frag1.permitido, true);
      assert.equal(frag2.cuenta, 2);
      assert.equal(frag2.permitido, true);
    } finally {
      redisAlmacen.detener();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    console.log("   ✔ AlmacenRedisRateLimit EVAL atómico, concurrencia y fragmentación RESP2 OK");

    console.log("4. Validando que LimitadorMemoria NO hace fail-open inseguro si Redis cae...");
    const almacenCaido = new AlmacenRedisRateLimit("redis://127.0.0.1:1", "caido:rl:");
    const limitador = new LimitadorMemoria(60_000, 2, "Bloqueado", 100, "test-respaldo", almacenCaido);
    try {
      const invocar = async (clave: string) => {
        let paso = false;
        let status = 200;
        const res = {
          setHeader: () => {},
          status: (s: number) => {
            status = s;
            return res;
          },
          json: () => res,
        };
        await limitador.limitar(() => clave)({} as Request, res as unknown as Response, () => {
          paso = true;
        });
        return { paso, status };
      };

      assert.equal((await invocar("usuario-x")).paso, true);
      assert.equal((await invocar("usuario-x")).paso, true);
      const tercero = await invocar("usuario-x");
      assert.equal(tercero.paso, false);
      assert.equal(tercero.status, 429);
    } finally {
      limitador.detener();
    }
    console.log("   ✔ Respaldo en memoria ante caída de Redis OK");

    console.log("5. Validando cabeceras de seguridad en frontend/nginx.conf y docker-entrypoint.sh...");
    const nginxConf = fs.readFileSync(path.join(process.cwd(), "frontend", "nginx.conf"), "utf8");
    for (const cabecera of [
      "Content-Security-Policy",
      "Permissions-Policy",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
    ]) {
      const ocurrencias = nginxConf.split(cabecera).length - 1;
      assert.equal(
        ocurrencias,
        2,
        `La cabecera ${cabecera} debe declararse en server y en location = /assets/env.js (actual: ${ocurrencias})`
      );
    }
    assert.ok(!nginxConf.includes("cloudflare"), "No debe incluir Cloudflare en CSP si no se usa");
    assert.ok(nginxConf.includes("default_type text/plain;"), "/nginx-salud debe usar default_type para heredar cabeceras");

    const entrypoint = fs.readFileSync(path.join(process.cwd(), "frontend", "docker-entrypoint.sh"), "utf8");
    assert.ok(entrypoint.includes("connect-src 'self'"), "docker-entrypoint.sh debe mantener connect-src acotado al origen validado");
    console.log("   ✔ frontend/nginx.conf y frontend/docker-entrypoint.sh OK");

    console.log("Todas las pruebas de hardening pasaron correctamente.");
  } finally {
    if (entornoPrevio === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = entornoPrevio;
    }
  }
}

ejecutar().catch((err) => {
  console.error("Fallo en pruebas de hardening:", err);
  process.exit(1);
});
