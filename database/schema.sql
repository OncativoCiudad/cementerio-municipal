-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — ESQUEMA DEFINITIVO (PostgreSQL / Supabase)
-- Etapa 2: Diseño relacional normalizado, integridad referencial, transacciones
--          y auditoría inviolable del lado de la base de datos.
--
-- NOTA: No contiene datos reales ni credenciales. Diseñado para PostgreSQL 15+
--       en Supabase (con compatibilidad para pruebas locales en PostgreSQL).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. EXTENSIONES NECESARIAS
-- ----------------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- ----------------------------------------------------------------------------
-- 2. TIPOS ENUMERADOS (DOMINIOS CONTROLADOS)
-- ----------------------------------------------------------------------------
DO $$ BEGIN
    CREATE TYPE public.enum_rol_usuario AS ENUM ('administrador', 'operador', 'consulta');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_tipo_sector AS ENUM ('administrativo', 'historico', 'mixto');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_categoria_unidad AS ENUM (
        'panteon',
        'nicho',
        'nichera',
        'tumulo',
        'parcela',
        'otra',
        'sin_especificar'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_estado_disponibilidad AS ENUM (
        'disponible',
        'ocupada_parcial',
        'ocupada_completa',
        'reservada',
        'en_mantenimiento',
        'clausurada',
        'pendiente_relevamiento',
        'desconocido'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_tipo_persona AS ENUM ('fisica', 'familia', 'juridica', 'desconocido');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_rol_titularidad AS ENUM (
        'titular_principal',
        'cotitular',
        'responsable_contacto',
        'heredero',
        'historico'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_tipo_restos AS ENUM (
        'ataud',
        'urna_cenizas',
        'restos_oseos',
        'reducido',
        'desconocido'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_tipo_movimiento AS ENUM (
        'ingreso_inicial',
        'traslado_interno',
        'traslado_externo',
        'exhumacion',
        'reduccion'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_regimen_concesion AS ENUM (
        'perpetuo',
        'alquilado',
        'prestado',
        'concesion_temporal',
        'otro',
        'desconocido'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_estado_concesion AS ENUM (
        'vigente',
        'proximo_vencer',
        'vencido',
        'perpetuo',
        'sin_fecha_definida',
        'dato_invalido',
        'finalizado',
        'pendiente_revision'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_tipo_renovacion AS ENUM (
        'renovacion',
        'prorroga',
        'cambio_regimen',
        'regularizacion'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_estado_conservacion AS ENUM (
        'muy_bueno',
        'bueno',
        'regular',
        'malo',
        'muy_malo',
        'deteriorado_herrumbrado',
        'destruido_ruinoso',
        'renovado',
        'sin_especificar'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_estado_fotografia AS ENUM (
        'disponible',
        'pendiente_carga',
        'duplicado_contenido_en_revision',
        'enlace_roto',
        'archivada'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_estado_importacion AS ENUM (
        'en_proceso',
        'completado',
        'completado_con_observaciones',
        'fallido',
        'revertido'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_tipo_inconsistencia AS ENUM (
        'numero_repetido',
        'numero_vacio',
        'categoria_ambigua',
        'regimen_ambiguo',
        'fecha_invalida',
        'encabezado_incrustado',
        'fallecido_texto_ambiguo',
        'columna_sin_encabezado',
        'foto_faltante',
        'foto_contenido_duplicado',
        'otro'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    CREATE TYPE public.enum_estado_revision AS ENUM (
        'pendiente',
        'en_revision',
        'resuelta',
        'descartada'
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ----------------------------------------------------------------------------
-- 3. FUNCIONES UTILITARIAS DE TIEMPO Y USUARIO ACTUAL
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. TABLAS DE SEGURIDAD, USUARIOS Y TRAZABILIDAD DE IMPORTACIONES
-- ----------------------------------------------------------------------------

-- 4.1 Perfiles de usuario vinculados 1:1 con Supabase Auth (auth.users)
CREATE TABLE IF NOT EXISTS public.usuarios_perfiles (
    id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE RESTRICT,
    email text NOT NULL UNIQUE,
    nombre_completo text NOT NULL,
    rol public.enum_rol_usuario NOT NULL DEFAULT 'consulta',
    activo boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_usuarios_email_no_vacio CHECK (btrim(email) <> ''),
    CONSTRAINT chk_usuarios_nombre_no_vacio CHECK (btrim(nombre_completo) <> '')
);

CREATE INDEX IF NOT EXISTS idx_usuarios_perfiles_rol_activo
    ON public.usuarios_perfiles (rol, activo);

-- 4.2 Registro de lotes de importación ETL (incluye metadatos de hojas CONTROL)
CREATE TABLE IF NOT EXISTS public.importaciones_lotes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo_lote text NOT NULL UNIQUE,
    fuente_nombre text NOT NULL,
    fuente_hoja text NOT NULL,
    hash_archivo_sha256 text NOT NULL,
    estado public.enum_estado_importacion NOT NULL DEFAULT 'en_proceso',
    total_filas_leidas integer NOT NULL DEFAULT 0 CHECK (total_filas_leidas >= 0),
    total_insertados integer NOT NULL DEFAULT 0 CHECK (total_insertados >= 0),
    total_actualizados integer NOT NULL DEFAULT 0 CHECK (total_actualizados >= 0),
    total_inconsistencias integer NOT NULL DEFAULT 0 CHECK (total_inconsistencias >= 0),
    metadatos_control jsonb NOT NULL DEFAULT '{}'::jsonb,
    ejecutado_por uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    iniciado_at timestamptz NOT NULL DEFAULT now(),
    finalizado_at timestamptz NULL,
    observaciones text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_importaciones_fechas CHECK (finalizado_at IS NULL OR finalizado_at >= iniciado_at)
);

-- ----------------------------------------------------------------------------
-- 5. ESTRUCTURA ESPACIAL DEL CEMENTERIO (SECTORES Y GRUPOS/GALERÍAS)
-- ----------------------------------------------------------------------------

-- 5.1 Sectores del cementerio (administrativos y patrimoniales)
CREATE TABLE IF NOT EXISTS public.sectores (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo text NOT NULL UNIQUE,
    nombre text NOT NULL,
    tipo_sector public.enum_tipo_sector NOT NULL,
    descripcion text NULL,
    activo boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_sectores_codigo_no_vacio CHECK (btrim(codigo) <> '')
);

-- 5.2 Grupos y galerías (incluye los 30 grupos reales de nicheras y plantas)
CREATE TABLE IF NOT EXISTS public.grupos_galerias (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo text NOT NULL UNIQUE,
    numero_grupo text NULL,
    nombre text NOT NULL,
    sector_id uuid NULL REFERENCES public.sectores(id) ON DELETE RESTRICT,
    planta_nivel text NOT NULL DEFAULT 'desconocido',
    referencia_mapa_svg text NULL,
    observaciones text NULL,
    activo boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_grupos_planta CHECK (
        planta_nivel IN ('unica', 'planta_baja', 'planta_alta', 'desconocido')
    )
);

CREATE INDEX IF NOT EXISTS idx_grupos_galerias_sector ON public.grupos_galerias (sector_id);
CREATE INDEX IF NOT EXISTS idx_grupos_galerias_numero ON public.grupos_galerias (numero_grupo);

-- ----------------------------------------------------------------------------
-- 6. UNIDADES FUNERARIAS (ENTIDAD CENTRAL ADMINISTRATIVA)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.unidades_funerarias (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo_interno text NULL UNIQUE,
    -- Número físico como TEXTO para admitir alfanuméricos reales (ej. 12A, 12B, 45 C)
    numero_original text NULL,
    categoria_normalizada public.enum_categoria_unidad NOT NULL DEFAULT 'sin_especificar',
    categoria_original text NULL,
    -- Ubicación física verificable (sin asignaciones automáticas no respaldadas)
    sector_id uuid NULL REFERENCES public.sectores(id) ON DELETE RESTRICT,
    grupo_id uuid NULL REFERENCES public.grupos_galerias(id) ON DELETE RESTRICT,
    zona_original text NULL,
    grupo_original text NULL,
    calle_original text NULL,
    fila_original text NULL,
    nivel_planta text NULL,
    -- Capacidad física y disponibilidad administrativa separadas conceptualmente
    capacidad_fisica integer NULL,
    capacidad_verificada boolean NOT NULL DEFAULT false,
    estado_disponibilidad public.enum_estado_disponibilidad NOT NULL DEFAULT 'pendiente_relevamiento',
    -- Observaciones y preservación fiel del registro de origen
    observaciones text NULL,
    dato_col_extra_original text NULL,
    datos_origen_jsonb jsonb NOT NULL DEFAULT '{}'::jsonb,
    -- Trazabilidad ETL idempotente
    importacion_lote_id uuid NULL REFERENCES public.importaciones_lotes(id) ON DELETE RESTRICT,
    origen_planilla text NULL,
    origen_hoja text NULL,
    origen_fila integer NULL,
    requiere_revision boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    updated_by uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    CONSTRAINT chk_unidades_capacidad CHECK (capacidad_fisica IS NULL OR capacidad_fisica >= 1),
    CONSTRAINT chk_unidades_origen_fila CHECK (origen_fila IS NULL OR origen_fila >= 1)
);

-- Unicidad idempotente por origen (permite re-importar sin duplicar y sin prohibir números físicos repetidos)
CREATE UNIQUE INDEX IF NOT EXISTS uq_unidades_trazabilidad_origen
    ON public.unidades_funerarias (origen_planilla, origen_hoja, origen_fila)
    WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL AND origen_fila IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_unidades_numero_original ON public.unidades_funerarias (numero_original);
CREATE INDEX IF NOT EXISTS idx_unidades_numero_trgm ON public.unidades_funerarias USING gin (numero_original gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_unidades_categoria ON public.unidades_funerarias (categoria_normalizada);
CREATE INDEX IF NOT EXISTS idx_unidades_sector ON public.unidades_funerarias (sector_id);
CREATE INDEX IF NOT EXISTS idx_unidades_grupo ON public.unidades_funerarias (grupo_id);
CREATE INDEX IF NOT EXISTS idx_unidades_disponibilidad ON public.unidades_funerarias (estado_disponibilidad);
CREATE INDEX IF NOT EXISTS idx_unidades_requiere_revision ON public.unidades_funerarias (requiere_revision) WHERE requiere_revision = true;

-- ----------------------------------------------------------------------------
-- 7. TITULARES, RESPONSABLES Y RELACIÓN HISTÓRICA CON UNIDADES (N:M)
-- ----------------------------------------------------------------------------

-- 7.1 Titulares (NO fusiona personas automáticamente solo por coincidencia de nombre)
CREATE TABLE IF NOT EXISTS public.titulares (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    nombre_completo text NOT NULL,
    tipo_persona public.enum_tipo_persona NOT NULL DEFAULT 'desconocido',
    dni_cuit text NULL,
    telefono_principal text NULL,
    telefono_original text NULL,
    telefono_secundario text NULL,
    email text NULL,
    direccion text NULL,
    codigo_postal text NULL,
    observaciones text NULL,
    requiere_revision boolean NOT NULL DEFAULT false,
    importacion_lote_id uuid NULL REFERENCES public.importaciones_lotes(id) ON DELETE RESTRICT,
    origen_planilla text NULL,
    origen_hoja text NULL,
    origen_fila integer NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_titulares_nombre_no_vacio CHECK (btrim(nombre_completo) <> '')
);

-- Solo se exige unicidad cuando existe DNI/CUIT verificado y no vacío
CREATE UNIQUE INDEX IF NOT EXISTS uq_titulares_dni_cuit
    ON public.titulares (btrim(dni_cuit))
    WHERE dni_cuit IS NOT NULL AND btrim(dni_cuit) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_titulares_trazabilidad_origen
    ON public.titulares (origen_planilla, origen_hoja, origen_fila)
    WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL AND origen_fila IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_titulares_nombre_trgm
    ON public.titulares USING gin (nombre_completo gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_titulares_telefono
    ON public.titulares (telefono_principal);

-- 7.2 Relación N:M entre unidades funerarias y titulares (con historial de cambios)
CREATE TABLE IF NOT EXISTS public.unidad_titulares (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    unidad_id uuid NOT NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    titular_id uuid NOT NULL REFERENCES public.titulares(id) ON DELETE RESTRICT,
    rol_titularidad public.enum_rol_titularidad NOT NULL DEFAULT 'titular_principal',
    es_vigente boolean NOT NULL DEFAULT true,
    fecha_inicio date NULL,
    fecha_fin date NULL,
    motivo_cambio text NULL,
    documento_respaldo text NULL,
    observaciones text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_unidad_titulares_fechas CHECK (
        fecha_fin IS NULL OR fecha_inicio IS NULL OR fecha_fin >= fecha_inicio
    ),
    CONSTRAINT chk_unidad_titulares_vigencia CHECK (
        (es_vigente = true AND fecha_fin IS NULL) OR (es_vigente = false)
    )
);

CREATE INDEX IF NOT EXISTS idx_unidad_titulares_unidad ON public.unidad_titulares (unidad_id, es_vigente);
CREATE INDEX IF NOT EXISTS idx_unidad_titulares_titular ON public.unidad_titulares (titular_id, es_vigente);

-- Evitar duplicar exactamente el mismo vínculo activo unidad-titular-rol
CREATE UNIQUE INDEX IF NOT EXISTS uq_unidad_titular_rol_vigente
    ON public.unidad_titulares (unidad_id, titular_id, rol_titularidad)
    WHERE es_vigente = true;

-- ----------------------------------------------------------------------------
-- 8. FALLECIDOS, OCUPACIONES Y MOVIMIENTOS TRANSACCIONALES
-- ----------------------------------------------------------------------------

-- 8.1 Fallecidos (conserva texto original cuando haya ambigüedad de separación)
CREATE TABLE IF NOT EXISTS public.fallecidos (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    nombre_completo text NOT NULL,
    texto_original_celda text NULL,
    dni text NULL,
    fecha_defuncion date NULL,
    fecha_defuncion_original text NULL,
    acta_folio text NULL,
    tipo_restos public.enum_tipo_restos NOT NULL DEFAULT 'desconocido',
    observaciones text NULL,
    requiere_revision boolean NOT NULL DEFAULT false,
    importacion_lote_id uuid NULL REFERENCES public.importaciones_lotes(id) ON DELETE RESTRICT,
    origen_planilla text NULL,
    origen_hoja text NULL,
    origen_fila integer NULL,
    origen_columna text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_fallecidos_nombre_no_vacio CHECK (btrim(nombre_completo) <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_fallecidos_dni
    ON public.fallecidos (btrim(dni))
    WHERE dni IS NOT NULL AND btrim(dni) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_fallecidos_trazabilidad_origen
    ON public.fallecidos (origen_planilla, origen_hoja, origen_fila, origen_columna)
    WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL
      AND origen_fila IS NOT NULL AND origen_columna IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fallecidos_nombre_trgm
    ON public.fallecidos USING gin (nombre_completo gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_fallecidos_requiere_revision
    ON public.fallecidos (requiere_revision) WHERE requiere_revision = true;

-- 8.2 Ocupaciones y ubicaciones históricas/actuales de cada fallecido
CREATE TABLE IF NOT EXISTS public.ocupaciones_fallecidos (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    fallecido_id uuid NOT NULL REFERENCES public.fallecidos(id) ON DELETE RESTRICT,
    unidad_id uuid NOT NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    posicion_orden integer NULL CHECK (posicion_orden IS NULL OR posicion_orden >= 1),
    fecha_ingreso date NULL,
    fecha_ingreso_original text NULL,
    fecha_egreso date NULL,
    activa boolean NOT NULL DEFAULT true,
    motivo_egreso text NULL,
    observaciones text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_ocupaciones_fechas CHECK (
        fecha_egreso IS NULL OR fecha_ingreso IS NULL OR fecha_egreso >= fecha_ingreso
    ),
    CONSTRAINT chk_ocupaciones_estado CHECK (
        (activa = true AND fecha_egreso IS NULL) OR (activa = false)
    )
);

-- Un fallecido NO puede figurar alojado activamente en dos unidades simultáneamente
CREATE UNIQUE INDEX IF NOT EXISTS uq_fallecido_ocupacion_activa
    ON public.ocupaciones_fallecidos (fallecido_id)
    WHERE activa = true;

CREATE INDEX IF NOT EXISTS idx_ocupaciones_unidad_activa
    ON public.ocupaciones_fallecidos (unidad_id, activa);
CREATE INDEX IF NOT EXISTS idx_ocupaciones_fallecido
    ON public.ocupaciones_fallecidos (fallecido_id);

-- Trigger de protección de capacidad: NUNCA aumenta automáticamente capacidad_fisica.
-- Si la unidad tiene capacidad_fisica verificada, impide excederla en altas operativas.
CREATE OR REPLACE FUNCTION public.fn_validar_capacidad_unidad()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_cap integer;
    v_verificada boolean;
    v_ocupados integer;
BEGIN
    IF NEW.activa IS TRUE THEN
        SELECT capacidad_fisica, capacidad_verificada
          INTO v_cap, v_verificada
          FROM public.unidades_funerarias
         WHERE id = NEW.unidad_id
           FOR UPDATE;

        IF v_cap IS NOT NULL AND v_verificada IS TRUE THEN
            SELECT count(*)
              INTO v_ocupados
              FROM public.ocupaciones_fallecidos
             WHERE unidad_id = NEW.unidad_id
               AND activa = true
               AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);

            IF v_ocupados >= v_cap THEN
                RAISE EXCEPTION 'Capacidad física verificada excedida para la unidad % (% ocupados de %)',
                    NEW.unidad_id, v_ocupados, v_cap
                    USING ERRCODE = 'check_violation';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validar_capacidad_unidad ON public.ocupaciones_fallecidos;
CREATE TRIGGER trg_validar_capacidad_unidad
    BEFORE INSERT OR UPDATE OF unidad_id, activa ON public.ocupaciones_fallecidos
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_validar_capacidad_unidad();

-- 8.3 Historial de movimientos de fallecidos (ingresos, traslados, exhumaciones)
CREATE TABLE IF NOT EXISTS public.movimientos_fallecidos (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    fallecido_id uuid NOT NULL REFERENCES public.fallecidos(id) ON DELETE RESTRICT,
    tipo_movimiento public.enum_tipo_movimiento NOT NULL,
    unidad_origen_id uuid NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    unidad_destino_id uuid NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    destino_externo text NULL,
    fecha_movimiento timestamptz NOT NULL DEFAULT now(),
    ordenanza_autorizacion text NULL,
    motivo_observacion text NOT NULL,
    operador_id uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    ocupacion_origen_id uuid NULL REFERENCES public.ocupaciones_fallecidos(id) ON DELETE RESTRICT,
    ocupacion_destino_id uuid NULL REFERENCES public.ocupaciones_fallecidos(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_movimientos_reglas_origen_destino CHECK (
        (tipo_movimiento = 'ingreso_inicial' AND unidad_origen_id IS NULL AND unidad_destino_id IS NOT NULL)
        OR (tipo_movimiento = 'traslado_interno' AND unidad_origen_id IS NOT NULL AND unidad_destino_id IS NOT NULL AND unidad_origen_id <> unidad_destino_id)
        OR (tipo_movimiento IN ('traslado_externo', 'exhumacion') AND unidad_origen_id IS NOT NULL AND unidad_destino_id IS NULL)
        OR (tipo_movimiento = 'reduccion' AND unidad_origen_id IS NOT NULL)
    ),
    CONSTRAINT chk_movimientos_motivo_no_vacio CHECK (btrim(motivo_observacion) <> '')
);

CREATE INDEX IF NOT EXISTS idx_movimientos_fallecido ON public.movimientos_fallecidos (fallecido_id, fecha_movimiento DESC);
CREATE INDEX IF NOT EXISTS idx_movimientos_fecha ON public.movimientos_fallecidos (fecha_movimiento DESC);
CREATE INDEX IF NOT EXISTS idx_movimientos_tipo ON public.movimientos_fallecidos (tipo_movimiento);

-- ----------------------------------------------------------------------------
-- 9. ALQUILERES, CONCESIONES Y RENOVACIONES (SIN MONTOS INVENTADOS)
-- ----------------------------------------------------------------------------

-- 9.1 Concesiones y alquileres (con historial por unidad)
CREATE TABLE IF NOT EXISTS public.concesiones_alquileres (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    unidad_id uuid NOT NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    regimen_normalizado public.enum_regimen_concesion NOT NULL DEFAULT 'desconocido',
    regimen_original text NULL,
    fecha_inicio date NULL,
    fecha_vencimiento date NULL,
    fecha_vencimiento_original text NULL,
    fecha_vencimiento_valida boolean NOT NULL DEFAULT true,
    es_vigente boolean NOT NULL DEFAULT true,
    estado_administrativo public.enum_estado_concesion NOT NULL DEFAULT 'pendiente_revision',
    numero_expediente text NULL,
    observaciones text NULL,
    requiere_revision boolean NOT NULL DEFAULT false,
    importacion_lote_id uuid NULL REFERENCES public.importaciones_lotes(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_concesiones_fechas CHECK (
        fecha_vencimiento IS NULL OR fecha_inicio IS NULL OR fecha_vencimiento >= fecha_inicio
    )
);

-- Solo una concesión vigente por unidad funeraria
CREATE UNIQUE INDEX IF NOT EXISTS uq_unidad_concesion_vigente
    ON public.concesiones_alquileres (unidad_id)
    WHERE es_vigente = true;

CREATE INDEX IF NOT EXISTS idx_concesiones_unidad ON public.concesiones_alquileres (unidad_id);
CREATE INDEX IF NOT EXISTS idx_concesiones_regimen ON public.concesiones_alquileres (regimen_normalizado);
CREATE INDEX IF NOT EXISTS idx_concesiones_vencimiento ON public.concesiones_alquileres (fecha_vencimiento) WHERE es_vigente = true;

-- 9.2 Historial de renovaciones, prórrogas y cambios de régimen
CREATE TABLE IF NOT EXISTS public.concesiones_renovaciones (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    concesion_id uuid NOT NULL REFERENCES public.concesiones_alquileres(id) ON DELETE RESTRICT,
    tipo_evento public.enum_tipo_renovacion NOT NULL,
    fecha_tramite date NOT NULL DEFAULT CURRENT_DATE,
    fecha_vencimiento_anterior date NULL,
    fecha_vencimiento_nueva date NULL,
    numero_expediente_recibo text NULL,
    observaciones text NULL,
    registrado_por uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_renovaciones_fechas CHECK (
        fecha_vencimiento_nueva IS NULL
        OR fecha_vencimiento_anterior IS NULL
        OR fecha_vencimiento_nueva >= fecha_vencimiento_anterior
    )
);

CREATE INDEX IF NOT EXISTS idx_renovaciones_concesion
    ON public.concesiones_renovaciones (concesion_id, fecha_tramite DESC);

-- ----------------------------------------------------------------------------
-- 10. RELEVAMIENTO HISTÓRICO PATRIMONIAL Y FOTOGRAFÍAS
-- ----------------------------------------------------------------------------

-- 10.1 Fichas patrimoniales independientes (368 registros en C1, C2 y C3)
CREATE TABLE IF NOT EXISTS public.relevamiento_historico (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sector_id uuid NULL REFERENCES public.sectores(id) ON DELETE RESTRICT,
    sector_codigo text NOT NULL,
    id_historico text NOT NULL,
    fila_original text NULL,
    calle_original text NULL,
    denominacion_original text NULL,
    tipo_estructura_estilo text NULL,
    familia_titular_historico text NULL,
    fechas_registradas text NULL,
    placas_transcripcion text NULL,
    estado_conservacion_normalizado public.enum_estado_conservacion NOT NULL DEFAULT 'sin_especificar',
    estado_conservacion_original text NULL,
    foto_referencia_original text NULL,
    observaciones text NULL,
    -- Vínculo opcional con el padrón administrativo (NO asignar automáticamente)
    unidad_funeraria_id uuid NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    vinculo_unidad_verificado boolean NOT NULL DEFAULT false,
    requiere_revision boolean NOT NULL DEFAULT false,
    importacion_lote_id uuid NULL REFERENCES public.importaciones_lotes(id) ON DELETE RESTRICT,
    origen_planilla text NULL,
    origen_hoja text NULL,
    origen_fila integer NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    -- Clave compuesta obligatoria: resuelve los 102 IDs repetidos entre C1, C2 y C3
    CONSTRAINT uq_relevamiento_sector_id_historico UNIQUE (sector_codigo, id_historico),
    CONSTRAINT chk_relevamiento_sector_no_vacio CHECK (btrim(sector_codigo) <> ''),
    CONSTRAINT chk_relevamiento_id_no_vacio CHECK (btrim(id_historico) <> ''),
    CONSTRAINT chk_relevamiento_vinculo CHECK (
        vinculo_unidad_verificado = false OR unidad_funeraria_id IS NOT NULL
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_relevamiento_trazabilidad_origen
    ON public.relevamiento_historico (origen_planilla, origen_hoja, origen_fila)
    WHERE origen_planilla IS NOT NULL AND origen_hoja IS NOT NULL AND origen_fila IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_relevamiento_sector ON public.relevamiento_historico (sector_codigo);
CREATE INDEX IF NOT EXISTS idx_relevamiento_estado ON public.relevamiento_historico (estado_conservacion_normalizado);
CREATE INDEX IF NOT EXISTS idx_relevamiento_unidad ON public.relevamiento_historico (unidad_funeraria_id) WHERE unidad_funeraria_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relevamiento_familia_trgm ON public.relevamiento_historico USING gin (familia_titular_historico gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_relevamiento_placas_trgm ON public.relevamiento_historico USING gin (placas_transcripcion gin_trgm_ops);

-- 10.2 Fotografías en Supabase Storage privado (1:N por ficha o unidad; conserva duplicados y checksums)
CREATE TABLE IF NOT EXISTS public.fotografias (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    relevamiento_historico_id uuid NULL REFERENCES public.relevamiento_historico(id) ON DELETE RESTRICT,
    unidad_funeraria_id uuid NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    storage_bucket text NOT NULL DEFAULT 'cementerio-fotos',
    storage_path_original text NOT NULL UNIQUE,
    storage_path_miniatura text NULL,
    nombre_archivo_original text NOT NULL,
    mime_type text NOT NULL,
    tamano_bytes bigint NOT NULL CHECK (tamano_bytes > 0),
    sha256 text NOT NULL,
    ancho_px integer NULL CHECK (ancho_px IS NULL OR ancho_px > 0),
    alto_px integer NULL CHECK (alto_px IS NULL OR alto_px > 0),
    es_principal boolean NOT NULL DEFAULT false,
    orden integer NOT NULL DEFAULT 1 CHECK (orden >= 1),
    estado_archivo public.enum_estado_fotografia NOT NULL DEFAULT 'disponible',
    observaciones text NULL,
    subida_por uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT chk_fotografias_destino CHECK (
        relevamiento_historico_id IS NOT NULL OR unidad_funeraria_id IS NOT NULL
    )
);

-- Índice NO único en sha256: permite conservar los 3 pares idénticos de C1 sin fusionarlos
CREATE INDEX IF NOT EXISTS idx_fotografias_sha256 ON public.fotografias (sha256);
CREATE INDEX IF NOT EXISTS idx_fotografias_historico ON public.fotografias (relevamiento_historico_id, orden);
CREATE INDEX IF NOT EXISTS idx_fotografias_unidad ON public.fotografias (unidad_funeraria_id, orden);

-- ----------------------------------------------------------------------------
-- 11. AUDITORÍA INMUTABLE Y REGISTRO DE INCONSISTENCIAS ETL
-- ----------------------------------------------------------------------------

-- 11.1 Auditoría de operaciones del lado de la base de datos
CREATE TABLE IF NOT EXISTS public.auditoria_operaciones (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    fecha_hora timestamptz NOT NULL DEFAULT now(),
    usuario_id uuid NULL,
    usuario_email text NULL,
    usuario_rol text NULL,
    tabla_afectada text NOT NULL,
    operacion text NOT NULL CHECK (operacion IN ('INSERT', 'UPDATE', 'DELETE')),
    registro_id text NOT NULL,
    datos_anteriores jsonb NULL,
    datos_nuevos jsonb NULL,
    campos_modificados text[] NULL,
    contexto text NULL
);

CREATE INDEX IF NOT EXISTS idx_auditoria_fecha ON public.auditoria_operaciones (fecha_hora DESC);
CREATE INDEX IF NOT EXISTS idx_auditoria_tabla_reg ON public.auditoria_operaciones (tabla_afectada, registro_id);
CREATE INDEX IF NOT EXISTS idx_auditoria_usuario ON public.auditoria_operaciones (usuario_id, fecha_hora DESC);

-- Impedir UPDATE o DELETE sobre auditoria_operaciones a nivel de motor
CREATE OR REPLACE FUNCTION public.fn_bloquear_modificacion_auditoria()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Los registros de auditoria_operaciones son inmutables y no pueden modificarse ni eliminarse.'
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_auditoria_inmutable ON public.auditoria_operaciones;
CREATE TRIGGER trg_auditoria_inmutable
    BEFORE UPDATE OR DELETE ON public.auditoria_operaciones
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_bloquear_modificacion_auditoria();

-- Trigger genérico de auditoría (SECURITY DEFINER para insertar aunque el usuario no tenga INSERT directo)
CREATE OR REPLACE FUNCTION public.fn_auditar_cambios()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_uid uuid;
    v_email text;
    v_rol text;
    v_old jsonb;
    v_new jsonb;
    v_reg_id text;
    v_changed text[];
BEGIN
    BEGIN
        v_uid := auth.uid();
    EXCEPTION WHEN OTHERS THEN
        v_uid := NULL;
    END;

    IF v_uid IS NOT NULL THEN
        SELECT email, rol::text
          INTO v_email, v_rol
          FROM public.usuarios_perfiles
         WHERE id = v_uid;
    END IF;

    IF TG_OP = 'INSERT' THEN
        v_new := to_jsonb(NEW);
        v_reg_id := COALESCE(v_new->>'id', '(sin-id)');
    ELSIF TG_OP = 'UPDATE' THEN
        v_old := to_jsonb(OLD);
        v_new := to_jsonb(NEW);
        v_reg_id := COALESCE(v_new->>'id', v_old->>'id', '(sin-id)');
        SELECT array_agg(k)
          INTO v_changed
          FROM jsonb_object_keys(v_new) AS k
         WHERE (v_old->k) IS DISTINCT FROM (v_new->k);
        -- Si no cambió ningún campo real, evitar ruido innecesario
        IF v_changed IS NULL THEN
            RETURN NEW;
        END IF;
    ELSIF TG_OP = 'DELETE' THEN
        v_old := to_jsonb(OLD);
        v_reg_id := COALESCE(v_old->>'id', '(sin-id)');
    END IF;

    INSERT INTO public.auditoria_operaciones (
        usuario_id,
        usuario_email,
        usuario_rol,
        tabla_afectada,
        operacion,
        registro_id,
        datos_anteriores,
        datos_nuevos,
        campos_modificados,
        contexto
    ) VALUES (
        v_uid,
        COALESCE(v_email, current_user),
        COALESCE(v_rol, 'sistema'),
        TG_TABLE_NAME,
        TG_OP,
        v_reg_id,
        v_old,
        v_new,
        v_changed,
        current_setting('app.audit_context', true)
    );

    RETURN COALESCE(NEW, OLD);
END;
$$;

-- 11.2 Registro de inconsistencias y anomalías de importación/saneamiento
CREATE TABLE IF NOT EXISTS public.importaciones_inconsistencias (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    importacion_lote_id uuid NOT NULL REFERENCES public.importaciones_lotes(id) ON DELETE RESTRICT,
    origen_planilla text NOT NULL,
    origen_hoja text NOT NULL,
    origen_fila integer NULL,
    origen_columna text NULL,
    tipo_inconsistencia public.enum_tipo_inconsistencia NOT NULL,
    severidad text NOT NULL CHECK (severidad IN ('info', 'advertencia', 'error')),
    valor_original text NULL,
    descripcion text NOT NULL,
    tabla_destino text NULL,
    registro_destino_id uuid NULL,
    estado_revision public.enum_estado_revision NOT NULL DEFAULT 'pendiente',
    resuelto_por uuid NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    resuelto_at timestamptz NULL,
    notas_resolucion text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inconsistencias_lote ON public.importaciones_inconsistencias (importacion_lote_id);
CREATE INDEX IF NOT EXISTS idx_inconsistencias_estado ON public.importaciones_inconsistencias (estado_revision, tipo_inconsistencia);
CREATE INDEX IF NOT EXISTS idx_inconsistencias_registro ON public.importaciones_inconsistencias (tabla_destino, registro_destino_id);

-- ----------------------------------------------------------------------------
-- 12. FUNCIÓN TRANSACCIONAL PARA MOVIMIENTOS DE FALLECIDOS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.registrar_movimiento_fallecido(
    p_fallecido_id uuid,
    p_tipo_movimiento public.enum_tipo_movimiento,
    p_unidad_origen_id uuid,
    p_unidad_destino_id uuid,
    p_motivo_observacion text,
    p_destino_externo text DEFAULT NULL,
    p_ordenanza_autorizacion text DEFAULT NULL,
    p_fecha_movimiento timestamptz DEFAULT now()
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_uid uuid;
    v_rol public.enum_rol_usuario;
    v_activo boolean;
    v_ocup_origen_id uuid;
    v_ocup_destino_id uuid;
    v_mov_id uuid;
BEGIN
    -- Validación de autorización cuando se invoca desde sesión autenticada
    BEGIN
        v_uid := auth.uid();
    EXCEPTION WHEN OTHERS THEN
        v_uid := NULL;
    END;

    IF v_uid IS NOT NULL THEN
        SELECT rol, activo INTO v_rol, v_activo
          FROM public.usuarios_perfiles
         WHERE id = v_uid;

        IF NOT FOUND OR v_activo IS NOT TRUE OR v_rol NOT IN ('administrador', 'operador') THEN
            RAISE EXCEPTION 'Permiso denegado: solo administrador u operador activo puede registrar movimientos.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    ELSIF current_role IN ('anon', 'authenticated') THEN
        RAISE EXCEPTION 'Sesión no autenticada.' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Bloqueo del fallecido para evitar movimientos concurrentes simultáneos
    PERFORM 1 FROM public.fallecidos WHERE id = p_fallecido_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fallecido % no encontrado.', p_fallecido_id;
    END IF;

    IF p_tipo_movimiento = 'ingreso_inicial' THEN
        IF p_unidad_origen_id IS NOT NULL OR p_unidad_destino_id IS NULL THEN
            RAISE EXCEPTION 'Un ingreso_inicial requiere unidad_origen_id NULL y unidad_destino_id no NULL.';
        END IF;

        -- Verificar que no tenga ya una ocupación activa
        IF EXISTS (
            SELECT 1 FROM public.ocupaciones_fallecidos
             WHERE fallecido_id = p_fallecido_id AND activa = true
        ) THEN
            RAISE EXCEPTION 'El fallecido ya posee una ocupación activa; utilice traslado_interno.';
        END IF;

        INSERT INTO public.ocupaciones_fallecidos (
            fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
        ) VALUES (
            p_fallecido_id, p_unidad_destino_id, p_fecha_movimiento::date, true, p_motivo_observacion
        )
        RETURNING id INTO v_ocup_destino_id;

    ELSIF p_tipo_movimiento = 'traslado_interno' THEN
        IF p_unidad_origen_id IS NULL OR p_unidad_destino_id IS NULL OR p_unidad_origen_id = p_unidad_destino_id THEN
            RAISE EXCEPTION 'Un traslado_interno requiere origen y destino válidos y distintos.';
        END IF;

        SELECT id INTO v_ocup_origen_id
          FROM public.ocupaciones_fallecidos
         WHERE fallecido_id = p_fallecido_id
           AND unidad_id = p_unidad_origen_id
           AND activa = true
           FOR UPDATE;

        IF v_ocup_origen_id IS NULL THEN
            RAISE EXCEPTION 'El fallecido no tiene ocupación activa en la unidad origen %.', p_unidad_origen_id;
        END IF;

        UPDATE public.ocupaciones_fallecidos
           SET activa = false,
               fecha_egreso = p_fecha_movimiento::date,
               motivo_egreso = 'Traslado interno: ' || p_motivo_observacion
         WHERE id = v_ocup_origen_id;

        INSERT INTO public.ocupaciones_fallecidos (
            fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
        ) VALUES (
            p_fallecido_id, p_unidad_destino_id, p_fecha_movimiento::date, true, p_motivo_observacion
        )
        RETURNING id INTO v_ocup_destino_id;

    ELSIF p_tipo_movimiento IN ('traslado_externo', 'exhumacion') THEN
        IF p_unidad_origen_id IS NULL OR p_unidad_destino_id IS NOT NULL THEN
            RAISE EXCEPTION 'Un traslado_externo o exhumacion requiere unidad_origen_id y unidad_destino_id NULL.';
        END IF;

        SELECT id INTO v_ocup_origen_id
          FROM public.ocupaciones_fallecidos
         WHERE fallecido_id = p_fallecido_id
           AND unidad_id = p_unidad_origen_id
           AND activa = true
           FOR UPDATE;

        IF v_ocup_origen_id IS NULL THEN
            RAISE EXCEPTION 'El fallecido no tiene ocupación activa en la unidad origen %.', p_unidad_origen_id;
        END IF;

        UPDATE public.ocupaciones_fallecidos
           SET activa = false,
               fecha_egreso = p_fecha_movimiento::date,
               motivo_egreso = p_tipo_movimiento::text || ': ' || p_motivo_observacion
         WHERE id = v_ocup_origen_id;

    ELSIF p_tipo_movimiento = 'reduccion' THEN
        IF p_unidad_origen_id IS NULL THEN
            RAISE EXCEPTION 'Una reduccion requiere unidad_origen_id.';
        END IF;

        SELECT id INTO v_ocup_origen_id
          FROM public.ocupaciones_fallecidos
         WHERE fallecido_id = p_fallecido_id
           AND unidad_id = p_unidad_origen_id
           AND activa = true
           FOR UPDATE;

        IF v_ocup_origen_id IS NULL THEN
            RAISE EXCEPTION 'El fallecido no tiene ocupación activa en la unidad %.', p_unidad_origen_id;
        END IF;

        UPDATE public.fallecidos
           SET tipo_restos = 'reducido'
         WHERE id = p_fallecido_id;

        IF p_unidad_destino_id IS NOT NULL AND p_unidad_destino_id <> p_unidad_origen_id THEN
            UPDATE public.ocupaciones_fallecidos
               SET activa = false,
                   fecha_egreso = p_fecha_movimiento::date,
                   motivo_egreso = 'Reducción con reubicación: ' || p_motivo_observacion
             WHERE id = v_ocup_origen_id;

            INSERT INTO public.ocupaciones_fallecidos (
                fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
            ) VALUES (
                p_fallecido_id, p_unidad_destino_id, p_fecha_movimiento::date, true, p_motivo_observacion
            )
            RETURNING id INTO v_ocup_destino_id;
        ELSE
            v_ocup_destino_id := v_ocup_origen_id;
        END IF;
    END IF;

    INSERT INTO public.movimientos_fallecidos (
        fallecido_id,
        tipo_movimiento,
        unidad_origen_id,
        unidad_destino_id,
        destino_externo,
        fecha_movimiento,
        ordenanza_autorizacion,
        motivo_observacion,
        operador_id,
        ocupacion_origen_id,
        ocupacion_destino_id
    ) VALUES (
        p_fallecido_id,
        p_tipo_movimiento,
        p_unidad_origen_id,
        p_unidad_destino_id,
        p_destino_externo,
        p_fecha_movimiento,
        p_ordenanza_autorizacion,
        p_motivo_observacion,
        v_uid,
        v_ocup_origen_id,
        v_ocup_destino_id
    )
    RETURNING id INTO v_mov_id;

    RETURN v_mov_id;
END;
$$;

-- ----------------------------------------------------------------------------
-- 13. ADJUNTAR TRIGGERS DE updated_at Y AUDITORÍA A TODAS LAS TABLAS DE NEGOCIO
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    t text;
    tables_with_updated_at text[] := ARRAY[
        'usuarios_perfiles',
        'importaciones_lotes',
        'sectores',
        'grupos_galerias',
        'unidades_funerarias',
        'titulares',
        'unidad_titulares',
        'fallecidos',
        'ocupaciones_fallecidos',
        'concesiones_alquileres',
        'relevamiento_historico',
        'fotografias',
        'importaciones_inconsistencias'
    ];
    tables_audited text[] := ARRAY[
        'usuarios_perfiles',
        'sectores',
        'grupos_galerias',
        'unidades_funerarias',
        'titulares',
        'unidad_titulares',
        'fallecidos',
        'ocupaciones_fallecidos',
        'movimientos_fallecidos',
        'concesiones_alquileres',
        'concesiones_renovaciones',
        'relevamiento_historico',
        'fotografias',
        'importaciones_lotes',
        'importaciones_inconsistencias'
    ];
BEGIN
    FOREACH t IN ARRAY tables_with_updated_at LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_updated_at_%I ON public.%I', t, t);
        EXECUTE format(
            'CREATE TRIGGER trg_updated_at_%I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at()',
            t, t
        );
    END LOOP;

    FOREACH t IN ARRAY tables_audited LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_audit_%I ON public.%I', t, t);
        EXECUTE format(
            'CREATE TRIGGER trg_audit_%I AFTER INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fn_auditar_cambios()',
            t, t
        );
    END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 14. VISTAS OPERATIVAS (CON security_invoker = true PARA RESPETAR RLS)
-- ----------------------------------------------------------------------------

-- 14.1 Resumen de ocupación, titularidad y vencimiento dinámico por unidad
CREATE OR REPLACE VIEW public.v_unidades_resumen_ocupacion
WITH (security_invoker = true) AS
SELECT
    u.id AS unidad_id,
    u.codigo_interno,
    u.numero_original,
    u.categoria_normalizada,
    u.categoria_original,
    s.codigo AS sector_codigo,
    s.nombre AS sector_nombre,
    g.codigo AS grupo_codigo,
    g.numero_grupo,
    u.zona_original,
    u.calle_original,
    u.fila_original,
    u.nivel_planta,
    u.capacidad_fisica,
    u.capacidad_verificada,
    u.estado_disponibilidad,
    COALESCE(oc.fallecidos_activos, 0) AS fallecidos_activos,
    CASE
        WHEN u.capacidad_fisica IS NULL THEN NULL
        ELSE GREATEST(u.capacidad_fisica - COALESCE(oc.fallecidos_activos, 0), 0)
    END AS lugares_restantes_estimados,
    c.id AS concesion_vigente_id,
    c.regimen_normalizado,
    c.regimen_original,
    c.fecha_inicio AS concesion_fecha_inicio,
    c.fecha_vencimiento,
    c.fecha_vencimiento_original,
    c.fecha_vencimiento_valida,
    CASE
        WHEN c.id IS NULL THEN 'sin_concesion_registrada'
        WHEN c.regimen_normalizado = 'perpetuo' THEN 'perpetuo'
        WHEN c.fecha_vencimiento_valida IS FALSE THEN 'dato_invalido'
        WHEN c.fecha_vencimiento IS NULL THEN 'sin_fecha_definida'
        WHEN c.fecha_vencimiento < CURRENT_DATE THEN 'vencido'
        WHEN c.fecha_vencimiento <= (CURRENT_DATE + INTERVAL '30 days')::date THEN 'proximo_vencer'
        ELSE 'vigente'
    END AS estado_vencimiento_calculado,
    CASE
        WHEN c.fecha_vencimiento IS NOT NULL AND c.fecha_vencimiento_valida IS TRUE
        THEN (c.fecha_vencimiento - CURRENT_DATE)
        ELSE NULL
    END AS dias_hasta_vencimiento,
    u.requiere_revision
FROM public.unidades_funerarias u
LEFT JOIN public.sectores s ON s.id = u.sector_id
LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
LEFT JOIN (
    SELECT unidad_id, count(*)::integer AS fallecidos_activos
      FROM public.ocupaciones_fallecidos
     WHERE activa = true
     GROUP BY unidad_id
) oc ON oc.unidad_id = u.id
LEFT JOIN public.concesiones_alquileres c
       ON c.unidad_id = u.id AND c.es_vigente = true;

-- 14.2 Ubicación actual (o egreso) de cada fallecido
CREATE OR REPLACE VIEW public.v_fallecidos_ubicacion_actual
WITH (security_invoker = true) AS
SELECT
    f.id AS fallecido_id,
    f.nombre_completo,
    f.texto_original_celda,
    f.dni,
    f.fecha_defuncion,
    f.acta_folio,
    f.tipo_restos,
    o.id AS ocupacion_activa_id,
    o.unidad_id,
    u.numero_original AS unidad_numero_original,
    u.categoria_normalizada AS unidad_categoria,
    u.grupo_original,
    u.calle_original,
    u.fila_original,
    o.fecha_ingreso,
    (o.id IS NOT NULL) AS alojado_actualmente,
    f.requiere_revision
FROM public.fallecidos f
LEFT JOIN public.ocupaciones_fallecidos o
       ON o.fallecido_id = f.id AND o.activa = true
LEFT JOIN public.unidades_funerarias u
       ON u.id = o.unidad_id;

COMMIT;
