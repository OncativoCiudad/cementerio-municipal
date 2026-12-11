# Diagrama y Diccionario de la Base de Datos — Cementerio Municipal de Oncativo

Modelo relacional normalizado diseñado para **PostgreSQL 15+ en Supabase** (16 tablas, 2 vistas operativas, 1 función RPC transaccional y auditoría inviolable mediante triggers).

---

## 1. Diagrama Entidad-Relación (ERD)

```mermaid
erDiagram
    AUTH_USERS {
        uuid id PK
        text email
    }

    USUARIOS_PERFILES {
        uuid id PK
        text email UK
        text nombre_completo
        enum rol
        boolean activo
    }

    SECTORES {
        uuid id PK
        text codigo UK
        text nombre
        enum tipo_sector
        boolean activo
    }

    GRUPOS_GALERIAS {
        uuid id PK
        text codigo UK
        text numero_grupo
        text nombre
        uuid sector_id FK
        text planta_nivel
    }

    UNIDADES_FUNERARIAS {
        uuid id PK
        text codigo_interno UK
        text numero_original
        enum categoria_normalizada
        text categoria_original
        uuid sector_id FK
        uuid grupo_id FK
        text zona_original
        text calle_original
        text fila_original
        text nivel_planta
        int capacidad_fisica
        boolean capacidad_verificada
        enum estado_disponibilidad
        uuid importacion_lote_id FK
        text origen_planilla
        int origen_fila
    }

    TITULARES {
        uuid id PK
        text nombre_completo
        enum tipo_persona
        text dni_cuit UK
        text telefono_principal
        text telefono_original
        text email
        text direccion
        text codigo_postal
    }

    UNIDAD_TITULARES {
        uuid id PK
        uuid unidad_id FK
        uuid titular_id FK
        enum rol_titularidad
        boolean es_vigente
        date fecha_inicio
        date fecha_fin
    }

    FALLECIDOS {
        uuid id PK
        text nombre_completo
        text texto_original_celda
        text dni UK
        date fecha_defuncion
        text acta_folio
        enum tipo_restos
    }

    OCUPACIONES_FALLECIDOS {
        uuid id PK
        uuid fallecido_id FK
        uuid unidad_id FK
        int posicion_orden
        date fecha_ingreso
        date fecha_egreso
        boolean activa
    }

    MOVIMIENTOS_FALLECIDOS {
        uuid id PK
        uuid fallecido_id FK
        enum tipo_movimiento
        uuid unidad_origen_id FK
        uuid unidad_destino_id FK
        text destino_externo
        timestamptz fecha_movimiento
        uuid operador_id FK
    }

    CONCESIONES_ALQUILERES {
        uuid id PK
        uuid unidad_id FK
        enum regimen_normalizado
        text regimen_original
        date fecha_inicio
        date fecha_vencimiento
        text fecha_vencimiento_original
        boolean fecha_vencimiento_valida
        boolean es_vigente
        enum estado_administrativo
    }

    CONCESIONES_RENOVACIONES {
        uuid id PK
        uuid concesion_id FK
        enum tipo_evento
        date fecha_tramite
        date fecha_vencimiento_anterior
        date fecha_vencimiento_nueva
        uuid registrado_por FK
    }

    RELEVAMIENTO_HISTORICO {
        uuid id PK
        uuid sector_id FK
        text sector_codigo
        text id_historico
        text fila_original
        text calle_original
        text familia_titular_historico
        enum estado_conservacion_normalizado
        uuid unidad_funeraria_id FK
        boolean vinculo_unidad_verificado
    }

    FOTOGRAFIAS {
        uuid id PK
        uuid relevamiento_historico_id FK
        uuid unidad_funeraria_id FK
        text storage_bucket
        text storage_path_original UK
        text storage_path_miniatura
        text sha256
        boolean es_principal
        enum estado_archivo
    }

    IMPORTACIONES_LOTES {
        uuid id PK
        text codigo_lote UK
        text fuente_nombre
        text hash_archivo_sha256
        enum estado
        jsonb metadatos_control
        uuid ejecutado_por FK
    }

    IMPORTACIONES_INCONSISTENCIAS {
        uuid id PK
        uuid importacion_lote_id FK
        text origen_planilla
        int origen_fila
        enum tipo_inconsistencia
        text severidad
        enum estado_revision
    }

    AUDITORIA_OPERACIONES {
        bigint id PK
        timestamptz fecha_hora
        uuid usuario_id
        text tabla_afectada
        text operacion
        text registro_id
        jsonb datos_anteriores
        jsonb datos_nuevos
    }

    AUTH_USERS ||--|| USUARIOS_PERFILES : "perfil 1:1"
    SECTORES ||--o{ GRUPOS_GALERIAS : "contiene"
    SECTORES ||--o{ UNIDADES_FUNERARIAS : "ubica (opcional)"
    GRUPOS_GALERIAS ||--o{ UNIDADES_FUNERARIAS : "agrupa (nicheras)"
    UNIDADES_FUNERARIAS ||--o{ UNIDAD_TITULARES : "tiene historial"
    TITULARES ||--o{ UNIDAD_TITULARES : "titulariza N:M"
    UNIDADES_FUNERARIAS ||--o{ OCUPACIONES_FALLECIDOS : "aloja"
    FALLECIDOS ||--o{ OCUPACIONES_FALLECIDOS : "ubicaciones (1 activa)"
    FALLECIDOS ||--o{ MOVIMIENTOS_FALLECIDOS : "registra"
    UNIDADES_FUNERARIAS ||--o{ MOVIMIENTOS_FALLECIDOS : "origen/destino"
    UNIDADES_FUNERARIAS ||--o{ CONCESIONES_ALQUILERES : "regimen/alquiler"
    CONCESIONES_ALQUILERES ||--o{ CONCESIONES_RENOVACIONES : "renovaciones"
    SECTORES ||--o{ RELEVAMIENTO_HISTORICO : "sector C1/C2/C3"
    UNIDADES_FUNERARIAS ||--o{ RELEVAMIENTO_HISTORICO : "vinculo opcional"
    RELEVAMIENTO_HISTORICO ||--o{ FOTOGRAFIAS : "fotos 1:N"
    UNIDADES_FUNERARIAS ||--o{ FOTOGRAFIAS : "fotos futuras 1:N"
    IMPORTACIONES_LOTES ||--o{ IMPORTACIONES_INCONSISTENCIAS : "anomalias"
    IMPORTACIONES_LOTES ||--o{ UNIDADES_FUNERARIAS : "trazabilidad"
    IMPORTACIONES_LOTES ||--o{ RELEVAMIENTO_HISTORICO : "trazabilidad"
```

---

## 2. Resumen de Tablas, Claves, Restricciones e Índices

| # | Tabla | Finalidad | Clave primaria | Claves foráneas principales | Restricciones e índices clave |
| :-: | :--- | :--- | :--- | :--- | :--- |
| 1 | `usuarios_perfiles` | Perfiles y roles (`administrador`, `operador`, `consulta`) | `id uuid` | `auth.users(id)` | `UNIQUE(email)`, índice `(rol, activo)` |
| 2 | `sectores` | Sectores administrativos y patrimoniales | `id uuid` | — | `UNIQUE(codigo)` |
| 3 | `grupos_galerias` | Grupos/galerías de nicheras (incl. grupos 1..30) y plantas | `id uuid` | `sectores(id)` | `UNIQUE(codigo)`, `CHECK(planta_nivel)` |
| 4 | `unidades_funerarias` | Entidad central de panteones, nichos, nicheras, túmulos | `id uuid` | `sectores(id)`, `grupos_galerias(id)`, `importaciones_lotes(id)`, `usuarios_perfiles(id)` | `UNIQUE(codigo_interno)`, `UNIQUE(origen_planilla, origen_hoja, origen_fila)` parcial, GIN trigram en `numero_original`, `CHECK(capacidad_fisica >= 1)` |
| 5 | `titulares` | Personas/familias responsables (sin fusión automática) | `id uuid` | `importaciones_lotes(id)` | `UNIQUE(dni_cuit)` parcial no nulo, `UNIQUE(origen_*)` parcial, GIN trigram en `nombre_completo` |
| 6 | `unidad_titulares` | Relación N:M e historial de titularidad | `id uuid` | `unidades_funerarias(id)`, `titulares(id)` | `UNIQUE(unidad_id, titular_id, rol_titularidad) WHERE es_vigente`, `CHECK` fechas/vigencia |
| 7 | `fallecidos` | Registro nominal de fallecidos y texto original de celda | `id uuid` | `importaciones_lotes(id)` | `UNIQUE(dni)` parcial no nulo, `UNIQUE(origen_planilla, origen_hoja, origen_fila, origen_columna)` parcial, GIN trigram en `nombre_completo` |
| 8 | `ocupaciones_fallecidos` | Ubicación actual y ubicaciones anteriores de cada fallecido | `id uuid` | `fallecidos(id)`, `unidades_funerarias(id)` | **`UNIQUE(fallecido_id) WHERE activa = true`**, trigger `fn_validar_capacidad_unidad()` |
| 9 | `movimientos_fallecidos` | Historial inmutable de ingresos, traslados y exhumaciones | `id uuid` | `fallecidos(id)`, `unidades_funerarias(id)` ×2, `ocupaciones_fallecidos(id)` ×2, `usuarios_perfiles(id)` | `CHECK` coherencia origen/destino según `tipo_movimiento`; append-only |
| 10 | `concesiones_alquileres` | Régimen (perpetuo, alquilado, prestado, desconocido) y vencimiento | `id uuid` | `unidades_funerarias(id)`, `importaciones_lotes(id)` | **`UNIQUE(unidad_id) WHERE es_vigente = true`**, índice parcial en `fecha_vencimiento` |
| 11 | `concesiones_renovaciones` | Historial de renovaciones, prórrogas y regularizaciones | `id uuid` | `concesiones_alquileres(id)`, `usuarios_perfiles(id)` | `CHECK(fecha_vencimiento_nueva >= fecha_vencimiento_anterior)` |
| 12 | `relevamiento_historico` | Catálogo patrimonial independiente C1/C2/C3 | `id uuid` | `sectores(id)`, `unidades_funerarias(id)` *(opcional)*, `importaciones_lotes(id)` | **`UNIQUE(sector_codigo, id_historico)`**, GIN trigram en familia y placas |
| 13 | `fotografias` | Catálogo de fotos en Storage privado (originales + miniaturas) | `id uuid` | `relevamiento_historico(id)` *(opc.)*, `unidades_funerarias(id)` *(opc.)*, `usuarios_perfiles(id)` | `UNIQUE(storage_path_original)`, `CHECK` al menos 1 destino, índice no único en `sha256` |
| 14 | `auditoria_operaciones` | Bitácora inviolable de operaciones de base de datos | `id bigint` | — *(referencia blanda `usuario_id`)* | Trigger `BEFORE UPDATE OR DELETE` bloquea toda alteración; triggers `AFTER I/U/D` en 15 tablas |
| 15 | `importaciones_lotes` | Control de lotes ETL + metadatos de hojas `CONTROL` | `id uuid` | `usuarios_perfiles(id)` | `UNIQUE(codigo_lote)`, `metadatos_control jsonb` |
| 16 | `importaciones_inconsistencias` | Cola auditable de datos ambiguos, fechas inválidas y anomalías | `id uuid` | `importaciones_lotes(id)`, `usuarios_perfiles(id)` | Índice `(estado_revision, tipo_inconsistencia)` |

## 3. Vistas y Funciones de Negocio

- **`v_unidades_resumen_ocupacion`** (`security_invoker = true`): calcula en vivo `fallecidos_activos`, `lugares_restantes_estimados`, `estado_vencimiento_calculado` y `dias_hasta_vencimiento` sin almacenar contadores desincronizables.
- **`v_fallecidos_ubicacion_actual`** (`security_invoker = true`): devuelve la ubicación actual de cada fallecido o su estado de egreso.
- **`registrar_movimiento_fallecido(...)`**: función transaccional ACID con bloqueo `FOR UPDATE` que garantiza consistencia entre cierre de ocupación origen, validación de capacidad en destino, apertura de nueva ocupación e inserción en `movimientos_fallecidos`.
