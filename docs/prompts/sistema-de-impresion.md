# Prompt: sistema de impresión para ticketera térmica (con respaldo en PDF)

> Prompt para un agente de código. Reemplace lo que está entre `{{ }}` por los datos de su sistema.
> Resume cómo se hizo la impresión en el sistema de comandas, con lo aprendido en la instalación real
> (Xprinter 80 mm por Bluetooth, sin cortador).

---

## Objetivo

En **{{sistema}}** (stack: {{stack, ej. Node.js + Express + SQLite + SPA sin framework}}, servidor en
una PC con {{Windows 10/11}}), quiero imprimir documentos en una **ticketera térmica** de {{80 mm}}
(ESC/POS: Xprinter, Epson y compatibles):

| Documento | Cuándo se imprime |
|---|---|
| {{ticket de cocina}} | Al enviar la orden |
| {{precuenta}} | Desde caja |
| {{nota de venta}} | Desde caja |
| {{comprobante electrónico con QR}} | Desde caja |

Condiciones:
- Si no hay ticketera, o mientras se configura, todo debe seguir imprimiéndose en **PDF desde el
  navegador**.
- **Sin dependencias nativas de Node:** nada que compilar en la PC del local.
- Una falla de la impresora **nunca** debe perder un ticket ni trabar una venta.

Antes de escribir código, revise cómo se generan hoy los documentos y cómo se avisa en tiempo real a
las pantallas (`{{SSE / WebSocket}}`). Reutilice lo que exista.

## 1. Un solo modelo de documento, dos salidas

- **Bloques:** cada documento es una lista de "páginas" (una por ticket), y cada página una lista de
  bloques:
  - `texto` { texto, tam, negrita, alinear, sangria }
  - `fila` { izq, der, tam, negrita }: descripción a la izquierda e importe a la derecha
  - `linea`: separador
  - `espacio` { alto }
  - `imagen` { ancho }: logo
  - `qr` { modulos, tam, ancho }
- **Dos renderizadores** a partir de los mismos bloques:
  - **PDF de 80 mm** (ancho 226.77 pt, márgenes de 12 pt, alto según el contenido), con
    `{{pdfkit}}`, para el navegador;
  - **ESC/POS** (bytes) para la ticketera.
- **Así no se duplica nada:** lo que se ve en el PDF es lo que sale en la ticketera.

## 2. Generador ESC/POS

- **Inicio de cada ticket:** `ESC @` (inicializar) y `ESC t n` (página de códigos).
- **Acentos:**
  - **CP850** (`n = 2`, la más compatible), con su tabla para á é í ó ú ñ Ñ ü ¿ ¡ ° º ª;
  - o **WPC1252** (`n = 16`), donde Latin-1 coincide con el código Unicode;
  - los caracteres que no estén en la página se reemplazan por un equivalente (— → -, “ → ", … → ...)
    o por la letra sin tilde (NFD).
  - Que la página sea configurable, porque depende del modelo.
- **Ancho:** 48 columnas en 80 mm (algunos modelos 42) y 32 en 58 mm. El ancho en puntos es 576 o 384
  (203 dpi). Partir los textos por palabras. En `fila`, rellenar con espacios para alinear el importe a
  la derecha.
- **Tamaños** con `GS ! n`: tam ≥ 24 → triple; ≥ 18 → doble alto y ancho; ≥ 12 → doble alto. Al
  agrandar, dividir las columnas por el factor.
- **Formato:** `ESC E` para negrita y `ESC a` para alinear. Restablecer tamaño, negrita y alineación
  después de cada bloque.
- **Logo y QR como imagen de puntos** (`GS v 0`), no con el QR nativo: así funcionan en cualquier
  térmica.
  - El logo es un PNG en blanco y negro, leído con un decodificador PNG mínimo propio (zlib).
  - El QR usa la matriz de módulos de `{{qrcode}}`, escalada a puntos enteros.
- **Fin de cada ticket:**
  - **con cortador:** `ESC d 4` + `GS V 66 0`;
  - **sin cortador:** solo avanzar (`ESC d 6`).
  - Que "cortar el papel" sea configurable. La ticketera de prueba no tenía cortador y el comando de
    corte no hacía nada.
- **Ticket de prueba:** logo; título; acentos "áéíóú ÁÉÍÓÚ ñÑ ¿¡ ü °"; una regla de números del ancho
  configurado; una fila de ejemplo; texto grande; fecha y hora. Sirve para elegir la página de códigos y
  las columnas.

## 3. Formas de conexión (ajuste "modo")

| Modo | Para qué | Cómo |
|---|---|---|
| `com` | Bluetooth (perfil serie) o USB-serie que Windows expone como puerto COM | Escribir los bytes al puerto (`System.IO.Ports.SerialPort`, configurable en baudios, 9600 por defecto, timeout de escritura 20 s) |
| `windows` | Impresora instalada en Windows con su driver (USB, Bluetooth o red) | Enviar en **RAW** con `winspool.drv`: `OpenPrinter` → `StartDocPrinter` (datatype `RAW`) → `StartPagePrinter` → `WritePrinter` → cerrar todo. Confirmar que se escribieron todos los bytes |
| `red` | Impresora con IP propia | TCP al puerto 9100, timeout de 10 s y mensaje claro si no responde |
| `archivo` | Pruebas sin impresora | Guardar cada trabajo como `.bin` en `{{data/impresiones}}` |
| `ninguna` | Sin ticketera | Todo en PDF |

**En Windows, sin dependencias nativas:**
- usar **PowerShell** (`-NoProfile -NonInteractive -ExecutionPolicy Bypass -File`) con scripts que el
  propio servidor escribe en disco **con BOM**, para que PowerShell 5 lea bien los acentos;
- para `winspool`, usar `Add-Type` con C#;
- pasar los bytes en un archivo temporal y borrarlo después;
- poner un timeout de 45 s;
- dejar solo la primera línea útil del error de PowerShell (sin `At line`, `CategoryInfo`…), para
  mostrarla a la persona.

**Buscar dispositivos** (botón en el panel): listar las impresoras instaladas (`Win32_Printer`) y los
puertos COM con su nombre amigable (`Win32_PnPEntity`, por ejemplo "Standard Serial over Bluetooth link
(COM5)"), para elegirlos sin escribir.

## 4. Cola de impresión persistente

- **Tabla `cola_impresion`:**
  - id, tipo (comanda | precuenta | comprobante | prueba), ref (id del documento), título;
  - datos (BLOB con los bytes ESC/POS ya generados);
  - estado (pendiente | error | impreso | cancelado), intentos, error;
  - creado_en, impreso_en.
- **Todo pasa por la cola:** primero se guarda y después se envía. Si el servidor se apaga, al iniciar
  retoma lo pendiente.
- **Un solo trabajador, en orden** (FIFO). Si un trabajo falla, se marca `error` y se **reintenta ese
  mismo** antes de seguir, para no imprimir en desorden. La espera crece así: 5 s, 10 s, 20 s… hasta
  60 s. Al imprimir uno bien, se reinicia el contador.
- **Copias** configurables por tipo (por ejemplo, copias del ticket de cocina).
- **Reimprimir un documento** (una orden modificada) **reemplaza** el trabajo pendiente de ese mismo
  documento, para no imprimir versiones viejas.
- **Desde el panel:** reintentar y cancelar trabajos.
- **Limpieza:** borrar los trabajos impresos o cancelados de hace más de 7 días.
- **Al imprimir bien**, avisar al resto del sistema (callback): por ejemplo, marcar la orden como
  "ticket impreso" y notificar a las pantallas.

## 5. Cuándo se imprime

- **Automático:** al enviar una orden a cocina, o al modificar una que ya estaba en cocina y no se
  imprimió. Se puede desactivar (`autoComandas`).
- **Caja** (precuenta, nota de venta, comprobante):
  - por la ticketera si `caja` está activo y hay ticketera;
  - si no, en PDF en el navegador, con un iframe oculto y `print()`, y con opción de abrir el PDF si el
    navegador bloquea la impresión directa.
- **Con la ticketera imprimiendo sola**, la pantalla de cocina solo informa ("🖨️ Comanda #12 enviada a
  la ticketera"), sin alarma sonora.

## 6. Estado en tiempo real

- **Resumen:** activa, imprimiendo, pendientes, con error, último error y su hora, último impreso.
  Se expone en `GET /api/impresora/estado` y se emite como evento `impresora` en cada cambio.
- **En la interfaz:** un indicador de la ticketera (verde, o rojo con el error) y un aviso si no
  responde: "⚠️ La ticketera no responde. Se reintenta sola cada pocos segundos. Revise que esté
  encendida, con papel y conectada".

## 7. Panel de configuración (admin)

- **Ajustes:**
  - modo;
  - puerto COM y baudios;
  - nombre de la impresora en Windows;
  - IP y puerto (red);
  - columnas (48 / 42 / 32);
  - página de códigos (cp850 / wpc1252);
  - cortar el papel, imprimir logo;
  - imprimir órdenes automáticamente, imprimir documentos de caja;
  - copias del ticket de cocina.
- **Guardado:** en la tabla `ajustes`, no en el archivo de configuración, para no chocar al actualizar el
  código. Se aplica al instante.
- **Botones:** "Buscar dispositivos", "Imprimir prueba", y la cola con reintentar y cancelar.
- **Validar** los valores:
  - modo dentro de la lista;
  - en modo `com`, el puerto con formato `COMn`;
  - en modo `windows`, el nombre de la impresora obligatorio;
  - en modo `red`, una IP o un nombre de equipo válidos;
  - columnas dentro de la lista (32, 42 o 48);
  - copias entre 1 y 3.
  - `com` y `windows` se rechazan si el servidor no corre en Windows.

## 8. Lecciones de la instalación real

- **Bluetooth:** se empareja en Windows y aparece como puerto COM. Si la impresora "duerme", el primer
  envío falla y el reintento automático lo resuelve. Por eso es indispensable la cola con reintentos.
- **Acentos:** si salen símbolos raros, cambiar la página de códigos. CP850 funcionó en Xprinter.
- **Sin cortador:** desactivar "cortar el papel". El avance extra deja espacio para arrancarlo.
- **Antes de dar por terminada la instalación:** imprimir el ticket de prueba y revisar ancho, acentos
  y logo.

## 9. Criterios de aceptación (pruebas)

- **Emulador ESC/POS:** un script que interprete los bytes (ESC @, ESC t, GS !, ESC E, ESC a, GS v 0,
  ESC d, GS V) y los dibuje como imagen. Con él se verifican el ticket de prueba, el de cocina y un
  comprobante con QR legible (decodificarlo con `{{jsqr}}`).
- **Modo `archivo`:** cada trabajo genera su `.bin` y queda `impreso`.
- **Fallos:** con un modo que falla (por ejemplo, red a una IP sin impresora), el trabajo queda en
  `error`, se reintenta con espera creciente y, al corregir el ajuste, sale en orden sin perder nada.
- **Reinicio:** reiniciar el servidor con trabajos pendientes; salen al iniciar.
- **Sin ticketera:** todo sigue imprimiéndose en PDF.
- **Scripts de PowerShell:** sin errores de sintaxis (`[ScriptBlock]::Create` o PowerShell 7).

## Extensión opcional: varias impresoras

Una lista de impresoras, cada una con sus ajustes y las **tareas que imprime** (cocina, caja,
comprobantes). Cada trabajo de la cola guarda a qué impresora va, y cada impresora tiene su propio
trabajador y sus reintentos. Hacerlo cuando exista la segunda impresora.
