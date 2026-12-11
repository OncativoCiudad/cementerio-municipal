# Mapeo y Diseño del Proceso ETL de Migración — Cementerio Municipal de Oncativo

**Estado:** Diseño técnico (Etapa 2). **No ejecutado sobre producción.**  
**Fuente autorizada obligatoria:** Respaldos nativos `.xlsx` y `.json` generados y verificados con SHA-256 en la Etapa 1 (nunca Google Visualization `gviz/tq`, ya que se comprobó que descarta silenciosamente 288 celdas reales y las 3 pestañas `CONTROL`).

---

## 1. Principios Rectores del ETL

1. **Cero pérdida de información:** Toda columna original se mapea o conserva en `datos_origen_jsonb` / campos `*_original`. Nada se descarta ni se fusiona automáticamente sin criterio verificable.
2. **Idempotencia estricta:** Cada fila de origen queda identificada por `(origen_planilla, origen_hoja, origen_fila)` y cada lote por `hash_archivo_sha256`. Re-ejecutar el ETL sobre el mismo archivo actualiza o verifica sin duplicar registros.
3. **No fusión por homonimia:** Dos personas con el mismo nombre (sin DNI coincidente) NO se fusionan automáticamente; se preservan separadas y se marcan para revisión si corresponde.
4. **No inferencia destructiva:**
   - Un número físico repetido (`12A`, etc.) NO se asume duplicado ni se elimina.
   - Una unidad con 0 fallecidos NO se marca automáticamente `disponible` (queda `pendiente_relevamiento`).
   - `capacidad_fisica` NO se calcula desde la cantidad de fallecidos (queda `NULL`, `capacidad_verificada = false`).
   - Una unidad sin fecha de vencimiento NO se marca automáticamente `perpetuo`.
   - No se inventan montos, tarifas ni condiciones económicas.
5. **Reversibilidad por lote:** Cada registro insertado guarda `importacion_lote_id`, permitiendo auditar, validar o revertir un lote completo dentro de una transacción o eliminando selectivamente por `importacion_lote_id` en orden inverso de claves foráneas.

---

## 2. Correspondencia Columna por Columna

### 2.1 Planilla `01_panteones.xlsx` — Hoja `Hoja1` (1.008 filas con datos + 998 filas vacías)

| Col | Encabezado original | Tabla(s) destino | Columna destino | Regla de transformación / Conservación |
| :-: | :--- | :--- | :--- | :--- |
| A | `N°.` | `unidades_funerarias` | `numero_original` | `trim(texto)` preservando alfanuméricos (`NB`, `NA`, `N A`, `NC`, `Nb`). Los 4 códigos repetidos (8 filas) se insertan sin fusionar y se registran en `importaciones_inconsistencias` (`numero_repetido`, severidad `advertencia`). |
| B | `Titular` | `titulares` + `unidad_titulares` | `titulares.nombre_completo`, `rol_titularidad='titular_principal'` | Se crea titular vinculado a la fila de origen (trazabilidad `(origen_planilla, origen_hoja, origen_fila)`). No se fusiona por nombre. Si estuviera vacío o `-`, no se crea titular ficticio. |
| C | `Dirección` | `titulares` | `direccion` | Texto original saneado con `trim`. Conserva las 1.007 direcciones. |
| D | `C.Postal` | `titulares` | `codigo_postal` | Texto (`trim`, removiendo `.0` de flotantes Excel si aplica). Conserva los 1.006 valores. |
| E | `Teléfono` | `titulares` | `telefono_original` y `telefono_principal` | `telefono_original` guarda el valor exacto (466 filas); `telefono_principal` conserva dígitos limpios cuando existe un único número claro (si hay varios o texto mixto, se preserva en `telefono_original` y se marca `requiere_revision = true`). |
| F | `Categoría` | `unidades_funerarias` | `categoria_original` y `categoria_normalizada` | Ver tabla de normalización en Sección 3.1 (`PANTEON`/`PANTEÓN`/`l PANTEON` → `panteon`; `NICHERA`/`NICHER` → `nichera`; `TUMULO` → `tumulo`; vacío → `sin_especificar` + inconsistencia `categoria_ambigua`). |
| G | `Cal.` | `unidades_funerarias` | `calle_original` | Texto `trim` (sin `.0`). Conserva los 1.005 valores. |
| H | `Zona` | `unidades_funerarias` | `zona_original`, `sector_id` (opcional) | `zona_original` guarda valor exacto (`NORTE`, `SUR`, `-`). Solo si es explícitamente `NORTE` o `SUR` puede asociarse a `sectores.codigo = 'ZONA_NORTE'` / `'ZONA_SUR'` (si vacío/`-`/`0`, `sector_id = NULL`). |
| I | `Gru/FI. Período` | `concesiones_alquileres` | `regimen_original`, `regimen_normalizado` | `PERPETUO` (1.004 filas) → `regimen_normalizado = 'perpetuo'`, `estado_administrativo = 'perpetuo'`. Vacío/`0` (4 filas) → `desconocido` + inconsistencia `regimen_ambiguo`. |
| J | `FEC.VTO` | `concesiones_alquileres` | `fecha_vencimiento`, `fecha_vencimiento_original` | Actualmente 0 celdas con datos; si existiera valor, aplicar regla de fechas (Sección 3.3). |
| K–P | `Cuerpo 1` .. `Cuerpo 6` | `fallecidos` + `ocupaciones_fallecidos` | `nombre_completo`, `texto_original_celda`, `posicion_orden` (1..6) | Una celda no vacía genera 1 registro en `fallecidos` (`origen_columna = 'Cuerpo N'`) y 1 ocupación activa (`activa = true`). **No partir ciegamente por `/`, `+` o `Y`:** si contiene `/`, `+`, `;`, `Y` o paréntesis (83 paréntesis, 33 `/`, 10 `Y`), se guarda íntegramente en `nombre_completo` y `texto_original_celda`, se marca `requiere_revision = true` y se registra en `importaciones_inconsistencias` (`fallecido_texto_ambiguo`). |
| Q | `Obervaciones` *(sic)* | `unidades_funerarias` | `observaciones` | Texto exacto (47 celdas). |
| R–Z | *(9 columnas vacías)* | — | — | Se verifica en el ETL que permanezcan vacías; si alguna celda tuviera contenido imprevisto, se resguarda en `datos_origen_jsonb` y se registra inconsistencia. |

---

### 2.2 Planilla `02_nicheras.xlsx` — Hoja `Hoja1` (3.407 filas con datos + 138 filas vacías)

> [!WARNING]
> **Fila de encabezado incrustada detectada:** Se comprobó la existencia de **1 fila con encabezados repetidos** dentro del cuerpo de datos (`grupo = 'Grupo'`, `calle = 'Calle'`, `fila = 'Fila'`, `fecha de vencimiento = 'Fecha de vencimiento'`, `N°` vacío). El ETL debe detectarla por regla explícita, **NO importarla como unidad funeraria**, y registrarla en `importaciones_inconsistencias` (`tipo_inconsistencia = 'encabezado_incrustado'`, severidad `info`).

| Col | Encabezado original | Tabla(s) destino | Columna destino | Regla de transformación / Conservación |
| :-: | :--- | :--- | :--- | :--- |
| A | `N°` | `unidades_funerarias` | `numero_original` | `trim(texto)` conservando los 20 códigos alfanuméricos (`NA`, `NB`, `NC`). Los 3 códigos repetidos están en distinta `(grupo, calle, fila)` (0 tuplas repetidas); se conservan todos y se registran como `advertencia` informativa. |
| B | `grupo` | `unidades_funerarias` + `grupos_galerias` | `grupo_original`, `grupo_id` | Valores `1..30` se vinculan a `grupos_galerias` (`G-01`..`G-30`). Valores `0`, `-` o vacíos dejan `grupo_id = NULL`, preservan `grupo_original` y registran inconsistencia. |
| C | `calle` | `unidades_funerarias` | `calle_original` | Texto `trim` (3.402 celdas). |
| D | `fila` | `unidades_funerarias` | `fila_original` | Texto `trim` (`1..4`, `0`, `-`, vacío — 3.393 celdas). |
| E | `Titular` | `titulares` + `unidad_titulares` | `titulares.nombre_completo` | 3.402 celdas; sin fusión automática por nombre. |
| F | `direccion` | `titulares` | `direccion` | 3.396 celdas conservadas textualmente. |
| G | `Concesiones` *(antes `COL_7` sin encabezado)* | `concesiones_alquileres` y `unidades_funerarias` | `concesiones_alquileres.observaciones`, `dato_col_extra_original`, `datos_origen_jsonb` | Conserva las 28 celdas de texto libre en `concesiones_alquileres.observaciones` y como respaldo en `dato_col_extra_original` (el ETL reconoce tanto `Concesiones` como `COL_7` del respaldo de Etapa 1). |
| H | `fecha de vencimiento` | `concesiones_alquileres` | `fecha_vencimiento`, `fecha_vencimiento_original`, `fecha_vencimiento_valida` | 1.113 fechas ISO válidas → `fecha_vencimiento` (`date`), `fecha_vencimiento_valida = true`. Las 8 celdas no-ISO reales (`#VALUE!`, `N/N/N`, `N.N`, excluyendo el encabezado incrustado) se intentan parsear solo si son `DD/MM/YYYY` inequívocas; si no son válidas, `fecha_vencimiento = NULL`, `fecha_vencimiento_valida = false`, `fecha_vencimiento_original` intacto, `requiere_revision = true` e inconsistencia `fecha_invalida`. |
| I | `tipo` | `concesiones_alquileres` y `unidades_funerarias` | `regimen_original`, `regimen_normalizado`; `categoria_normalizada='nicho'`, `categoria_original` | Ver tabla de normalización de regímenes en Sección 3.2. Corrige variantes ortográficas (`Peepetuo`, `Pereptuo`, `Pepetuo`, `Perpetua`, `Perepetuo`) manteniendo intacto `regimen_original`. |
| J | `tel` | `titulares` | `telefono_original`, `telefono_principal` | Recupera los **914 teléfonos** (100 % perdidos en la app actual). |
| K–N | `fallecido 1` .. `fallecido 4` | `fallecidos` + `ocupaciones_fallecidos` | `nombre_completo`, `texto_original_celda`, `posicion_orden` (1..4) | Filtra placeholders literales (`-`, `vacio`, `vacío`, `sin datos`) registrándolos como `info` sin crear fallecidos ficticios. Celdas con paréntesis (98), `/` (33) o `+` (19) se conservan sin partir y se marcan `requiere_revision = true` (`fallecido_texto_ambiguo`). |
| O | `observacion` | `unidades_funerarias` | `observaciones` | Conserva las 179 observaciones textuales. |

---

### 2.3 Planillas `03_historico_C1.xlsx`, `04_historico_C2.xlsx`, `05_historico_C3.xlsx`

#### Pestaña `BASE_HISTORICA` (239 + 102 + 27 = 368 registros)

| Col | Encabezado original | Tabla destino | Columna destino | Regla de transformación |
| :-: | :--- | :--- | :--- | :--- |
| A | `ID_HISTORICO` | `relevamiento_historico` | `id_historico` | Clave única compuesta con `sector_codigo` (`C1`, `C2`, `C3`), preservando los 102 códigos repetidos entre sectores sin colisión. |
| B | `SECTOR` | `relevamiento_historico` | `sector_codigo`, `sector_id` | Mapeado a `C1`/`C2`/`C3` y vinculado a `sectores.codigo = 'HISTORICO_C1..C3'`. |
| C | `FILA` | `relevamiento_historico` | `fila_original` | Texto exacto. |
| D | `CALLE` | `relevamiento_historico` | `calle_original` | Texto exacto. |
| E | `DENOM` | `relevamiento_historico` | `denominacion_original` | Texto exacto (sin `.0`). |
| F | `TIPO ESTRUCTURA Y ESTILO ARQ.` | `relevamiento_historico` | `tipo_estructura_estilo` | Texto exacto. |
| G | `FAMILIA` | `relevamiento_historico` | `familia_titular_historico` | Texto exacto. |
| H | `FECHAS` | `relevamiento_historico` | `fechas_registradas` | Texto exacto (contiene rangos históricos y textos libres). |
| I | `PLACAS` | `relevamiento_historico` | `placas_transcripcion` | Texto exacto preservando saltos de línea. |
| J | `ESTADO DE CONS.` | `relevamiento_historico` | `estado_conservacion_original`, `estado_conservacion_normalizado` | Normalización controlada (Sección 3.4) conservando texto original exacto. |
| K | `FOTO` | `relevamiento_historico` + `fotografias` | `foto_referencia_original` + registro en `fotografias` | Las 325 fotos descargadas en Etapa 1 se subirán a Supabase Storage (`originales/historico/{sector}/{id_historico}/...` + miniatura WebP) con su `sha256`. Las 43 fichas sin foto se conservan íntegramente y registran inconsistencia `foto_faltante` (`info`). Los 3 pares con `sha256` idéntico (`C1/HIST-0135/0136`, `0190/0191`, `0207/0209`) se conservan sin fusionar con `estado_archivo = 'duplicado_contenido_en_revision'` e inconsistencia `foto_contenido_duplicado`. |
| L | `OBS` | `relevamiento_historico` | `observaciones` | Texto exacto. |

#### Pestaña `CONTROL` (8 + 6 + 7 = 21 filas)
- Se almacena íntegramente en `importaciones_lotes.metadatos_control` (`jsonb`) del lote correspondiente a cada sector (`Archivo origen`, `Sector asignado`, `Cantidad de registros`, `Rango de denominaciones`, `Cantidad de fotografías extraídas`, `Criterio ID`, `Criterio fotos`, `Agrupación`, `Nota de origen`).

---

## 3. Reglas de Normalización Controlada

### 3.1 Categorías de unidades (`01_panteones.xlsx`)
| Valores originales detectados | `categoria_normalizada` | ¿Marca revisión? |
| :--- | :--- | :---: |
| `PANTEON`, `PANTEÓN`, `l PANTEON` | `panteon` | Solo `l PANTEON` (typo) |
| `NICHERA`, `NICHER` | `nichera` | Solo `NICHER` (typo) |
| `TUMULO` | `tumulo` | No |
| Vacío (18 filas) o valor desconocido | `sin_especificar` | **Sí** (`categoria_ambigua`) |

### 3.2 Regímenes de concesión (`02_nicheras.xlsx` col `tipo` y `01_panteones.xlsx` col `Gru/FI. Período`)
| Valores originales detectados | `regimen_normalizado` | ¿Marca revisión? |
| :--- | :--- | :---: |
| `PERPETUO`, `Perpetuo`, `perpetuo`, `Perpetua`, `Peepetuo`, `Pereptuo`, `Pepetuo`, `Perepetuo` | `perpetuo` | Solo typos para auditoría |
| `Alquilado`, `alquilado`, `Alquiler` | `alquilado` | Solo si carece de fecha de vencimiento |
| `Prestado` (8 filas) | `prestado` | Sí (revisar marco administrativo) |
| `Perpetuo o concesión` (1 fila) | `otro` | **Sí** (`regimen_ambiguo`) |
| `Sin datos` (64), `-` (60), vacío (2+4) | `desconocido` | **Sí** (`regimen_ambiguo`) |

### 3.3 Tratamiento de fechas
1. Fechas ISO (`YYYY-MM-DD`) provenientes de celdas fecha nativas de Excel → parseo directo (`fecha_vencimiento_valida = true`).
2. Cadenas `DD/MM/YYYY` con día/mes/año válidos en rango `1900..2100` → conversión explícita a ISO registrando `info` en inconsistencias.
3. Errores Excel (`#VALUE!`), valores ambiguos (`N.N`, fechas imposibles o texto libre) → `fecha_vencimiento = NULL`, `fecha_vencimiento_valida = false`, `estado_administrativo = 'dato_invalido'`, `fecha_vencimiento_original` intacto e inconsistencia `fecha_invalida` (`error`).

### 3.4 Estado de conservación patrimonial (`relevamiento_historico`)
- `Muy bueno`, `Muy Bueno`, `Muy buena` → `muy_bueno`
- `Bueno`, `Buena` → `bueno`
- `Regular` → `regular`
- `Malo`, `Malo/Roto`, `Roto` → `malo`
- `Muy malo`, `muy malo` → `muy_malo`
- `herrumbrada`, `Herrumbrada`, `herrumbrada, descascarada`, `occidada` → `deteriorado_herrumbrado`
- `Destruído`, `destruído`, `destruída`, `Ruinoso` → `destruido_ruinoso`
- `Renovado` → `renovado`
- `-`, vacío o notas libres no clasificables → `sin_especificar` (conservando el texto íntegro en `estado_conservacion_original`).

---

## 4. Procedimiento de Ejecución, Validación y Reversión del ETL (Futuro — Etapa 3)

1. **Pre-chequeo:** Verificar SHA-256 de los 5 `.xlsx`/`.json` y de las 325 fotos contra `SHA256SUMS.txt` de Etapa 1.
2. **Dry-run (simulación sin commit):** Ejecutar el script ETL en modo `--dry-run` generando reporte de conteos esperados e inconsistencias antes de escribir en PostgreSQL.
3. **Ejecución transaccional por lote:** Cada archivo crea 1 registro en `importaciones_lotes` con `estado = 'en_proceso'`, usa `INSERT ... ON CONFLICT (origen_planilla, origen_hoja, origen_fila) DO UPDATE` para garantizar idempotencia y cierra el lote en `'completado'` o `'completado_con_observaciones'`.
4. **Validación post-importación:** Comparar conteos SQL vs `verificacion_planillas_anonimizado.json` y `verificacion_fotografias_anonimizado.json`:
   - `unidades_funerarias` = 1.008 + 3.406 *(3.407 menos 1 fila de encabezado incrustado)* = **4.414 unidades** (+ 1 inconsistencia `encabezado_incrustado` registrada).
   - `relevamiento_historico` = **368 fichas** (239 + 102 + 27).
   - `fotografias` = **325 registros** verificados por SHA-256 en Supabase Storage.
5. **Procedimiento de reversión (rollback):**
   - Si falla durante el lote: `ROLLBACK` automático de la transacción SQL.
   - Si se requiere revertir un lote ya confirmado en staging: ejecutar procedimiento de borrado ordenado por `importacion_lote_id` (`importaciones_inconsistencias` → `fotografias` → `relevamiento_historico` → `concesiones_renovaciones` → `concesiones_alquileres` → `movimientos_fallecidos` → `ocupaciones_fallecidos` → `fallecidos` → `unidad_titulares` → `titulares` → `unidades_funerarias`) y marcar `importaciones_lotes.estado = 'revertido'`.
