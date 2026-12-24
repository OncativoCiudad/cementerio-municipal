-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — ETAPA 4.6
-- PÁGINA DE INICIO ADMINISTRATIVA Y BUSCADOR GENERAL UNIFICADO
-- ============================================================================
-- Reglas garantizadas:
--   1. `obtener_resumen_inicio_ar` (SECURITY INVOKER, RLS InitPlan, revocada a
--      PUBLIC/anon) calcula dinámicamente todos los indicadores principales y
--      de atención administrativa en fecha local de Argentina, reutilizando
--      `obtener_resumen_concesiones_ar` y `obtener_resumen_relevamiento_historico`.
--   2. Restricción de permisos en PostgreSQL: el rol `consulta` recibe NULL
--      (nunca 0 ni conteos filtrados) en inconsistencias y auditoría; el rol
--      `operador` recibe NULL en auditoría.
--   3. Búsqueda numérica exacta consistente en los 4 dominios (Unidades,
--      Titulares, Fallecidos y Relevamiento Histórico):
--      `1` == `0001`, `618B` == `0618B`, `158 A` == `0158A`, sin explosión de
--      coincidencias parciales en teléfonos ni direcciones.
--   4. Mecanismo explícito `p_busqueda_parcial BOOLEAN DEFAULT FALSE` en las 4
--      RPCs de búsqueda, manteniendo 100 % de retrocompatibilidad.
--   5. Soporte de DNI normalizado (con o sin puntos/guiones) y nombres con
--      múltiples palabras sin acentos ni mayúsculas.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. RESUMEN CONSOLIDADO DE INICIO (FECHA LOCAL ARGENTINA + RLS POR ROL)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_resumen_inicio_ar(
    p_fecha_referencia DATE DEFAULT NULL
)
RETURNS TABLE(
    fecha_referencia_ar                DATE,
    total_unidades                     BIGINT,
    total_titulares                    BIGINT,
    total_fallecidos                   BIGINT,
    total_fichas_historicas            BIGINT,
    total_concesiones                  BIGINT,
    total_fotografias_activas          BIGINT,
    alquileres_vencidos                BIGINT,
    alquileres_proximos_30d            BIGINT,
    nichos_sin_grupo                   BIGINT,
    fichas_historicas_revision         BIGINT,
    inconsistencias_pendientes_total   BIGINT,
    inconsistencias_pendientes_padron  BIGINT,
    eventos_auditoria_total            BIGINT,
    puede_ver_inconsistencias          BOOLEAN,
    puede_ver_auditoria                BOOLEAN
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_hoy        DATE := COALESCE(p_fecha_referencia, public.hoy_argentina());
    v_can_inc    BOOLEAN := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]);
    v_can_aud    BOOLEAN := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);
    v_conc       RECORD;
    v_hist       RECORD;
    v_u_cnt      BIGINT;
    v_t_cnt      BIGINT;
    v_f_cnt      BIGINT;
    v_inc_tot    BIGINT := NULL;
    v_inc_pad    BIGINT := NULL;
    v_aud_tot    BIGINT := NULL;
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado: sesión sin perfil activo.'
            USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_conc FROM public.obtener_resumen_concesiones_ar(v_hoy) LIMIT 1;
    SELECT * INTO v_hist FROM public.obtener_resumen_relevamiento_historico() LIMIT 1;

    SELECT count(*)::BIGINT INTO v_u_cnt FROM public.unidades_funerarias;
    SELECT count(*)::BIGINT INTO v_t_cnt FROM public.titulares;
    SELECT count(*)::BIGINT INTO v_f_cnt FROM public.fallecidos;

    IF v_can_inc THEN
        SELECT
            count(*) FILTER (WHERE i.resuelto_at IS NULL)::BIGINT,
            count(*) FILTER (
                WHERE i.resuelto_at IS NULL
                  AND COALESCE(i.origen_planilla, '') NOT IN ('03_historico_C1.xlsx', '04_historico_C2.xlsx', '05_historico_C3.xlsx')
            )::BIGINT
        INTO v_inc_tot, v_inc_pad
        FROM public.importaciones_inconsistencias i;
    END IF;

    IF v_can_aud THEN
        SELECT count(*)::BIGINT INTO v_aud_tot FROM public.auditoria_operaciones;
    END IF;

    RETURN QUERY
    SELECT
        v_hoy,
        v_u_cnt,
        v_t_cnt,
        v_f_cnt,
        COALESCE(v_hist.total_fichas, 0)::BIGINT,
        COALESCE(v_conc.total_concesiones_registradas, 0)::BIGINT,
        COALESCE(v_hist.total_fotos_activas, 0)::BIGINT,
        COALESCE(v_conc.vencidas, 0)::BIGINT,
        COALESCE(v_conc.vencen_proximos_30d, 0)::BIGINT,
        COALESCE(v_conc.sin_grupo_asignado, 0)::BIGINT,
        COALESCE(v_hist.fichas_requiere_revision, 0)::BIGINT,
        v_inc_tot,
        v_inc_pad,
        v_aud_tot,
        v_can_inc,
        v_can_aud;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. UNIDADES FUNERARIAS: SOPORTE EXPLÍCITO p_busqueda_parcial + SECTOR_CODIGO
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.buscar_unidades_unaccent(
    TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER
);
DROP FUNCTION IF EXISTS public.buscar_unidades_unaccent(
    TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN
);

CREATE OR REPLACE FUNCTION public.buscar_unidades_unaccent(
    p_termino            TEXT DEFAULT NULL,
    p_categoria          TEXT DEFAULT NULL,
    p_sector_codigo      TEXT DEFAULT NULL,
    p_grupo_codigo       TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision      BOOLEAN DEFAULT FALSE,
    p_order_by           TEXT DEFAULT 'numero_original',
    p_ascending          BOOLEAN DEFAULT TRUE,
    p_limit              INTEGER DEFAULT 25,
    p_offset             INTEGER DEFAULT 0,
    p_busqueda_parcial   BOOLEAN DEFAULT FALSE
)
RETURNS TABLE(
    unidad_id                    UUID,
    codigo_interno               TEXT,
    numero_original              TEXT,
    categoria_normalizada        public.enum_categoria_unidad,
    categoria_original           TEXT,
    sector_codigo                TEXT,
    sector_nombre                TEXT,
    grupo_codigo                 TEXT,
    numero_grupo                 TEXT,
    zona_original                TEXT,
    calle_original               TEXT,
    fila_original                TEXT,
    nivel_planta                 TEXT,
    capacidad_fisica             INTEGER,
    capacidad_verificada         BOOLEAN,
    estado_disponibilidad        public.enum_estado_disponibilidad,
    fallecidos_activos           INTEGER,
    regimen_normalizado          public.enum_regimen_concesion,
    fecha_vencimiento            DATE,
    fecha_vencimiento_original   TEXT,
    estado_vencimiento_calculado TEXT,
    requiere_revision            BOOLEAN,
    total_count                  BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_term     TEXT := NULLIF(btrim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '\s+', ' ', 'g')), '');
    v_parcial  BOOLEAN := COALESCE(p_busqueda_parcial, FALSE);
    v_is_num_q BOOLEAN := FALSE;
    v_num_norm TEXT := NULL;
    v_tokens   TEXT[] := NULL;
    v_lim      INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off      INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_ord      TEXT := COALESCE(p_order_by, 'numero_original');
    v_asc      BOOLEAN := COALESCE(p_ascending, TRUE);
BEGIN
    IF v_term IS NOT NULL THEN
        v_is_num_q := (NOT v_parcial) AND public.es_busqueda_numero_unidad(v_term);
        IF v_is_num_q THEN
            v_num_norm := public.normalizar_numero_busqueda(v_term);
        END IF;
        v_tokens := array_remove(regexp_split_to_array(v_term, '\s+'), '');
        IF array_length(v_tokens, 1) IS NULL THEN
            v_tokens := NULL;
        END IF;
    END IF;

    RETURN QUERY
    WITH filtradas AS (
        SELECT
            v.unidad_id,
            v.codigo_interno,
            v.numero_original,
            v.categoria_normalizada,
            v.categoria_original,
            v.sector_codigo,
            v.sector_nombre,
            v.grupo_codigo,
            v.numero_grupo,
            v.zona_original,
            v.calle_original,
            v.fila_original,
            v.nivel_planta,
            v.capacidad_fisica,
            v.capacidad_verificada,
            v.estado_disponibilidad,
            v.fallecidos_activos,
            v.regimen_normalizado,
            v.fecha_vencimiento,
            v.fecha_vencimiento_original,
            v.estado_vencimiento_calculado,
            v.requiere_revision
        FROM public.v_unidades_resumen_ocupacion v
        WHERE (NULLIF(p_categoria, '') IS NULL OR v.categoria_normalizada::TEXT = p_categoria)
          AND (NULLIF(p_sector_codigo, '') IS NULL OR v.sector_codigo = p_sector_codigo)
          AND (
              NULLIF(p_grupo_codigo, '') IS NULL
              OR (p_grupo_codigo = 'SIN_GRUPO' AND v.categoria_normalizada = 'nicho' AND v.grupo_codigo IS NULL)
              OR (p_grupo_codigo <> 'SIN_GRUPO' AND v.grupo_codigo = p_grupo_codigo)
          )
          AND (NULLIF(p_estado_vencimiento, '') IS NULL OR v.estado_vencimiento_calculado = p_estado_vencimiento)
          AND (COALESCE(p_solo_revision, FALSE) = FALSE OR v.requiere_revision = TRUE)
          AND (
              v_term IS NULL
              OR (
                  v_is_num_q IS TRUE
                  AND v.numero_original IS NOT NULL
                  AND public.normalizar_numero_busqueda(v.numero_original) = v_num_norm
              )
              OR (
                  v_is_num_q IS FALSE
                  AND NOT EXISTS (
                      SELECT 1
                      FROM unnest(v_tokens) tok
                      WHERE NOT (
                          (
                              NOT v_parcial
                              AND public.es_busqueda_numero_unidad(tok)
                              AND v.numero_original IS NOT NULL
                              AND public.normalizar_numero_busqueda(v.numero_original) = public.normalizar_numero_busqueda(tok)
                          )
                          OR public.unaccent(lower(
                              COALESCE(v.numero_original, '') || ' ' ||
                              COALESCE(v.codigo_interno, '') || ' ' ||
                              COALESCE(v.categoria_normalizada::TEXT, '') || ' ' ||
                              COALESCE(v.calle_original, '') || ' ' ||
                              COALESCE(v.zona_original, '') || ' ' ||
                              COALESCE(v.grupo_codigo, '') || ' ' ||
                              COALESCE(v.numero_grupo, '') || ' ' ||
                              COALESCE(v.categoria_original, '') || ' ' ||
                              COALESCE(v.sector_codigo, '') || ' ' ||
                              COALESCE(v.sector_nombre, '')
                          )) LIKE '%' || tok || '%'
                      )
                  )
              )
          )
    )
    SELECT
        f.*,
        COUNT(*) OVER() AS total_count
    FROM filtradas f
    ORDER BY
        CASE WHEN v_ord = 'numero_original' AND v_asc THEN public.clave_orden_numero_unidad(f.numero_original) END ASC NULLS LAST,
        CASE WHEN v_ord = 'numero_original' AND NOT v_asc THEN public.clave_orden_numero_unidad(f.numero_original) END DESC NULLS LAST,
        CASE WHEN v_ord = 'codigo_interno' AND v_asc THEN f.codigo_interno END ASC NULLS LAST,
        CASE WHEN v_ord = 'codigo_interno' AND NOT v_asc THEN f.codigo_interno END DESC NULLS LAST,
        CASE WHEN v_ord = 'fecha_vencimiento' AND v_asc THEN f.fecha_vencimiento END ASC NULLS LAST,
        CASE WHEN v_ord = 'fecha_vencimiento' AND NOT v_asc THEN f.fecha_vencimiento END DESC NULLS LAST,
        CASE WHEN v_ord = 'fallecidos_activos' AND v_asc THEN f.fallecidos_activos END ASC NULLS LAST,
        CASE WHEN v_ord = 'fallecidos_activos' AND NOT v_asc THEN f.fallecidos_activos END DESC NULLS LAST,
        f.categoria_normalizada ASC,
        f.unidad_id ASC
    LIMIT v_lim OFFSET v_off;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. TITULARES: BÚSQUEDA NUMÉRICA EXACTA (SIN FALSOS POSITIVOS POR TELÉFONO),
--    DNI NORMALIZADO, MULTI-PALABRA SIN ACENTOS Y MODO PARCIAL EXPLÍCITO
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.buscar_titulares_filtrados_unaccent(
    TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER
);

CREATE OR REPLACE FUNCTION public.buscar_titulares_filtrados_unaccent(
    p_termino            TEXT,
    p_categoria          TEXT DEFAULT NULL,
    p_sector_codigo      TEXT DEFAULT NULL,
    p_grupo_codigo       TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision      BOOLEAN DEFAULT FALSE,
    p_limit              INTEGER DEFAULT 15,
    p_offset             INTEGER DEFAULT 0,
    p_busqueda_parcial   BOOLEAN DEFAULT FALSE
)
RETURNS TABLE(
    id                 UUID,
    nombre_completo    TEXT,
    telefono_principal TEXT,
    telefono_original  TEXT,
    direccion          TEXT,
    dni_cuit           TEXT,
    unidades_json      JSONB,
    total_count        BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_raw       TEXT := NULLIF(btrim(COALESCE(p_termino, '')), '');
    v_term      TEXT := NULLIF(btrim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '\s+', ' ', 'g')), '');
    v_parcial   BOOLEAN := COALESCE(p_busqueda_parcial, FALSE);
    v_is_num_q  BOOLEAN := FALSE;
    v_num_norm  TEXT := NULL;
    v_digits    TEXT := regexp_replace(COALESCE(p_termino, ''), '[^0-9]', '', 'g');
    v_is_dni_q  BOOLEAN := FALSE;
    v_tokens    TEXT[] := NULL;
    v_lim       INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off       INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_has_unit_filters BOOLEAN := (
        NULLIF(p_categoria, '') IS NOT NULL
        OR NULLIF(p_sector_codigo, '') IS NOT NULL
        OR NULLIF(p_grupo_codigo, '') IS NOT NULL
        OR NULLIF(p_estado_vencimiento, '') IS NOT NULL
        OR COALESCE(p_solo_revision, FALSE) = TRUE
    );
BEGIN
    IF v_term IS NULL THEN
        RETURN;
    END IF;

    IF NOT v_parcial THEN
        v_is_num_q := public.es_busqueda_numero_unidad(v_term);
        IF v_is_num_q THEN
            v_num_norm := public.normalizar_numero_busqueda(v_term);
        ELSIF v_raw ~ '^[0-9.\-\s]+$' AND length(v_digits) >= 6 THEN
            v_is_dni_q := TRUE;
        END IF;
    END IF;

    v_tokens := array_remove(regexp_split_to_array(v_term, '\s+'), '');
    IF array_length(v_tokens, 1) IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH unidades_base AS MATERIALIZED (
        SELECT
            u.id AS unidad_id,
            u.numero_original,
            u.codigo_interno,
            u.categoria_normalizada,
            s.codigo AS sector_codigo,
            s.nombre AS sector_nombre,
            g.codigo AS grupo_codigo,
            u.requiere_revision,
            public.unaccent(lower(
                COALESCE(u.codigo_interno, '') || ' ' ||
                COALESCE(s.codigo, '') || ' ' ||
                COALESCE(s.nombre, '') || ' ' ||
                COALESCE(g.codigo, '') || ' ' ||
                COALESCE(u.numero_original, '')
            )) AS u_search_blob
        FROM public.unidades_funerarias u
        LEFT JOIN public.sectores s ON s.id = u.sector_id
        LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
        WHERE (NULLIF(p_categoria, '') IS NULL OR u.categoria_normalizada::TEXT = p_categoria)
          AND (NULLIF(p_sector_codigo, '') IS NULL OR s.codigo = p_sector_codigo)
          AND (
              NULLIF(p_grupo_codigo, '') IS NULL
              OR (p_grupo_codigo = 'SIN_GRUPO' AND u.categoria_normalizada = 'nicho' AND u.grupo_id IS NULL)
              OR (p_grupo_codigo <> 'SIN_GRUPO' AND g.codigo = p_grupo_codigo)
          )
          AND (COALESCE(p_solo_revision, FALSE) = FALSE OR u.requiere_revision = TRUE)
          AND (
              NULLIF(p_estado_vencimiento, '') IS NULL
              OR EXISTS (
                  SELECT 1
                  FROM public.v_unidades_resumen_ocupacion vu
                  WHERE vu.unidad_id = u.id
                    AND vu.estado_vencimiento_calculado = p_estado_vencimiento
              )
          )
    ),
    titulares_en_filtro AS (
        SELECT DISTINCT ut.titular_id
        FROM public.unidad_titulares ut
        JOIN unidades_base ub ON ub.unidad_id = ut.unidad_id
        WHERE v_has_unit_filters
    ),
    titulares_por_num AS (
        SELECT DISTINCT ut.titular_id
        FROM public.unidad_titulares ut
        JOIN unidades_base ub ON ub.unidad_id = ut.unidad_id
        WHERE v_is_num_q IS TRUE
          AND ub.numero_original IS NOT NULL
          AND public.normalizar_numero_busqueda(ub.numero_original) = v_num_norm
    ),
    titulares_con_unidad_txt AS (
        SELECT
            ut.titular_id,
            string_agg(ub.u_search_blob, ' ') AS unidades_blob
        FROM public.unidad_titulares ut
        JOIN unidades_base ub ON ub.unidad_id = ut.unidad_id
        WHERE v_is_num_q IS FALSE AND v_is_dni_q IS FALSE
        GROUP BY ut.titular_id
    ),
    coincidencias AS (
        SELECT
            t.id,
            t.nombre_completo,
            t.telefono_principal,
            t.telefono_original,
            t.direccion,
            t.dni_cuit
        FROM public.titulares t
        LEFT JOIN titulares_con_unidad_txt tu ON tu.titular_id = t.id
        WHERE (
            -- Caso 1: Búsqueda numérica exacta de unidad ('1', '0001', '618B', '0618B', '158 A', '0158A')
            (
                v_is_num_q IS TRUE
                AND t.id IN (SELECT tp.titular_id FROM titulares_por_num tp)
            )
            -- Caso 2: Búsqueda por DNI/CUIT/teléfono largo (6+ dígitos, ignora puntos y guiones)
            OR (
                v_is_dni_q IS TRUE
                AND (
                    regexp_replace(COALESCE(t.dni_cuit, ''), '[^0-9]', '', 'g') LIKE '%' || v_digits || '%'
                    OR regexp_replace(COALESCE(t.telefono_principal, ''), '[^0-9]', '', 'g') LIKE '%' || v_digits || '%'
                    OR regexp_replace(COALESCE(t.telefono_original, ''), '[^0-9]', '', 'g') LIKE '%' || v_digits || '%'
                )
            )
            -- Caso 3: Búsqueda textual multi-palabra o parcial explícita (una sola evaluación O(1) por titular)
            OR (
                v_is_num_q IS FALSE AND v_is_dni_q IS FALSE
                AND NOT EXISTS (
                    SELECT 1
                    FROM unnest(v_tokens) AS tk
                    WHERE (
                        public.unaccent(lower(
                            COALESCE(t.nombre_completo, '') || ' ' ||
                            COALESCE(t.dni_cuit, '') || ' ' ||
                            COALESCE(t.direccion, '') || ' ' ||
                            COALESCE(t.telefono_principal, '') || ' ' ||
                            COALESCE(t.telefono_original, '')
                        )) || ' ' || COALESCE(tu.unidades_blob, '')
                    ) NOT LIKE '%' || tk || '%'
                )
            )
        )
        AND (
            NOT v_has_unit_filters
            OR t.id IN (SELECT tf.titular_id FROM titulares_en_filtro tf)
        )
    ),
    contadas AS (
        SELECT
            c.*,
            COUNT(*) OVER() AS total_count
        FROM coincidencias c
        ORDER BY public.unaccent(lower(c.nombre_completo)) ASC, c.id ASC
        LIMIT v_lim OFFSET v_off
    )
    SELECT
        ct.id,
        ct.nombre_completo,
        ct.telefono_principal,
        ct.telefono_original,
        ct.direccion,
        ct.dni_cuit,
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'es_vigente', ut.es_vigente,
                        'rol_titularidad', ut.rol_titularidad,
                        'unidad_id', ub.unidad_id,
                        'numero_original', ub.numero_original,
                        'codigo_interno', ub.codigo_interno,
                        'categoria_normalizada', ub.categoria_normalizada,
                        'sector_nombre', ub.sector_nombre,
                        'grupo_codigo', ub.grupo_codigo,
                        'estado_vencimiento_calculado', vu.estado_vencimiento_calculado
                    )
                    ORDER BY ut.es_vigente DESC, public.clave_orden_numero_unidad(ub.numero_original) ASC
                )
                FROM public.unidad_titulares ut
                JOIN unidades_base ub ON ub.unidad_id = ut.unidad_id
                LEFT JOIN public.v_unidades_resumen_ocupacion vu ON vu.unidad_id = ub.unidad_id
                WHERE ut.titular_id = ct.id
            ),
            '[]'::JSONB
        ) AS unidades_json,
        ct.total_count
    FROM contadas ct
    ORDER BY public.unaccent(lower(ct.nombre_completo)) ASC, ct.id ASC;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. FALLECIDOS: SOPORTE p_busqueda_parcial Y DNI CON PUNTOS/GUIONES
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.buscar_padron_fallecidos_unaccent(
    TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER
);

CREATE OR REPLACE FUNCTION public.buscar_padron_fallecidos_unaccent(
    p_termino          TEXT DEFAULT NULL,
    p_sector_codigo    TEXT DEFAULT NULL,
    p_grupo_codigo     TEXT DEFAULT NULL,
    p_categoria        TEXT DEFAULT NULL,
    p_situacion        TEXT DEFAULT NULL,
    p_solo_revision    BOOLEAN DEFAULT FALSE,
    p_order_by         TEXT DEFAULT 'nombre_completo',
    p_ascending        BOOLEAN DEFAULT TRUE,
    p_limit            INTEGER DEFAULT 25,
    p_offset           INTEGER DEFAULT 0,
    p_busqueda_parcial BOOLEAN DEFAULT FALSE
)
RETURNS TABLE(
    fallecido_id             UUID,
    nombre_completo          TEXT,
    texto_original_celda     TEXT,
    dni                      TEXT,
    fecha_nacimiento         DATE,
    fecha_defuncion          DATE,
    fecha_defuncion_original TEXT,
    acta_folio               TEXT,
    tipo_restos              public.enum_tipo_restos,
    requiere_revision        BOOLEAN,
    alojado_actualmente      BOOLEAN,
    ocupacion_id             UUID,
    fecha_ingreso            DATE,
    fecha_ingreso_original   TEXT,
    fecha_egreso             DATE,
    motivo_egreso            TEXT,
    unidad_id                UUID,
    unidad_numero_original   TEXT,
    unidad_codigo_interno    TEXT,
    unidad_categoria         public.enum_categoria_unidad,
    sector_codigo            TEXT,
    sector_nombre            TEXT,
    grupo_codigo             TEXT,
    zona_original            TEXT,
    calle_original           TEXT,
    fila_original            TEXT,
    nivel_planta             TEXT,
    movimientos_count        INTEGER,
    origen_planilla          TEXT,
    origen_fila              INTEGER,
    origen_columna           TEXT,
    total_count              BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_raw      TEXT := NULLIF(btrim(COALESCE(p_termino, '')), '');
    v_term     TEXT := NULLIF(btrim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '[,.;]+', ' ', 'g')), '');
    v_parcial  BOOLEAN := COALESCE(p_busqueda_parcial, FALSE);
    v_digits   TEXT := regexp_replace(COALESCE(p_termino, ''), '[^0-9]', '', 'g');
    v_is_dni_q BOOLEAN := FALSE;
    v_is_num_q BOOLEAN := FALSE;
    v_num_norm TEXT := NULL;
    v_tokens   TEXT[] := NULL;
    v_lim      INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off      INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_ord      TEXT := COALESCE(p_order_by, 'nombre_completo');
    v_asc      BOOLEAN := COALESCE(p_ascending, TRUE);
    v_sit      TEXT := NULLIF(btrim(COALESCE(p_situacion, '')), '');
BEGIN
    IF v_term IS NOT NULL THEN
        IF NOT v_parcial THEN
            v_is_num_q := public.es_busqueda_numero_unidad(v_term);
            IF v_is_num_q THEN
                v_num_norm := public.normalizar_numero_busqueda(v_term);
            ELSIF v_raw ~ '^[0-9.\-\s]+$' AND length(v_digits) >= 6 THEN
                v_is_dni_q := TRUE;
            END IF;
        END IF;
        v_tokens := array_remove(regexp_split_to_array(v_term, '\s+'), '');
        IF array_length(v_tokens, 1) IS NULL THEN
            v_tokens := NULL;
        END IF;
    END IF;

    RETURN QUERY
    WITH ult_ocupacion AS (
        SELECT DISTINCT ON (o.fallecido_id)
            o.fallecido_id,
            o.id AS ocupacion_id,
            o.unidad_id,
            o.activa,
            o.fecha_ingreso,
            o.fecha_ingreso_original,
            o.fecha_egreso,
            o.motivo_egreso
        FROM public.ocupaciones_fallecidos o
        ORDER BY o.fallecido_id, o.activa DESC, o.fecha_ingreso DESC NULLS LAST, o.created_at DESC
    ),
    mov_cnt AS (
        SELECT m.fallecido_id, COUNT(*)::INTEGER AS cnt
        FROM public.movimientos_fallecidos m
        GROUP BY m.fallecido_id
    ),
    base AS (
        SELECT
            f.id AS fallecido_id,
            f.nombre_completo,
            f.texto_original_celda,
            f.dni,
            f.fecha_nacimiento,
            f.fecha_defuncion,
            f.fecha_defuncion_original,
            f.acta_folio,
            f.tipo_restos,
            f.requiere_revision,
            COALESCE(uo.activa, FALSE) AS alojado_actualmente,
            uo.ocupacion_id,
            uo.fecha_ingreso,
            uo.fecha_ingreso_original,
            uo.fecha_egreso,
            uo.motivo_egreso,
            u.id AS unidad_id,
            u.numero_original AS unidad_numero_original,
            u.codigo_interno AS unidad_codigo_interno,
            u.categoria_normalizada AS unidad_categoria,
            s.codigo AS sector_codigo,
            s.nombre AS sector_nombre,
            g.codigo AS grupo_codigo,
            u.zona_original,
            u.calle_original,
            u.fila_original,
            u.nivel_planta,
            COALESCE(mc.cnt, 0) AS movimientos_count,
            f.origen_planilla,
            f.origen_fila,
            f.origen_columna,
            f.created_at
        FROM public.fallecidos f
        LEFT JOIN ult_ocupacion uo ON uo.fallecido_id = f.id
        LEFT JOIN public.unidades_funerarias u ON u.id = uo.unidad_id
        LEFT JOIN public.sectores s ON s.id = u.sector_id
        LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
        LEFT JOIN mov_cnt mc ON mc.fallecido_id = f.id
    ),
    filtradas AS (
        SELECT b.*
        FROM base b
        WHERE (NULLIF(p_sector_codigo, '') IS NULL OR b.sector_codigo = p_sector_codigo)
          AND (
              NULLIF(p_grupo_codigo, '') IS NULL
              OR (p_grupo_codigo = 'SIN_GRUPO' AND b.unidad_categoria = 'nicho' AND b.grupo_codigo IS NULL)
              OR (p_grupo_codigo <> 'SIN_GRUPO' AND b.grupo_codigo = p_grupo_codigo)
          )
          AND (NULLIF(p_categoria, '') IS NULL OR b.unidad_categoria::TEXT = p_categoria)
          AND (
              v_sit IS NULL
              OR (v_sit = 'alojado' AND b.alojado_actualmente = TRUE)
              OR (v_sit = 'historico' AND b.alojado_actualmente = FALSE AND b.ocupacion_id IS NOT NULL)
              OR (v_sit = 'con_movimientos' AND b.movimientos_count > 0)
              OR (v_sit = 'sin_unidad' AND b.unidad_id IS NULL AND b.ocupacion_id IS NULL)
          )
          AND (COALESCE(p_solo_revision, FALSE) = FALSE OR b.requiere_revision = TRUE)
          AND (
              v_tokens IS NULL
              OR (
                  v_is_num_q IS TRUE
                  AND b.unidad_numero_original IS NOT NULL
                  AND public.normalizar_numero_busqueda(b.unidad_numero_original) = v_num_norm
              )
              OR (
                  v_is_dni_q IS TRUE
                  AND regexp_replace(COALESCE(b.dni, ''), '[^0-9]', '', 'g') LIKE '%' || v_digits || '%'
              )
              OR (
                  v_is_num_q IS FALSE AND v_is_dni_q IS FALSE
                  AND NOT EXISTS (
                      SELECT 1
                      FROM unnest(v_tokens) AS tk
                      WHERE NOT (
                          (
                              NOT v_parcial
                              AND public.es_busqueda_numero_unidad(tk)
                              AND b.unidad_numero_original IS NOT NULL
                              AND public.normalizar_numero_busqueda(b.unidad_numero_original) = public.normalizar_numero_busqueda(tk)
                          )
                          OR public.unaccent(lower(
                              COALESCE(b.nombre_completo, '') || ' ' ||
                              COALESCE(b.texto_original_celda, '') || ' ' ||
                              COALESCE(b.dni, '') || ' ' ||
                              COALESCE(b.acta_folio, '') || ' ' ||
                              COALESCE(b.unidad_numero_original, '') || ' ' ||
                              COALESCE(b.unidad_codigo_interno, '') || ' ' ||
                              COALESCE(b.sector_codigo, '') || ' ' ||
                              COALESCE(b.sector_nombre, '') || ' ' ||
                              COALESCE(b.grupo_codigo, '') || ' ' ||
                              COALESCE(b.calle_original, '') || ' ' ||
                              COALESCE(b.zona_original, '')
                          )) LIKE '%' || tk || '%'
                      )
                  )
              )
          )
    )
    SELECT
        fl.fallecido_id,
        fl.nombre_completo,
        fl.texto_original_celda,
        fl.dni,
        fl.fecha_nacimiento,
        fl.fecha_defuncion,
        fl.fecha_defuncion_original,
        fl.acta_folio,
        fl.tipo_restos,
        fl.requiere_revision,
        fl.alojado_actualmente,
        fl.ocupacion_id,
        fl.fecha_ingreso,
        fl.fecha_ingreso_original,
        fl.fecha_egreso,
        fl.motivo_egreso,
        fl.unidad_id,
        fl.unidad_numero_original,
        fl.unidad_codigo_interno,
        fl.unidad_categoria,
        fl.sector_codigo,
        fl.sector_nombre,
        fl.grupo_codigo,
        fl.zona_original,
        fl.calle_original,
        fl.fila_original,
        fl.nivel_planta,
        fl.movimientos_count,
        fl.origen_planilla,
        fl.origen_fila,
        fl.origen_columna,
        COUNT(*) OVER() AS total_count
    FROM filtradas fl
    ORDER BY
        CASE WHEN v_ord = 'nombre_completo' AND v_asc THEN public.unaccent(lower(fl.nombre_completo)) END ASC NULLS LAST,
        CASE WHEN v_ord = 'nombre_completo' AND NOT v_asc THEN public.unaccent(lower(fl.nombre_completo)) END DESC NULLS LAST,
        CASE WHEN v_ord = 'unidad_numero' AND v_asc THEN public.clave_orden_numero_unidad(fl.unidad_numero_original) END ASC NULLS LAST,
        CASE WHEN v_ord = 'unidad_numero' AND NOT v_asc THEN public.clave_orden_numero_unidad(fl.unidad_numero_original) END DESC NULLS LAST,
        CASE WHEN v_ord = 'fecha_defuncion' AND v_asc THEN fl.fecha_defuncion END ASC NULLS LAST,
        CASE WHEN v_ord = 'fecha_defuncion' AND NOT v_asc THEN fl.fecha_defuncion END DESC NULLS LAST,
        CASE WHEN v_ord = 'fecha_ingreso' AND v_asc THEN fl.fecha_ingreso END ASC NULLS LAST,
        CASE WHEN v_ord = 'fecha_ingreso' AND NOT v_asc THEN fl.fecha_ingreso END DESC NULLS LAST,
        CASE WHEN v_ord = 'created_at' AND v_asc THEN fl.created_at END ASC NULLS LAST,
        CASE WHEN v_ord = 'created_at' AND NOT v_asc THEN fl.created_at END DESC NULLS LAST,
        fl.fallecido_id ASC
    LIMIT v_lim OFFSET v_off;
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. RELEVAMIENTO HISTÓRICO: SOPORTE p_busqueda_parcial (MANTENIENDO REVISIÓN DINÁMICA 4.5.1)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.buscar_relevamiento_historico_unaccent(
    TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER
);

CREATE OR REPLACE FUNCTION public.buscar_relevamiento_historico_unaccent(
    p_termino          TEXT DEFAULT NULL,
    p_sector_codigo    TEXT DEFAULT NULL,
    p_con_foto         TEXT DEFAULT NULL,
    p_vinculacion      TEXT DEFAULT NULL,
    p_solo_revision    BOOLEAN DEFAULT FALSE,
    p_order_by         TEXT DEFAULT 'codigo_historico',
    p_ascending        BOOLEAN DEFAULT TRUE,
    p_limit            INTEGER DEFAULT 25,
    p_offset           INTEGER DEFAULT 0,
    p_busqueda_parcial BOOLEAN DEFAULT FALSE
)
RETURNS TABLE(
    relevamiento_id                  UUID,
    sector_codigo                    TEXT,
    sector_nombre                    TEXT,
    id_historico                     TEXT,
    denominacion_original            TEXT,
    fila_original                    TEXT,
    calle_original                   TEXT,
    tipo_estructura_estilo           TEXT,
    familia_titular_historico        TEXT,
    fechas_registradas               TEXT,
    placas_transcripcion             TEXT,
    estado_conservacion_normalizado  TEXT,
    estado_conservacion_original     TEXT,
    foto_referencia_original         TEXT,
    observaciones                    TEXT,
    unidad_funeraria_id              UUID,
    vinculo_unidad_verificado        BOOLEAN,
    unidad_numero_original           TEXT,
    unidad_codigo_interno            TEXT,
    unidad_categoria                 TEXT,
    unidad_sector_nombre             TEXT,
    unidad_grupo_codigo              TEXT,
    requiere_revision                BOOLEAN,
    origen_planilla                  TEXT,
    origen_hoja                      TEXT,
    origen_fila                      INTEGER,
    fotos_count                      INTEGER,
    foto_principal_id                UUID,
    foto_path_miniatura              TEXT,
    foto_path_original               TEXT,
    foto_estado                      TEXT,
    tiene_foto                       BOOLEAN,
    total_count                      BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_lim       INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off       INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_clean     TEXT    := btrim(COALESCE(p_termino, ''));
    v_parcial   BOOLEAN := COALESCE(p_busqueda_parcial, FALSE);
    v_is_num    BOOLEAN := (NOT v_parcial) AND public.es_busqueda_numero_unidad(v_clean);
    v_num_norm  TEXT    := CASE WHEN v_is_num THEN public.normalizar_numero_busqueda(v_clean) ELSE NULL END;
    v_tokens    TEXT[];
BEGIN
    IF v_clean <> '' AND NOT v_is_num THEN
        v_tokens := ARRAY(
            SELECT tok
            FROM unnest(regexp_split_to_array(public.unaccent(lower(v_clean)), '\s+')) AS tok
            WHERE tok <> ''
        );
    END IF;

    RETURN QUERY
    WITH fotos_agg AS (
        SELECT
            f.relevamiento_historico_id,
            count(*) FILTER (WHERE f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision'))::INTEGER AS fotos_count,
            bool_or(f.estado_archivo IN ('duplicado_contenido_en_revision', 'enlace_roto')) AS tiene_foto_en_revision,
            (ARRAY_AGG(f.id ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC)
                FILTER (WHERE f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')))[1] AS foto_principal_id,
            (ARRAY_AGG(f.storage_path_miniatura ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC)
                FILTER (WHERE f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')))[1] AS foto_path_miniatura,
            (ARRAY_AGG(f.storage_path_original ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC)
                FILTER (WHERE f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')))[1] AS foto_path_original,
            (ARRAY_AGG(f.estado_archivo::TEXT ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC)
                FILTER (WHERE f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')))[1] AS foto_estado
        FROM public.fotografias f
        WHERE f.relevamiento_historico_id IS NOT NULL
        GROUP BY f.relevamiento_historico_id
    ),
    eval_base AS (
        SELECT
            r.id AS relevamiento_id,
            r.sector_codigo,
            COALESCE(sh.nombre, 'Sector Histórico ' || r.sector_codigo) AS sector_nombre,
            r.id_historico,
            r.denominacion_original,
            r.fila_original,
            r.calle_original,
            r.tipo_estructura_estilo,
            r.familia_titular_historico,
            r.fechas_registradas,
            r.placas_transcripcion,
            r.estado_conservacion_normalizado::TEXT AS estado_conservacion_normalizado,
            r.estado_conservacion_original,
            r.foto_referencia_original,
            r.observaciones,
            r.unidad_funeraria_id,
            r.vinculo_unidad_verificado,
            u.numero_original AS unidad_numero_original,
            u.codigo_interno AS unidad_codigo_interno,
            u.categoria_normalizada::TEXT AS unidad_categoria,
            su.nombre AS unidad_sector_nombre,
            gu.codigo AS unidad_grupo_codigo,
            (
                r.requiere_revision = TRUE
                OR COALESCE(fa.fotos_count, 0) = 0
                OR COALESCE(fa.tiene_foto_en_revision, FALSE) = TRUE
                OR EXISTS (
                    SELECT 1
                    FROM public.importaciones_inconsistencias i
                    WHERE i.origen_planilla = r.origen_planilla
                      AND COALESCE(i.origen_hoja, '') = COALESCE(r.origen_hoja, '')
                      AND i.origen_fila = r.origen_fila
                      AND i.resuelto_at IS NULL
                )
            ) AS requiere_revision_efectivo,
            r.origen_planilla,
            r.origen_hoja,
            r.origen_fila,
            COALESCE(fa.fotos_count, 0) AS fotos_count,
            fa.foto_principal_id,
            fa.foto_path_miniatura,
            fa.foto_path_original,
            fa.foto_estado,
            (COALESCE(fa.fotos_count, 0) > 0) AS tiene_foto,
            public.unaccent(lower(concat_ws(' ',
                r.sector_codigo,
                r.id_historico,
                r.denominacion_original,
                r.familia_titular_historico,
                r.placas_transcripcion,
                r.tipo_estructura_estilo,
                r.calle_original,
                r.fila_original,
                r.fechas_registradas,
                r.estado_conservacion_original,
                r.foto_referencia_original,
                r.observaciones,
                u.numero_original,
                u.codigo_interno,
                gu.codigo
            ))) AS search_blob
        FROM public.relevamiento_historico r
        LEFT JOIN public.sectores sh ON sh.id = r.sector_id
        LEFT JOIN public.unidades_funerarias u ON u.id = r.unidad_funeraria_id
        LEFT JOIN public.sectores su ON su.id = u.sector_id
        LEFT JOIN public.grupos_galerias gu ON gu.id = u.grupo_id
        LEFT JOIN fotos_agg fa ON fa.relevamiento_historico_id = r.id
    ),
    base AS (
        SELECT e.*
        FROM eval_base e
        WHERE
            (p_sector_codigo IS NULL OR btrim(p_sector_codigo) = '' OR e.sector_codigo = btrim(p_sector_codigo))
            AND (
                p_con_foto IS NULL OR btrim(p_con_foto) = ''
                OR (p_con_foto = 'con_foto' AND e.tiene_foto = TRUE)
                OR (p_con_foto = 'sin_foto' AND e.tiene_foto = FALSE)
            )
            AND (
                p_vinculacion IS NULL OR btrim(p_vinculacion) = ''
                OR (p_vinculacion = 'vinculada' AND e.unidad_funeraria_id IS NOT NULL AND e.vinculo_unidad_verificado = TRUE)
                OR (p_vinculacion = 'sin_vincular' AND (e.unidad_funeraria_id IS NULL OR e.vinculo_unidad_verificado = FALSE))
            )
            AND (NOT COALESCE(p_solo_revision, FALSE) OR e.requiere_revision_efectivo = TRUE)
    ),
    filtrada AS (
        SELECT b.*
        FROM base b
        WHERE
            v_clean = ''
            OR (
                v_is_num AND (
                    public.normalizar_numero_busqueda(b.denominacion_original) = v_num_norm
                    OR public.normalizar_numero_busqueda(regexp_replace(b.id_historico, '^HIST-?', '', 'i')) = v_num_norm
                    OR (b.unidad_numero_original IS NOT NULL AND public.normalizar_numero_busqueda(b.unidad_numero_original) = v_num_norm)
                )
            )
            OR (
                NOT v_is_num AND NOT EXISTS (
                    SELECT 1 FROM unnest(v_tokens) AS tok
                    WHERE b.search_blob NOT LIKE '%' || tok || '%'
                )
            )
    )
    SELECT
        f.relevamiento_id,
        f.sector_codigo,
        f.sector_nombre,
        f.id_historico,
        f.denominacion_original,
        f.fila_original,
        f.calle_original,
        f.tipo_estructura_estilo,
        f.familia_titular_historico,
        f.fechas_registradas,
        f.placas_transcripcion,
        f.estado_conservacion_normalizado,
        f.estado_conservacion_original,
        f.foto_referencia_original,
        f.observaciones,
        f.unidad_funeraria_id,
        f.vinculo_unidad_verificado,
        f.unidad_numero_original,
        f.unidad_codigo_interno,
        f.unidad_categoria,
        f.unidad_sector_nombre,
        f.unidad_grupo_codigo,
        f.requiere_revision_efectivo AS requiere_revision,
        f.origen_planilla,
        f.origen_hoja,
        f.origen_fila,
        f.fotos_count,
        f.foto_principal_id,
        f.foto_path_miniatura,
        f.foto_path_original,
        f.foto_estado,
        f.tiene_foto,
        count(*) OVER()::BIGINT AS total_count
    FROM filtrada f
    ORDER BY
        CASE WHEN p_order_by = 'codigo_historico' AND p_ascending THEN f.sector_codigo END ASC,
        CASE WHEN p_order_by = 'codigo_historico' AND p_ascending THEN f.id_historico END ASC,
        CASE WHEN p_order_by = 'codigo_historico' AND NOT p_ascending THEN f.sector_codigo END DESC,
        CASE WHEN p_order_by = 'codigo_historico' AND NOT p_ascending THEN f.id_historico END DESC,
        CASE WHEN p_order_by = 'denominacion' AND p_ascending THEN public.clave_orden_numero_unidad(f.denominacion_original) END ASC,
        CASE WHEN p_order_by = 'denominacion' AND NOT p_ascending THEN public.clave_orden_numero_unidad(f.denominacion_original) END DESC,
        CASE WHEN p_order_by = 'familia' AND p_ascending THEN public.unaccent(lower(COALESCE(f.familia_titular_historico, 'zzzz'))) END ASC,
        CASE WHEN p_order_by = 'familia' AND NOT p_ascending THEN public.unaccent(lower(COALESCE(f.familia_titular_historico, ''))) END DESC,
        CASE WHEN p_order_by = 'estado_conservacion' AND p_ascending THEN f.estado_conservacion_normalizado END ASC,
        CASE WHEN p_order_by = 'estado_conservacion' AND NOT p_ascending THEN f.estado_conservacion_normalizado END DESC,
        f.sector_codigo ASC,
        f.id_historico ASC,
        f.relevamiento_id ASC
    LIMIT v_lim
    OFFSET v_off;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. PERMISOS EXPLÍCITOS (REVOCAR PUBLIC/ANON, HABILITAR SOLO AUTHENTICATED)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.obtener_resumen_inicio_ar(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_inicio_ar(DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_unidades_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_unidades_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_titulares_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_titulares_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_padron_fallecidos_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_padron_fallecidos_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_relevamiento_historico_unaccent(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_relevamiento_historico_unaccent(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER, BOOLEAN) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
