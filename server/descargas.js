// Vigila las carpetas de Descargas de esta PC y avisa cuando aparece un comprobante descargado de SOL
// (SUNAT los nombra así: BOLETAEB01-110247175739.zip, FACTURAE001-123.zip; el navegador puede agregar "_1" o " (1)").
// Solo se miran esos archivos: cualquier otra descarga se ignora y nunca se abre.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PATRON = /^(BOLETA|FACTURA)[A-Z0-9]{4}-\d+[^\\/]*\.(zip|xml)$/i;
const TAMANO_MAX = 700 * 1024;

const esCarpeta = (c) => {
  try {
    return fs.statSync(c).isDirectory();
  } catch {
    return false;
  }
};

/**
 * La carpeta Descargas de cada usuario de la PC. En Windows se llama "Downloads" en el disco aunque el
 * Explorador la muestre como "Descargas" (es solo el nombre que se ve, según el idioma).
 */
function descargasPorDefecto() {
  if (process.platform !== 'win32') return [path.join(os.homedir(), 'Downloads')];
  // el servidor corre como SYSTEM (tarea programada): se miran las Descargas de todos los usuarios
  const usuarios = path.join(process.env.SystemDrive || 'C:', '\\Users');
  const omitir = new Set(['public', 'default', 'default user', 'all users']);
  try {
    return fs
      .readdirSync(usuarios, { withFileTypes: true })
      .filter((u) => u.isDirectory() && !omitir.has(u.name.toLowerCase()))
      .map((u) => path.join(usuarios, u.name, 'Downloads'));
  } catch {
    return [];
  }
}

/** Revisa una carpeta para el panel: si existe, si se puede leer y cuántos comprobantes de SOL tiene */
function probar(ruta) {
  const r = { ruta, existe: false, legible: false, comprobantes: 0, error: '' };
  if (!path.isAbsolute(ruta)) return { ...r, error: 'Escriba la ruta completa, por ejemplo D:\\Descargas' };
  try {
    if (!fs.statSync(ruta).isDirectory()) return { ...r, error: 'Esa ruta es un archivo, no una carpeta' };
    r.existe = true;
    r.comprobantes = fs.readdirSync(ruta).filter((n) => PATRON.test(n)).length;
    r.legible = true;
  } catch (e) {
    r.error = r.existe ? 'El servidor no tiene permiso para leer esa carpeta' : 'La carpeta no existe en esta PC';
    if (!['ENOENT', 'EACCES', 'EPERM'].includes(e.code)) r.error += ` (${e.code || e.message})`;
  }
  return r;
}

/**
 * Revisa las carpetas cada `intervalo` ms. obtener() devuelve { activo, carpetas } (carpetas: las elegidas,
 * o vacío para usar las Descargas de cada usuario). Un archivo se entrega a alDetectar({ nombre, ruta, contenido })
 * cuando dejó de crecer (la descarga terminó). Solo se toman los descargados desde 2 minutos antes de
 * iniciar o de cambiar las carpetas.
 */
function vigilar(obtener, alDetectar, { intervalo = 2000 } = {}) {
  let opciones = { activo: false, carpetas: [] };
  let carpetas = [];
  let desde = 0;
  let ultima = null; // { nombre, carpeta, cuando }
  const entregados = new Map(); // ruta -> "tamaño:fecha" ya entregado
  const vistos = new Map(); // ruta -> "tamaño:fecha" del ciclo anterior (para saber si terminó de descargarse)
  let ciclos = 0;

  const recargar = () => {
    opciones = obtener();
    carpetas = opciones.activo ? (opciones.carpetas.length ? opciones.carpetas : descargasPorDefecto()).filter(esCarpeta) : [];
    desde = Date.now() - 2 * 60 * 1000;
    vistos.clear();
  };
  const revisar = () => {
    if (++ciclos % 30 === 0) recargarCarpetas(); // por si se crea un usuario o se conecta un disco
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
        ultima = { nombre, carpeta, cuando: Date.now() };
        try {
          alDetectar({ nombre, ruta, contenido: fs.readFileSync(ruta) });
        } catch (e) {
          console.warn(`Descargas: no se pudo leer ${nombre}: ${e.message}`);
        }
      }
    }
  };
  // solo vuelve a buscar las carpetas (sin cambiar desde cuándo se toman los archivos)
  const recargarCarpetas = () => {
    const d = desde;
    recargar();
    desde = d;
  };
  recargar();
  setInterval(revisar, intervalo).unref();
  return {
    carpetas: () => carpetas,
    activo: () => opciones.activo,
    ultima: () => ultima,
    recargar,
  };
}

module.exports = { vigilar, descargasPorDefecto, probar, PATRON };
