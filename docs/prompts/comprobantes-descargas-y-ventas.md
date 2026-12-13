# Prompt: detectar comprobantes descargados y relacionarlos con ventas

> Prompt para un agente de código. Reemplace lo que está entre `{{ }}` por los datos de su sistema.
> El caso de referencia son las boletas y facturas de SUNAT (Perú) descargadas del portal SEE-SOL,
> pero las reglas sirven para cualquier comprobante que llegue como archivo con ítems y un total.

---

## Objetivo

En **{{sistema}}** (stack: {{stack, por ejemplo Node.js + Express + SQLite + SPA sin framework}}),
la caja emite el comprobante electrónico en un portal externo ({{portal, ej. SUNAT SOL}}) y lo
**descarga** como ZIP o XML. Hoy hay que buscar ese archivo y subirlo a mano. Quiero que:

1. El servidor **detecte solo** el archivo apenas termina de descargarse en la carpeta Descargas de la PC.
2. Lo **lea** (tipo, serie-número, cliente, ítems, total).
3. Lo **relacione con la venta correcta**: por el total y comparando sus **ítems** con los ítems de cada venta.
4. Lo deje listo para **cobrar e imprimir**, sin que la persona toque el archivo.

Antes de escribir código, lea cómo el sistema guarda ventas (`{{tabla de ventas}}`), sus ítems
(`{{tabla de ítems}}`: nombre, precio unitario, cantidad) y los comprobantes, y cómo avisa a las
pantallas en tiempo real (`{{SSE / WebSocket}}`). Reutilice lo que ya exista.

## 1. Detección en la carpeta de descargas

- **Carpetas por defecto:** la carpeta Descargas de **cada usuario** de la PC. En Windows es
  `C:\Users\<usuario>\Downloads` y en el disco se llama así aunque el sistema esté en español y el
  Explorador muestre "Descargas". Omita `Public`, `Default`, `Default User` y `All Users`. El servidor
  puede correr como servicio o cuenta SYSTEM, así que **no use** la carpeta del usuario del proceso. En
  otros sistemas, `~/Downloads`.
- **Solo archivos del portal**, filtrados por nombre:
  `^(BOLETA|FACTURA)[A-Z0-9]{4}-\d+[^\\/]*\.(zip|xml)$` (sin distinguir mayúsculas). Acepta los sufijos
  que agrega el navegador (`_1`, ` (1)`) y rechaza `.crdownload`, `.part`, `.tmp`, `.zip.exe`. Cualquier
  otro archivo se ignora y **nunca se abre ni se ejecuta**.
- **Revisar cada 2 s** con `readdir` + `stat`. Es más confiable que `fs.watch` en carpetas de usuario
  de Windows. Un archivo se procesa cuando su tamaño y su fecha **no cambiaron entre dos revisiones**
  (la descarga terminó).
- **Límites:** ignorar archivos vacíos o de más de 700 KB. Al iniciar, o al cambiar las carpetas, tomar
  solo los modificados en los **últimos 2 minutos**: no importar descargas viejas.
- **No procesar dos veces** el mismo archivo (memoria: ruta → `tamaño:fecha`).
- **No borrar ni mover** nada de la carpeta.
- **Volver a buscar las carpetas cada ~1 min**, por si se crea un usuario o se conecta un disco.

## 2. Lectura del comprobante

- **ZIP:** extraer el XML leyendo el directorio central y descomprimiendo con `inflateRaw`, sin
  dependencias nuevas. El ZIP del portal trae además `.xsl` y `.css`: tomar el `.xml`.
- **XML UBL 2.1** (`Invoice`). Datos que se leen:

  | Dato | Dónde está |
  |---|---|
  | Tipo | `InvoiceTypeCode`: 01 factura, 03 boleta |
  | Serie-número | `cbc:ID` |
  | Fecha y hora | `IssueDate` / `IssueTime` |
  | RUC emisor | `AccountingSupplierParty` |
  | Cliente | `AccountingCustomerParty`: tipo y número de documento, nombre |
  | Ítems | Cada `InvoiceLine`: descripción, cantidad y precio unitario **con impuesto** |
  | Total | `LegalMonetaryTotal/PayableAmount` |
  | Hash | `DigestValue` |

  - El precio unitario con impuesto está en `PricingReference/AlternativeConditionPrice` con
    `PriceTypeCode 01`. Si no está, se calcula como `(LineExtensionAmount + TaxAmount) / cantidad`.
- **Codificación:** el portal puede declarar ISO-8859-1 y escribir UTF-8. Decodificar como UTF-8
  estricto y, si falla, como Latin-1. Quitar el BOM. Soportar CDATA.
- Si el archivo no es un comprobante válido: registrar un aviso en el log y no hacer nada más.
- Si `{{ruc del local}}` está configurado y el comprobante es de **otro RUC**: ignorarlo.

## 3. Entrega a las pantallas

1. Al detectar un comprobante válido que **no esté ya vinculado** a una venta, guardarlo en memoria
   con un **token** aleatorio. Emitir el evento `comprobante-descargado` con
   `{ token, nombre, numero, tipo, total }`, **sin el archivo**.
2. **Reclamo atómico:** `POST /api/comprobantes/descargas/:token/tomar` (roles caja/admin) devuelve el
   archivo en base64 y borra el token. Un segundo reclamo recibe 409. Así dos pantallas no usan el
   mismo comprobante.
3. **Prioridad de quién lo toma:**
   - **Ventana de cobro abierta:** lo toma al instante si espera un comprobante, o si su total es igual
     al del comprobante y todavía no tiene uno. Muestra número, cliente, si el total coincide y si los
     ítems coinciden (ver 4).
   - **Sin ventana de cobro:** solo el navegador de **la misma PC** lo toma, 1,5 s después, para dar
     prioridad a una ventana abierta. Lo sube y se vincula con su venta según las reglas de la
     sección 4. El servidor sabe que una petición viene de esa PC si la IP remota es loopback o una
     de sus interfaces; se expone como `estaPC` en `/api/config`.
   - **Nadie lo toma en 30 s:** el servidor lo guarda **sin vincular**, para vincularlo luego a mano.

## 4. Relación con la venta (ítems)

**Ventas candidatas:**
- no anuladas;
- marcadas "con comprobante" y que aún no tienen uno;
- con el **mismo total** (diferencia menor a 0.01);
- de la misma fecha que el comprobante, ±1 día.

**Ítems de la venta:** agrupar los iguales (mismo nombre y precio) sumando cantidades. Usar la misma
agrupación que el detalle que la caja copia al portal.

**Comparación de cada ítem del comprobante con los de la venta**, función pura y probada, que devuelve
`{ exacto, coinciden, lineas, puntaje }`:
- **Normalizar** la descripción: minúsculas, sin tildes (NFD), solo letras y números, espacios simples.
- **Quitar palabras de relleno:** de, del, la, el, los, las, al, a, con, y, en, para, x.
- **Similitud** entre dos descripciones = palabras en común / palabras de la descripción más larga.
  - Iguales: 1.
  - Si todas las palabras de la más corta están en la otra (abreviación, "CHICHARRON" por "Chicharrón
    de cerdo"): mínimo 0.6.
- **El precio unitario tiene que ser igual** (diferencia menor a 0.01). Si no, no es el mismo ítem.
- **Asignación voraz:** cada ítem del comprobante toma el ítem libre más parecido. Cuenta si la
  similitud es mayor a 0.5. Suma `similitud × (1 si la cantidad es igual, 0.5 si no)`.
- **exacto:** todos los ítems con cantidad igual y similitud ≥ 0.8, y la misma cantidad de líneas en
  los dos lados.
- **puntaje** = suma / máximo de líneas de los dos lados, de 0 a 1.

**Decisión:**

| Situación | Qué hacer |
|---|---|
| Una sola candidata con al menos un ítem en común | Vincular |
| Varias candidatas y **una sola** exacta | Vincular a esa |
| Una sola candidata **sin ningún** ítem en común | Preguntar |
| Varias candidatas sin una exacta única | Preguntar |
| Ninguna candidata | Guardar sin vincular y avisar |

- **Al preguntar**, mostrar las candidatas ordenadas por puntaje (en empate, la más antigua primero)
  con su etiqueta: "✅ mismos ítems", "ítems parecidos" (todos coinciden pero no exacto), "2 de 3 ítems
  coinciden" o "ítems distintos". Agregar la opción "Ninguna".
- **Un comprobante ya vinculado a otra venta se rechaza** (409), aunque se descargue de nuevo.
- **En la ventana de cobro** (vista previa): enviar los ítems de esa venta y mostrar "✅ Mismos ítems" o
  un aviso si no coinciden, aunque el total coincida. Si el total no coincide, el botón de cobrar lo
  advierte y pide confirmar.

## 5. Configuración (panel de administración)

En una sección "Comprobantes descargados" de la configuración, **solo para admin**:
- **Casilla** para activar o desactivar la detección.
- **Carpetas vigiladas** con ✅ si existe y se puede leer, ❌ si no. Hasta 10 carpetas. Sin ninguna
  elegida se usan las Descargas de cada usuario.
- **Probar** (`POST /api/descargas/probar { ruta }`): exige una ruta absoluta y responde si existe, si
  se puede leer y cuántos archivos con nombre del portal tiene. **Nunca devuelve nombres de archivos.**
- **Agregar / quitar** carpetas y **Guardar** (`GET` y `PUT /api/descargas`). Guardar en la base de
  datos (tabla de ajustes), no en el archivo de configuración, para no chocar al actualizar el código.
  Se aplica **al instante, sin reiniciar**.
- Mostrar el **último comprobante detectado** con su fecha y hora, para diagnosticar.
- Si no hay nada guardado en el panel, usar del archivo de configuración `carpetaDescargas` (una ruta o
  una lista) y `vigilarDescargas: false`.
- Al iniciar, escribir en el log qué carpetas se vigilan.

## 6. Textos para la persona (sin jerga)

- **Ventana de cobro:** "1) Emita el comprobante en {{portal}} con estos datos. 2) Descárguelo: aparece
  aquí solo. 3) Cobre: se imprime al momento."
- **Recuadro mientras espera:** "⏳ Esperando la descarga…". Arrastrar el archivo y elegirlo a mano
  siguen funcionando como respaldo.
- **Aviso al detectarlo:** "🏛️ Boleta EB01-125 recibida de Descargas".

## 7. Seguridad

- Leer solo los archivos que pasan el filtro de nombre y tamaño. No ejecutar nada. Tratar el XML como
  dato no confiable: nada de `eval` ni de resolver entidades externas.
- Los endpoints de configuración solo para admin, y los de reclamo para caja/admin. Un mozo recibe 403.
- No exponer contenidos ni nombres de archivos de otras carpetas.

## 8. Criterios de aceptación (pruebas)

- **Filtro de nombres:**
  - acepta `BOLETAEB01-110247175739.zip`, `…_1.zip`, `… (1).zip`, `FACTURAE001-123.ZIP` y `.xml`;
  - ignora `boleta.zip`, `.crdownload`, `.pdf` y `.zip.exe`.
- **Un ZIP inválido con nombre del portal** solo deja un aviso en el log.
- **Comparación de ítems:**
  - iguales salvo mayúsculas y tildes → exacto;
  - "CALDO DE MALAYA" contra "Caldo de cordero" al mismo precio → no coinciden;
  - "CALDO CORDERO" → exacto;
  - abreviación → parecido, no exacto;
  - "CONSUMO" contra ítems reales → distinto;
  - otra cantidad → parecido, no exacto.
- **Cuatro ventas del mismo total:**
  - el comprobante con los ítems de una sola de ellas se vincula solo a esa;
  - dos ventas con ítems idénticos → pregunta;
  - comprobante genérico → pregunta.
- **Con la ventana de cobro abierta:** el comprobante entra solo, muestra "coincide" y "mismos ítems", y
  al cobrar queda vinculado.
- **Venta cobrada "sin comprobante" y comprobante descargado después:** se vincula solo y se ofrece
  imprimir.
- **Sin pantallas abiertas:** a los 30 s queda guardado sin vincular.
- **Panel:**
  - una ruta inexistente o relativa da un error claro;
  - agregar y guardar se aplica sin reiniciar;
  - desactivar detiene la detección.
- Sin errores de JavaScript en la consola, y sin scroll horizontal en el celular.

## Fuera de alcance

- Emitir el comprobante: lo hace el portal.
- Firmar XML o enviarlo a la autoridad tributaria.
- Validar la firma digital del XML.
