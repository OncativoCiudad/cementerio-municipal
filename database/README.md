# Base de Datos Definitiva — Cementerio Municipal de Oncativo (PostgreSQL / Supabase)

Esta carpeta contiene los scripts SQL diseñados en la **Etapa 2** para migrar progresivamente la aplicación desde Google Sheets hacia **Supabase (PostgreSQL + Auth + Storage)**.

## Archivos incluidos

1. [`schema.sql`](schema.sql): Extensiones (`pgcrypto`, `pg_trgm`, `unaccent`), 16 tipos enumerados, 16 tablas normalizadas, restricciones de integridad, índices B-Tree/GIN/parciales, triggers `updated_at`, trigger de protección de capacidad física, función transaccional base `registrar_movimiento_fallecido(...)`, auditoría inmutable del lado de la base de datos y vistas operativas con `security_invoker = true`.
2. [`rls_policies.sql`](rls_policies.sql): Habilitación de Row Level Security (RLS) en las 16 tablas (con optimización `InitPlan (SELECT ...)` incorporada en v4.2.1), revocación total para `anon`, funciones `SECURITY DEFINER` de rol y políticas de mínimo privilegio para `administrador`, `operador` y `consulta`.
3. [`storage_policies.sql`](storage_policies.sql): Creación del bucket privado `cementerio-fotos` (límite 10 MB, JPEG/PNG/WebP) y políticas RLS sobre `storage.objects`.
4. [`etapa_4_2_funciones.sql`](etapa_4_2_funciones.sql): Funciones `SECURITY INVOKER` de Etapa 4.2 / 4.2.1 para padrón paginado, buscador unificado sin acentos/mayúsculas con filtros combinados `AND` y gestión atómica de titulares (`buscar_unidades_unaccent`, `buscar_fallecidos_unaccent`, `buscar_fallecidos_filtrados_unaccent`, `buscar_titulares_unaccent`, `buscar_titulares_filtrados_unaccent`, `vincular_o_crear_titular_unidad`).
5. [`etapa_4_3_funciones.sql`](etapa_4_3_funciones.sql): Migración aditiva y 6 funciones `SECURITY INVOKER` de **Etapa 4.3 (Fallecidos y Movimientos de Restos)**:
   - Ampliación aditiva de `enum_tipo_movimiento` (`ingreso_externo`, `rectificacion`), `fallecidos.fecha_nacimiento` (opcional con check `fecha_defuncion >= fecha_nacimiento`), columnas administrativas de `movimientos_fallecidos` (`procedencia_externa`, `observaciones`, `movimiento_rectificado_id`, `idempotency_key`), índices únicos parciales e índice `idx_inconsistencias_origen_planilla_fila`.
   - `buscar_padron_fallecidos_unaccent(...)`: padrón paginado multi-palabra sin acentos con filtros combinados `AND` (sector, grupo, categoría, situación actual, solo revisión).
   - `buscar_posibles_coincidencias_fallecido(...)`: detección previa de posibles duplicados por DNI/similitud sin auto-fusión.
   - `obtener_capacidad_unidad_preview(...)`: consulta de ocupación actual y advertencia/bloqueo de capacidad sin inferir `capacidad_fisica`.
   - `registrar_movimiento_fallecido_v2(...)`: ejecución atómica ACID con `FOR UPDATE` (orden determinístico anti-deadlock), `idempotency_key`, control de capacidad verificada y soporte de `ingreso_inicial`, `ingreso_externo`, `traslado_interno`, `exhumacion`, `traslado_externo` y `reduccion`.
   - `crear_fallecido_con_inhumacion(...)`: alta atómica de fallecido + inhumación/ingreso inicial opcional con idempotencia temprana y rollback completo ante error.
   - `rectificar_movimiento_fallecido(...)`: rectificación administrativa auditable exclusiva para `administrador` (sin eliminación física de registros históricos).
6. [`etapa_4_4_funciones.sql`](etapa_4_4_funciones.sql): Migración aditiva y 8 funciones `SECURITY INVOKER` de **Etapa 4.4 (Concesiones, Alquileres y Vencimientos)**:
   - Ampliación aditiva de `enum_tipo_renovacion` (`alta`, `finalizacion`, `rectificacion`), columnas administrativas opcionales en `concesiones_alquileres` (`plazo_descripcion`, `fecha_finalizacion`, `motivo_finalizacion`, `idempotency_key`) y `concesiones_renovaciones` (`regimen_anterior`, `regimen_nuevo`, `fecha_inicio_nueva`, `plazo_descripcion`, `motivo`, `idempotency_key`), índices únicos parciales de idempotencia y ajuste del check `chk_renovaciones_fechas` para admitir rectificaciones hacia atrás.
   - Utilidades de fecha local de Argentina (`America/Argentina/Cordoba`): `hoy_argentina()` y `calcular_estado_concesion_ar(...)`, más alineación de la vista `v_unidades_resumen_ocupacion` con `hoy_argentina()`.
   - `obtener_resumen_concesiones_ar(...)`: panel de situación administrativa con partición disjunta exacta sin duplicaciones + indicadores transversales (ventanas operativas 30/60/90 días, régimen desconocido/ambiguo, requiere revisión, finalizadas).
   - `buscar_concesiones_unaccent(...)`: padrón paginado multi-palabra sin acentos con filtros combinados `AND` (año, mes, rango personalizado, ventana operativa 30/60/90d, régimen, estado dinámico AR, categoría, sector, grupo, solo revisión, incluir finalizadas) y conteo exacto.
   - `crear_concesion_administrativa(...)`, `editar_concesion_administrativa(...)` y `renovar_concesion_administrativa(...)`: gestión atómica ACID (`administrador` / `operador`) con bloqueo `FOR UPDATE`, idempotencia, conservación de historial en `concesiones_renovaciones` e independencia total respecto a titularidad y ocupación física.
   - `finalizar_concesion_administrativa(...)`, `cambiar_regimen_concesion(...)` y `rectificar_concesion_administrativa(...)`: operaciones administrativas sensibles restringidas exclusivamente al rol `administrador`.
7. [`etapa_4_4_1_normativa.sql`](etapa_4_4_1_normativa.sql): Adecuación normativa persistente (**Etapa 4.4.1 — Ordenanza N.º 2699/25, Tarifaria 2026, Art. 41**):
   - Nueva tabla versionada `configuracion_normativa_concesiones` (17.ª tabla con RLS + `InitPlan`, lectura para `authenticated`, escritura/versionado exclusivo para `administrador`, auditoría automática) con los 30 grupos reales de nichos (`G-01`..`G-30`, vinculados por `grupo_id`) y las 6 categorías perpetuas fuera de nichos.
   - Tratamiento específico del **Grupo 28 (`G-28`)** como `cooperativa_no_municipal` (*«Cooperativa — No sujeto a alquiler municipal»*), excluido de vencimientos, altas y renovaciones municipales conservando intacto su padrón, titulares, fallecidos, ocupaciones y registros históricos.
   - Cálculo determinístico en años calendario (`calcular_vencimiento_anios_calendario`) desde la fecha efectiva de renovación (`America/Argentina/Cordoba`), con ajuste al último día válido del mes ante fechas bisiestas (ej. `29/02` → `28/02`).
   - Doble defensa normativa mediante RPCs `SECURITY INVOKER` (`obtener_normativa_unidad`, `listar_configuracion_normativa`, `guardar_configuracion_normativa`, más actualización de `obtener_resumen_concesiones_ar`, `buscar_concesiones_unaccent`, `crear_concesion_administrativa`, `renovar_concesion_administrativa`, `cambiar_regimen_concesion`, `finalizar_concesion_administrativa`, `rectificar_concesion_administrativa`) y triggers `BEFORE INSERT/UPDATE` en `concesiones_alquileres` y `concesiones_renovaciones` que impiden evadir las reglas mediante escrituras directas en tablas.
8. [`etapa_4_4_2_normativa_y_grupos.sql`](etapa_4_4_2_normativa_y_grupos.sql): Corrección de Configuración Normativa y Asignación de Grupos (**Etapa 4.4.2**):
   - Optimización agregada y ordenamiento numérico real de `listar_configuracion_normativa(...)` (sin subconsultas correlacionadas por fila).
   - Nueva RPC `listar_grupos_con_normativa()` (`SECURITY INVOKER`): devuelve los grupos reales de `grupos_galerias` ordenados numéricamente (`G-01`..`G-30`, contemplando futuros `G-27B` y `G-29B`) con su encuadre normativo activo.
   - Nueva RPC `asignar_grupo_unidad(p_unidad_id, p_nuevo_grupo_id, p_motivo)` (`SECURITY INVOKER`, exclusiva para `administrador`): valida categoría `nicho`, grupo activo, compatibilidad de sector, motivo obligatorio y no duplicación de ubicación; actualiza únicamente `grupo_id` y `updated_by` sin tocar titulares, fallecidos, ocupaciones, fotos ni concesiones históricas; informa advertencias administrativas y audita con motivo vía `app.audit_context`.
   - Trigger anti-bypass `trg_validar_cambio_grupo_unidad` sobre `unidades_funerarias` que impide cambiar `grupo_id` desde escrituras directas en tabla o por roles distintos de `administrador`.
9. [`etapa_4_4_3_filtros_y_numeracion.sql`](etapa_4_4_3_filtros_y_numeracion.sql): Filtros administrativos diferenciados y búsqueda numérica exacta (**Etapa 4.4.3**):
   - Utilidades puras `normalizar_numero_busqueda`, `es_busqueda_numero_unidad` y `clave_orden_numero_unidad` para búsquedas exactas con o sin ceros iniciales (`0001`/`1`, `0010`/`10`, `0618B`/`618B`, `0158A`/`158 A`) y ordenamiento numérico real sin modificar `numero_original`.
   - Separación explícita en `obtener_resumen_concesiones_ar` y `buscar_concesiones_unaccent` entre `sin_grupo_asignado` (`21` nichos con `grupo_id IS NULL`) y `sin_configuracion_normativa` (`0` actualmente; solo grupos existentes o categorías sin regla activa, excluyendo siempre G-28 Cooperativa).
   - Soporte del filtro de grupo `'SIN_GRUPO'` en `buscar_unidades_unaccent`, `buscar_titulares_filtrados_unaccent`, `buscar_fallecidos_filtrados_unaccent`, `buscar_concesiones_unaccent` y `buscar_padron_fallecidos_unaccent`.
10. [`etapa_4_5_relevamiento_y_fotografias.sql`](etapa_4_5_relevamiento_y_fotografias.sql): Migración aditiva de Etapa 4.5: historial inmutable `relevamiento_vinculaciones_historial` (RLS + InitPlan + auditoría), columnas de trazabilidad/baja lógica en `fotografias`, triggers de protección de datos originales y roles, y 11 RPCs para resumen, almacenamiento, búsqueda paginada `unaccent`, vinculación/rectificación controlada y flujo fotográfico en dos fases (`pendiente_carga` → verificación física en Storage → `disponible`).
11. [`etapa_4_5_1_revision_y_seguridad_storage.sql`](etapa_4_5_1_revision_y_seguridad_storage.sql): Corrección final y endurecimiento de Storage (**Etapa 4.5.1**): criterio dinámico compartido para *Requieren revisión* (sin doble conteo por ficha en resumen y listado), eliminación de la política `UPDATE` en `storage.objects` (bloqueo total de sobrescrituras/`upsert`), restricción estricta de `INSERT` y `DELETE` en `storage.objects` exclusivamente a archivos temporales de cargas en `estado_archivo = 'pendiente_carga'` (Admin: cualquiera pendiente; Operador: solo sus propias cargas pendientes; bloqueo absoluto sobre migrados, confirmados y archivados), y verificación previa en `cancelar_carga_fotografia_pendiente` para no perder la referencia mientras existan objetos temporales en Storage.
12. [`etapa_4_6_inicio_y_buscador.sql`](etapa_4_6_inicio_y_buscador.sql): Página de Inicio y Buscador General Unificado (**Etapa 4.6**): nueva RPC `obtener_resumen_inicio_ar` (`SECURITY INVOKER`, fecha local Argentina, restricción por rol en PostgreSQL para inconsistencias y auditoría) y unificación de búsqueda exacta por número (`1` == `0001`, `618B` == `0618B`, `158 A` == `0158A`), DNI normalizado, multi-palabra sin acentos y modo explícito `p_busqueda_parcial` en los 4 dominios (Unidades, Titulares, Fallecidos y Relevamiento Histórico C1–C3).
13. [`etapa_4_7_auditoria_inconsistencias_usuarios.sql`](etapa_4_7_auditoria_inconsistencias_usuarios.sql): Auditoría General, Revisión de Inconsistencias ETL y Gestión de Usuarios (**Etapa 4.7**):
    - Nueva tabla append-only `inconsistencias_historial` (19.ª tabla con RLS InitPlan, privilegios `SELECT`/`INSERT` sin `UPDATE`/`DELETE`, trigger de inmutabilidad y trigger `fn_auditar_cambios`), columnas aditivas `tipo_resolucion` y `accion_realizada` en `importaciones_inconsistencias`, eliminación de `pol_inconsistencias_delete_admin` y triggers anti-bypass/no-borrado sobre `importaciones_inconsistencias` y `usuarios_perfiles` (con protección atómica concurrente del último administrador activo).
    - RPCs de Auditoría General (`obtener_resumen_auditoria_general`, `buscar_auditoria_operaciones`, `obtener_detalle_auditoria`, `sanitizar_jsonb_auditoria`), Inconsistencias (`obtener_resumen_inconsistencias`, `buscar_inconsistencias_admin`, `obtener_detalle_inconsistencia`, `pasar_inconsistencia_a_revision`, `resolver_inconsistencia` con validación verificable real, `reabrir_inconsistencia`), Usuarios (`listar_usuarios_administracion`, `listar_cuentas_auth_sin_perfil`, `vincular_perfil_usuario_auth`, `administrar_perfil_usuario`) y actualización de `obtener_resumen_inicio_ar`.
14. [`seed_test.sql`](seed_test.sql): Datos **100 % ficticios y anonimizados** para pruebas locales y validación automática. **No ejecutar nunca en producción.**

## Orden de ejecución en Supabase (SQL Editor o Supabase CLI)

```bash
# 1. Crear esquema relacional, funciones, triggers y vistas
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/schema.sql

# 2. Aplicar políticas Row Level Security (RLS con InitPlan)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/rls_policies.sql

# 3. Configurar bucket privado y políticas de Storage
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/storage_policies.sql

# 4. Aplicar funciones SECURITY INVOKER de Etapa 4.2 / 4.2.1
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_2_funciones.sql

# 5. Aplicar migración aditiva y funciones SECURITY INVOKER de Etapa 4.3
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_3_funciones.sql

# 6. Aplicar migración aditiva y funciones SECURITY INVOKER de Etapa 4.4
# Nota: si el cliente SQL agrupa el archivo en una única transacción, ejecutar
# primero los 3 ALTER TYPE public.enum_tipo_renovacion ADD VALUE IF NOT EXISTS
# en sentencias separadas (autocommit) antes del resto del script.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_4_funciones.sql

# 7. Aplicar adecuación normativa persistente de Etapa 4.4.1 (Ord. N.º 2699/25 Art. 41)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_4_1_normativa.sql

# 8. Aplicar corrección de Configuración Normativa y asignación de grupos de Etapa 4.4.2
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_4_2_normativa_y_grupos.sql

# 9. Aplicar diferenciación de filtros y búsqueda numérica exacta de Etapa 4.4.3
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_4_3_filtros_y_numeracion.sql

# 10. Aplicar módulo de Relevamiento Histórico y Gestión de Fotografías de Etapa 4.5
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_5_relevamiento_y_fotografias.sql

# 11. Aplicar corrección dinámica de revisión y endurecimiento de Storage de Etapa 4.5.1
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_5_1_revision_y_seguridad_storage.sql

# 12. Aplicar Página de Inicio y Buscador General Unificado de Etapa 4.6
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_6_inicio_y_buscador.sql

# 13. Aplicar Auditoría General, Inconsistencias ETL y Gestión de Usuarios de Etapa 4.7
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/etapa_4_7_auditoria_inconsistencias_usuarios.sql

# 14. (SOLO EN ENTORNOS DE PRUEBA / LOCAL) Cargar datos ficticios
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/seed_test.sql
```

## Principios de diseño aplicados

- **Identidad estable:** Cada entidad usa UUID interno independiente de la numeración física (`numero_original` como `text` para conservar alfanuméricos como `12A`, `12B`).
- **No pérdida de datos:** Se preservan valores originales (`categoria_original`, `regimen_original`, `fecha_vencimiento_original`, `texto_original_celda`, `datos_origen_jsonb`) y trazabilidad hasta planilla/hoja/fila/columna.
- **Separación conceptual:** Capacidad física, fallecidos alojados, disponibilidad administrativa, titularidad y vencimientos están desacoplados; nunca se infiere disponibilidad, capacidad ni perpetuidad por ausencia de datos.
- **Trazabilidad inviolable:** `movimientos_fallecidos`, `concesiones_renovaciones` y `auditoria_operaciones` son append-only (sin `UPDATE`/`DELETE` por ningún rol); las rectificaciones administrativas registran asientos compensatorios inmutables.
- **Sin secretos ni datos reales:** Ningún archivo en `database/` contiene datos personales reales ni claves de acceso.
