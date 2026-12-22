-- ============================================================================
-- ETAPA 4.4 — CONCESIONES, ALQUILERES Y VENCIMIENTOS (MIGRACIÓN ADITIVA Y RPCs)
-- ============================================================================
-- Principios:
--   - 100% aditiva y no destructiva: 0 de los 4.414 registros migrados modificados.
--   - Todas las funciones nuevas son SECURITY INVOKER (respetan RLS + InitPlan).
--   - Cálculo de vencimientos y estados dinámicos usando fecha local de Argentina
--     (America/Argentina/Cordoba), sin mutaciones masivas y sin inventar fechas.
--   - Independencia estricta entre situación administrativa de la concesión,
--     titularidad, ocupación física y movimientos de restos.
--   - Permisos conservadores:
--       * administrador: alta, edición, renovación, finalización, cambio de
--         régimen explícito, rectificación autorizada y auditoría.
--       * operador: alta, edición administrativa y renovación temporal.
--       * consulta: exclusivamente lectura (y exportación filtrada según RLS).
--   - Acceso revocado a PUBLIC y anon; habilitado exclusivamente a authenticated.
-- ============================================================================

-- 1. Ampliación aditiva de ENUM enum_tipo_renovacion
ALTER TYPE public.enum_tipo_renovacion ADD VALUE IF NOT EXISTS 'alta';
ALTER TYPE public.enum_tipo_renovacion ADD VALUE IF NOT EXISTS 'finalizacion';
ALTER TYPE public.enum_tipo_renovacion ADD VALUE IF NOT EXISTS 'rectificacion';

-- 2. Columnas aditivas opcionales en concesiones_alquileres y concesiones_renovaciones
ALTER TABLE public.concesiones_alquileres
    ADD COLUMN IF NOT EXISTS plazo_descripcion text NULL,
    ADD COLUMN IF NOT EXISTS fecha_finalizacion date NULL,
    ADD COLUMN IF NOT EXISTS motivo_finalizacion text NULL,
    ADD COLUMN IF NOT EXISTS idempotency_key text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_concesiones_idempotency_key
    ON public.concesiones_alquileres (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

ALTER TABLE public.concesiones_renovaciones
    ADD COLUMN IF NOT EXISTS regimen_anterior public.enum_regimen_concesion NULL,
    ADD COLUMN IF NOT EXISTS regimen_nuevo public.enum_regimen_concesion NULL,
    ADD COLUMN IF NOT EXISTS fecha_inicio_nueva date NULL,
    ADD COLUMN IF NOT EXISTS plazo_descripcion text NULL,
    ADD COLUMN IF NOT EXISTS motivo text NULL,
    ADD COLUMN IF NOT EXISTS idempotency_key text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_renovaciones_idempotency_key
    ON public.concesiones_renovaciones (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Permitir fechas anteriores en rectificación / cambio_regimen / finalizacion,
-- manteniendo fecha_vencimiento_nueva >= fecha_vencimiento_anterior en renovacion / prorroga
ALTER TABLE public.concesiones_renovaciones
    DROP CONSTRAINT IF EXISTS chk_renovaciones_fechas;

ALTER TABLE public.concesiones_renovaciones
    ADD CONSTRAINT chk_renovaciones_fechas CHECK (
        tipo_evento IN ('rectificacion', 'cambio_regimen', 'finalizacion', 'alta', 'regularizacion')
        OR fecha_vencimiento_nueva IS NULL
        OR fecha_vencimiento_anterior IS NULL
        OR fecha_vencimiento_nueva >= fecha_vencimiento_anterior
    );

-- 3. Fecha local de Argentina y función única de cálculo de estado administrativo
CREATE OR REPLACE FUNCTION public.hoy_argentina()
RETURNS DATE
LANGUAGE sql
STABLE
AS $$
    SELECT (now() AT TIME ZONE 'America/Argentina/Cordoba')::date;
$$;

CREATE OR REPLACE FUNCTION public.calcular_estado_concesion_ar(
    p_es_vigente BOOLEAN,
    p_estado_administrativo public.enum_estado_concesion,
    p_regimen public.enum_regimen_concesion,
    p_fecha_vencimiento DATE,
    p_fecha_vencimiento_valida BOOLEAN,
    p_hoy DATE DEFAULT NULL
)
RETURNS TEXT
LANGUAGE sql
STABLE
AS $$
    SELECT CASE
        WHEN p_es_vigente IS FALSE OR p_estado_administrativo = 'finalizado' THEN 'finalizado'
        WHEN p_regimen = 'perpetuo' THEN 'perpetuo'
        WHEN p_fecha_vencimiento_valida IS FALSE OR p_estado_administrativo = 'dato_invalido' THEN 'dato_invalido'
        WHEN p_fecha_vencimiento IS NULL THEN 'sin_fecha_definida'
        WHEN p_fecha_vencimiento < COALESCE(p_hoy, public.hoy_argentina()) THEN 'vencido'
        WHEN p_fecha_vencimiento <= (COALESCE(p_hoy, public.hoy_argentina()) + 30) THEN 'proximo_vencer'
        ELSE 'vigente'
    END;
$$;

-- Alinear la vista existente v_unidades_resumen_ocupacion con fecha local de Argentina (sin alterar su contrato de columnas)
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
        ELSE public.calcular_estado_concesion_ar(
            c.es_vigente,
            c.estado_administrativo,
            c.regimen_normalizado,
            c.fecha_vencimiento,
            c.fecha_vencimiento_valida,
            public.hoy_argentina()
        )
    END AS estado_vencimiento_calculado,
    CASE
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
LEFT JOIN (
    SELECT unidad_id, count(*)::integer AS fallecidos_activos
      FROM public.ocupaciones_fallecidos
     WHERE activa = true
     GROUP BY unidad_id
) oc ON oc.unidad_id = u.id
LEFT JOIN public.concesiones_alquileres c
       ON c.unidad_id = u.id AND c.es_vigente = true;

-- ============================================================================
-- 4. PANEL DE SITUACIÓN ADMINISTRATIVA (CONTEOS REALES CON FECHA ARGENTINA)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.obtener_resumen_concesiones_ar(
    p_fecha_referencia DATE DEFAULT NULL
)
RETURNS TABLE (
    fecha_referencia_ar DATE,
    total_concesiones_vigentes BIGINT,
    total_finalizadas_historicas BIGINT,
    temporales_vigentes BIGINT,
    proximas_vencer_30d BIGINT,
    vencidas BIGINT,
    perpetuas BIGINT,
    sin_fecha_vencimiento BIGINT,
    dato_invalido BIGINT,
    vencen_proximos_60d BIGINT,
    vencen_proximos_90d BIGINT,
    regimen_desconocido_ambiguo BIGINT,
    requiere_revision BIGINT,
    anios_disponibles INTEGER[]
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_hoy DATE := COALESCE(p_fecha_referencia, public.hoy_argentina());
BEGIN
    RETURN QUERY
    WITH eval AS (
        SELECT
            c.id,
            c.es_vigente,
            c.regimen_normalizado,
            c.fecha_vencimiento,
            c.fecha_vencimiento_valida,
            c.requiere_revision,
            public.calcular_estado_concesion_ar(
                c.es_vigente,
                c.estado_administrativo,
                c.regimen_normalizado,
                c.fecha_vencimiento,
                c.fecha_vencimiento_valida,
                v_hoy
            ) AS est
        FROM public.concesiones_alquileres c
    ),
    anios AS (
        SELECT COALESCE(
            ARRAY_AGG(DISTINCT EXTRACT(YEAR FROM c.fecha_vencimiento)::INTEGER ORDER BY EXTRACT(YEAR FROM c.fecha_vencimiento)::INTEGER DESC),
            ARRAY[]::INTEGER[]
        ) AS lista
        FROM public.concesiones_alquileres c
        WHERE c.fecha_vencimiento IS NOT NULL
          AND c.fecha_vencimiento_valida IS TRUE
    )
    SELECT
        v_hoy AS fecha_referencia_ar,
        COUNT(*) FILTER (WHERE e.est <> 'finalizado') AS total_concesiones_vigentes,
        COUNT(*) FILTER (WHERE e.est = 'finalizado') AS total_finalizadas_historicas,
        COUNT(*) FILTER (WHERE e.est = 'vigente') AS temporales_vigentes,
        COUNT(*) FILTER (WHERE e.est = 'proximo_vencer') AS proximas_vencer_30d,
        COUNT(*) FILTER (WHERE e.est = 'vencido') AS vencidas,
        COUNT(*) FILTER (WHERE e.est = 'perpetuo') AS perpetuas,
        COUNT(*) FILTER (WHERE e.est = 'sin_fecha_definida') AS sin_fecha_vencimiento,
        COUNT(*) FILTER (WHERE e.est = 'dato_invalido') AS dato_invalido,
        COUNT(*) FILTER (
            WHERE e.est IN ('vigente', 'proximo_vencer')
              AND e.fecha_vencimiento IS NOT NULL
              AND e.fecha_vencimiento >= v_hoy
              AND e.fecha_vencimiento <= (v_hoy + 60)
        ) AS vencen_proximos_60d,
        COUNT(*) FILTER (
            WHERE e.est IN ('vigente', 'proximo_vencer')
              AND e.fecha_vencimiento IS NOT NULL
              AND e.fecha_vencimiento >= v_hoy
              AND e.fecha_vencimiento <= (v_hoy + 90)
        ) AS vencen_proximos_90d,
        COUNT(*) FILTER (
            WHERE e.est <> 'finalizado'
              AND e.regimen_normalizado IN ('desconocido', 'otro')
        ) AS regimen_desconocido_ambiguo,
        COUNT(*) FILTER (
            WHERE e.est <> 'finalizado'
              AND e.requiere_revision IS TRUE
        ) AS requiere_revision,
        a.lista AS anios_disponibles
    FROM eval e
    CROSS JOIN anios a
    GROUP BY a.lista;
END;
$$;

-- ============================================================================
-- 5. PADRÓN PAGINADO DE CONCESIONES (FILTROS AND + BÚSQUEDA UNACCENT + AR)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.buscar_concesiones_unaccent(
    p_termino TEXT DEFAULT NULL,
    p_anio_vencimiento INTEGER DEFAULT NULL,
    p_mes_vencimiento INTEGER DEFAULT NULL,
    p_fecha_desde DATE DEFAULT NULL,
    p_fecha_hasta DATE DEFAULT NULL,
    p_ventana_dias INTEGER DEFAULT NULL,
    p_regimen TEXT DEFAULT NULL,
    p_estado TEXT DEFAULT NULL,
    p_categoria TEXT DEFAULT NULL,
    p_sector_codigo TEXT DEFAULT NULL,
    p_grupo_codigo TEXT DEFAULT NULL,
    p_solo_revision BOOLEAN DEFAULT FALSE,
    p_incluir_historicas BOOLEAN DEFAULT FALSE,
    p_fecha_referencia DATE DEFAULT NULL,
    p_order_by TEXT DEFAULT 'vencimiento',
    p_ascending BOOLEAN DEFAULT TRUE,
    p_limit INTEGER DEFAULT 25,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    concesion_id UUID,
    unidad_id UUID,
    codigo_interno TEXT,
    numero_original TEXT,
    categoria_normalizada public.enum_categoria_unidad,
    sector_codigo TEXT,
    sector_nombre TEXT,
    grupo_codigo TEXT,
    zona_original TEXT,
    calle_original TEXT,
    fila_original TEXT,
    nivel_planta TEXT,
    regimen_normalizado public.enum_regimen_concesion,
    regimen_original TEXT,
    estado_administrativo public.enum_estado_concesion,
    estado_calculado TEXT,
    es_vigente BOOLEAN,
    fecha_inicio DATE,
    fecha_vencimiento DATE,
    fecha_vencimiento_original TEXT,
    fecha_vencimiento_valida BOOLEAN,
    dias_hasta_vencimiento INTEGER,
    plazo_descripcion TEXT,
    numero_expediente TEXT,
    observaciones TEXT,
    fecha_finalizacion DATE,
    motivo_finalizacion TEXT,
    requiere_revision BOOLEAN,
    fallecidos_activos INTEGER,
    titulares_vigentes TEXT,
    titular_dni_cuit TEXT,
    renovaciones_count INTEGER,
    origen_planilla TEXT,
    origen_fila INTEGER,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_hoy DATE := COALESCE(p_fecha_referencia, public.hoy_argentina());
    v_term TEXT := NULLIF(btrim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '[,.;]+', ' ', 'g')), '');
    v_tokens TEXT[] := NULL;
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 1000);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_ord TEXT := COALESCE(p_order_by, 'vencimiento');
    v_asc BOOLEAN := COALESCE(p_ascending, TRUE);
    v_reg TEXT := NULLIF(btrim(COALESCE(p_regimen, '')), '');
    v_est TEXT := NULLIF(btrim(COALESCE(p_estado, '')), '');
    v_win INTEGER := CASE WHEN p_ventana_dias IN (30, 60, 90) THEN p_ventana_dias ELSE NULL END;
BEGIN
    IF v_term IS NOT NULL THEN
        v_tokens := array_remove(regexp_split_to_array(v_term, '\s+'), '');
        IF array_length(v_tokens, 1) IS NULL THEN
            v_tokens := NULL;
        END IF;
    END IF;

    RETURN QUERY
    WITH tits AS (
        SELECT
            ut.unidad_id,
            string_agg(t.nombre_completo, ' / ' ORDER BY ut.rol_titularidad ASC, ut.created_at ASC) AS nombres,
            string_agg(DISTINCT NULLIF(btrim(t.dni_cuit), ''), ', ') AS dnis
        FROM public.unidad_titulares ut
        JOIN public.titulares t ON t.id = ut.titular_id
        WHERE ut.es_vigente = TRUE
        GROUP BY ut.unidad_id
    ),
    ocup AS (
        SELECT o.unidad_id, COUNT(*)::INTEGER AS cnt
        FROM public.ocupaciones_fallecidos o
        WHERE o.activa = TRUE
        GROUP BY o.unidad_id
    ),
    renov AS (
        SELECT r.concesion_id, COUNT(*)::INTEGER AS cnt
        FROM public.concesiones_renovaciones r
        GROUP BY r.concesion_id
    ),
    base AS (
        SELECT
            c.id AS concesion_id,
            u.id AS unidad_id,
            u.codigo_interno,
            u.numero_original,
            u.categoria_normalizada,
            s.codigo AS sector_codigo,
            s.nombre AS sector_nombre,
            g.codigo AS grupo_codigo,
            u.zona_original,
            u.calle_original,
            u.fila_original,
            u.nivel_planta,
            c.regimen_normalizado,
            c.regimen_original,
            c.estado_administrativo,
            public.calcular_estado_concesion_ar(
                c.es_vigente,
                c.estado_administrativo,
                c.regimen_normalizado,
                c.fecha_vencimiento,
                c.fecha_vencimiento_valida,
                v_hoy
            ) AS estado_calculado,
            c.es_vigente,
            c.fecha_inicio,
            c.fecha_vencimiento,
            c.fecha_vencimiento_original,
            c.fecha_vencimiento_valida,
            CASE
                WHEN c.es_vigente IS TRUE
                 AND c.estado_administrativo <> 'finalizado'
                 AND c.regimen_normalizado <> 'perpetuo'
                 AND c.fecha_vencimiento IS NOT NULL
                 AND c.fecha_vencimiento_valida IS TRUE
                THEN (c.fecha_vencimiento - v_hoy)
                ELSE NULL
            END AS dias_hasta_vencimiento,
            c.plazo_descripcion,
            c.numero_expediente,
            c.observaciones,
            c.fecha_finalizacion,
            c.motivo_finalizacion,
            c.requiere_revision,
            COALESCE(oc.cnt, 0) AS fallecidos_activos,
            tt.nombres AS titulares_vigentes,
            tt.dnis AS titular_dni_cuit,
            COALESCE(rv.cnt, 0) AS renovaciones_count,
            u.origen_planilla,
            u.origen_fila,
            c.created_at
        FROM public.concesiones_alquileres c
        JOIN public.unidades_funerarias u ON u.id = c.unidad_id
        LEFT JOIN public.sectores s ON s.id = u.sector_id
        LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
        LEFT JOIN tits tt ON tt.unidad_id = u.id
        LEFT JOIN ocup oc ON oc.unidad_id = u.id
        LEFT JOIN renov rv ON rv.concesion_id = c.id
    ),
    filtradas AS (
        SELECT b.*
        FROM base b
        WHERE (COALESCE(p_incluir_historicas, FALSE) = TRUE OR v_est = 'finalizado' OR b.estado_calculado <> 'finalizado')
          AND (NULLIF(p_categoria, '') IS NULL OR b.categoria_normalizada::TEXT = p_categoria)
          AND (NULLIF(p_sector_codigo, '') IS NULL OR b.sector_codigo = p_sector_codigo)
          AND (NULLIF(p_grupo_codigo, '') IS NULL OR b.grupo_codigo = p_grupo_codigo)
          AND (
              v_reg IS NULL
              OR (v_reg = 'desconocido_ambiguo' AND b.regimen_normalizado IN ('desconocido', 'otro'))
              OR (v_reg <> 'desconocido_ambiguo' AND b.regimen_normalizado::TEXT = v_reg)
          )
          AND (v_est IS NULL OR b.estado_calculado = v_est)
          AND (COALESCE(p_solo_revision, FALSE) = FALSE OR b.requiere_revision = TRUE)
          AND (
              p_anio_vencimiento IS NULL
              OR (b.regimen_normalizado <> 'perpetuo' AND b.fecha_vencimiento_valida IS TRUE AND b.fecha_vencimiento IS NOT NULL AND EXTRACT(YEAR FROM b.fecha_vencimiento)::INTEGER = p_anio_vencimiento)
          )
          AND (
              p_mes_vencimiento IS NULL
              OR (b.regimen_normalizado <> 'perpetuo' AND b.fecha_vencimiento_valida IS TRUE AND b.fecha_vencimiento IS NOT NULL AND EXTRACT(MONTH FROM b.fecha_vencimiento)::INTEGER = p_mes_vencimiento)
          )
          AND (
              p_fecha_desde IS NULL
              OR (b.regimen_normalizado <> 'perpetuo' AND b.fecha_vencimiento_valida IS TRUE AND b.fecha_vencimiento IS NOT NULL AND b.fecha_vencimiento >= p_fecha_desde)
          )
          AND (
              p_fecha_hasta IS NULL
              OR (b.regimen_normalizado <> 'perpetuo' AND b.fecha_vencimiento_valida IS TRUE AND b.fecha_vencimiento IS NOT NULL AND b.fecha_vencimiento <= p_fecha_hasta)
          )
          AND (
              v_win IS NULL
              OR (
                  b.estado_calculado IN ('vigente', 'proximo_vencer')
                  AND b.fecha_vencimiento IS NOT NULL
                  AND b.fecha_vencimiento >= v_hoy
                  AND b.fecha_vencimiento <= (v_hoy + v_win)
              )
          )
          AND (
              v_tokens IS NULL
              OR NOT EXISTS (
                  SELECT 1
                  FROM unnest(v_tokens) AS tk
                  WHERE public.unaccent(lower(
                      COALESCE(b.numero_original, '') || ' ' ||
                      COALESCE(b.codigo_interno, '') || ' ' ||
                      COALESCE(b.titulares_vigentes, '') || ' ' ||
                      COALESCE(b.titular_dni_cuit, '') || ' ' ||
                      COALESCE(b.sector_nombre, '') || ' ' ||
                      COALESCE(b.grupo_codigo, '') || ' ' ||
                      COALESCE(b.zona_original, '') || ' ' ||
                      COALESCE(b.calle_original, '') || ' ' ||
                      COALESCE(b.numero_expediente, '') || ' ' ||
                      COALESCE(b.regimen_original, '') || ' ' ||
                      COALESCE(b.fecha_vencimiento_original, '')
                  )) NOT LIKE '%' || tk || '%'
              )
          )
    )
    SELECT
        fl.concesion_id,
        fl.unidad_id,
        fl.codigo_interno,
        fl.numero_original,
        fl.categoria_normalizada,
        fl.sector_codigo,
        fl.sector_nombre,
        fl.grupo_codigo,
        fl.zona_original,
        fl.calle_original,
        fl.fila_original,
        fl.nivel_planta,
        fl.regimen_normalizado,
        fl.regimen_original,
        fl.estado_administrativo,
        fl.estado_calculado,
        fl.es_vigente,
        fl.fecha_inicio,
        fl.fecha_vencimiento,
        fl.fecha_vencimiento_original,
        fl.fecha_vencimiento_valida,
        fl.dias_hasta_vencimiento,
        fl.plazo_descripcion,
        fl.numero_expediente,
        fl.observaciones,
        fl.fecha_finalizacion,
        fl.motivo_finalizacion,
        fl.requiere_revision,
        fl.fallecidos_activos,
        fl.titulares_vigentes,
        fl.titular_dni_cuit,
        fl.renovaciones_count,
        fl.origen_planilla,
        fl.origen_fila,
        COUNT(*) OVER() AS total_count
    FROM filtradas fl
    ORDER BY
        CASE WHEN v_ord = 'vencimiento' AND v_asc THEN fl.fecha_vencimiento END ASC NULLS LAST,
        CASE WHEN v_ord = 'vencimiento' AND NOT v_asc THEN fl.fecha_vencimiento END DESC NULLS LAST,
        CASE WHEN v_ord = 'numero_original' AND v_asc THEN fl.numero_original END ASC NULLS LAST,
        CASE WHEN v_ord = 'numero_original' AND NOT v_asc THEN fl.numero_original END DESC NULLS LAST,
        CASE WHEN v_ord = 'titular' AND v_asc THEN public.unaccent(lower(COALESCE(fl.titulares_vigentes, ''))) END ASC NULLS LAST,
        CASE WHEN v_ord = 'titular' AND NOT v_asc THEN public.unaccent(lower(COALESCE(fl.titulares_vigentes, ''))) END DESC NULLS LAST,
        CASE WHEN v_ord = 'estado' AND v_asc THEN fl.estado_calculado END ASC NULLS LAST,
        CASE WHEN v_ord = 'estado' AND NOT v_asc THEN fl.estado_calculado END DESC NULLS LAST,
        CASE WHEN v_ord = 'regimen' AND v_asc THEN fl.regimen_normalizado::TEXT END ASC NULLS LAST,
        CASE WHEN v_ord = 'regimen' AND NOT v_asc THEN fl.regimen_normalizado::TEXT END DESC NULLS LAST,
        fl.concesion_id ASC
    LIMIT v_lim OFFSET v_off;
END;
$$;

-- ============================================================================
-- 6. ALTA ATÓMICA DE CONCESIÓN (ADMIN / OPERADOR — SIN DUPLICAR VIGENTES)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.crear_concesion_administrativa(
    p_unidad_id UUID,
    p_regimen public.enum_regimen_concesion,
    p_fecha_inicio DATE DEFAULT NULL,
    p_fecha_vencimiento DATE DEFAULT NULL,
    p_plazo_descripcion TEXT DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_requiere_revision BOOLEAN DEFAULT FALSE,
    p_motivo TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    concesion_id UUID,
    renovacion_evento_id UUID,
    ya_registrado BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_exp TEXT := NULLIF(btrim(COALESCE(p_numero_expediente, '')), '');
    v_plazo TEXT := NULLIF(btrim(COALESCE(p_plazo_descripcion, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_mot TEXT := COALESCE(NULLIF(btrim(COALESCE(p_motivo, '')), ''), 'Alta administrativa de concesión');
    v_existing RECORD;
    v_conc_id UUID;
    v_ev_id UUID;
    v_est public.enum_estado_concesion;
    v_hoy DATE := public.hoy_argentina();
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador u Operador activo puede dar de alta concesiones.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN v_uid := auth.uid(); EXCEPTION WHEN OTHERS THEN v_uid := NULL; END;

    IF p_unidad_id IS NULL THEN
        RAISE EXCEPTION 'Debe seleccionar una unidad funeraria válida.' USING ERRCODE = '22023';
    END IF;

    -- Idempotencia temprana
    IF v_idem IS NOT NULL THEN
        SELECT c.id INTO v_existing
        FROM public.concesiones_alquileres c
        WHERE c.idempotency_key = v_idem;
        IF FOUND THEN
            SELECT r.id INTO v_ev_id
            FROM public.concesiones_renovaciones r
            WHERE r.concesion_id = v_existing.id
            ORDER BY r.created_at ASC LIMIT 1;
            RETURN QUERY SELECT v_existing.id, v_ev_id, TRUE;
            RETURN;
        END IF;
    END IF;

    -- Bloquear unidad para serializar altas concurrentes
    PERFORM 1 FROM public.unidades_funerarias u WHERE u.id = p_unidad_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe o no es accesible.' USING ERRCODE = '23503';
    END IF;

    -- Prevenir concesiones activas incompatibles en la misma unidad
    IF EXISTS (
        SELECT 1 FROM public.concesiones_alquileres c
        WHERE c.unidad_id = p_unidad_id AND c.es_vigente = TRUE
    ) THEN
        RAISE EXCEPTION 'Esta unidad ya posee una concesión vigente. Utilizá Renovación, Edición, Cambio de régimen o Finalización según corresponda.'
            USING ERRCODE = '23505';
    END IF;

    IF p_regimen = 'perpetuo' AND p_fecha_vencimiento IS NOT NULL THEN
        RAISE EXCEPTION 'No se debe asignar fecha de vencimiento a una concesión con régimen Perpetuo.'
            USING ERRCODE = '22023';
    END IF;

    IF p_fecha_inicio IS NOT NULL AND p_fecha_vencimiento IS NOT NULL AND p_fecha_vencimiento < p_fecha_inicio THEN
        RAISE EXCEPTION 'La fecha de vencimiento (%) no puede ser anterior a la fecha de inicio (%).',
            p_fecha_vencimiento, p_fecha_inicio
            USING ERRCODE = '22023';
    END IF;

    v_est := CASE
        WHEN p_regimen = 'perpetuo' THEN 'perpetuo'::public.enum_estado_concesion
        WHEN p_fecha_vencimiento IS NULL THEN 'sin_fecha_definida'::public.enum_estado_concesion
        WHEN p_fecha_vencimiento < v_hoy THEN 'vencido'::public.enum_estado_concesion
        WHEN p_fecha_vencimiento <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
        ELSE 'vigente'::public.enum_estado_concesion
    END;

    INSERT INTO public.concesiones_alquileres (
        unidad_id,
        regimen_normalizado,
        fecha_inicio,
        fecha_vencimiento,
        fecha_vencimiento_valida,
        es_vigente,
        estado_administrativo,
        plazo_descripcion,
        numero_expediente,
        observaciones,
        requiere_revision,
        idempotency_key
    ) VALUES (
        p_unidad_id,
        p_regimen,
        p_fecha_inicio,
        CASE WHEN p_regimen = 'perpetuo' THEN NULL ELSE p_fecha_vencimiento END,
        TRUE,
        TRUE,
        v_est,
        v_plazo,
        v_exp,
        v_obs,
        COALESCE(p_requiere_revision, FALSE),
        v_idem
    )
    RETURNING id INTO v_conc_id;

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        regimen_anterior,
        regimen_nuevo,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        plazo_descripcion,
        numero_expediente_recibo,
        motivo,
        observaciones,
        registrado_por,
        idempotency_key
    ) VALUES (
        v_conc_id,
        'alta',
        v_hoy,
        NULL,
        p_regimen,
        p_fecha_inicio,
        NULL,
        CASE WHEN p_regimen = 'perpetuo' THEN NULL ELSE p_fecha_vencimiento END,
        v_plazo,
        v_exp,
        v_mot,
        v_obs,
        v_uid,
        CASE WHEN v_idem IS NOT NULL THEN v_idem || ':ev' ELSE NULL END
    )
    RETURNING id INTO v_ev_id;

    RETURN QUERY SELECT v_conc_id, v_ev_id, FALSE;
END;
$$;

-- ============================================================================
-- 7. EDICIÓN ADMINISTRATIVA NO DESTRUCTIVA (ADMIN / OPERADOR)
-- ============================================================================
-- Edita metadatos administrativos (expediente, plazo, fecha de inicio,
-- observaciones, revisión) sin sobrescribir silenciosamente régimen ni vencimiento.
CREATE OR REPLACE FUNCTION public.editar_concesion_administrativa(
    p_concesion_id UUID,
    p_fecha_inicio DATE DEFAULT NULL,
    p_plazo_descripcion TEXT DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_requiere_revision BOOLEAN DEFAULT FALSE
)
RETURNS UUID
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_conc RECORD;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador u Operador activo puede editar datos administrativos de concesiones.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe o no es accesible.' USING ERRCODE = '23503';
    END IF;

    IF v_conc.es_vigente IS FALSE OR v_conc.estado_administrativo = 'finalizado' THEN
        RAISE EXCEPTION 'No se puede editar una concesión finalizada; solo el Administrador puede realizar una rectificación auditable.'
            USING ERRCODE = '23514';
    END IF;

    IF p_fecha_inicio IS NOT NULL AND v_conc.fecha_vencimiento IS NOT NULL AND v_conc.fecha_vencimiento < p_fecha_inicio THEN
        RAISE EXCEPTION 'La fecha de inicio (%) no puede ser posterior al vencimiento vigente (%).',
            p_fecha_inicio, v_conc.fecha_vencimiento
            USING ERRCODE = '22023';
    END IF;

    UPDATE public.concesiones_alquileres
       SET fecha_inicio = p_fecha_inicio,
           plazo_descripcion = NULLIF(btrim(COALESCE(p_plazo_descripcion, '')), ''),
           numero_expediente = NULLIF(btrim(COALESCE(p_numero_expediente, '')), ''),
           observaciones = NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
           requiere_revision = COALESCE(p_requiere_revision, FALSE)
     WHERE id = p_concesion_id;

    RETURN p_concesion_id;
END;
$$;

-- ============================================================================
-- 8. RENOVACIÓN ATÓMICA DE CONCESIÓN TEMPORAL (ADMIN / OPERADOR)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.renovar_concesion_administrativa(
    p_concesion_id UUID,
    p_fecha_vencimiento_nueva DATE,
    p_fecha_inicio_nueva DATE DEFAULT NULL,
    p_fecha_tramite DATE DEFAULT NULL,
    p_tipo_evento public.enum_tipo_renovacion DEFAULT 'renovacion',
    p_plazo_descripcion TEXT DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_motivo TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    concesion_id UUID,
    renovacion_evento_id UUID,
    fecha_vencimiento_anterior DATE,
    fecha_vencimiento_nueva DATE,
    ya_registrado BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_hoy DATE := public.hoy_argentina();
    v_tramite DATE := COALESCE(p_fecha_tramite, v_hoy);
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_mot TEXT := NULLIF(btrim(COALESCE(p_motivo, '')), '');
    v_exp TEXT := NULLIF(btrim(COALESCE(p_numero_expediente, '')), '');
    v_plazo TEXT := NULLIF(btrim(COALESCE(p_plazo_descripcion, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_conc RECORD;
    v_existing RECORD;
    v_ev_id UUID;
    v_est public.enum_estado_concesion;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador u Operador activo puede renovar concesiones.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN v_uid := auth.uid(); EXCEPTION WHEN OTHERS THEN v_uid := NULL; END;

    IF p_concesion_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar una concesión válida.' USING ERRCODE = '22023';
    END IF;

    IF p_tipo_evento NOT IN ('renovacion', 'prorroga', 'regularizacion') THEN
        RAISE EXCEPTION 'Tipo de evento no válido para renovación (use renovacion, prorroga o regularizacion).'
            USING ERRCODE = '22023';
    END IF;

    IF p_fecha_vencimiento_nueva IS NULL THEN
        RAISE EXCEPTION 'Debe indicar la nueva fecha de vencimiento para registrar la renovación.'
            USING ERRCODE = '22023';
    END IF;

    IF v_mot IS NULL THEN
        RAISE EXCEPTION 'El motivo administrativo de la renovación es obligatorio.' USING ERRCODE = '22023';
    END IF;

    -- Bloquear concesión para evitar renovaciones concurrentes
    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe o no es accesible.' USING ERRCODE = '23503';
    END IF;

    -- Idempotencia anti-doble clic / reintentos
    IF v_idem IS NOT NULL THEN
        SELECT r.id, r.fecha_vencimiento_anterior, r.fecha_vencimiento_nueva
          INTO v_existing
          FROM public.concesiones_renovaciones r
         WHERE r.idempotency_key = v_idem
           AND r.concesion_id = p_concesion_id;
        IF FOUND THEN
            RETURN QUERY SELECT p_concesion_id, v_existing.id, v_existing.fecha_vencimiento_anterior, v_existing.fecha_vencimiento_nueva, TRUE;
            RETURN;
        END IF;
    END IF;

    IF v_conc.es_vigente IS FALSE OR v_conc.estado_administrativo = 'finalizado' THEN
        RAISE EXCEPTION 'No se puede renovar una concesión finalizada.' USING ERRCODE = '23514';
    END IF;

    IF v_conc.regimen_normalizado = 'perpetuo' THEN
        RAISE EXCEPTION 'Las concesiones con régimen Perpetuo no tienen vencimiento ni requieren renovación temporal.'
            USING ERRCODE = '22023';
    END IF;

    IF p_fecha_inicio_nueva IS NOT NULL AND p_fecha_vencimiento_nueva < p_fecha_inicio_nueva THEN
        RAISE EXCEPTION 'La nueva fecha de vencimiento (%) no puede ser anterior a la nueva fecha de inicio (%).',
            p_fecha_vencimiento_nueva, p_fecha_inicio_nueva
            USING ERRCODE = '22023';
    END IF;

    -- Prevenir renovaciones duplicadas con fecha igual o anterior cuando existía vencimiento válido
    IF v_conc.fecha_vencimiento IS NOT NULL AND v_conc.fecha_vencimiento_valida IS TRUE THEN
        IF p_fecha_vencimiento_nueva <= v_conc.fecha_vencimiento THEN
            RAISE EXCEPTION 'La nueva fecha de vencimiento (%) debe ser posterior al vencimiento vigente (%). Para corregir un dato erróneo utilice Rectificación (solo Administrador).',
                p_fecha_vencimiento_nueva, v_conc.fecha_vencimiento
                USING ERRCODE = '23514';
        END IF;
    END IF;

    -- 1. Registrar asiento inmutable en concesiones_renovaciones conservando vencimiento anterior
    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        regimen_anterior,
        regimen_nuevo,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        plazo_descripcion,
        numero_expediente_recibo,
        motivo,
        observaciones,
        registrado_por,
        idempotency_key
    ) VALUES (
        p_concesion_id,
        p_tipo_evento,
        v_tramite,
        v_conc.regimen_normalizado,
        v_conc.regimen_normalizado,
        p_fecha_inicio_nueva,
        v_conc.fecha_vencimiento,
        p_fecha_vencimiento_nueva,
        v_plazo,
        v_exp,
        v_mot,
        v_obs,
        v_uid,
        v_idem
    )
    RETURNING id INTO v_ev_id;

    -- 2. Actualizar período vigente en concesiones_alquileres (sin tocar titulares ni ocupación física)
    v_est := CASE
        WHEN p_fecha_vencimiento_nueva < v_hoy THEN 'vencido'::public.enum_estado_concesion
        WHEN p_fecha_vencimiento_nueva <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
        ELSE 'vigente'::public.enum_estado_concesion
    END;

    UPDATE public.concesiones_alquileres
       SET fecha_inicio = COALESCE(p_fecha_inicio_nueva, fecha_inicio),
           fecha_vencimiento = p_fecha_vencimiento_nueva,
           fecha_vencimiento_valida = TRUE,
           estado_administrativo = v_est,
           plazo_descripcion = COALESCE(v_plazo, plazo_descripcion),
           numero_expediente = COALESCE(v_exp, numero_expediente),
           observaciones = CASE
               WHEN v_obs IS NOT NULL THEN trim(both E' \n' FROM concat_ws(E'\n', NULLIF(btrim(COALESCE(observaciones, '')), ''), v_obs))
               ELSE observaciones
           END
     WHERE id = p_concesion_id;

    RETURN QUERY SELECT p_concesion_id, v_ev_id, v_conc.fecha_vencimiento, p_fecha_vencimiento_nueva, FALSE;
END;
$$;

-- ============================================================================
-- 9. FINALIZACIÓN ADMINISTRATIVA (SOLO ADMINISTRADOR — NO ALTERA OCUPACIÓN)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.finalizar_concesion_administrativa(
    p_concesion_id UUID,
    p_motivo TEXT,
    p_fecha_efectiva DATE DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    concesion_id UUID,
    renovacion_evento_id UUID,
    ya_registrado BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_hoy DATE := public.hoy_argentina();
    v_fecha DATE := COALESCE(p_fecha_efectiva, v_hoy);
    v_mot TEXT := NULLIF(btrim(COALESCE(p_motivo, '')), '');
    v_exp TEXT := NULLIF(btrim(COALESCE(p_numero_expediente, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_conc RECORD;
    v_existing RECORD;
    v_ev_id UUID;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador activo puede registrar la finalización administrativa de una concesión.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN v_uid := auth.uid(); EXCEPTION WHEN OTHERS THEN v_uid := NULL; END;

    IF v_mot IS NULL THEN
        RAISE EXCEPTION 'El motivo administrativo de la finalización es obligatorio.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = '23503';
    END IF;

    IF v_idem IS NOT NULL THEN
        SELECT r.id INTO v_existing
        FROM public.concesiones_renovaciones r
        WHERE r.idempotency_key = v_idem AND r.concesion_id = p_concesion_id;
        IF FOUND THEN
            RETURN QUERY SELECT p_concesion_id, v_existing.id, TRUE;
            RETURN;
        END IF;
    END IF;

    IF v_conc.es_vigente IS FALSE OR v_conc.estado_administrativo = 'finalizado' THEN
        RAISE EXCEPTION 'Esta concesión ya se encuentra finalizada.' USING ERRCODE = '23514';
    END IF;

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        regimen_anterior,
        regimen_nuevo,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        numero_expediente_recibo,
        motivo,
        observaciones,
        registrado_por,
        idempotency_key
    ) VALUES (
        p_concesion_id,
        'finalizacion',
        v_fecha,
        v_conc.regimen_normalizado,
        v_conc.regimen_normalizado,
        v_conc.fecha_vencimiento,
        NULL,
        v_exp,
        v_mot,
        v_obs,
        v_uid,
        v_idem
    )
    RETURNING id INTO v_ev_id;

    UPDATE public.concesiones_alquileres
       SET es_vigente = FALSE,
           estado_administrativo = 'finalizado',
           fecha_finalizacion = v_fecha,
           motivo_finalizacion = v_mot,
           numero_expediente = COALESCE(v_exp, numero_expediente)
     WHERE id = p_concesion_id;

    RETURN QUERY SELECT p_concesion_id, v_ev_id, FALSE;
END;
$$;

-- ============================================================================
-- 10. CAMBIO EXPLÍCITO DE RÉGIMEN (SOLO ADMINISTRADOR — AUDITADO)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.cambiar_regimen_concesion(
    p_concesion_id UUID,
    p_regimen_nuevo public.enum_regimen_concesion,
    p_motivo TEXT,
    p_fecha_inicio_nueva DATE DEFAULT NULL,
    p_fecha_vencimiento_nueva DATE DEFAULT NULL,
    p_plazo_descripcion TEXT DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_fecha_efectiva DATE DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    concesion_id UUID,
    renovacion_evento_id UUID,
    regimen_anterior public.enum_regimen_concesion,
    regimen_nuevo public.enum_regimen_concesion,
    ya_registrado BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_hoy DATE := public.hoy_argentina();
    v_fecha DATE := COALESCE(p_fecha_efectiva, v_hoy);
    v_mot TEXT := NULLIF(btrim(COALESCE(p_motivo, '')), '');
    v_exp TEXT := NULLIF(btrim(COALESCE(p_numero_expediente, '')), '');
    v_plazo TEXT := NULLIF(btrim(COALESCE(p_plazo_descripcion, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_conc RECORD;
    v_existing RECORD;
    v_ev_id UUID;
    v_fv_final DATE;
    v_fi_final DATE;
    v_est public.enum_estado_concesion;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador activo puede ejecutar un cambio de régimen de concesión.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN v_uid := auth.uid(); EXCEPTION WHEN OTHERS THEN v_uid := NULL; END;

    IF v_mot IS NULL THEN
        RAISE EXCEPTION 'El motivo administrativo del cambio de régimen es obligatorio.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = '23503';
    END IF;

    IF v_idem IS NOT NULL THEN
        SELECT r.id, r.regimen_anterior, r.regimen_nuevo INTO v_existing
        FROM public.concesiones_renovaciones r
        WHERE r.idempotency_key = v_idem AND r.concesion_id = p_concesion_id;
        IF FOUND THEN
            RETURN QUERY SELECT p_concesion_id, v_existing.id, v_existing.regimen_anterior, v_existing.regimen_nuevo, TRUE;
            RETURN;
        END IF;
    END IF;

    IF v_conc.es_vigente IS FALSE OR v_conc.estado_administrativo = 'finalizado' THEN
        RAISE EXCEPTION 'No se puede cambiar el régimen de una concesión finalizada.' USING ERRCODE = '23514';
    END IF;

    IF p_regimen_nuevo = v_conc.regimen_normalizado THEN
        RAISE EXCEPTION 'El régimen nuevo coincide con el régimen vigente (%).', v_conc.regimen_normalizado
            USING ERRCODE = '22023';
    END IF;

    IF p_regimen_nuevo = 'perpetuo' AND p_fecha_vencimiento_nueva IS NOT NULL THEN
        RAISE EXCEPTION 'Una concesión con régimen Perpetuo no puede tener fecha de vencimiento.'
            USING ERRCODE = '22023';
    END IF;

    v_fi_final := COALESCE(p_fecha_inicio_nueva, v_conc.fecha_inicio);
    v_fv_final := CASE WHEN p_regimen_nuevo = 'perpetuo' THEN NULL ELSE p_fecha_vencimiento_nueva END;

    IF v_fi_final IS NOT NULL AND v_fv_final IS NOT NULL AND v_fv_final < v_fi_final THEN
        RAISE EXCEPTION 'La fecha de vencimiento (%) no puede ser anterior a la fecha de inicio (%).',
            v_fv_final, v_fi_final
            USING ERRCODE = '22023';
    END IF;

    v_est := CASE
        WHEN p_regimen_nuevo = 'perpetuo' THEN 'perpetuo'::public.enum_estado_concesion
        WHEN v_fv_final IS NULL THEN 'sin_fecha_definida'::public.enum_estado_concesion
        WHEN v_fv_final < v_hoy THEN 'vencido'::public.enum_estado_concesion
        WHEN v_fv_final <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
        ELSE 'vigente'::public.enum_estado_concesion
    END;

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        regimen_anterior,
        regimen_nuevo,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        plazo_descripcion,
        numero_expediente_recibo,
        motivo,
        observaciones,
        registrado_por,
        idempotency_key
    ) VALUES (
        p_concesion_id,
        'cambio_regimen',
        v_fecha,
        v_conc.regimen_normalizado,
        p_regimen_nuevo,
        v_fi_final,
        v_conc.fecha_vencimiento,
        v_fv_final,
        v_plazo,
        v_exp,
        v_mot,
        v_obs,
        v_uid,
        v_idem
    )
    RETURNING id INTO v_ev_id;

    UPDATE public.concesiones_alquileres
       SET regimen_normalizado = p_regimen_nuevo,
           fecha_inicio = v_fi_final,
           fecha_vencimiento = v_fv_final,
           fecha_vencimiento_valida = TRUE,
           estado_administrativo = v_est,
           plazo_descripcion = COALESCE(v_plazo, plazo_descripcion),
           numero_expediente = COALESCE(v_exp, numero_expediente),
           observaciones = CASE
               WHEN v_obs IS NOT NULL THEN trim(both E' \n' FROM concat_ws(E'\n', NULLIF(btrim(COALESCE(observaciones, '')), ''), v_obs))
               ELSE observaciones
           END
     WHERE id = p_concesion_id;

    RETURN QUERY SELECT p_concesion_id, v_ev_id, v_conc.regimen_normalizado, p_regimen_nuevo, FALSE;
END;
$$;

-- ============================================================================
-- 11. RECTIFICACIÓN ADMINISTRATIVA AUTORIZADA (SOLO ADMINISTRADOR — AUDITADA)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rectificar_concesion_administrativa(
    p_concesion_id UUID,
    p_motivo TEXT,
    p_regimen_corregido public.enum_regimen_concesion DEFAULT NULL,
    p_fecha_inicio_corregida DATE DEFAULT NULL,
    p_fecha_vencimiento_corregida DATE DEFAULT NULL,
    p_limpiar_vencimiento BOOLEAN DEFAULT FALSE,
    p_plazo_descripcion TEXT DEFAULT NULL,
    p_numero_expediente TEXT DEFAULT NULL,
    p_requiere_revision BOOLEAN DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    concesion_id UUID,
    renovacion_evento_id UUID,
    ya_registrado BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_hoy DATE := public.hoy_argentina();
    v_mot TEXT := NULLIF(btrim(COALESCE(p_motivo, '')), '');
    v_exp TEXT := NULLIF(btrim(COALESCE(p_numero_expediente, '')), '');
    v_plazo TEXT := NULLIF(btrim(COALESCE(p_plazo_descripcion, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_conc RECORD;
    v_existing RECORD;
    v_ev_id UUID;
    v_reg_final public.enum_regimen_concesion;
    v_fi_final DATE;
    v_fv_final DATE;
    v_est public.enum_estado_concesion;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador activo puede rectificar datos de una concesión.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN v_uid := auth.uid(); EXCEPTION WHEN OTHERS THEN v_uid := NULL; END;

    IF v_mot IS NULL THEN
        RAISE EXCEPTION 'El motivo de la rectificación administrativa es obligatorio.' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_conc FROM public.concesiones_alquileres WHERE id = p_concesion_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'La concesión indicada no existe.' USING ERRCODE = '23503';
    END IF;

    IF v_idem IS NOT NULL THEN
        SELECT r.id INTO v_existing
        FROM public.concesiones_renovaciones r
        WHERE r.idempotency_key = v_idem AND r.concesion_id = p_concesion_id;
        IF FOUND THEN
            RETURN QUERY SELECT p_concesion_id, v_existing.id, TRUE;
            RETURN;
        END IF;
    END IF;

    v_reg_final := COALESCE(p_regimen_corregido, v_conc.regimen_normalizado);
    v_fi_final := COALESCE(p_fecha_inicio_corregida, v_conc.fecha_inicio);

    IF v_reg_final = 'perpetuo' THEN
        IF p_fecha_vencimiento_corregida IS NOT NULL THEN
            RAISE EXCEPTION 'No se puede asignar fecha de vencimiento a una concesión Perpetua.' USING ERRCODE = '22023';
        END IF;
        v_fv_final := NULL;
    ELSIF COALESCE(p_limpiar_vencimiento, FALSE) IS TRUE THEN
        v_fv_final := NULL;
    ELSE
        v_fv_final := COALESCE(p_fecha_vencimiento_corregida, v_conc.fecha_vencimiento);
    END IF;

    IF v_fi_final IS NOT NULL AND v_fv_final IS NOT NULL AND v_fv_final < v_fi_final THEN
        RAISE EXCEPTION 'La fecha de vencimiento corregida (%) no puede ser anterior a la fecha de inicio (%).',
            v_fv_final, v_fi_final
            USING ERRCODE = '22023';
    END IF;

    v_est := CASE
        WHEN v_conc.es_vigente IS FALSE OR v_conc.estado_administrativo = 'finalizado' THEN 'finalizado'::public.enum_estado_concesion
        WHEN v_reg_final = 'perpetuo' THEN 'perpetuo'::public.enum_estado_concesion
        WHEN v_fv_final IS NULL THEN 'sin_fecha_definida'::public.enum_estado_concesion
        WHEN v_fv_final < v_hoy THEN 'vencido'::public.enum_estado_concesion
        WHEN v_fv_final <= (v_hoy + 30) THEN 'proximo_vencer'::public.enum_estado_concesion
        ELSE 'vigente'::public.enum_estado_concesion
    END;

    INSERT INTO public.concesiones_renovaciones (
        concesion_id,
        tipo_evento,
        fecha_tramite,
        regimen_anterior,
        regimen_nuevo,
        fecha_inicio_nueva,
        fecha_vencimiento_anterior,
        fecha_vencimiento_nueva,
        plazo_descripcion,
        numero_expediente_recibo,
        motivo,
        observaciones,
        registrado_por,
        idempotency_key
    ) VALUES (
        p_concesion_id,
        'rectificacion',
        v_hoy,
        v_conc.regimen_normalizado,
        v_reg_final,
        v_fi_final,
        v_conc.fecha_vencimiento,
        v_fv_final,
        v_plazo,
        v_exp,
        'Rectificación administrativa: ' || v_mot,
        v_obs,
        v_uid,
        v_idem
    )
    RETURNING id INTO v_ev_id;

    UPDATE public.concesiones_alquileres
       SET regimen_normalizado = v_reg_final,
           fecha_inicio = v_fi_final,
           fecha_vencimiento = v_fv_final,
           fecha_vencimiento_valida = TRUE,
           estado_administrativo = v_est,
           plazo_descripcion = COALESCE(v_plazo, plazo_descripcion),
           numero_expediente = COALESCE(v_exp, numero_expediente),
           requiere_revision = COALESCE(p_requiere_revision, requiere_revision),
           observaciones = CASE
               WHEN v_obs IS NOT NULL THEN trim(both E' \n' FROM concat_ws(E'\n', NULLIF(btrim(COALESCE(observaciones, '')), ''), '[Rectificación] ' || v_obs))
               ELSE observaciones
           END
     WHERE id = p_concesion_id;

    RETURN QUERY SELECT p_concesion_id, v_ev_id, FALSE;
END;
$$;

-- ============================================================================
-- 12. PERMISOS ESTRICTOS: REVOCAR PUBLIC/anon, HABILITAR SOLO authenticated
-- ============================================================================
REVOKE ALL ON FUNCTION public.hoy_argentina() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hoy_argentina() TO authenticated;

REVOKE ALL ON FUNCTION public.calcular_estado_concesion_ar(BOOLEAN, public.enum_estado_concesion, public.enum_regimen_concesion, DATE, BOOLEAN, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calcular_estado_concesion_ar(BOOLEAN, public.enum_estado_concesion, public.enum_regimen_concesion, DATE, BOOLEAN, DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_resumen_concesiones_ar(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_concesiones_ar(DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_concesiones_unaccent(TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_concesiones_unaccent(TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.crear_concesion_administrativa(UUID, public.enum_regimen_concesion, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crear_concesion_administrativa(UUID, public.enum_regimen_concesion, DATE, DATE, TEXT, TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.editar_concesion_administrativa(UUID, DATE, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.editar_concesion_administrativa(UUID, DATE, TEXT, TEXT, TEXT, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.renovar_concesion_administrativa(UUID, DATE, DATE, DATE, public.enum_tipo_renovacion, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.renovar_concesion_administrativa(UUID, DATE, DATE, DATE, public.enum_tipo_renovacion, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.finalizar_concesion_administrativa(UUID, TEXT, DATE, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.finalizar_concesion_administrativa(UUID, TEXT, DATE, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.cambiar_regimen_concesion(UUID, public.enum_regimen_concesion, TEXT, DATE, DATE, TEXT, TEXT, TEXT, DATE, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cambiar_regimen_concesion(UUID, public.enum_regimen_concesion, TEXT, DATE, DATE, TEXT, TEXT, TEXT, DATE, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rectificar_concesion_administrativa(UUID, TEXT, public.enum_regimen_concesion, DATE, DATE, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rectificar_concesion_administrativa(UUID, TEXT, public.enum_regimen_concesion, DATE, DATE, BOOLEAN, TEXT, TEXT, BOOLEAN, TEXT, TEXT) TO authenticated;
