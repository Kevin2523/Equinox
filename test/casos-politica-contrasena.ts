import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import { aplicacion } from "../src/aplicacion.js";
import { prisma } from "../src/prisma.js";
import {
  CODIGO_RESTABLECIMIENTO_REQUERIDO,
  cumplePoliticaContrasena,
  evaluarPoliticaContrasena,
  validarContrasenaNuevaPolitica,
} from "../src/utilidades/contrasena.js";
import {
  habilitarCapturadorPruebas,
  limpiarCorreosCapturados,
  obtenerCorreosCapturados,
} from "../src/servicios/correo.js";
import {
  limitadorLoginCuenta,
  limitadorLoginIp,
  limitadorRecuperacionCuenta,
  limitadorRecuperacionIp,
  limitadorRegistroIp,
  limitadorRestablecerIp,
} from "../src/rutas/autenticacion.js";
import {
  calcularFechaExpiracion,
  generarTokenInvitacion,
  hashTokenInvitacion,
} from "../src/utilidades/invitaciones.js";
import { ejecutarSeparacionIdentidad } from "../src/cli/separar-identidad.js";

function extraerTokenDeEnlace(enlace: string): string {
  const url = new URL(enlace, "http://localhost");
  return url.searchParams.get("token") || "";
}

async function limpiarRateLimits(): Promise<void> {
  limitadorLoginIp.reiniciar();
  limitadorLoginCuenta.reiniciar();
  limitadorRegistroIp.reiniciar();
  limitadorRecuperacionIp.reiniciar();
  limitadorRecuperacionCuenta.reiniciar();
  limitadorRestablecerIp.reiniciar();
}

export async function ejecutarCasosPoliticaContrasena() {
  console.log("[politica-contrasena] 1. Probando validador común y casos borde...");

  assert.equal(cumplePoliticaContrasena("Abcdef1234!"), false, "11 caracteres debe rechazarse");
  assert.equal(cumplePoliticaContrasena("Abcdef12345!"), true, "12 caracteres con número y símbolo debe aceptarse");
  assert.equal(cumplePoliticaContrasena("Abcdefghijk!"), false, "Sin número debe rechazarse");
  assert.equal(cumplePoliticaContrasena("Abcdef123456"), false, "Sin símbolo debe rechazarse");
  assert.equal(cumplePoliticaContrasena("Abcdef 12345"), false, "Espacio no cuenta como símbolo");
  assert.equal(cumplePoliticaContrasena("Ábcdef12345ñ"), false, "Letras acentuadas no cuentan como símbolo");
  assert.equal(cumplePoliticaContrasena("A1!".padEnd(72, "x")), true, "72 bytes válidos debe aceptarse");
  assert.equal(cumplePoliticaContrasena("A1!".padEnd(73, "x")), false, "73 bytes debe rechazarse para evitar truncado bcrypt");
  assert.equal(cumplePoliticaContrasena("A1!" + "ñ".repeat(36)), false, "Más de 72 bytes UTF-8 debe rechazarse");

  const evalDebil = evaluarPoliticaContrasena("corta");
  assert.equal(evalDebil.valida, false);
  assert.ok(evalDebil.errores.includes("LONGITUD_MINIMA"));
  assert.ok(evalDebil.errores.includes("SIN_NUMERO"));
  assert.ok(evalDebil.errores.includes("SIN_SIMBOLO"));
  assert.throws(() => validarContrasenaNuevaPolitica("SoloLetras123"), /entre 12 y 72 caracteres/i);

  habilitarCapturadorPruebas(true);
  limpiarCorreosCapturados();

  const servidor = http.createServer(aplicacion);
  await new Promise<void>((resolve) => servidor.listen(0, "127.0.0.1", () => resolve()));
  const { port } = servidor.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    await limpiarRateLimits();

    console.log("[politica-contrasena] 2. Probando registro con contraseñas inválidas y válidas...");
    for (const claveInvalida of ["Corta1!", "SinNumero1234".replace("1234", "abcd") + "!", "SinSimbolo12345"]) {
      const resRegInvalido = await fetch(`${baseUrl}/api/autenticacion/registro`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          correo: `reg.fail.${Date.now()}@equinox.test`,
          contrasena: claveInvalida,
          nombre: "Prueba",
          nombreEstudio: "Estudio Prueba",
          slug: `estudio-fail-${Date.now()}`,
        }),
      });
      assert.equal(resRegInvalido.status, 422, `Registro con '${claveInvalida}' debe fallar con 422`);
    }

    const resRegOk = await fetch(`${baseUrl}/api/autenticacion/registro`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        correo: "reg.ok@equinox.test",
        contrasena: "RegistroOk2026!",
        nombre: "Andrea",
        nombreEstudio: "Estudio Fuerte",
        slug: "estudio-fuerte",
      }),
    });
    assert.equal(resRegOk.status, 201, "Registro con política válida debe responder 201");
    const dataRegOk = (await resRegOk.json()) as any;
    assert.ok(dataRegOk.token, "Registro válido debe emitir token");

    console.log("[politica-contrasena] 3. Probando invitación a nuevo usuario...");
    const propReg = await prisma.usuario.findUnique({ where: { correo: "reg.ok@equinox.test" } });
    assert.ok(propReg);
    const cliente = await prisma.cliente.create({
      data: {
        organizacionId: dataRegOk.organizacion.id,
        nombre: "Cliente Invitado",
        correo: "invitado.politica@equinox.test",
      },
    });
    const tokenInvPlano = generarTokenInvitacion();
    const invCreada = await prisma.invitacionCliente.create({
      data: {
        clienteId: cliente.id,
        organizacionId: dataRegOk.organizacion.id,
        correo: "invitado.politica@equinox.test",
        rol: "TITULAR",
        tokenHash: hashTokenInvitacion(tokenInvPlano),
        expiraEn: calcularFechaExpiracion(),
        invitadoPorId: propReg.id,
      },
    });

    const resInvDebil = await fetch(`${baseUrl}/api/invitaciones/${tokenInvPlano}/aceptar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nombre: "Invitado",
        contrasena: "Debil123!", // 9 chars
      }),
    });
    assert.equal(resInvDebil.status, 422, "Aceptación de invitación con contraseña débil debe responder 422");

    const invDespuesFallo = await prisma.invitacionCliente.findUnique({ where: { id: invCreada.id } });
    assert.equal(invDespuesFallo?.estado, "PENDIENTE", "Invitación debe seguir PENDIENTE tras 422");

    const resInvFuerte = await fetch(`${baseUrl}/api/invitaciones/${tokenInvPlano}/aceptar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nombre: "Invitado",
        contrasena: "InvitadoFuerte2026!",
      }),
    });
    assert.equal(resInvFuerte.status, 200, "Aceptación de invitación con contraseña válida debe responder 200");

    console.log("[politica-contrasena] 4. Probando cuenta heredada débil (freelancer, cliente, admin)...");
    const claveLegadoDebil = "legacy123";
    const hashLegadoDebil = await bcrypt.hash(claveLegadoDebil, 10);

    const orgLegado = await prisma.organizacion.create({
      data: { nombre: "Org Legado", slug: "org-legado" },
    });
    const usuarioLegado = await prisma.usuario.create({
      data: {
        correo: "legado@equinox.test",
        contrasenaHash: hashLegadoDebil,
        nombre: "Usuario Legado",
      },
    });
    await prisma.miembroOrganizacion.create({
      data: {
        usuarioId: usuarioLegado.id,
        organizacionId: orgLegado.id,
        rol: "PROPIETARIO",
      },
    });

    // Crear sesión preexistente para comprobar que sigue activa hasta restablecer
    const sesionPre = await prisma.sesion.create({
      data: {
        usuarioId: usuarioLegado.id,
        tokenHash: "hash_preexistente_demo_1234567890",
        tipoAcceso: "ORGANIZACION",
        expiraEn: new Date(Date.now() + 3600_000),
      },
    });

    // Contraseña incorrecta para cuenta legado -> 401 genérico (no filtra debilidad)
    const resLegadoMal = await fetch(`${baseUrl}/api/autenticacion/inicio-sesion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "legado@equinox.test", contrasena: "otra_incorrecta" }),
    });
    assert.equal(resLegadoMal.status, 401);
    const bodyLegadoMal = (await resLegadoMal.json()) as any;
    assert.equal(bodyLegadoMal.error, "Correo o contraseña incorrectos");
    assert.equal(bodyLegadoMal.codigo, undefined);

    // Cuenta inexistente -> 401 genérico
    const resNoExiste = await fetch(`${baseUrl}/api/autenticacion/inicio-sesion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "noexiste@equinox.test", contrasena: claveLegadoDebil }),
    });
    assert.equal(resNoExiste.status, 401);

    // Contraseña correcta pero débil -> 403 con guía de restablecimiento y SIN emitir sesión
    const resLegadoDebil = await fetch(`${baseUrl}/api/autenticacion/inicio-sesion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "legado@equinox.test", contrasena: claveLegadoDebil }),
    });
    assert.equal(resLegadoDebil.status, 403);
    const bodyLegadoDebil = (await resLegadoDebil.json()) as any;
    assert.equal(bodyLegadoDebil.codigo, CODIGO_RESTABLECIMIENTO_REQUERIDO);
    assert.equal(bodyLegadoDebil.requiereRestablecimientoContrasena, true);
    assert.equal(bodyLegadoDebil.rutaRecuperacion, "/recuperar-contrasena");
    assert.equal(bodyLegadoDebil.rutaSolicitarRecuperacion, "/api/autenticacion/solicitar-recuperacion");
    assert.equal(bodyLegadoDebil.token, undefined);

    const sesionesDespuesIntento = await prisma.sesion.findMany({
      where: { usuarioId: usuarioLegado.id, revocadaEn: null },
    });
    assert.equal(sesionesDespuesIntento.length, 1, "No debe crear nuevas sesiones");
    assert.equal(sesionesDespuesIntento[0].id, sesionPre.id);

    // ADMIN_GLOBAL con contraseña débil -> 403 y SIN emitir desafío MFA ni sesión
    const adminLegado = await prisma.usuario.create({
      data: {
        correo: "admin.legado@equinox.test",
        contrasenaHash: hashLegadoDebil,
        nombre: "Admin Legado",
        rolPlataforma: "ADMIN_GLOBAL",
      },
    });
    const resAdminDebil = await fetch(`${baseUrl}/api/autenticacion/inicio-sesion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "admin.legado@equinox.test", contrasena: claveLegadoDebil }),
    });
    assert.equal(resAdminDebil.status, 403);
    const bodyAdminDebil = (await resAdminDebil.json()) as any;
    assert.equal(bodyAdminDebil.codigo, CODIGO_RESTABLECIMIENTO_REQUERIDO);
    assert.equal(bodyAdminDebil.mfaRequerido, undefined, "No debe emitir desafío MFA a admin con clave débil");
    assert.equal(bodyAdminDebil.tokenDesafioMfa, undefined);

    // CLIENTE con contraseña débil y sin acceso previo (ultimoAccesoEn null) -> 403, 0 sesiones, y puede recuperar
    const usuarioClienteDebil = await prisma.usuario.create({
      data: {
        correo: "cliente.legado@equinox.test",
        contrasenaHash: hashLegadoDebil,
        nombre: "Cliente Legado",
        ultimoAccesoEn: null,
      },
    });
    await prisma.accesoCliente.create({
      data: {
        usuarioId: usuarioClienteDebil.id,
        clienteId: cliente.id,
        organizacionId: dataRegOk.organizacion.id,
        rol: "TITULAR",
        activo: true,
      },
    });
    const resClienteDebil = await fetch(`${baseUrl}/api/autenticacion/inicio-sesion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "cliente.legado@equinox.test", contrasena: claveLegadoDebil }),
    });
    assert.equal(resClienteDebil.status, 403);
    const sesionesClienteDebil = await prisma.sesion.count({ where: { usuarioId: usuarioClienteDebil.id } });
    assert.equal(sesionesClienteDebil, 0, "Cliente con clave débil no debe recibir sesión");

    // Verificar que la cuenta cliente sin ultimoAccesoEn puede solicitar recovery
    limpiarCorreosCapturados();
    const resRecCliente = await fetch(`${baseUrl}/api/autenticacion/solicitar-recuperacion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "cliente.legado@equinox.test" }),
    });
    assert.equal(resRecCliente.status, 200);
    assert.equal(obtenerCorreosCapturados().length, 1, "Cuenta sin acceso previo debe recibir correo de recuperación");

    console.log("[politica-contrasena] 5. Probando transición completa vía recovery, rechazo débil sin quemar token y revocación...");
    await limpiarRateLimits();
    limpiarCorreosCapturados();

    const resSolRec = await fetch(`${baseUrl}/api/autenticacion/solicitar-recuperacion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "legado@equinox.test" }),
    });
    assert.equal(resSolRec.status, 200);
    const correos = obtenerCorreosCapturados();
    assert.equal(correos.length, 1);
    const tokenRec = extraerTokenDeEnlace(correos[0].enlace);
    assert.ok(tokenRec.length >= 10);

    // Intentar restablecer con contraseña débil -> 422, token NO se consume
    const resResetDebil = await fetch(`${baseUrl}/api/autenticacion/restablecer-contrasena`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: tokenRec, contrasena: "todaviaDebil1" }),
    });
    assert.equal(resResetDebil.status, 422);

    // Restablecer con contraseña fuerte -> 200, token consumido, sesiones previas revocadas
    const nuevaClaveFuerte = "LegadoRenovado2026!";
    const resResetOk = await fetch(`${baseUrl}/api/autenticacion/restablecer-contrasena`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: tokenRec, contrasena: nuevaClaveFuerte }),
    });
    assert.equal(resResetOk.status, 200);

    // Token de un solo uso: segundo uso debe responder 410
    const resResetReuso = await fetch(`${baseUrl}/api/autenticacion/restablecer-contrasena`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: tokenRec, contrasena: "OtraFuerte2026!" }),
    });
    assert.equal(resResetReuso.status, 410);

    // Sesión preexistente debe quedar revocada
    const sesionPreActualizada = await prisma.sesion.findUnique({ where: { id: sesionPre.id } });
    assert.ok(sesionPreActualizada?.revocadaEn, "La sesión preexistente debe quedar revocada tras restablecer");

    // Nuevo login con contraseña fuerte debe funcionar (200) y emitir sesión
    const resLoginRenovado = await fetch(`${baseUrl}/api/autenticacion/inicio-sesion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ correo: "legado@equinox.test", contrasena: nuevaClaveFuerte }),
    });
    assert.equal(resLoginRenovado.status, 200);
    const dataLoginRenovado = (await resLoginRenovado.json()) as any;
    assert.ok(dataLoginRenovado.token);

    console.log("[politica-contrasena] 6. Probando CLI separar-identidad con nueva política...");
    await prisma.miembroOrganizacion.create({
      data: {
        usuarioId: adminLegado.id,
        organizacionId: orgLegado.id,
        rol: "PROPIETARIO",
      },
    });
    await prisma.miembroOrganizacion.deleteMany({
      where: { usuarioId: usuarioLegado.id, organizacionId: orgLegado.id },
    });

    await assert.rejects(
      () =>
        ejecutarSeparacionIdentidad(prisma, {
          organizacionId: orgLegado.id,
          correoOrigen: "admin.legado@equinox.test",
          correoDestino: "nuevo.dueno@equinox.test",
          crearDestinoSiFalta: true,
          contrasenaDestino: "DebilSinSimbolo123",
          confirmar: true,
        }),
      /entre 12 y 72 caracteres/i
    );

    const resCliOk = await ejecutarSeparacionIdentidad(prisma, {
      organizacionId: orgLegado.id,
      correoOrigen: "admin.legado@equinox.test",
      correoDestino: "nuevo.dueno@equinox.test",
      crearDestinoSiFalta: true,
      contrasenaDestino: "DuenoFuerte2026!",
      confirmar: true,
    });
    assert.equal(resCliOk.destinoCreado, true);

    console.log("\n[politica-contrasena] ✅ Todos los casos de política de contraseñas pasaron.");
  } finally {
    habilitarCapturadorPruebas(false);
    await new Promise<void>((resolve) => servidor.close(() => resolve()));
    await prisma.$disconnect();
  }
}

ejecutarCasosPoliticaContrasena().catch(async (err) => {
  console.error("[politica-contrasena] ❌ Error:", err);
  await prisma.$disconnect();
  process.exit(1);
});
