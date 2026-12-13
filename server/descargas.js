// Vigila la carpeta de Descargas de esta PC y avisa cuando aparece un comprobante descargado de SOL
// (SUNAT los nombra así: BOLETAEB01-110247175739.zip, FACTURAE001-123.zip; el navegador puede agregar "_1" o " (1)").
// Solo se miran esos archivos: cualquier otra descarga se ignora y nunca se abre.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PATRON = /^(BOLETA|FACTURA)[A-Z0-9]{4}-\d+[^\\/]*\.(zip|xml)$/i;
const TAMANO_MAX = 700 * 1024;

/** Carpetas a vigilar: las de config.json o la carpeta Descargas de cada usuario de Windows */
function carpetasDescargas(config) {
  let lista = [];
  if (config.carpetaDescargas) lista = [].concat(config.carpetaDescargas);
  else if (process.platform === 'win32') {
    // el servidor corre como SYSTEM (tarea programada): se miran las Descargas de todos los usuarios de la PC
    const usuarios = path.join(process.env.SystemDrive || 'C:', '\\Users');
    const omitir = new Set(['public', 'default', 'default user', 'all users']);
    try {
      for (const u of fs.readdirSync(usuarios, { withFileTypes: true }))
        if (u.isDirectory() && !omitir.has(u.name.toLowerCase())) lista.push(path.join(usuarios, u.name, 'Downloads'));
    } catch {}
  } else lista.push(path.join(os.homedir(), 'Downloads'));
  return lista.filter((c) => {
    try {
      return fs.statSync(c).isDirectory();
    } catch {
      return false;
    }
  });
}

/**
 * Revisa las carpetas cada `intervalo` ms. Un archivo se entrega a alDetectar({ nombre, ruta, contenido }) cuando
 * dejó de crecer (la descarga terminó). Al iniciar solo se toman los descargados en los últimos 2 minutos.
 */
function vigilar(config, alDetectar, { intervalo = 2000 } = {}) {
  let carpetas = carpetasDescargas(config);
  const desde = Date.now() - 2 * 60 * 1000;
  const entregados = new Map(); // ruta -> "tamaño:fecha" ya entregado
  const vistos = new Map(); // ruta -> "tamaño:fecha" del ciclo anterior (para saber si terminó de descargarse)
  let ciclos = 0;
  const revisar = () => {
    if (++ciclos % 30 === 0) carpetas = carpetasDescargas(config); // por si se crea un usuario o la carpeta
    for (const carpeta of carpetas) {
      let nombres;
      try {
        nombres = fs.readdirSync(carpeta);
      } catch {
        continue;
      }
      for (const nombre of nombres) {
        if (!PATRON.test(nombre)) continue;
        const ruta = path.join(carpeta, nombre);
        let st;
        try {
          st = fs.statSync(ruta);
        } catch {
          continue;
        }
        if (!st.isFile() || st.mtimeMs < desde || !st.size || st.size > TAMANO_MAX) continue;
        const clave = `${st.size}:${st.mtimeMs}`;
        if (entregados.get(ruta) === clave) continue;
        if (vistos.get(ruta) !== clave) {
          vistos.set(ruta, clave); // se entrega en el próximo ciclo si no cambió
          continue;
        }
        entregados.set(ruta, clave);
        vistos.delete(ruta);
        try {
          alDetectar({ nombre, ruta, contenido: fs.readFileSync(ruta) });
        } catch (e) {
          console.warn(`Descargas: no se pudo leer ${nombre}: ${e.message}`);
        }
      }
    }
  };
  setInterval(revisar, intervalo).unref();
  return { carpetas: () => carpetas };
}

module.exports = { vigilar, carpetasDescargas, PATRON };
