-- ============================================================================
-- ETAPA 4.4.1 — ADECUACIÓN DE CONCESIONES Y ALQUILERES A LA NORMATIVA MUNICIPAL
-- Fuente normativa: Ordenanza N.º 2699/25 — Tarifaria 2026 — Art. 41
-- Cementerio Municipal de Oncativo (PostgreSQL 17 / Supabase)
-- ============================================================================
-- Principios:
--   1. 100 % aditivo e idempotente sobre los datos migrados (0 modificaciones a
--      los 4.414 registros históricos existentes).
--   2. Configuración normativa persistente y versionada en Supabase (sin
--      depender de valores hardcodeados en JavaScript ni sobrescribir historial).
--   3. Relación normativa por grupo_id real (public.grupos_galerias.id) y por
--      categoria_unidad; soporte estricto para Grupo 28 (Cooperativa — No sujeto
--      a alquiler municipal), categorías perpetuas y bloqueo de grupos sin
--      configuración normativa activa.
--   4. Cálculo determinístico en años calendario desde la fecha efectiva de
--      renovación (Argentina, America/Argentina/Cordoba), nunca desde el
--      vencimiento anterior.
--   5. Doble defensa: validaciones en RPCs SECURITY INVOKER + triggers en tablas
--      (impiden eludir la normativa incluso mediante escrituras directas REST).
--   6. Sin valores monetarios, tarifas, importes, cuotas, intereses ni cobros.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. TIPO ENUMERADO DE RÉGIMEN NORMATIVO
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' AND t.typname = 'enum_regimen_normativo'
    ) THEN
        CREATE TYPE public.enum_regimen_normativo AS ENUM (
            'temporario_municipal',
            'perpetuo',
            'cooperativa_no_municipal'
        );
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. TABLA PERSISTENTE Y VERSIONADA DE CONFIGURACIÓN NORMATIVA
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.configuracion_normativa_concesiones (
    id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ambito                       TEXT NOT NULL
                                 CHECK (ambito IN ('grupo_nicho', 'categoria_unidad')),
    grupo_id                     UUID REFERENCES public.grupos_galerias(id) ON DELETE RESTRICT,
    categoria_unidad             public.enum_categoria_unidad NOT NULL,
    regimen_normativo            public.enum_regimen_normativo NOT NULL,
    periodos_autorizados_anios   INTEGER[] NOT NULL DEFAULT '{}',
    etiqueta_publica             TEXT,
    ordenanza_referencia         TEXT NOT NULL,
    articulo_referencia          TEXT NOT NULL,
    anio_vigencia                INTEGER NOT NULL CHECK (anio_vigencia BETWEEN 2000 AND 2100),
    estado                       TEXT NOT NULL DEFAULT 'activa'
                                 CHECK (estado IN ('activa', 'historica', 'inactiva')),
    version                      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    vigente_desde                TIMESTAMPTZ NOT NULL DEFAULT now(),
    vigente_hasta                TIMESTAMPTZ,
    observaciones                TEXT,
    creado_por                   UUID REFERENCES auth.users(id),
    modificado_por               UUID REFERENCES auth.users(id),
    created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT chk_cfg_norm_ambito_coherente CHECK (
        (ambito = 'grupo_nicho' AND grupo_id IS NOT NULL AND categoria_unidad = 'nicho')
        OR
        (ambito = 'categoria_unidad' AND grupo_id IS NULL AND categoria_unidad <> 'nicho')
    ),
    CONSTRAINT chk_cfg_norm_periodos_coherentes CHECK (
        (regimen_normativo = 'temporario_municipal' AND cardinality(periodos_autorizados_anios) > 0)
        OR
        (regimen_normativo IN ('perpetuo', 'cooperativa_no_municipal') AND cardinality(periodos_autorizados_anios) = 0)
    ),
    CONSTRAINT chk_cfg_norm_ordenanza_no_vacia CHECK (
        length(trim(ordenanza_referencia)) >= 3 AND length(trim(articulo_referencia)) >= 3
    )
);

COMMENT ON TABLE public.configuracion_normativa_concesiones IS
    'Configuración normativa persistente y versionada de regímenes y períodos autorizados (Ord. 2699/25 Art. 41 y futuras ordenanzas). Sin valores monetarios ni cobros.';

-- Máximo una configuración activa por grupo de nicho y máximo una activa por categoría no-nicho
CREATE UNIQUE INDEX IF NOT EXISTS uq_cfg_norm_activa_grupo
    ON public.configuracion_normativa_concesiones (grupo_id, categoria_unidad)
    WHERE estado = 'activa' AND ambito = 'grupo_nicho';

CREATE UNIQUE INDEX IF NOT EXISTS uq_cfg_norm_activa_categoria
    ON public.configuracion_normativa_concesiones (categoria_unidad)
    WHERE estado = 'activa' AND ambito = 'categoria_unidad';

CREATE INDEX IF NOT EXISTS idx_cfg_norm_grupo_estado
    ON public.configuracion_normativa_concesiones (grupo_id, estado);

CREATE INDEX IF NOT EXISTS idx_cfg_norm_categoria_estado
    ON public.configuracion_normativa_concesiones (categoria_unidad, estado);

-- RLS + InitPlan + Auditoría en configuracion_normativa_concesiones
ALTER TABLE public.configuracion_normativa_concesiones ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.configuracion_normativa_concesiones FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON TABLE public.configuracion_normativa_concesiones TO authenticated;

DROP POLICY IF EXISTS pol_cfg_norm_select ON public.configuracion_normativa_concesiones;
CREATE POLICY pol_cfg_norm_select
    ON public.configuracion_normativa_concesiones
    FOR SELECT
    TO authenticated
    USING ((SELECT public.is_active_user()));

DROP POLICY IF EXISTS pol_cfg_norm_insert ON public.configuracion_normativa_concesiones;
CREATE POLICY pol_cfg_norm_insert
    ON public.configuracion_normativa_concesiones
    FOR INSERT
    TO authenticated
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario])));

DROP POLICY IF EXISTS pol_cfg_norm_update ON public.configuracion_normativa_concesiones;
CREATE POLICY pol_cfg_norm_update
    ON public.configuracion_normativa_concesiones
    FOR UPDATE
    TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario])))
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario])));

-- Trigger updated_at (el trigger de auditoría se crea inmediatamente después de la carga inicial de la Ordenanza 2699/25)
DROP TRIGGER IF EXISTS trg_updated_at_configuracion_normativa ON public.configuracion_normativa_concesiones;
CREATE TRIGGER trg_updated_at_configuracion_normativa
    BEFORE UPDATE ON public.configuracion_normativa_concesiones
    FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. COLUMNAS ADITIVAS DE TRAZABILIDAD NORMATIVA EN CONCESIONES Y RENOVACIONES
--    (No alteran ningún registro histórico existente)
-- ----------------------------------------------------------------------------
ALTER TABLE public.concesiones_alquileres
    ADD COLUMN IF NOT EXISTS configuracion_normativa_id UUID REFERENCES public.configuracion_normativa_concesiones(id),
    ADD COLUMN IF NOT EXISTS periodo_anios              INTEGER CHECK (periodo_anios IS NULL OR periodo_anios > 0),
    ADD COLUMN IF NOT EXISTS ordenanza_referencia       TEXT,
    ADD COLUMN IF NOT EXISTS articulo_referencia        TEXT,
    ADD COLUMN IF NOT EXISTS anio_vigencia_normativa    INTEGER;

ALTER TABLE public.concesiones_renovaciones
    ADD COLUMN IF NOT EXISTS configuracion_normativa_id UUID REFERENCES public.configuracion_normativa_concesiones(id),
    ADD COLUMN IF NOT EXISTS periodo_anios              INTEGER CHECK (periodo_anios IS NULL OR periodo_anios > 0),
    ADD COLUMN IF NOT EXISTS ordenanza_referencia       TEXT,
    ADD COLUMN IF NOT EXISTS articulo_referencia        TEXT,
    ADD COLUMN IF NOT EXISTS anio_vigencia_normativa    INTEGER;

CREATE INDEX IF NOT EXISTS idx_concesiones_cfg_norm_id
    ON public.concesiones_alquileres (configuracion_normativa_id)
    WHERE configuracion_normativa_id IS NOT NULL;

-- Ajustar chk_renovaciones_fechas al criterio de cálculo desde fecha efectiva
-- (en renovaciones sobre concesiones aún vigentes, el nuevo vencimiento depende
-- únicamente de fecha_inicio_nueva + período autorizado, no del vencimiento anterior)
ALTER TABLE public.concesiones_renovaciones
    DROP CONSTRAINT IF EXISTS chk_renovaciones_fechas;

ALTER TABLE public.concesiones_renovaciones
    ADD CONSTRAINT chk_renovaciones_fechas CHECK (
        fecha_inicio_nueva IS NULL
        OR fecha_vencimiento_nueva IS NULL
        OR fecha_vencimiento_nueva >= fecha_inicio_nueva
    );

-- ----------------------------------------------------------------------------
-- 4. CARGA INICIAL IDEMPOTENTE — ORDENANZA N.º 2699/25 — TARIFARIA 2026 ART. 41
--    Vinculada estrictamente por grupo_id real de public.grupos_galerias
-- ----------------------------------------------------------------------------
-- 4.1. Grupos de nichos existentes (G-01..G-30, excluyendo cualquier duplicado activo)
INSERT INTO public.configuracion_normativa_concesiones (
    ambito,
    grupo_id,
    categoria_unidad,
    regimen_normativo,
    periodos_autorizados_anios,
    etiqueta_publica,
    ordenanza_referencia,
    articulo_referencia,
    anio_vigencia,
    estado,
    version,
    observaciones
)
SELECT
    'grupo_nicho',
    g.id,
    'nicho'::public.enum_categoria_unidad,
    CASE
        WHEN g.codigo = 'G-28' THEN 'cooperativa_no_municipal'::public.enum_regimen_normativo
        ELSE 'temporario_municipal'::public.enum_regimen_normativo
    END,
    CASE
        WHEN g.codigo = 'G-28' THEN '{}'::INTEGER[]
        WHEN g.codigo IN ('G-27', 'G-27B', 'G-29', 'G-29B') THEN ARRAY[10]::INTEGER[]
        WHEN g.codigo = 'G-30' THEN ARRAY[5, 10]::INTEGER[]
        ELSE ARRAY[2, 5]::INTEGER[]
    END,
    CASE
        WHEN g.codigo = 'G-28' THEN 'Cooperativa — No sujeto a alquiler municipal'
        ELSE 'Temporario municipal'
    END,
    'Ordenanza N.º 2699/25',
    CASE
        WHEN g.codigo = 'G-28' THEN 'Art. 41 — Exclusión Grupo 28 (Cooperativa)'
        ELSE 'Art. 41 — Concesiones en Nichos'
    END,
    2026,
    'activa',
    1,
    CASE
        WHEN g.codigo = 'G-28' THEN 'Perteneciente a la Cooperativa. La Municipalidad no administra ni cobra alquiler sobre estos nichos.'
        WHEN g.codigo IN ('G-27', 'G-29') THEN 'Tarifaria 2026: 10 años. La fila del nicho no modifica el período autorizado.'
        WHEN g.codigo = 'G-30' THEN 'Tarifaria 2026: 5 o 10 años. La fila del nicho no modifica los períodos autorizados.'
        ELSE 'Tarifaria 2026: 2 o 5 años. La fila del nicho no modifica los períodos autorizados.'
    END
FROM public.grupos_galerias g
WHERE g.codigo IN (
    'G-01','G-02','G-03','G-04','G-05','G-06','G-07','G-08','G-09','G-10',
    'G-11','G-12','G-13','G-14','G-15','G-16','G-17','G-18','G-19','G-20',
    'G-21','G-22','G-23','G-24','G-25','G-26','G-27','G-27B','G-28','G-29','G-29B','G-30'
)
AND NOT EXISTS (
    SELECT 1 FROM public.configuracion_normativa_concesiones c
    WHERE c.ambito = 'grupo_nicho'
      AND c.grupo_id = g.id
      AND c.estado = 'activa'
);

-- 4.2. Categorías de unidades funerarias fuera de nichos (régimen perpetuo)
INSERT INTO public.configuracion_normativa_concesiones (
    ambito,
    grupo_id,
    categoria_unidad,
    regimen_normativo,
    periodos_autorizados_anios,
    etiqueta_publica,
    ordenanza_referencia,
    articulo_referencia,
    anio_vigencia,
    estado,
    version,
    observaciones
)
SELECT
    'categoria_unidad',
    NULL,
    cat::public.enum_categoria_unidad,
    'perpetuo'::public.enum_regimen_normativo,
    '{}'::INTEGER[],
    'Concesión perpetua',
    'Ordenanza N.º 2699/25',
    'Régimen perpetuo — Unidades fuera de nichos en alquiler municipal',
    2026,
    'activa',
    1,
    'Confirmado por normativa municipal: sin períodos de alquiler, sin vencimiento ni renovaciones periódicas.'
FROM unnest(ARRAY['panteon','nichera','tumulo','parcela','otra','sin_especificar']) AS cat
WHERE NOT EXISTS (
    SELECT 1 FROM public.configuracion_normativa_concesiones c
    WHERE c.ambito = 'categoria_unidad'
      AND c.categoria_unidad = cat::public.enum_categoria_unidad
      AND c.estado = 'activa'
);

-- Activar auditoría automática sobre futuros cambios de configuración normativa
DROP TRIGGER IF EXISTS trg_audit_configuracion_normativa ON public.configuracion_normativa_concesiones;
CREATE TRIGGER trg_audit_configuracion_normativa
    AFTER INSERT OR UPDATE OR DELETE ON public.configuracion_normativa_concesiones
    FOR EACH ROW EXECUTE FUNCTION public.fn_auditar_cambios();

-- ----------------------------------------------------------------------------
-- 5. FUNCIÓN PURA DE CÁLCULO EN AÑOS CALENDARIO
--    Criterio técnico documentado:
--    Fecha vencimiento = Fecha inicio + N años calendario.
--    Si el día original no existe en el año destino (ej. 29/02 en año no
--    bisiesto), PostgreSQL ajusta al último día válido del mes (28/02).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.calcular_vencimiento_anios_calendario(
    p_fecha_inicio DATE,
    p_anios        INTEGER
)
RETURNS DATE
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = public
AS $$
BEGIN
    IF p_anios <= 0 OR p_anios > 100 THEN
        RAISE EXCEPTION 'El período en años debe ser un entero positivo entre 1 y 100.'
            USING ERRCODE = '22023';
    END IF;
    RETURN (p_fecha_inicio + make_interval(years => p_anios))::DATE;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. FUNCIÓN AUXILIAR: RESOLVER NORMATIVA ACTIVA DE UNA UNIDAD
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_normativa_unidad(
    p_unidad_id UUID
)
RETURNS TABLE (
    unidad_id                  UUID,
    codigo_interno             TEXT,
    numero_original            TEXT,
    categoria_unidad           public.enum_categoria_unidad,
    grupo_id                   UUID,
    grupo_codigo               TEXT,
    grupo_nombre               TEXT,
    configurada                BOOLEAN,
    configuracion_normativa_id UUID,
    regimen_normativo          public.enum_regimen_normativo,
    periodos_autorizados_anios INTEGER[],
    etiqueta_publica           TEXT,
    ordenanza_referencia       TEXT,
    articulo_referencia        TEXT,
    anio_vigencia              INTEGER,
    version                    INTEGER,
    es_cooperativa             BOOLEAN,
    es_perpetua_normativa      BOOLEAN,
    permite_alta_municipal     BOOLEAN,
    permite_renovacion_muni    BOOLEAN,
    mensaje_normativo          TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_u   RECORD;
    v_cfg public.configuracion_normativa_concesiones%ROWTYPE;
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado.' USING ERRCODE = '42501';
    END IF;

    SELECT
        u.id,
        u.codigo_interno,
        u.numero_original,
        u.categoria_normalizada,
        u.grupo_id,
        g.codigo AS grupo_codigo,
        g.nombre AS grupo_nombre
    INTO v_u
    FROM public.unidades_funerarias u
    LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
    WHERE u.id = p_unidad_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    IF v_u.categoria_normalizada = 'nicho' THEN
        IF v_u.grupo_id IS NOT NULL THEN
            SELECT * INTO v_cfg
            FROM public.configuracion_normativa_concesiones c
            WHERE c.ambito = 'grupo_nicho'
              AND c.grupo_id = v_u.grupo_id
              AND c.estado = 'activa'
            LIMIT 1;
        END IF;
    ELSE
        SELECT * INTO v_cfg
        FROM public.configuracion_normativa_concesiones c
        WHERE c.ambito = 'categoria_unidad'
          AND c.categoria_unidad = v_u.categoria_normalizada
          AND c.estado = 'activa'
        LIMIT 1;
    END IF;

    IF v_cfg.id IS NULL THEN
        RETURN QUERY SELECT
            v_u.id,
            v_u.codigo_interno,
            v_u.numero_original,
            v_u.categoria_normalizada,
            v_u.grupo_id,
            v_u.grupo_codigo,
            v_u.grupo_nombre,
            FALSE,
            NULL::UUID,
            NULL::public.enum_regimen_normativo,
            '{}'::INTEGER[],
            'Sin configuración normativa vigente',
            NULL::TEXT,
            NULL::TEXT,
            NULL::INTEGER,
            NULL::INTEGER,
            FALSE,
            FALSE,
            FALSE,
            FALSE,
            CASE
                WHEN v_u.categoria_normalizada = 'nicho' AND v_u.grupo_id IS NULL THEN
                    'Este nicho no tiene un grupo asignado en el padrón. El administrador debe asignar su grupo antes de otorgar o renovar una concesión ordinaria.'
                ELSE
                    'El grupo o categoría de esta unidad no cuenta con una configuración normativa activa. El administrador debe configurarla antes de operar.'
            END;
        RETURN;
    END IF;

    RETURN QUERY SELECT
        v_u.id,
        v_u.codigo_interno,
        v_u.numero_original,
        v_u.categoria_normalizada,
        v_u.grupo_id,
        v_u.grupo_codigo,
        v_u.grupo_nombre,
        TRUE,
        v_cfg.id,
        v_cfg.regimen_normativo,
        v_cfg.periodos_autorizados_anios,
        COALESCE(v_cfg.etiqueta_publica,
            CASE v_cfg.regimen_normativo
                WHEN 'cooperativa_no_municipal' THEN 'Cooperativa — No sujeto a alquiler municipal'
                WHEN 'perpetuo' THEN 'Concesión perpetua'
                ELSE 'Temporario municipal'
            END
        ),
        v_cfg.ordenanza_referencia,
        v_cfg.articulo_referencia,
        v_cfg.anio_vigencia,
        v_cfg.version,
        (v_cfg.regimen_normativo = 'cooperativa_no_municipal'),
        (v_cfg.regimen_normativo = 'perpetuo'),
        (v_cfg.regimen_normativo <> 'cooperativa_no_municipal'),
        (v_cfg.regimen_normativo = 'temporario_municipal'),
        CASE v_cfg.regimen_normativo
            WHEN 'cooperativa_no_municipal' THEN
                'Cooperativa — No sujeto a alquiler municipal. La Municipalidad no administra ni otorga concesiones temporarias sobre el Grupo 28.'
            WHEN 'perpetuo' THEN
                'Unidad de régimen perpetuo. No requiere períodos de alquiler, fecha de vencimiento ni renovaciones periódicas.'
            ELSE
                'Nicho sujeto a alquiler temporario municipal según ' || v_cfg.ordenanza_referencia || ' (' || v_cfg.articulo_referencia || ', vigencia ' || v_cfg.anio_vigencia || ').'
        END;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. FUNCIÓN ACTUALIZADA DE CÁLCULO DE ESTADO (CON EXCLUSIÓN GRUPO 28)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.calcular_estado_concesion_normativo_ar(
    p_es_vigente               BOOLEAN,
    p_estado_administrativo    public.enum_estado_concesion,
    p_regimen                  public.enum_regimen_concesion,
    p_fecha_vencimiento        DATE,
    p_fecha_vencimiento_valida BOOLEAN,
    p_es_cooperativa           BOOLEAN DEFAULT FALSE,
    p_hoy                      DATE DEFAULT NULL
)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    SELECT CASE
        WHEN p_es_vigente IS FALSE OR p_estado_administrativo = 'finalizado' THEN 'finalizado'
        WHEN p_es_cooperativa IS TRUE THEN 'cooperativa_no_municipal'
        WHEN p_regimen = 'perpetuo' THEN 'perpetuo'
        WHEN p_fecha_vencimiento_valida IS FALSE OR p_estado_administrativo = 'dato_invalido' THEN 'dato_invalido'
        WHEN p_fecha_vencimiento IS NULL THEN 'sin_fecha_definida'
        WHEN p_fecha_vencimiento < COALESCE(p_hoy, public.hoy_argentina()) THEN 'vencido'
        WHEN p_fecha_vencimiento <= (COALESCE(p_hoy, public.hoy_argentina()) + 30) THEN 'proximo_vencer'
        ELSE 'vigente'
    END;
$$;

-- Actualizar vista v_unidades_resumen_ocupacion manteniendo exactamente sus columnas,
-- pero reflejando 'cooperativa_no_municipal' para el Grupo 28 (sin contarlos como vencidos).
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
        WHEN cfg_g.regimen_normativo = 'cooperativa_no_municipal' THEN 'cooperativa_no_municipal'
        WHEN c.id IS NULL THEN 'sin_concesion_registrada'
        ELSE public.calcular_estado_concesion_normativo_ar(
            c.es_vigente,
            c.estado_administrativo,
            c.regimen_normalizado,
            c.fecha_vencimiento,
            c.fecha_vencimiento_valida,
            FALSE,
            public.hoy_argentina()
        )
    END AS estado_vencimiento_calculado,
    CASE
        WHEN cfg_g.regimen_normativo = 'cooperativa_no_municipal' THEN NULL
        WHEN c.regimen_normalizado <> 'perpetuo'
         AND c.fecha_vencimiento IS NOT NULL
         AND c.fecha_vencimiento_valida IS TRUE
        THEN (c.fecha_vencimiento - public.hoy_argentina())
        ELSE NULL
    END AS dias_hasta_vencimiento,
    u.requiere_revision
FROM public.unidades_funerarias u
LEFT JOIN public.sectores s ON s.id = u.sector_id
LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
LEFT JOIN public.configuracion_normativa_concesiones cfg_g
       ON cfg_g.ambito = 'grupo_nicho'
      AND cfg_g.grupo_id = u.grupo_id
      AND cfg_g.estado = 'activa'
      AND u.categoria_normalizada = 'nicho'
LEFT JOIN (
    SELECT unidad_id, count(*)::integer AS fallecidos_activos
      FROM public.ocupaciones_fallecidos
     WHERE activa = true
     GROUP BY unidad_id
) oc ON oc.unidad_id = u.id
LEFT JOIN public.concesiones_alquileres c
       ON c.unidad_id = u.id AND c.es_vigente = true;

-- ----------------------------------------------------------------------------
-- 8. TRIGGERS DE PROTECCIÓN NORMATIVA EN TABLAS (IMPIDE EVASIÓN POR API DIRECTA)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_validar_normativa_concesion()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_ctx      TEXT := COALESCE(current_setting('app.cementerio_op_context', true), '');
    v_u        RECORD;
    v_cfg      public.configuracion_normativa_concesiones%ROWTYPE;
    v_cfg_ref  public.configuracion_normativa_concesiones%ROWTYPE;
    v_is_admin BOOLEAN := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);
    v_venc_calc DATE;
BEGIN
    -- Permitir edición administrativa de campos no normativos (expediente, observaciones, revisión)
    -- sobre registros históricos ya existentes sin forzar recálculo retroactivo.
    IF TG_OP = 'UPDATE'
       AND NEW.unidad_id = OLD.unidad_id
       AND NEW.regimen_normalizado IS NOT DISTINCT FROM OLD.regimen_normalizado
       AND NEW.fecha_inicio IS NOT DISTINCT FROM OLD.fecha_inicio
       AND NEW.fecha_vencimiento IS NOT DISTINCT FROM OLD.fecha_vencimiento
       AND NEW.fecha_vencimiento_valida IS NOT DISTINCT FROM OLD.fecha_vencimiento_valida
       AND NEW.periodo_anios IS NOT DISTINCT FROM OLD.periodo_anios
       AND NEW.configuracion_normativa_id IS NOT DISTINCT FROM OLD.configuracion_normativa_id
       AND NEW.es_vigente IS NOT DISTINCT FROM OLD.es_vigente
       AND NEW.estado_administrativo IS NOT DISTINCT FROM OLD.estado_administrativo
    THEN
        RETURN NEW;
    END IF;

    -- Validar siempre coherencia básica de fechas
    IF NEW.regimen_normalizado = 'perpetuo' AND NEW.fecha_vencimiento IS NOT NULL THEN
        RAISE EXCEPTION 'No se debe asignar fecha de vencimiento a una concesión con régimen Perpetuo.'
            USING ERRCODE = '22023';
    END IF;

    IF NEW.fecha_inicio IS NOT NULL AND NEW.fecha_vencimiento IS NOT NULL
       AND NEW.fecha_vencimiento < NEW.fecha_inicio THEN
        RAISE EXCEPTION 'La fecha de vencimiento (%) no puede ser anterior a la fecha de inicio (%).',
            NEW.fecha_vencimiento, NEW.fecha_inicio
            USING ERRCODE = '22023';
    END IF;

    -- Finalización administrativa autorizada exclusivamente para administrador
    IF TG_OP = 'UPDATE' AND v_ctx = 'finalizacion_admin' AND v_is_admin
       AND NEW.es_vigente = FALSE AND NEW.estado_administrativo = 'finalizado' THEN
        RETURN NEW;
    END IF;

    -- Rectificación excepcional autorizada exclusivamente para administrador
    IF TG_OP = 'UPDATE' AND v_ctx = 'rectificacion_admin' AND v_is_admin THEN
        RETURN NEW;
    END IF;

    -- Obtener unidad y normativa activa
    SELECT u.id, u.categoria_normalizada, u.grupo_id
      INTO v_u
      FROM public.unidades_funerarias u
     WHERE u.id = NEW.unidad_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    IF v_u.categoria_normalizada = 'nicho' THEN
        IF v_u.grupo_id IS NOT NULL THEN
            SELECT * INTO v_cfg
            FROM public.configuracion_normativa_concesiones c
            WHERE c.ambito = 'grupo_nicho'
              AND c.grupo_id = v_u.grupo_id
              AND c.estado = 'activa'
            LIMIT 1;
        END IF;
    ELSE
        SELECT * INTO v_cfg
        FROM public.configuracion_normativa_concesiones c
        WHERE c.ambito = 'categoria_unidad'
          AND c.categoria_unidad = v_u.categoria_normalizada
          AND c.estado = 'activa'
        LIMIT 1;
    END IF;

    -- Verificar si el cliente intentó usar una configuración normativa inactiva o ajena
    IF NEW.configuracion_normativa_id IS NOT NULL THEN
        SELECT * INTO v_cfg_ref
        FROM public.configuracion_normativa_concesiones c
        WHERE c.id = NEW.configuracion_normativa_id;

        IF NOT FOUND OR v_cfg_ref.estado <> 'activa' THEN
            RAISE EXCEPTION 'La configuración normativa indicada no existe o no se encuentra activa.'
                USING ERRCODE = '22023';
        END IF;

        IF v_cfg.id IS NULL OR v_cfg_ref.id <> v_cfg.id THEN
            RAISE EXCEPTION 'La configuración normativa indicada no corresponde al grupo o categoría de esta unidad funeraria.'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    -- Bloqueo: sin configuración normativa activa
    IF v_cfg.id IS NULL THEN
        RAISE EXCEPTION 'La unidad funeraria no cuenta con una configuración normativa activa. El administrador debe resolver la configuración antes de registrar o modificar concesiones.'
            USING ERRCODE = '22023';
    END IF;

    -- Bloqueo: Grupo 28 (Cooperativa — No sujeto a alquiler municipal)
    IF v_cfg.regimen_normativo = 'cooperativa_no_municipal' THEN
        RAISE EXCEPTION 'Cooperativa — No sujeto a alquiler municipal: no se permiten altas ni renovaciones de concesiones municipales sobre unidades del Grupo 28.'
            USING ERRCODE = '22023';
    END IF;

    -- Regla: categorías exclusivamente perpetuas (panteón, nichera, túmulo, parcela, otra, sin_especificar)
    IF v_cfg.regimen_normativo = 'perpetuo' THEN
        IF NEW.regimen_normalizado <> 'perpetuo' THEN
            RAISE EXCEPTION 'Esta categoría de unidad funeraria (%) corresponde exclusivamente a régimen Perpetuo según la normativa municipal.',
                v_u.categoria_normalizada
                USING ERRCODE = '22023';
        END IF;
        IF NEW.periodo_anios IS NOT NULL OR NEW.fecha_vencimiento IS NOT NULL THEN
            RAISE EXCEPTION 'Las unidades de régimen Perpetuo no admiten períodos de alquiler ni fechas de vencimiento.'
                USING ERRCODE = '22023';
        END IF;
        RETURN NEW;
    END IF;

    -- Regla: nichos sujetos a alquiler temporario municipal
    IF v_cfg.regimen_normativo = 'temporario_municipal' THEN
        -- Conservar concesiones perpetuas históricas en nichos: no convertirlas automáticamente
        IF TG_OP = 'UPDATE' AND OLD.regimen_normalizado = 'perpetuo' AND NEW.regimen_normalizado <> 'perpetuo' THEN
            IF NOT (v_ctx = 'cambio_regimen_admin' AND v_is_admin) THEN
                RAISE EXCEPTION 'Las concesiones perpetuas históricas en nichos no pueden convertirse en temporarias mediante operaciones ordinarias. Requiere cambio de régimen explícito por un Administrador.'
                    USING ERRCODE = '42501';
            END IF;
        END IF;

        IF NEW.regimen_normalizado = 'perpetuo' THEN
            IF NOT (v_ctx = 'cambio_regimen_admin' AND v_is_admin) THEN
                RAISE EXCEPTION 'Los nichos sujetos a la Ordenanza N.º 2699/25 corresponden a régimen temporario municipal. Un otorgamiento perpetuo requiere intervención explícita del Administrador.'
                    USING ERRCODE = '42501';
            END IF;
            IF NEW.periodo_anios IS NOT NULL OR NEW.fecha_vencimiento IS NOT NULL THEN
                RAISE EXCEPTION 'Una concesión perpetua no admite período en años ni fecha de vencimiento.'
                    USING ERRCODE = '22023';
            END IF;
            RETURN NEW;
        END IF;

        IF NEW.regimen_normalizado NOT IN ('alquilado', 'concesion_temporal') THEN
            RAISE EXCEPTION 'Régimen inválido (%) para una operación ordinaria en nichos sujetos a alquiler municipal.',
                NEW.regimen_normalizado
                USING ERRCODE = '22023';
        END IF;

        -- Exigir fecha de inicio, período autorizado y vencimiento calculado exacto
        IF NEW.fecha_inicio IS NULL THEN
            RAISE EXCEPTION 'La fecha de inicio es obligatoria para concesiones temporarias municipales.'
                USING ERRCODE = '22023';
        END IF;

        IF NEW.periodo_anios IS NULL OR NOT (NEW.periodo_anios = ANY(v_cfg.periodos_autorizados_anios)) THEN
            RAISE EXCEPTION 'El período de % años no está autorizado para este grupo según % (%). Períodos autorizados: % años.',
                COALESCE(NEW.periodo_anios::TEXT, 'NULL'),
                v_cfg.ordenanza_referencia,
                v_cfg.articulo_referencia,
                array_to_string(v_cfg.periodos_autorizados_anios, ', ')
                USING ERRCODE = '22023';
        END IF;

        v_venc_calc := public.calcular_vencimiento_anios_calendario(NEW.fecha_inicio, NEW.periodo_anios);
        IF NEW.fecha_vencimiento IS DISTINCT FROM v_venc_calc THEN
            RAISE EXCEPTION 'La fecha de vencimiento (%) no coincide con el cálculo normativo esperado (% para % años desde %).',
                NEW.fecha_vencimiento, v_venc_calc, NEW.periodo_anios, NEW.fecha_inicio
                USING ERRCODE = '22023';
        END IF;

        IF NEW.configuracion_normativa_id IS NULL THEN
            RAISE EXCEPTION 'Toda alta o renovación normativa debe registrar su configuracion_normativa_id activa.'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validar_normativa_concesion ON public.concesiones_alquileres;
CREATE TRIGGER trg_validar_normativa_concesion
    BEFORE INSERT OR UPDATE ON public.concesiones_alquileres
    FOR EACH ROW EXECUTE FUNCTION public.fn_validar_normativa_concesion();

-- Trigger de protección normativa sobre concesiones_renovaciones (evita inserciones REST inválidas)
CREATE OR REPLACE FUNCTION public.fn_validar_normativa_renovacion()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_is_admin BOOLEAN := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);
    v_u        RECORD;
    v_cfg      public.configuracion_normativa_concesiones%ROWTYPE;
    v_cfg_ref  public.configuracion_normativa_concesiones%ROWTYPE;
    v_venc_calc DATE;
BEGIN
    -- Operaciones sensibles reservadas exclusivamente al Administrador
    IF NEW.tipo_evento IN ('finalizacion', 'cambio_regimen', 'rectificacion') THEN
        IF NOT v_is_admin THEN
            RAISE EXCEPTION 'Solo un Administrador puede registrar trámites de tipo %.', NEW.tipo_evento
                USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;

    -- Para renovaciones, prórrogas y regularizaciones ordinarias: validar normativa activa estricta
    IF NEW.tipo_evento IN ('renovacion', 'prorroga', 'regularizacion') THEN
        SELECT u.id, u.categoria_normalizada, u.grupo_id, c.regimen_normalizado
          INTO v_u
          FROM public.concesiones_alquileres c
          JOIN public.unidades_funerarias u ON u.id = c.unidad_id
         WHERE c.id = NEW.concesion_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = 'P0002';
        END IF;

        IF v_u.regimen_normalizado = 'perpetuo' THEN
            RAISE EXCEPTION 'No se puede renovar periódicamente una concesión de régimen Perpetuo.'
                USING ERRCODE = '22023';
        END IF;

        IF v_u.categoria_normalizada = 'nicho' AND v_u.grupo_id IS NOT NULL THEN
            SELECT * INTO v_cfg
            FROM public.configuracion_normativa_concesiones cfg
            WHERE cfg.ambito = 'grupo_nicho'
              AND cfg.grupo_id = v_u.grupo_id
              AND cfg.estado = 'activa'
            LIMIT 1;
        ELSIF v_u.categoria_normalizada <> 'nicho' THEN
            SELECT * INTO v_cfg
            FROM public.configuracion_normativa_concesiones cfg
            WHERE cfg.ambito = 'categoria_unidad'
              AND cfg.categoria_unidad = v_u.categoria_normalizada
              AND cfg.estado = 'activa'
            LIMIT 1;
        END IF;

        IF v_cfg.id IS NULL THEN
            RAISE EXCEPTION 'La unidad no posee configuración normativa activa para registrar renovaciones.'
                USING ERRCODE = '22023';
        END IF;

        IF v_cfg.regimen_normativo = 'cooperativa_no_municipal' THEN
            RAISE EXCEPTION 'Cooperativa — No sujeto a alquiler municipal: no se admiten renovaciones municipales en el Grupo 28.'
                USING ERRCODE = '22023';
        END IF;

        IF v_cfg.regimen_normativo <> 'temporario_municipal' THEN
            RAISE EXCEPTION 'Las unidades de régimen Perpetuo no admiten renovaciones periódicas.'
                USING ERRCODE = '22023';
        END IF;

        IF NEW.configuracion_normativa_id IS NULL THEN
            RAISE EXCEPTION 'La renovación debe referenciar la configuracion_normativa_id activa.'
                USING ERRCODE = '22023';
        END IF;

        SELECT * INTO v_cfg_ref
        FROM public.configuracion_normativa_concesiones cfg
        WHERE cfg.id = NEW.configuracion_normativa_id;

        IF NOT FOUND OR v_cfg_ref.estado <> 'activa' OR v_cfg_ref.id <> v_cfg.id THEN
            RAISE EXCEPTION 'La configuración normativa indicada está inactiva o no corresponde al grupo de esta unidad.'
                USING ERRCODE = '22023';
        END IF;

        IF NEW.fecha_inicio_nueva IS NULL THEN
            RAISE EXCEPTION 'La fecha efectiva de inicio de la renovación es obligatoria.'
                USING ERRCODE = '22023';
        END IF;

        IF NEW.periodo_anios IS NULL OR NOT (NEW.periodo_anios = ANY(v_cfg.periodos_autorizados_anios)) THEN
            RAISE EXCEPTION 'El período de % años no está autorizado para este grupo. Períodos permitidos: % años.',
                COALESCE(NEW.periodo_anios::TEXT, 'NULL'),
                array_to_string(v_cfg.periodos_autorizados_anios, ', ')
                USING ERRCODE = '22023';
        END IF;

        v_venc_calc := public.calcular_vencimiento_anios_calendario(NEW.fecha_inicio_nueva, NEW.periodo_anios);
        IF NEW.fecha_vencimiento_nueva IS DISTINCT FROM v_venc_calc THEN
            RAISE EXCEPTION 'La nueva fecha de vencimiento (%) no coincide con el cálculo normativo (% = % + % años).',
                NEW.fecha_vencimiento_nueva, v_venc_calc, NEW.fecha_inicio_nueva, NEW.periodo_anios
                USING ERRCODE = '22023';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validar_normativa_renovacion ON public.concesiones_renovaciones;
CREATE TRIGGER trg_validar_normativa_renovacion
    BEFORE INSERT ON public.concesiones_renovaciones
    FOR EACH ROW EXECUTE FUNCTION public.fn_validar_normativa_renovacion();

-- ----------------------------------------------------------------------------
-- 9. GESTIÓN ADMINISTRATIVA DE CONFIGURACIONES NORMATIVAS (SOLO ADMINISTRADOR)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.listar_configuracion_normativa(
    p_incluir_historial BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
    id                         UUID,
    ambito                     TEXT,
    grupo_id                   UUID,
    grupo_codigo               TEXT,
    grupo_nombre               TEXT,
    categoria_unidad           public.enum_categoria_unidad,
    regimen_normativo          public.enum_regimen_normativo,
    periodos_autorizados_anios INTEGER[],
    etiqueta_publica           TEXT,
    ordenanza_referencia       TEXT,
    articulo_referencia        TEXT,
    anio_vigencia              INTEGER,
    estado                     TEXT,
    version                    INTEGER,
    vigente_desde              TIMESTAMPTZ,
    vigente_hasta              TIMESTAMPTZ,
    observaciones              TEXT,
    unidades_en_ambito         BIGINT,
    updated_at                 TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    SELECT
        cfg.id,
        cfg.ambito,
        cfg.grupo_id,
        g.codigo AS grupo_codigo,
        g.nombre AS grupo_nombre,
        cfg.categoria_unidad,
        cfg.regimen_normativo,
        cfg.periodos_autorizados_anios,
        cfg.etiqueta_publica,
        cfg.ordenanza_referencia,
        cfg.articulo_referencia,
        cfg.anio_vigencia,
        cfg.estado,
        cfg.version,
        cfg.vigente_desde,
        cfg.vigente_hasta,
        cfg.observaciones,
        CASE
            WHEN cfg.ambito = 'grupo_nicho' THEN
                (SELECT count(*) FROM public.unidades_funerarias u WHERE u.grupo_id = cfg.grupo_id AND u.categoria_normalizada = 'nicho')
            ELSE
                (SELECT count(*) FROM public.unidades_funerarias u WHERE u.categoria_normalizada = cfg.categoria_unidad)
        END::BIGINT AS unidades_en_ambito,
        cfg.updated_at
    FROM public.configuracion_normativa_concesiones cfg
    LEFT JOIN public.grupos_galerias g ON g.id = cfg.grupo_id
    WHERE (p_incluir_historial IS TRUE OR cfg.estado = 'activa')
    ORDER BY
        CASE WHEN cfg.estado = 'activa' THEN 0 ELSE 1 END,
        CASE WHEN cfg.ambito = 'grupo_nicho' THEN 0 ELSE 1 END,
        COALESCE(g.codigo, cfg.categoria_unidad::TEXT),
        cfg.version DESC;
END;
$$;

CREATE OR REPLACE FUNCTION public.guardar_configuracion_normativa(
    p_ambito                     TEXT,
    p_grupo_id                   UUID DEFAULT NULL,
    p_categoria_unidad           public.enum_categoria_unidad DEFAULT 'nicho',
    p_regimen_normativo          public.enum_regimen_normativo DEFAULT 'temporario_municipal',
    p_periodos_autorizados_anios INTEGER[] DEFAULT '{}',
    p_ordenanza_referencia       TEXT DEFAULT 'Ordenanza N.º 2699/25',
    p_articulo_referencia        TEXT DEFAULT 'Art. 41 — Concesiones en Nichos',
    p_anio_vigencia              INTEGER DEFAULT 2026,
    p_etiqueta_publica           TEXT DEFAULT NULL,
    p_observaciones              TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_prev        public.configuracion_normativa_concesiones%ROWTYPE;
    v_periodos    INTEGER[];
    v_new_id      UUID;
    v_new_version INTEGER := 1;
    v_etiqueta    TEXT;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Solo un usuario con rol Administrador puede gestionar la configuración normativa.'
            USING ERRCODE = '42501';
    END IF;

    IF p_ambito NOT IN ('grupo_nicho', 'categoria_unidad') THEN
        RAISE EXCEPTION 'Ámbito normativo inválido. Debe ser grupo_nicho o categoria_unidad.'
            USING ERRCODE = '22023';
    END IF;

    IF p_ambito = 'grupo_nicho' THEN
        IF p_grupo_id IS NULL THEN
            RAISE EXCEPTION 'Debe indicar el grupo_id para una configuración de grupo de nichos.'
                USING ERRCODE = '22023';
        END IF;
        PERFORM 1 FROM public.grupos_galerias WHERE id = p_grupo_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'El grupo especificado no existe en grupos_galerias.'
                USING ERRCODE = 'P0002';
        END IF;
        p_categoria_unidad := 'nicho'::public.enum_categoria_unidad;
    ELSE
        p_grupo_id := NULL;
        IF p_categoria_unidad = 'nicho' THEN
            RAISE EXCEPTION 'La categoría nicho se configura por grupo (ambito = grupo_nicho).'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    IF p_regimen_normativo = 'temporario_municipal' THEN
        -- Normalizar, ordenar y deduplicar períodos
        SELECT COALESCE(array_agg(DISTINCT p ORDER BY p), '{}'::INTEGER[])
          INTO v_periodos
          FROM unnest(COALESCE(p_periodos_autorizados_anios, '{}'::INTEGER[])) AS p
         WHERE p IS NOT NULL AND p > 0 AND p <= 100;

        IF cardinality(v_periodos) = 0 THEN
            RAISE EXCEPTION 'Un régimen temporario municipal requiere al menos un período autorizado válido en años (1 a 100).'
                USING ERRCODE = '22023';
        END IF;
    ELSE
        v_periodos := '{}'::INTEGER[];
    END IF;

    IF length(trim(COALESCE(p_ordenanza_referencia, ''))) < 3
       OR length(trim(COALESCE(p_articulo_referencia, ''))) < 3 THEN
        RAISE EXCEPTION 'Debe indicar la Ordenanza y el Artículo de referencia.'
            USING ERRCODE = '22023';
    END IF;

    v_etiqueta := NULLIF(trim(COALESCE(p_etiqueta_publica, '')), '');
    IF v_etiqueta IS NULL THEN
        v_etiqueta := CASE p_regimen_normativo
            WHEN 'cooperativa_no_municipal' THEN 'Cooperativa — No sujeto a alquiler municipal'
            WHEN 'perpetuo' THEN 'Concesión perpetua'
            ELSE 'Temporario municipal'
        END;
    END IF;

    -- Archivar versión activa anterior (conservar historial sin sobrescribir ni alterar concesiones ya otorgadas)
    IF p_ambito = 'grupo_nicho' THEN
        SELECT * INTO v_prev
          FROM public.configuracion_normativa_concesiones
         WHERE ambito = 'grupo_nicho' AND grupo_id = p_grupo_id AND estado = 'activa'
         FOR UPDATE;
    ELSE
        SELECT * INTO v_prev
          FROM public.configuracion_normativa_concesiones
         WHERE ambito = 'categoria_unidad' AND categoria_unidad = p_categoria_unidad AND estado = 'activa'
         FOR UPDATE;
    END IF;

    IF v_prev.id IS NOT NULL THEN
        v_new_version := v_prev.version + 1;
        UPDATE public.configuracion_normativa_concesiones
           SET estado = 'historica',
               vigente_hasta = now(),
               modificado_por = v_uid
         WHERE id = v_prev.id;
    END IF;

    INSERT INTO public.configuracion_normativa_concesiones (
        ambito,
        grupo_id,
        categoria_unidad,
        regimen_normativo,
        periodos_autorizados_anios,
        etiqueta_publica,
        ordenanza_referencia,
        articulo_referencia,
        anio_vigencia,
        estado,
        version,
        vigente_desde,
        observaciones,
        creado_por,
        modificado_por
    ) VALUES (
        p_ambito,
        p_grupo_id,
        p_categoria_unidad,
        p_regimen_normativo,
        v_periodos,
        v_etiqueta,
        trim(p_ordenanza_referencia),
        trim(p_articulo_referencia),
        p_anio_vigencia,
        'activa',
        v_new_version,
        now(),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        v_uid,
        v_uid
    )
    RETURNING id INTO v_new_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'id', v_new_id,
        'version', v_new_version,
        'version_anterior_archivada', v_prev.id,
        'regimen_normativo', p_regimen_normativo,
        'periodos_autorizados_anios', v_periodos,
        'ordenanza_referencia', trim(p_ordenanza_referencia),
        'articulo_referencia', trim(p_articulo_referencia),
        'anio_vigencia', p_anio_vigencia
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 10. PANEL DE SITUACIÓN ADMINISTRATIVA ACTUALIZADO (CON GRUPO 28 SEPARADO)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.obtener_resumen_concesiones_ar(DATE);

CREATE OR REPLACE FUNCTION public.obtener_resumen_concesiones_ar(
    p_fecha_referencia DATE DEFAULT NULL
)
RETURNS TABLE (
    fecha_referencia_ar          DATE,
    total_concesiones_registradas BIGINT,
    total_concesiones_vigentes   BIGINT,
    total_finalizadas_historicas BIGINT,
    temporales_vigentes          BIGINT,
    proximas_vencer_30d          BIGINT,
    vencidas                     BIGINT,
    perpetuas                    BIGINT,
    cooperativa_no_municipal     BIGINT,
    sin_fecha_vencimiento        BIGINT,
    dato_invalido                BIGINT,
    vencen_proximos_30d          BIGINT,
    vencen_proximos_60d          BIGINT,
    vencen_proximos_90d          BIGINT,
    regimen_desconocido_ambiguo  BIGINT,
    requiere_revision            BIGINT,
    sin_configuracion_normativa  BIGINT,
    anios_disponibles            INTEGER[]
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_hoy DATE := COALESCE(p_fecha_referencia, public.hoy_argentina());
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado: sesión sin perfil activo.' USING ERRCODE = '42501';
    END IF;

    RETURN QUERY
    WITH base AS (
        SELECT
            c.id,
            c.es_vigente,
            c.estado_administrativo,
            c.regimen_normalizado,
            c.fecha_vencimiento,
            c.fecha_vencimiento_valida,
            c.requiere_revision,
            u.categoria_normalizada,
            u.grupo_id,
            COALESCE(cfg_g.regimen_normativo, cfg_c.regimen_normativo) AS reg_normativo,
            (cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE AS es_coop,
            (COALESCE(cfg_g.id, cfg_c.id) IS NULL) AS sin_cfg,
            public.calcular_estado_concesion_normativo_ar(
                c.es_vigente,
                c.estado_administrativo,
                c.regimen_normalizado,
                c.fecha_vencimiento,
                c.fecha_vencimiento_valida,
                (cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE,
                v_hoy
            ) AS est
        FROM public.concesiones_alquileres c
        JOIN public.unidades_funerarias u ON u.id = c.unidad_id
        LEFT JOIN public.configuracion_normativa_concesiones cfg_g
               ON cfg_g.ambito = 'grupo_nicho'
              AND cfg_g.grupo_id = u.grupo_id
              AND cfg_g.estado = 'activa'
              AND u.categoria_normalizada = 'nicho'
        LEFT JOIN public.configuracion_normativa_concesiones cfg_c
               ON cfg_c.ambito = 'categoria_unidad'
              AND cfg_c.categoria_unidad = u.categoria_normalizada
              AND cfg_c.estado = 'activa'
              AND u.categoria_normalizada <> 'nicho'
    )
    SELECT
        v_hoy AS fecha_referencia_ar,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE)::BIGINT AS total_concesiones_registradas,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE)::BIGINT AS total_concesiones_vigentes,
        COUNT(*) FILTER (WHERE b.es_vigente IS FALSE)::BIGINT AS total_finalizadas_historicas,
        -- Partición disjunta exacta de las no finalizadas (7 rubros, 0 duplicaciones):
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'vigente')::BIGINT AS temporales_vigentes,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'proximo_vencer')::BIGINT AS proximas_vencer_30d,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'vencido')::BIGINT AS vencidas,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'perpetuo')::BIGINT AS perpetuas,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'cooperativa_no_municipal')::BIGINT AS cooperativa_no_municipal,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'sin_fecha_definida')::BIGINT AS sin_fecha_vencimiento,
        COUNT(*) FILTER (WHERE b.es_vigente IS TRUE AND b.est = 'dato_invalido')::BIGINT AS dato_invalido,
        -- Ventanas operativas (solo concesiones municipales sujetas a vencimiento; excluyen perpetuas y G-28)
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.regimen_normalizado <> 'perpetuo'
              AND b.fecha_vencimiento_valida IS TRUE
              AND b.fecha_vencimiento IS NOT NULL
              AND b.fecha_vencimiento >= v_hoy
              AND b.fecha_vencimiento <= (v_hoy + 30)
        )::BIGINT AS vencen_proximos_30d,
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.regimen_normalizado <> 'perpetuo'
              AND b.fecha_vencimiento_valida IS TRUE
              AND b.fecha_vencimiento IS NOT NULL
              AND b.fecha_vencimiento >= v_hoy
              AND b.fecha_vencimiento <= (v_hoy + 60)
        )::BIGINT AS vencen_proximos_60d,
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.regimen_normalizado <> 'perpetuo'
              AND b.fecha_vencimiento_valida IS TRUE
              AND b.fecha_vencimiento IS NOT NULL
              AND b.fecha_vencimiento >= v_hoy
              AND b.fecha_vencimiento <= (v_hoy + 90)
        )::BIGINT AS vencen_proximos_90d,
        -- Indicadores transversales (excluyen Grupo 28 para no clasificarlo como desconocido ni revisión por falta de fecha)
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.regimen_normalizado IN ('desconocido', 'otro', 'prestado')
        )::BIGINT AS regimen_desconocido_ambiguo,
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.requiere_revision IS TRUE
        )::BIGINT AS requiere_revision,
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND b.sin_cfg IS TRUE
        )::BIGINT AS sin_configuracion_normativa,
        COALESCE(
            (
                SELECT array_agg(DISTINCT EXTRACT(YEAR FROM b2.fecha_vencimiento)::INTEGER ORDER BY EXTRACT(YEAR FROM b2.fecha_vencimiento)::INTEGER DESC)
                FROM base b2
                WHERE b2.es_vigente IS TRUE
                  AND NOT b2.es_coop
                  AND b2.regimen_normalizado <> 'perpetuo'
                  AND b2.fecha_vencimiento_valida IS TRUE
                  AND b2.fecha_vencimiento IS NOT NULL
            ),
            ARRAY[]::INTEGER[]
        ) AS anios_disponibles
    FROM base b;
END;
$$;

-- ----------------------------------------------------------------------------
-- 11. BUSCADOR PAGINADO DE CONCESIONES CON FILTROS NORMATIVOS Y GRUPO 28
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.buscar_concesiones_unaccent(
    TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER
);

CREATE OR REPLACE FUNCTION public.buscar_concesiones_unaccent(
    p_query               TEXT DEFAULT NULL,
    p_anio_vencimiento    INTEGER DEFAULT NULL,
    p_mes_vencimiento     INTEGER DEFAULT NULL,
    p_venc_desde          DATE DEFAULT NULL,
    p_venc_hasta          DATE DEFAULT NULL,
    p_ventana_dias        INTEGER DEFAULT NULL,
    p_regimen             TEXT DEFAULT NULL,
    p_regimen_normativo   TEXT DEFAULT NULL,
    p_estado              TEXT DEFAULT NULL,
    p_categoria           TEXT DEFAULT NULL,
    p_sector_codigo       TEXT DEFAULT NULL,
    p_grupo_codigo        TEXT DEFAULT NULL,
    p_solo_revision       BOOLEAN DEFAULT FALSE,
    p_incluir_finalizadas BOOLEAN DEFAULT FALSE,
    p_fecha_referencia    DATE DEFAULT NULL,
    p_order_by            TEXT DEFAULT 'vencimiento',
    p_order_asc           BOOLEAN DEFAULT TRUE,
    p_limit               INTEGER DEFAULT 25,
    p_offset              INTEGER DEFAULT 0
)
RETURNS TABLE (
    concesion_id                 UUID,
    unidad_id                    UUID,
    codigo_interno               TEXT,
    numero_original              TEXT,
    categoria_normalizada        public.enum_categoria_unidad,
    categoria_original           TEXT,
    sector_codigo                TEXT,
    sector_nombre                TEXT,
    grupo_id                     UUID,
    grupo_codigo                 TEXT,
    grupo_nombre                 TEXT,
    calle_original               TEXT,
    fila_original                TEXT,
    zona_original                TEXT,
    regimen_normalizado          public.enum_regimen_concesion,
    regimen_original             TEXT,
    estado_administrativo        public.enum_estado_concesion,
    estado_calculado             TEXT,
    es_vigente                   BOOLEAN,
    fecha_inicio                 DATE,
    fecha_vencimiento            DATE,
    fecha_vencimiento_original   TEXT,
    fecha_vencimiento_valida     BOOLEAN,
    dias_hasta_vencimiento       INTEGER,
    plazo_descripcion            TEXT,
    periodo_anios                INTEGER,
    numero_expediente            TEXT,
    fecha_finalizacion           DATE,
    motivo_finalizacion          TEXT,
    observaciones                TEXT,
    requiere_revision            BOOLEAN,
    origen_planilla              TEXT,
    origen_fila                  INTEGER,
    titulares_vigentes_texto     TEXT,
    titulares_dni_texto          TEXT,
    fallecidos_activos           INTEGER,
    renovaciones_count           INTEGER,
    es_cooperativa               BOOLEAN,
    regimen_normativo            TEXT,
    etiqueta_normativa           TEXT,
    periodos_autorizados_anios   INTEGER[],
    configuracion_normativa_id   UUID,
    ordenanza_referencia         TEXT,
    articulo_referencia          TEXT,
    anio_vigencia_normativa      INTEGER,
    permite_renovacion           BOOLEAN,
    sin_configuracion_normativa  BOOLEAN,
    total_count                  BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_hoy        DATE := COALESCE(p_fecha_referencia, public.hoy_argentina());
    v_limit      INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 25), 500));
    v_offset     INTEGER := GREATEST(0, COALESCE(p_offset, 0));
    v_q_norm     TEXT;
    v_tokens     TEXT[];
    v_order_col  TEXT := lower(COALESCE(p_order_by, 'vencimiento'));
    v_order_asc  BOOLEAN := COALESCE(p_order_asc, TRUE);
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado: sesión sin perfil activo.' USING ERRCODE = '42501';
    END IF;

    v_q_norm := trim(regexp_replace(lower(public.unaccent(COALESCE(p_query, ''))), '\s+', ' ', 'g'));
    IF v_q_norm <> '' THEN
        v_tokens := regexp_split_to_array(v_q_norm, '\s+');
    ELSE
        v_tokens := NULL;
    END IF;

    RETURN QUERY
    WITH filtradas AS (
        SELECT
            c.id AS concesion_id,
            u.id AS unidad_id,
            u.codigo_interno,
            u.numero_original,
            u.categoria_normalizada,
            u.categoria_original,
            s.codigo AS sector_codigo,
            s.nombre AS sector_nombre,
            u.grupo_id,
            g.codigo AS grupo_codigo,
            g.nombre AS grupo_nombre,
            u.calle_original,
            u.fila_original,
            u.zona_original,
            c.regimen_normalizado,
            c.regimen_original,
            c.estado_administrativo,
            public.calcular_estado_concesion_normativo_ar(
                c.es_vigente,
                c.estado_administrativo,
                c.regimen_normalizado,
                c.fecha_vencimiento,
                c.fecha_vencimiento_valida,
                (cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE,
                v_hoy
            ) AS estado_calculado,
            c.es_vigente,
            c.fecha_inicio,
            c.fecha_vencimiento,
            c.fecha_vencimiento_original,
            c.fecha_vencimiento_valida,
            CASE
                WHEN (cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE THEN NULL
                WHEN c.es_vigente IS TRUE
                 AND c.regimen_normalizado <> 'perpetuo'
                 AND c.fecha_vencimiento_valida IS TRUE
                 AND c.fecha_vencimiento IS NOT NULL
                THEN (c.fecha_vencimiento - v_hoy)::INTEGER
                ELSE NULL
            END AS dias_hasta_vencimiento,
            c.plazo_descripcion,
            c.periodo_anios,
            c.numero_expediente,
            c.fecha_finalizacion,
            c.motivo_finalizacion,
            c.observaciones,
            c.requiere_revision,
            u.origen_planilla,
            u.origen_fila,
            COALESCE(tit.nombres_txt, '') AS titulares_vigentes_texto,
            COALESCE(tit.dnis_txt, '') AS titulares_dni_texto,
            COALESCE(oc.fallecidos_activos, 0)::INTEGER AS fallecidos_activos,
            COALESCE(ren.renovaciones_count, 0)::INTEGER AS renovaciones_count,
            ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE) AS es_cooperativa,
            COALESCE(cfg_g.regimen_normativo, cfg_c.regimen_normativo)::TEXT AS regimen_normativo,
            COALESCE(
                cfg_g.etiqueta_publica,
                cfg_c.etiqueta_publica,
                'Sin configuración normativa'
            ) AS etiqueta_normativa,
            COALESCE(cfg_g.periodos_autorizados_anios, cfg_c.periodos_autorizados_anios, '{}'::INTEGER[]) AS periodos_autorizados_anios,
            COALESCE(c.configuracion_normativa_id, cfg_g.id, cfg_c.id) AS configuracion_normativa_id,
            COALESCE(c.ordenanza_referencia, cfg_g.ordenanza_referencia, cfg_c.ordenanza_referencia) AS ordenanza_referencia,
            COALESCE(c.articulo_referencia, cfg_g.articulo_referencia, cfg_c.articulo_referencia) AS articulo_referencia,
            COALESCE(c.anio_vigencia_normativa, cfg_g.anio_vigencia, cfg_c.anio_vigencia) AS anio_vigencia_normativa,
            (
                c.es_vigente IS TRUE
                AND c.regimen_normalizado <> 'perpetuo'
                AND COALESCE(cfg_g.regimen_normativo, cfg_c.regimen_normativo) = 'temporario_municipal'
            ) AS permite_renovacion,
            (COALESCE(cfg_g.id, cfg_c.id) IS NULL) AS sin_configuracion_normativa
        FROM public.concesiones_alquileres c
        JOIN public.unidades_funerarias u ON u.id = c.unidad_id
        LEFT JOIN public.sectores s ON s.id = u.sector_id
        LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
        LEFT JOIN public.configuracion_normativa_concesiones cfg_g
               ON cfg_g.ambito = 'grupo_nicho'
              AND cfg_g.grupo_id = u.grupo_id
              AND cfg_g.estado = 'activa'
              AND u.categoria_normalizada = 'nicho'
        LEFT JOIN public.configuracion_normativa_concesiones cfg_c
               ON cfg_c.ambito = 'categoria_unidad'
              AND cfg_c.categoria_unidad = u.categoria_normalizada
              AND cfg_c.estado = 'activa'
              AND u.categoria_normalizada <> 'nicho'
        LEFT JOIN LATERAL (
            SELECT
                string_agg(t.nombre_completo, ' · ' ORDER BY ut.rol_titularidad, t.nombre_completo) AS nombres_txt,
                string_agg(DISTINCT NULLIF(trim(COALESCE(t.dni_cuit, '')), ''), ', ') AS dnis_txt
            FROM public.unidad_titulares ut
            JOIN public.titulares t ON t.id = ut.titular_id
            WHERE ut.unidad_id = u.id AND ut.es_vigente = TRUE
        ) tit ON TRUE
        LEFT JOIN LATERAL (
            SELECT count(*)::INTEGER AS fallecidos_activos
            FROM public.ocupaciones_fallecidos o
            WHERE o.unidad_id = u.id AND o.activa = TRUE
        ) oc ON TRUE
        LEFT JOIN LATERAL (
            SELECT count(*)::INTEGER AS renovaciones_count
            FROM public.concesiones_renovaciones r
            WHERE r.concesion_id = c.id
        ) ren ON TRUE
        WHERE
            -- Vigentes vs finalizadas
            (
                (p_estado = 'finalizado' AND c.es_vigente IS FALSE)
                OR (COALESCE(p_estado, '') <> 'finalizado' AND (p_incluir_finalizadas IS TRUE OR c.es_vigente IS TRUE))
            )
            -- Filtro de categoría, sector y grupo
            AND (p_categoria IS NULL OR p_categoria = '' OR u.categoria_normalizada::TEXT = p_categoria)
            AND (p_sector_codigo IS NULL OR p_sector_codigo = '' OR s.codigo = p_sector_codigo)
            AND (p_grupo_codigo IS NULL OR p_grupo_codigo = '' OR g.codigo = p_grupo_codigo)
            -- Filtro de régimen histórico/normalizado
            AND (
                p_regimen IS NULL OR p_regimen = ''
                OR (
                    p_regimen = 'desconocido_ambiguo'
                    AND c.regimen_normalizado IN ('desconocido', 'otro', 'prestado')
                    AND NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE)
                )
                OR (p_regimen <> 'desconocido_ambiguo' AND c.regimen_normalizado::TEXT = p_regimen)
            )
            -- Filtro por régimen normativo (temporario_municipal, perpetuo, cooperativa_no_municipal, sin_configuracion)
            AND (
                p_regimen_normativo IS NULL OR p_regimen_normativo = ''
                OR (p_regimen_normativo = 'sin_configuracion' AND COALESCE(cfg_g.id, cfg_c.id) IS NULL)
                OR (p_regimen_normativo <> 'sin_configuracion' AND COALESCE(cfg_g.regimen_normativo, cfg_c.regimen_normativo)::TEXT = p_regimen_normativo)
            )
            -- Filtro de estado dinámico calculado AR (incluye cooperativa_no_municipal)
            AND (
                p_estado IS NULL OR p_estado = ''
                OR public.calcular_estado_concesion_normativo_ar(
                    c.es_vigente,
                    c.estado_administrativo,
                    c.regimen_normalizado,
                    c.fecha_vencimiento,
                    c.fecha_vencimiento_valida,
                    (cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE,
                    v_hoy
                ) = p_estado
            )
            -- Filtros de vencimientos municipales (siempre excluyen perpetuas y Grupo 28 Cooperativa)
            AND (
                p_anio_vencimiento IS NULL
                OR (
                    NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE)
                    AND c.regimen_normalizado <> 'perpetuo'
                    AND c.fecha_vencimiento_valida IS TRUE
                    AND c.fecha_vencimiento IS NOT NULL
                    AND EXTRACT(YEAR FROM c.fecha_vencimiento)::INTEGER = p_anio_vencimiento
                )
            )
            AND (
                p_mes_vencimiento IS NULL
                OR (
                    NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE)
                    AND c.regimen_normalizado <> 'perpetuo'
                    AND c.fecha_vencimiento_valida IS TRUE
                    AND c.fecha_vencimiento IS NOT NULL
                    AND EXTRACT(MONTH FROM c.fecha_vencimiento)::INTEGER = p_mes_vencimiento
                )
            )
            AND (
                p_venc_desde IS NULL
                OR (
                    NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE)
                    AND c.regimen_normalizado <> 'perpetuo'
                    AND c.fecha_vencimiento_valida IS TRUE
                    AND c.fecha_vencimiento IS NOT NULL
                    AND c.fecha_vencimiento >= p_venc_desde
                )
            )
            AND (
                p_venc_hasta IS NULL
                OR (
                    NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE)
                    AND c.regimen_normalizado <> 'perpetuo'
                    AND c.fecha_vencimiento_valida IS TRUE
                    AND c.fecha_vencimiento IS NOT NULL
                    AND c.fecha_vencimiento <= p_venc_hasta
                )
            )
            AND (
                p_ventana_dias IS NULL
                OR (
                    NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE)
                    AND c.es_vigente IS TRUE
                    AND c.regimen_normalizado <> 'perpetuo'
                    AND c.fecha_vencimiento_valida IS TRUE
                    AND c.fecha_vencimiento IS NOT NULL
                    AND c.fecha_vencimiento >= v_hoy
                    AND c.fecha_vencimiento <= (v_hoy + p_ventana_dias)
                )
            )
            -- Solo revisión (excluye Grupo 28 para no generar inconsistencias por ausencia de fecha municipal)
            AND (
                p_solo_revision IS NOT TRUE
                OR (c.requiere_revision IS TRUE AND NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE))
            )
            -- Búsqueda multi-palabra insensible a acentos y mayúsculas
            AND (
                v_tokens IS NULL
                OR NOT EXISTS (
                    SELECT 1
                    FROM unnest(v_tokens) tok
                    WHERE lower(public.unaccent(
                        COALESCE(u.numero_original, '') || ' ' ||
                        COALESCE(u.codigo_interno, '') || ' ' ||
                        COALESCE(u.categoria_original, '') || ' ' ||
                        COALESCE(s.nombre, '') || ' ' ||
                        COALESCE(g.codigo, '') || ' ' ||
                        COALESCE(g.nombre, '') || ' ' ||
                        COALESCE(u.calle_original, '') || ' ' ||
                        COALESCE(u.zona_original, '') || ' ' ||
                        COALESCE(c.numero_expediente, '') || ' ' ||
                        COALESCE(c.regimen_original, '') || ' ' ||
                        COALESCE(cfg_g.etiqueta_publica, '') || ' ' ||
                        COALESCE(tit.nombres_txt, '') || ' ' ||
                        COALESCE(tit.dnis_txt, '')
                    )) NOT LIKE '%' || tok || '%'
                )
            )
    )
    SELECT
        f.*,
        COUNT(*) OVER ()::BIGINT AS total_count
    FROM filtradas f
    ORDER BY
        CASE WHEN v_order_col = 'vencimiento' AND v_order_asc THEN f.fecha_vencimiento END ASC NULLS LAST,
        CASE WHEN v_order_col = 'vencimiento' AND NOT v_order_asc THEN f.fecha_vencimiento END DESC NULLS LAST,
        CASE WHEN v_order_col IN ('numero', 'numero_original') AND v_order_asc THEN lpad(regexp_replace(COALESCE(f.numero_original, ''), '[^0-9]', '', 'g'), 10, '0') END ASC,
        CASE WHEN v_order_col IN ('numero', 'numero_original') AND NOT v_order_asc THEN lpad(regexp_replace(COALESCE(f.numero_original, ''), '[^0-9]', '', 'g'), 10, '0') END DESC,
        CASE WHEN v_order_col = 'regimen' AND v_order_asc THEN f.regimen_normalizado::TEXT END ASC,
        CASE WHEN v_order_col = 'regimen' AND NOT v_order_asc THEN f.regimen_normalizado::TEXT END DESC,
        CASE WHEN v_order_col = 'estado' AND v_order_asc THEN f.estado_calculado END ASC,
        CASE WHEN v_order_col = 'estado' AND NOT v_order_asc THEN f.estado_calculado END DESC,
        CASE WHEN v_order_col = 'titular' AND v_order_asc THEN lower(public.unaccent(f.titulares_vigentes_texto)) END ASC,
        CASE WHEN v_order_col = 'titular' AND NOT v_order_asc THEN lower(public.unaccent(f.titulares_vigentes_texto)) END DESC,
        COALESCE(f.grupo_codigo, 'ZZZ') ASC,
        f.codigo_interno ASC,
        f.concesion_id ASC
    LIMIT v_limit
    OFFSET v_offset;
END;
$$;

-- ----------------------------------------------------------------------------
-- 12. ALTA ATÓMICA DE CONCESIÓN CON VALIDACIÓN NORMATIVA
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.crear_concesion_administrativa(
    UUID, public.enum_regimen_concesion, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION public.crear_concesion_administrativa(
    p_unidad_id                  UUID,
    p_regimen_normalizado        public.enum_regimen_concesion DEFAULT NULL,
    p_fecha_inicio               DATE DEFAULT NULL,
    p_periodo_anios              INTEGER DEFAULT NULL,
    p_fecha_vencimiento          DATE DEFAULT NULL,
    p_plazo_descripcion          TEXT DEFAULT NULL,
    p_numero_expediente          TEXT DEFAULT NULL,
    p_observaciones              TEXT DEFAULT NULL,
    p_requiere_revision          BOOLEAN DEFAULT FALSE,
    p_motivo                     TEXT DEFAULT NULL,
    p_idempotency_key            TEXT DEFAULT NULL,
    p_configuracion_normativa_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid          UUID := auth.uid();
    v_existing     RECORD;
    v_u            RECORD;
    v_norm         RECORD;
    v_regimen      public.enum_regimen_concesion;
    v_fecha_ini    DATE;
    v_fecha_venc   DATE;
    v_periodo      INTEGER;
    v_plazo        TEXT;
    v_estado       public.enum_estado_concesion;
    v_conc_id      UUID;
    v_hoy          DATE := public.hoy_argentina();
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'No tenés permisos para registrar concesiones.' USING ERRCODE = '42501';
    END IF;

    -- Idempotencia temprana
    IF NULLIF(trim(COALESCE(p_idempotency_key, '')), '') IS NOT NULL THEN
        SELECT id, unidad_id, regimen_normalizado, fecha_inicio, fecha_vencimiento, periodo_anios
          INTO v_existing
          FROM public.concesiones_alquileres
         WHERE idempotency_key = trim(p_idempotency_key);
        IF FOUND THEN
            RETURN jsonb_build_object(
                'ok', TRUE,
                'ya_registrado', TRUE,
                'concesion_id', v_existing.id,
                'unidad_id', v_existing.unidad_id,
                'regimen_normalizado', v_existing.regimen_normalizado,
                'fecha_inicio', v_existing.fecha_inicio,
                'fecha_vencimiento', v_existing.fecha_vencimiento,
                'periodo_anios', v_existing.periodo_anios
            );
        END IF;
    END IF;

    -- Bloquear unidad para serializar altas concurrentes
    SELECT id, categoria_normalizada, grupo_id
      INTO v_u
      FROM public.unidades_funerarias
     WHERE id = p_unidad_id
     FOR UPDATE NOWAIT;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    -- Verificar si ya posee una concesión vigente
    IF EXISTS (SELECT 1 FROM public.concesiones_alquileres WHERE unidad_id = p_unidad_id AND es_vigente = TRUE) THEN
        RAISE EXCEPTION 'Esta unidad ya posee una concesión vigente. Utilizá Renovación, Edición, Cambio de régimen o Finalización según corresponda.'
            USING ERRCODE = '23505';
    END IF;

    -- Resolver normativa activa
    SELECT * INTO v_norm FROM public.obtener_normativa_unidad(p_unidad_id);

    IF NOT v_norm.configurada THEN
        RAISE EXCEPTION '%', v_norm.mensaje_normativo USING ERRCODE = '22023';
    END IF;

    IF p_configuracion_normativa_id IS NOT NULL AND p_configuracion_normativa_id <> v_norm.configuracion_normativa_id THEN
        RAISE EXCEPTION 'La configuración normativa enviada no coincide con la vigente para esta unidad.'
            USING ERRCODE = '22023';
    END IF;

    IF v_norm.es_cooperativa THEN
        RAISE EXCEPTION 'Cooperativa — No sujeto a alquiler municipal: la Municipalidad no otorga ni administra concesiones temporarias sobre el Grupo 28.'
            USING ERRCODE = '22023';
    END IF;

    IF v_norm.es_perpetua_normativa THEN
        IF p_regimen_normalizado IS NOT NULL AND p_regimen_normalizado <> 'perpetuo' THEN
            RAISE EXCEPTION 'Esta categoría de unidad funeraria (%) corresponde exclusivamente a régimen Perpetuo.',
                v_u.categoria_normalizada USING ERRCODE = '22023';
        END IF;
        IF p_periodo_anios IS NOT NULL OR p_fecha_vencimiento IS NOT NULL THEN
            RAISE EXCEPTION 'Las unidades de régimen Perpetuo no admiten períodos de alquiler ni fechas de vencimiento.'
                USING ERRCODE = '22023';
        END IF;

        v_regimen := 'perpetuo';
        v_fecha_ini := COALESCE(p_fecha_inicio, v_hoy);
        v_fecha_venc := NULL;
        v_periodo := NULL;
        v_plazo := COALESCE(NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''), 'Perpetuo');
        v_estado := 'perpetuo';
    ELSE
        -- Nicho sujeto a alquiler temporario municipal (Ord. 2699/25 Art. 41)
        IF p_regimen_normalizado = 'perpetuo' THEN
            RAISE EXCEPTION 'No se permite otorgar una concesión perpetua mediante alta ordinaria en nichos sujetos a alquiler temporario municipal.'
                USING ERRCODE = '22023';
        END IF;

        v_regimen := COALESCE(p_regimen_normalizado, 'alquilado'::public.enum_regimen_concesion);
        IF v_regimen NOT IN ('alquilado', 'concesion_temporal') THEN
            RAISE EXCEPTION 'Régimen inválido (%) para alta ordinaria en nichos sujetos a alquiler municipal.', v_regimen
                USING ERRCODE = '22023';
        END IF;

        v_fecha_ini := COALESCE(p_fecha_inicio, v_hoy);
        v_periodo := p_periodo_anios;

        -- Si hay un único período autorizado y no se envió explícitamente, exigir o validar
        IF v_periodo IS NULL THEN
            RAISE EXCEPTION 'Debe seleccionar un período autorizado en años (%).',
                array_to_string(v_norm.periodos_autorizados_anios, ', ')
                USING ERRCODE = '22023';
        END IF;

        IF NOT (v_periodo = ANY(v_norm.periodos_autorizados_anios)) THEN
            RAISE EXCEPTION 'El período de % años no está autorizado para el % según % (%). Períodos permitidos: % años.',
                v_periodo,
                COALESCE(v_norm.grupo_nombre, v_norm.grupo_codigo),
                v_norm.ordenanza_referencia,
                v_norm.articulo_referencia,
                array_to_string(v_norm.periodos_autorizados_anios, ', ')
                USING ERRCODE = '22023';
        END IF;

        v_fecha_venc := public.calcular_vencimiento_anios_calendario(v_fecha_ini, v_periodo);

        IF p_fecha_vencimiento IS NOT NULL AND p_fecha_vencimiento <> v_fecha_venc THEN
            RAISE EXCEPTION 'La fecha de vencimiento enviada (%) no coincide con el cálculo normativo automático (% = % + % años).',
                p_fecha_vencimiento, v_fecha_venc, v_fecha_ini, v_periodo
                USING ERRCODE = '22023';
        END IF;

        v_plazo := COALESCE(
            NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''),
            v_periodo::TEXT || ' años (' || v_norm.ordenanza_referencia || ' — ' || v_norm.articulo_referencia || ')'
        );
        v_estado := CASE
            WHEN v_fecha_venc < v_hoy THEN 'vencido'::public.enum_estado_concesion
            WHEN v_fecha_venc <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
            ELSE 'vigente'::public.enum_estado_concesion
        END;
    END IF;

    INSERT INTO public.concesiones_alquileres (
        unidad_id,
        regimen_normalizado,
        regimen_original,
        estado_administrativo,
        fecha_inicio,
        fecha_vencimiento,
        fecha_vencimiento_valida,
        plazo_descripcion,
        periodo_anios,
        configuracion_normativa_id,
        ordenanza_referencia,
        articulo_referencia,
        anio_vigencia_normativa,
        numero_expediente,
        observaciones,
        es_vigente,
        requiere_revision,
        idempotency_key
    ) VALUES (
        p_unidad_id,
        v_regimen,
        v_regimen::TEXT,
        v_estado,
        v_fecha_ini,
        v_fecha_venc,
        TRUE,
        v_plazo,
        v_periodo,
        v_norm.configuracion_normativa_id,
        v_norm.ordenanza_referencia,
        v_norm.articulo_referencia,
        v_norm.anio_vigencia,
        NULLIF(trim(COALESCE(p_numero_expediente, '')), ''),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        TRUE,
        COALESCE(p_requiere_revision, FALSE),
        NULLIF(trim(COALESCE(p_idempotency_key, '')), '')
    )
    RETURNING id INTO v_conc_id;

    -- Asiento inicial en el historial administrativo
    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        fecha_inicio_nueva,
        fecha_vencimiento_nueva,
        regimen_nuevo,
        plazo_descripcion,
        periodo_anios,
        configuracion_normativa_id,
        ordenanza_referencia,
        articulo_referencia,
        anio_vigencia_normativa,
        motivo,
        numero_expediente_recibo,
        observaciones,
        registrado_por
    ) VALUES (
        v_conc_id,
        'alta',
        v_hoy,
        v_fecha_ini,
        v_fecha_venc,
        v_regimen,
        v_plazo,
        v_periodo,
        v_norm.configuracion_normativa_id,
        v_norm.ordenanza_referencia,
        v_norm.articulo_referencia,
        v_norm.anio_vigencia,
        COALESCE(NULLIF(trim(COALESCE(p_motivo, '')), ''), 'Alta administrativa de concesión conforme a ' || v_norm.ordenanza_referencia),
        NULLIF(trim(COALESCE(p_numero_expediente, '')), ''),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        v_uid
    );

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'concesion_id', v_conc_id,
        'unidad_id', p_unidad_id,
        'regimen_normalizado', v_regimen,
        'fecha_inicio', v_fecha_ini,
        'fecha_vencimiento', v_fecha_venc,
        'periodo_anios', v_periodo,
        'configuracion_normativa_id', v_norm.configuracion_normativa_id,
        'ordenanza_referencia', v_norm.ordenanza_referencia,
        'articulo_referencia', v_norm.articulo_referencia,
        'anio_vigencia', v_norm.anio_vigencia
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 13. RENOVACIÓN ATÓMICA DESDE FECHA EFECTIVA CON VALIDACIÓN NORMATIVA
--     Fórmula confirmada: Nueva fecha vencimiento = Fecha inicio renovación + Período autorizado
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.renovar_concesion_administrativa(
    UUID, DATE, DATE, DATE, public.enum_tipo_renovacion, TEXT, TEXT, TEXT, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION public.renovar_concesion_administrativa(
    p_concesion_id               UUID,
    p_periodo_anios              INTEGER,
    p_fecha_inicio_nueva         DATE DEFAULT NULL,
    p_fecha_tramite              DATE DEFAULT NULL,
    p_tipo_renovacion            public.enum_tipo_renovacion DEFAULT 'renovacion',
    p_plazo_descripcion          TEXT DEFAULT NULL,
    p_numero_expediente          TEXT DEFAULT NULL,
    p_motivo                     TEXT DEFAULT NULL,
    p_observaciones              TEXT DEFAULT NULL,
    p_idempotency_key            TEXT DEFAULT NULL,
    p_fecha_vencimiento_esperada DATE DEFAULT NULL,
    p_configuracion_normativa_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_hoy         DATE := public.hoy_argentina();
    v_existing    RECORD;
    v_conc        RECORD;
    v_norm        RECORD;
    v_fecha_ini   DATE := COALESCE(p_fecha_inicio_nueva, v_hoy);
    v_fecha_tram  DATE := COALESCE(p_fecha_tramite, v_hoy);
    v_nueva_fv    DATE;
    v_reg_nuevo   public.enum_regimen_concesion;
    v_estado_new  public.enum_estado_concesion;
    v_plazo       TEXT;
    v_ren_id      UUID;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'No tenés permisos para renovar concesiones.' USING ERRCODE = '42501';
    END IF;

    IF p_tipo_renovacion NOT IN ('renovacion', 'prorroga', 'regularizacion') THEN
        RAISE EXCEPTION 'Tipo de trámite inválido para renovación (%).', p_tipo_renovacion
            USING ERRCODE = '22023';
    END IF;

    -- Idempotencia temprana
    IF NULLIF(trim(COALESCE(p_idempotency_key, '')), '') IS NOT NULL THEN
        SELECT id, concesion_id, fecha_inicio_nueva, fecha_vencimiento_anterior, fecha_vencimiento_nueva, periodo_anios
          INTO v_existing
          FROM public.concesiones_renovaciones
         WHERE idempotency_key = trim(p_idempotency_key);
        IF FOUND THEN
            RETURN jsonb_build_object(
                'ok', TRUE,
                'ya_registrado', TRUE,
                'renovacion_id', v_existing.id,
                'concesion_id', v_existing.concesion_id,
                'fecha_inicio_nueva', v_existing.fecha_inicio_nueva,
                'fecha_vencimiento_anterior', v_existing.fecha_vencimiento_anterior,
                'fecha_vencimiento_nueva', v_existing.fecha_vencimiento_nueva,
                'periodo_anios', v_existing.periodo_anios
            );
        END IF;
    END IF;

    -- Bloquear concesión para concurrencia (anti doble clic / doble renovación paralela)
    SELECT * INTO v_conc
      FROM public.concesiones_alquileres
     WHERE id = p_concesion_id
     FOR UPDATE NOWAIT;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    IF v_conc.es_vigente IS FALSE OR v_conc.estado_administrativo = 'finalizado' THEN
        RAISE EXCEPTION 'No se puede renovar una concesión administrativamente finalizada.'
            USING ERRCODE = '22023';
    END IF;

    -- Conservar concesiones perpetuas históricas en nichos y categorías perpetuas
    IF v_conc.regimen_normalizado = 'perpetuo' THEN
        RAISE EXCEPTION 'No corresponde renovar una concesión de régimen Perpetuo.'
            USING ERRCODE = '22023';
    END IF;

    -- Validar normativa activa de la unidad
    SELECT * INTO v_norm FROM public.obtener_normativa_unidad(v_conc.unidad_id);

    IF NOT v_norm.configurada THEN
        RAISE EXCEPTION '%', v_norm.mensaje_normativo USING ERRCODE = '22023';
    END IF;

    IF v_norm.es_cooperativa THEN
        RAISE EXCEPTION 'Cooperativa — No sujeto a alquiler municipal: no se habilitan renovaciones municipales para el Grupo 28.'
            USING ERRCODE = '22023';
    END IF;

    IF NOT v_norm.permite_renovacion_muni THEN
        RAISE EXCEPTION 'Esta unidad corresponde a régimen Perpetuo y no admite renovaciones periódicas.'
            USING ERRCODE = '22023';
    END IF;

    IF p_configuracion_normativa_id IS NOT NULL AND p_configuracion_normativa_id <> v_norm.configuracion_normativa_id THEN
        RAISE EXCEPTION 'La configuración normativa enviada está inactiva o no corresponde a este grupo.'
            USING ERRCODE = '22023';
    END IF;

    IF p_periodo_anios IS NULL OR NOT (p_periodo_anios = ANY(v_norm.periodos_autorizados_anios)) THEN
        RAISE EXCEPTION 'El período de % años no está autorizado para el % según % (%). Períodos autorizados: % años.',
            COALESCE(p_periodo_anios::TEXT, 'NULL'),
            COALESCE(v_norm.grupo_nombre, v_norm.grupo_codigo),
            v_norm.ordenanza_referencia,
            v_norm.articulo_referencia,
            array_to_string(v_norm.periodos_autorizados_anios, ', ')
            USING ERRCODE = '22023';
    END IF;

    -- FÓRMULA CONFIRMADA: Nueva fecha vencimiento = Fecha efectiva de inicio + Período autorizado
    -- (independiente del vencimiento anterior; aplica a vencidas y vigentes)
    v_nueva_fv := public.calcular_vencimiento_anios_calendario(v_fecha_ini, p_periodo_anios);

    IF p_fecha_vencimiento_esperada IS NOT NULL AND p_fecha_vencimiento_esperada <> v_nueva_fv THEN
        RAISE EXCEPTION 'La fecha de vencimiento recibida (%) no coincide con el cálculo normativo (% = % + % años).',
            p_fecha_vencimiento_esperada, v_nueva_fv, v_fecha_ini, p_periodo_anios
            USING ERRCODE = '22023';
    END IF;

    -- Prevención de renovación duplicada idéntica (misma fecha de inicio, mismo período y mismo vencimiento)
    IF v_conc.fecha_inicio = v_fecha_ini
       AND v_conc.fecha_vencimiento = v_nueva_fv
       AND v_conc.periodo_anios = p_periodo_anios THEN
        RAISE EXCEPTION 'Ya existe registrada exactamente esta misma renovación (% a %, % años).',
            v_fecha_ini, v_nueva_fv, p_periodo_anios
            USING ERRCODE = '23505';
    END IF;

    v_reg_nuevo := CASE
        WHEN v_conc.regimen_normalizado IN ('alquilado', 'concesion_temporal') THEN v_conc.regimen_normalizado
        ELSE 'alquilado'::public.enum_regimen_concesion
    END;

    v_estado_new := CASE
        WHEN v_nueva_fv < v_hoy THEN 'vencido'::public.enum_estado_concesion
        WHEN v_nueva_fv <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
        ELSE 'vigente'::public.enum_estado_concesion
    END;

    v_plazo := COALESCE(
        NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''),
        p_periodo_anios::TEXT || ' años (' || v_norm.ordenanza_referencia || ' — ' || v_norm.articulo_referencia || ')'
    );

    -- 1. Conservar íntegramente el período anterior y registrar el nuevo en el historial inmutable
    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        regimen_anterior,
        regimen_nuevo,
        plazo_descripcion,
        periodo_anios,
        configuracion_normativa_id,
        ordenanza_referencia,
        articulo_referencia,
        anio_vigencia_normativa,
        motivo,
        numero_expediente_recibo,
        observaciones,
        idempotency_key,
        registrado_por
    ) VALUES (
        p_concesion_id,
        p_tipo_renovacion,
        v_fecha_tram,
        v_fecha_ini,
        v_conc.fecha_vencimiento,
        v_nueva_fv,
        v_conc.regimen_normalizado,
        v_reg_nuevo,
        v_plazo,
        p_periodo_anios,
        v_norm.configuracion_normativa_id,
        v_norm.ordenanza_referencia,
        v_norm.articulo_referencia,
        v_norm.anio_vigencia,
        COALESCE(
            NULLIF(trim(COALESCE(p_motivo, '')), ''),
            'Renovación normativa desde fecha efectiva (' || p_periodo_anios || ' años — ' || v_norm.ordenanza_referencia || ')'
        ),
        NULLIF(trim(COALESCE(p_numero_expediente, '')), ''),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        NULLIF(trim(COALESCE(p_idempotency_key, '')), ''),
        v_uid
    )
    RETURNING id INTO v_ren_id;

    -- 2. Actualizar la concesión vigente (NO modifica titulares, fallecidos ni ocupaciones físicas)
    UPDATE public.concesiones_alquileres
       SET regimen_normalizado        = v_reg_nuevo,
           estado_administrativo      = v_estado_new,
           fecha_inicio               = v_fecha_ini,
           fecha_vencimiento          = v_nueva_fv,
           fecha_vencimiento_valida   = TRUE,
           plazo_descripcion          = v_plazo,
           periodo_anios              = p_periodo_anios,
           configuracion_normativa_id = v_norm.configuracion_normativa_id,
           ordenanza_referencia       = v_norm.ordenanza_referencia,
           articulo_referencia        = v_norm.articulo_referencia,
           anio_vigencia_normativa    = v_norm.anio_vigencia,
           numero_expediente          = COALESCE(NULLIF(trim(COALESCE(p_numero_expediente, '')), ''), numero_expediente),
           observaciones              = COALESCE(NULLIF(trim(COALESCE(p_observaciones, '')), ''), observaciones),
           requiere_revision          = FALSE
     WHERE id = p_concesion_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'renovacion_id', v_ren_id,
        'concesion_id', p_concesion_id,
        'fecha_inicio_anterior', v_conc.fecha_inicio,
        'fecha_vencimiento_anterior', v_conc.fecha_vencimiento,
        'fecha_inicio_nueva', v_fecha_ini,
        'fecha_vencimiento_nueva', v_nueva_fv,
        'periodo_anios', p_periodo_anios,
        'ordenanza_referencia', v_norm.ordenanza_referencia,
        'articulo_referencia', v_norm.articulo_referencia,
        'anio_vigencia', v_norm.anio_vigencia
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 14. ACTUALIZACIÓN DE FINALIZACIÓN, CAMBIO DE RÉGIMEN Y RECTIFICACIÓN (SOLO ADMIN)
--     Incorporan el contexto local verificado y validaciones normativas
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.finalizar_concesion_administrativa(
    UUID, TEXT, DATE, TEXT, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION public.finalizar_concesion_administrativa(
    p_concesion_id      UUID,
    p_motivo            TEXT,
    p_fecha_efectiva    DATE DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_observaciones     TEXT DEFAULT NULL,
    p_idempotency_key   TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid      UUID := auth.uid();
    v_hoy      DATE := public.hoy_argentina();
    v_fecha    DATE := COALESCE(p_fecha_efectiva, v_hoy);
    v_conc     RECORD;
    v_existing RECORD;
    v_ren_id   UUID;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Solo un usuario con rol Administrador puede registrar la finalización administrativa de una concesión.'
            USING ERRCODE = '42501';
    END IF;

    IF length(trim(COALESCE(p_motivo, ''))) < 5 THEN
        RAISE EXCEPTION 'Debés indicar un motivo administrativo de al menos 5 caracteres.'
            USING ERRCODE = '22023';
    END IF;

    IF NULLIF(trim(COALESCE(p_idempotency_key, '')), '') IS NOT NULL THEN
        SELECT id, concesion_id INTO v_existing
          FROM public.concesiones_renovaciones
         WHERE idempotency_key = trim(p_idempotency_key);
        IF FOUND THEN
            RETURN jsonb_build_object('ok', TRUE, 'ya_registrado', TRUE, 'renovacion_id', v_existing.id, 'concesion_id', v_existing.concesion_id);
        END IF;
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    IF v_conc.es_vigente IS FALSE THEN
        RAISE EXCEPTION 'La concesión ya se encuentra finalizada.' USING ERRCODE = '22023';
    END IF;

    PERFORM set_config('app.cementerio_op_context', 'finalizacion_admin', TRUE);

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        regimen_anterior,
        regimen_nuevo,
        motivo,
        numero_expediente_recibo,
        observaciones,
        idempotency_key,
        registrado_por
    ) VALUES (
        p_concesion_id,
        'finalizacion',
        v_fecha,
        v_conc.fecha_vencimiento,
        NULL,
        v_conc.regimen_normalizado,
        v_conc.regimen_normalizado,
        trim(p_motivo),
        NULLIF(trim(COALESCE(p_numero_expediente, '')), ''),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        NULLIF(trim(COALESCE(p_idempotency_key, '')), ''),
        v_uid
    )
    RETURNING id INTO v_ren_id;

    UPDATE public.concesiones_alquileres
       SET es_vigente            = FALSE,
           estado_administrativo = 'finalizado',
           fecha_finalizacion    = v_fecha,
           motivo_finalizacion   = trim(p_motivo),
           numero_expediente     = COALESCE(NULLIF(trim(COALESCE(p_numero_expediente, '')), ''), numero_expediente),
           observaciones         = COALESCE(NULLIF(trim(COALESCE(p_observaciones, '')), ''), observaciones)
     WHERE id = p_concesion_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'renovacion_id', v_ren_id,
        'concesion_id', p_concesion_id,
        'fecha_finalizacion', v_fecha
    );
END;
$$;

DROP FUNCTION IF EXISTS public.cambiar_regimen_concesion(
    UUID, public.enum_regimen_concesion, TEXT, DATE, DATE, TEXT, TEXT, TEXT, DATE, TEXT
);

CREATE OR REPLACE FUNCTION public.cambiar_regimen_concesion(
    p_concesion_id               UUID,
    p_nuevo_regimen              public.enum_regimen_concesion,
    p_motivo                     TEXT,
    p_fecha_inicio               DATE DEFAULT NULL,
    p_periodo_anios              INTEGER DEFAULT NULL,
    p_fecha_vencimiento          DATE DEFAULT NULL,
    p_plazo_descripcion          TEXT DEFAULT NULL,
    p_numero_expediente          TEXT DEFAULT NULL,
    p_observaciones              TEXT DEFAULT NULL,
    p_fecha_efectiva             DATE DEFAULT NULL,
    p_idempotency_key            TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_hoy         DATE := public.hoy_argentina();
    v_fecha_ef    DATE := COALESCE(p_fecha_efectiva, v_hoy);
    v_conc        RECORD;
    v_norm        RECORD;
    v_existing    RECORD;
    v_fecha_ini   DATE;
    v_nueva_fv    DATE;
    v_periodo     INTEGER;
    v_plazo       TEXT;
    v_estado_new  public.enum_estado_concesion;
    v_ren_id      UUID;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Solo un usuario con rol Administrador puede cambiar el régimen de una concesión.'
            USING ERRCODE = '42501';
    END IF;

    IF length(trim(COALESCE(p_motivo, ''))) < 5 THEN
        RAISE EXCEPTION 'Debés indicar un motivo administrativo de al menos 5 caracteres.'
            USING ERRCODE = '22023';
    END IF;

    IF NULLIF(trim(COALESCE(p_idempotency_key, '')), '') IS NOT NULL THEN
        SELECT id, concesion_id INTO v_existing
          FROM public.concesiones_renovaciones
         WHERE idempotency_key = trim(p_idempotency_key);
        IF FOUND THEN
            RETURN jsonb_build_object('ok', TRUE, 'ya_registrado', TRUE, 'renovacion_id', v_existing.id, 'concesion_id', v_existing.concesion_id);
        END IF;
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    IF v_conc.es_vigente IS FALSE THEN
        RAISE EXCEPTION 'No se puede cambiar el régimen de una concesión finalizada.' USING ERRCODE = '22023';
    END IF;

    IF v_conc.regimen_normalizado = p_nuevo_regimen THEN
        RAISE EXCEPTION 'El nuevo régimen coincide con el régimen vigente (%).', v_conc.regimen_normalizado
            USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_norm FROM public.obtener_normativa_unidad(v_conc.unidad_id);

    IF v_norm.es_cooperativa THEN
        RAISE EXCEPTION 'Cooperativa — No sujeto a alquiler municipal: no corresponde cambiar a régimen de alquiler municipal una unidad del Grupo 28.'
            USING ERRCODE = '22023';
    END IF;

    IF v_norm.es_perpetua_normativa AND p_nuevo_regimen <> 'perpetuo' THEN
        RAISE EXCEPTION 'Las categorías exclusivamente perpetuas no pueden cambiarse a un régimen temporario municipal.'
            USING ERRCODE = '22023';
    END IF;

    IF p_nuevo_regimen = 'perpetuo' THEN
        v_fecha_ini := COALESCE(p_fecha_inicio, v_conc.fecha_inicio, v_fecha_ef);
        v_nueva_fv := NULL;
        v_periodo := NULL;
        v_plazo := COALESCE(NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''), 'Perpetuo');
        v_estado_new := 'perpetuo';
    ELSIF p_nuevo_regimen IN ('alquilado', 'concesion_temporal') THEN
        IF NOT v_norm.configurada OR NOT v_norm.permite_renovacion_muni THEN
            RAISE EXCEPTION 'La unidad no posee configuración normativa temporaria activa para cambiar a régimen temporario.'
                USING ERRCODE = '22023';
        END IF;
        v_fecha_ini := COALESCE(p_fecha_inicio, v_fecha_ef);
        v_periodo := p_periodo_anios;
        IF v_periodo IS NULL OR NOT (v_periodo = ANY(v_norm.periodos_autorizados_anios)) THEN
            RAISE EXCEPTION 'Debe indicar un período autorizado para el grupo (% años).',
                array_to_string(v_norm.periodos_autorizados_anios, ', ')
                USING ERRCODE = '22023';
        END IF;
        v_nueva_fv := public.calcular_vencimiento_anios_calendario(v_fecha_ini, v_periodo);
        IF p_fecha_vencimiento IS NOT NULL AND p_fecha_vencimiento <> v_nueva_fv THEN
            RAISE EXCEPTION 'La fecha de vencimiento (%) no coincide con el cálculo normativo (%).',
                p_fecha_vencimiento, v_nueva_fv USING ERRCODE = '22023';
        END IF;
        v_plazo := COALESCE(
            NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''),
            v_periodo::TEXT || ' años (' || v_norm.ordenanza_referencia || ' — ' || v_norm.articulo_referencia || ')'
        );
        v_estado_new := CASE
            WHEN v_nueva_fv < v_hoy THEN 'vencido'::public.enum_estado_concesion
            WHEN v_nueva_fv <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
            ELSE 'vigente'::public.enum_estado_concesion
        END;
    ELSE
        RAISE EXCEPTION 'El cambio de régimen solo admite destinos perpetuo, alquilado o concesion_temporal.'
            USING ERRCODE = '22023';
    END IF;

    PERFORM set_config('app.cementerio_op_context', 'cambio_regimen_admin', TRUE);

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        regimen_anterior,
        regimen_nuevo,
        plazo_descripcion,
        periodo_anios,
        configuracion_normativa_id,
        ordenanza_referencia,
        articulo_referencia,
        anio_vigencia_normativa,
        motivo,
        numero_expediente_recibo,
        observaciones,
        idempotency_key,
        registrado_por
    ) VALUES (
        p_concesion_id,
        'cambio_regimen',
        v_fecha_ef,
        v_fecha_ini,
        v_conc.fecha_vencimiento,
        v_nueva_fv,
        v_conc.regimen_normalizado,
        p_nuevo_regimen,
        v_plazo,
        v_periodo,
        v_norm.configuracion_normativa_id,
        v_norm.ordenanza_referencia,
        v_norm.articulo_referencia,
        v_norm.anio_vigencia,
        trim(p_motivo),
        NULLIF(trim(COALESCE(p_numero_expediente, '')), ''),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        NULLIF(trim(COALESCE(p_idempotency_key, '')), ''),
        v_uid
    )
    RETURNING id INTO v_ren_id;

    UPDATE public.concesiones_alquileres
       SET regimen_normalizado        = p_nuevo_regimen,
           estado_administrativo      = v_estado_new,
           fecha_inicio               = v_fecha_ini,
           fecha_vencimiento          = v_nueva_fv,
           fecha_vencimiento_valida   = TRUE,
           plazo_descripcion          = v_plazo,
           periodo_anios              = v_periodo,
           configuracion_normativa_id = v_norm.configuracion_normativa_id,
           ordenanza_referencia       = v_norm.ordenanza_referencia,
           articulo_referencia        = v_norm.articulo_referencia,
           anio_vigencia_normativa    = v_norm.anio_vigencia,
           numero_expediente          = COALESCE(NULLIF(trim(COALESCE(p_numero_expediente, '')), ''), numero_expediente),
           observaciones              = COALESCE(NULLIF(trim(COALESCE(p_observaciones, '')), ''), observaciones),
           requiere_revision          = FALSE
     WHERE id = p_concesion_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'renovacion_id', v_ren_id,
        'concesion_id', p_concesion_id,
        'regimen_anterior', v_conc.regimen_normalizado,
        'regimen_nuevo', p_nuevo_regimen,
        'fecha_vencimiento_nueva', v_nueva_fv,
        'periodo_anios', v_periodo
    );
END;
$$;

DROP FUNCTION IF EXISTS public.rectificar_concesion_administrativa(
    UUID, TEXT, public.enum_regimen_concesion, DATE, DATE, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION public.rectificar_concesion_administrativa(
    p_concesion_id             UUID,
    p_motivo                   TEXT,
    p_regimen_normalizado      public.enum_regimen_concesion DEFAULT NULL,
    p_fecha_inicio             DATE DEFAULT NULL,
    p_fecha_vencimiento        DATE DEFAULT NULL,
    p_limpiar_vencimiento      BOOLEAN DEFAULT FALSE,
    p_plazo_descripcion        TEXT DEFAULT NULL,
    p_numero_expediente        TEXT DEFAULT NULL,
    p_requiere_revision        BOOLEAN DEFAULT NULL,
    p_observaciones            TEXT DEFAULT NULL,
    p_idempotency_key          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_hoy         DATE := public.hoy_argentina();
    v_conc        RECORD;
    v_existing    RECORD;
    v_reg_final   public.enum_regimen_concesion;
    v_ini_final   DATE;
    v_fv_final    DATE;
    v_estado_new  public.enum_estado_concesion;
    v_ren_id      UUID;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Solo un usuario con rol Administrador puede rectificar datos administrativos de una concesión.'
            USING ERRCODE = '42501';
    END IF;

    IF length(trim(COALESCE(p_motivo, ''))) < 8 THEN
        RAISE EXCEPTION 'Debés indicar un motivo detallado de rectificación (al menos 8 caracteres).'
            USING ERRCODE = '22023';
    END IF;

    IF NULLIF(trim(COALESCE(p_idempotency_key, '')), '') IS NOT NULL THEN
        SELECT id, concesion_id INTO v_existing
          FROM public.concesiones_renovaciones
         WHERE idempotency_key = trim(p_idempotency_key);
        IF FOUND THEN
            RETURN jsonb_build_object('ok', TRUE, 'ya_registrado', TRUE, 'renovacion_id', v_existing.id, 'concesion_id', v_existing.concesion_id);
        END IF;
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE NOWAIT;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = 'P0002';
    END IF;

    v_reg_final := COALESCE(p_regimen_normalizado, v_conc.regimen_normalizado);
    v_ini_final := COALESCE(p_fecha_inicio, v_conc.fecha_inicio);
    v_fv_final  := CASE
        WHEN v_reg_final = 'perpetuo' OR p_limpiar_vencimiento IS TRUE THEN NULL
        WHEN p_fecha_vencimiento IS NOT NULL THEN p_fecha_vencimiento
        ELSE v_conc.fecha_vencimiento
    END;

    IF v_reg_final = 'perpetuo' AND p_fecha_vencimiento IS NOT NULL AND NOT COALESCE(p_limpiar_vencimiento, FALSE) THEN
        RAISE EXCEPTION 'No se puede asignar fecha de vencimiento a una concesión Perpetua.'
            USING ERRCODE = '22023';
    END IF;

    IF v_ini_final IS NOT NULL AND v_fv_final IS NOT NULL AND v_fv_final < v_ini_final THEN
        RAISE EXCEPTION 'La fecha de vencimiento (%) no puede ser anterior a la fecha de inicio (%).',
            v_fv_final, v_ini_final USING ERRCODE = '22023';
    END IF;

    v_estado_new := CASE
        WHEN v_conc.es_vigente IS FALSE THEN 'finalizado'::public.enum_estado_concesion
        WHEN v_reg_final = 'perpetuo' THEN 'perpetuo'::public.enum_estado_concesion
        WHEN v_fv_final IS NULL THEN 'sin_fecha_definida'::public.enum_estado_concesion
        WHEN v_fv_final < v_hoy THEN 'vencido'::public.enum_estado_concesion
        WHEN v_fv_final <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
        ELSE 'vigente'::public.enum_estado_concesion
    END;

    PERFORM set_config('app.cementerio_op_context', 'rectificacion_admin', TRUE);

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        regimen_anterior,
        regimen_nuevo,
        plazo_descripcion,
        motivo,
        numero_expediente_recibo,
        observaciones,
        idempotency_key,
        registrado_por
    ) VALUES (
        p_concesion_id,
        'rectificacion',
        v_hoy,
        v_ini_final,
        v_conc.fecha_vencimiento,
        v_fv_final,
        v_conc.regimen_normalizado,
        v_reg_final,
        COALESCE(NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''), v_conc.plazo_descripcion),
        trim(p_motivo),
        NULLIF(trim(COALESCE(p_numero_expediente, '')), ''),
        NULLIF(trim(COALESCE(p_observaciones, '')), ''),
        NULLIF(trim(COALESCE(p_idempotency_key, '')), ''),
        v_uid
    )
    RETURNING id INTO v_ren_id;

    UPDATE public.concesiones_alquileres
       SET regimen_normalizado      = v_reg_final,
           estado_administrativo    = v_estado_new,
           fecha_inicio             = v_ini_final,
           fecha_vencimiento        = v_fv_final,
           fecha_vencimiento_valida = TRUE,
           plazo_descripcion        = COALESCE(NULLIF(trim(COALESCE(p_plazo_descripcion, '')), ''), plazo_descripcion),
           numero_expediente        = COALESCE(NULLIF(trim(COALESCE(p_numero_expediente, '')), ''), numero_expediente),
           requiere_revision        = COALESCE(p_requiere_revision, requiere_revision),
           observaciones            = COALESCE(NULLIF(trim(COALESCE(p_observaciones, '')), ''), observaciones)
     WHERE id = p_concesion_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'renovacion_id', v_ren_id,
        'concesion_id', p_concesion_id,
        'regimen_normalizado', v_reg_final,
        'fecha_inicio', v_ini_final,
        'fecha_vencimiento', v_fv_final
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 15. PERMISOS EXPLÍCITOS DE FUNCIONES (SOLO authenticated; NUNCA PUBLIC/anon)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.calcular_vencimiento_anios_calendario(DATE, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calcular_vencimiento_anios_calendario(DATE, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_normativa_unidad(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_normativa_unidad(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.calcular_estado_concesion_normativo_ar(BOOLEAN, public.enum_estado_concesion, public.enum_regimen_concesion, DATE, BOOLEAN, BOOLEAN, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calcular_estado_concesion_normativo_ar(BOOLEAN, public.enum_estado_concesion, public.enum_regimen_concesion, DATE, BOOLEAN, BOOLEAN, DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.listar_configuracion_normativa(BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.listar_configuracion_normativa(BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.guardar_configuracion_normativa(TEXT, UUID, public.enum_categoria_unidad, public.enum_regimen_normativo, INTEGER[], TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.guardar_configuracion_normativa(TEXT, UUID, public.enum_categoria_unidad, public.enum_regimen_normativo, INTEGER[], TEXT, TEXT, INTEGER, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_resumen_concesiones_ar(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_concesiones_ar(DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_concesiones_unaccent(TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_concesiones_unaccent(TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.crear_concesion_administrativa(UUID, public.enum_regimen_concesion, DATE, INTEGER, DATE, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crear_concesion_administrativa(UUID, public.enum_regimen_concesion, DATE, INTEGER, DATE, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT, UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.renovar_concesion_administrativa(UUID, INTEGER, DATE, DATE, public.enum_tipo_renovacion, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.renovar_concesion_administrativa(UUID, INTEGER, DATE, DATE, public.enum_tipo_renovacion, TEXT, TEXT, TEXT, TEXT, TEXT, DATE, UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.finalizar_concesion_administrativa(UUID, TEXT, DATE, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalizar_concesion_administrativa(UUID, TEXT, DATE, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.cambiar_regimen_concesion(UUID, public.enum_regimen_concesion, TEXT, DATE, INTEGER, DATE, TEXT, TEXT, TEXT, DATE, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cambiar_regimen_concesion(UUID, public.enum_regimen_concesion, TEXT, DATE, INTEGER, DATE, TEXT, TEXT, TEXT, DATE, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rectificar_concesion_administrativa(UUID, TEXT, public.enum_regimen_concesion, DATE, DATE, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rectificar_concesion_administrativa(UUID, TEXT, public.enum_regimen_concesion, DATE, DATE, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';

