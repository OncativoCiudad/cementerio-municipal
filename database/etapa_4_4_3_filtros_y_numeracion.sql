-- ============================================================================
-- ETAPA 4.4.3 — FILTROS ADMINISTRATIVOS DIFERENCIADOS Y BÚSQUEDA NUMÉRICA EXACTA
-- ============================================================================
-- Proyecto: Cementerio Municipal de Oncativo (Supabase PostgreSQL 17)
-- Base: commit eaedbf9 (Etapa 4.4.2)
--
-- Alcance (sin modificar ningún registro administrativo ni numero_original):
--   1. Funciones puras de normalización y ordenamiento numérico de unidades:
--      - public.normalizar_numero_busqueda(TEXT): quita ceros iniciales y espacios
--        conservando sufijos alfabéticos ('0001' -> '1', '0618B' -> '618b',
--        '0158 A' -> '158a').
--      - public.es_busqueda_numero_unidad(TEXT): detecta búsquedas de número de
--        unidad (1 a 5 dígitos con sufijo opcional de hasta 2 letras, excluyendo
--        DNIs de 6+ dígitos y búsquedas textuales).
--      - public.clave_orden_numero_unidad(TEXT): orden numérico real (0001, 0002,
--        ..., 0010, ..., 0100) respetando sufijos.
--   2. Separación explícita en obtener_resumen_concesiones_ar() y
--      buscar_concesiones_unaccent():
--      - sin_grupo_asignado: nichos con grupo_id IS NULL (21 unidades reales).
--      - sin_configuracion_normativa (sin_normativa_configurada): únicamente
--        grupos existentes (grupo_id IS NOT NULL) o categorías sin regla activa
--        en configuracion_normativa_concesiones (0 actualmente; nunca incluye
--        Grupo 28 Cooperativa ni los 21 nichos sin grupo).
--   3. Soporte del filtro de grupo 'SIN_GRUPO' («Sin grupo asignado») en:
--      - buscar_unidades_unaccent (Panteones y Nichos)
--      - buscar_titulares_filtrados_unaccent (Buscador Unificado)
--      - buscar_fallecidos_filtrados_unaccent (Buscador Unificado)
--      - buscar_concesiones_unaccent (Alquileres y Vencimientos)
--      - buscar_padron_fallecidos_unaccent (Gestión de Restos)
--   4. Búsqueda exacta por número (con o sin ceros iniciales, conservando sufijos
--      y diferenciando por categoría cuando existan números repetidos), manteniendo
--      intactas las búsquedas generales, parciales, multi-palabra y por DNI.
--   5. Recarga explícita del schema cache de PostgREST (NOTIFY pgrst).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. UTILIDADES PURAS DE NORMALIZACIÓN Y ORDENAMIENTO DE NÚMEROS DE UNIDAD
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.normalizar_numero_busqueda(p_val TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
STRICT
AS $$
    SELECT regexp_replace(
        lower(regexp_replace(btrim(p_val), '\s+', '', 'g')),
        '^0+(?=[0-9])',
        ''
    );
$$;

CREATE OR REPLACE FUNCTION public.es_busqueda_numero_unidad(p_val TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT COALESCE(btrim(p_val), '') ~ '^[0-9]{1,5}\s*[A-Za-z]{0,2}$';
$$;

CREATE OR REPLACE FUNCTION public.clave_orden_numero_unidad(p_val TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT CASE
        WHEN COALESCE(btrim(p_val), '') ~ '^[0-9]+' THEN
            lpad((regexp_match(btrim(p_val), '^([0-9]+)'))[1], 10, '0')
            || ' '
            || lower(btrim(regexp_replace(btrim(p_val), '^[0-9]+', '')))
        ELSE
            '9999999999 ' || lower(COALESCE(btrim(p_val), ''))
    END;
$$;

-- ----------------------------------------------------------------------------
-- 2. RESUMEN DE CONCESIONES (SEPARA sin_grupo_asignado vs sin_configuracion_normativa)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.obtener_resumen_concesiones_ar(DATE);

CREATE OR REPLACE FUNCTION public.obtener_resumen_concesiones_ar(
    p_fecha_referencia DATE DEFAULT NULL
)
RETURNS TABLE(
    fecha_referencia_ar           DATE,
    total_concesiones_registradas BIGINT,
    total_concesiones_vigentes    BIGINT,
    total_finalizadas_historicas  BIGINT,
    temporales_vigentes           BIGINT,
    proximas_vencer_30d           BIGINT,
    vencidas                      BIGINT,
    perpetuas                     BIGINT,
    cooperativa_no_municipal      BIGINT,
    sin_fecha_vencimiento         BIGINT,
    dato_invalido                 BIGINT,
    vencen_proximos_30d           BIGINT,
    vencen_proximos_60d           BIGINT,
    vencen_proximos_90d           BIGINT,
    regimen_desconocido_ambiguo   BIGINT,
    requiere_revision             BIGINT,
    sin_grupo_asignado            BIGINT,
    sin_configuracion_normativa   BIGINT,
    anios_disponibles             INTEGER[]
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
            (u.categoria_normalizada = 'nicho' AND u.grupo_id IS NULL) AS sin_grupo,
            (
                (u.categoria_normalizada = 'nicho' AND u.grupo_id IS NOT NULL AND cfg_g.id IS NULL)
                OR (u.categoria_normalizada <> 'nicho' AND cfg_c.id IS NULL)
            ) AS sin_normativa,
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
        -- Indicadores transversales (excluyen Grupo 28)
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.regimen_normalizado IN ('desconocido', 'otro', 'prestado')
        )::BIGINT AS regimen_desconocido_ambiguo,
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND NOT b.es_coop
              AND b.requiere_revision IS TRUE
        )::BIGINT AS requiere_revision,
        -- Diferenciación explícita Etapa 4.4.3:
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND b.sin_grupo IS TRUE
        )::BIGINT AS sin_grupo_asignado,
        COUNT(*) FILTER (
            WHERE b.es_vigente IS TRUE AND b.sin_normativa IS TRUE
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
-- 3. BÚSQUEDA DE CONCESIONES (SEPARA sin_grupo vs sin_normativa + NÚMERO EXACTO)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.buscar_concesiones_unaccent(
    TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER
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
RETURNS TABLE(
    concesion_id                UUID,
    unidad_id                   UUID,
    codigo_interno              TEXT,
    numero_original             TEXT,
    categoria_normalizada       public.enum_categoria_unidad,
    categoria_original          TEXT,
    sector_codigo               TEXT,
    sector_nombre               TEXT,
    grupo_id                    UUID,
    grupo_codigo                TEXT,
    grupo_nombre                TEXT,
    calle_original              TEXT,
    fila_original               TEXT,
    zona_original               TEXT,
    regimen_normalizado         public.enum_regimen_concesion,
    regimen_original            TEXT,
    estado_administrativo       public.enum_estado_concesion,
    estado_calculado            TEXT,
    es_vigente                  BOOLEAN,
    fecha_inicio                DATE,
    fecha_vencimiento           DATE,
    fecha_vencimiento_original  TEXT,
    fecha_vencimiento_valida    BOOLEAN,
    dias_hasta_vencimiento      INTEGER,
    plazo_descripcion           TEXT,
    periodo_anios               INTEGER,
    numero_expediente           TEXT,
    fecha_finalizacion          DATE,
    motivo_finalizacion         TEXT,
    observaciones               TEXT,
    requiere_revision           BOOLEAN,
    origen_planilla             TEXT,
    origen_fila                 INTEGER,
    titulares_vigentes_texto    TEXT,
    titulares_dni_texto         TEXT,
    fallecidos_activos          INTEGER,
    renovaciones_count          INTEGER,
    es_cooperativa              BOOLEAN,
    regimen_normativo           TEXT,
    etiqueta_normativa          TEXT,
    periodos_autorizados_anios  INTEGER[],
    configuracion_normativa_id  UUID,
    ordenanza_referencia        TEXT,
    articulo_referencia         TEXT,
    anio_vigencia_normativa     INTEGER,
    permite_renovacion          BOOLEAN,
    sin_grupo_asignado          BOOLEAN,
    sin_configuracion_normativa BOOLEAN,
    total_count                 BIGINT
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
    v_is_num_q   BOOLEAN := FALSE;
    v_num_norm   TEXT := NULL;
    v_tokens     TEXT[];
    v_order_col  TEXT := lower(COALESCE(p_order_by, 'vencimiento'));
    v_order_asc  BOOLEAN := COALESCE(p_order_asc, TRUE);
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado: sesión sin perfil activo.' USING ERRCODE = '42501';
    END IF;

    v_q_norm := trim(regexp_replace(lower(public.unaccent(COALESCE(p_query, ''))), '\s+', ' ', 'g'));
    IF v_q_norm <> '' THEN
        v_is_num_q := public.es_busqueda_numero_unidad(v_q_norm);
        IF v_is_num_q THEN
            v_num_norm := public.normalizar_numero_busqueda(v_q_norm);
        END IF;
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
                CASE
                    WHEN u.categoria_normalizada = 'nicho' AND u.grupo_id IS NULL THEN 'Sin grupo asignado'
                    ELSE 'Sin normativa configurada'
                END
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
            (u.categoria_normalizada = 'nicho' AND u.grupo_id IS NULL) AS sin_grupo_asignado,
            (
                (u.categoria_normalizada = 'nicho' AND u.grupo_id IS NOT NULL AND cfg_g.id IS NULL)
                OR (u.categoria_normalizada <> 'nicho' AND cfg_c.id IS NULL)
            ) AS sin_configuracion_normativa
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
            -- Filtro de categoría, sector y grupo (incluye 'SIN_GRUPO')
            AND (p_categoria IS NULL OR p_categoria = '' OR u.categoria_normalizada::TEXT = p_categoria)
            AND (p_sector_codigo IS NULL OR p_sector_codigo = '' OR s.codigo = p_sector_codigo)
            AND (
                p_grupo_codigo IS NULL OR p_grupo_codigo = ''
                OR (p_grupo_codigo = 'SIN_GRUPO' AND u.categoria_normalizada = 'nicho' AND u.grupo_id IS NULL)
                OR (p_grupo_codigo <> 'SIN_GRUPO' AND g.codigo = p_grupo_codigo)
            )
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
            -- Filtro por encuadre normativo (diferencia sin_grupo vs sin_normativa_configurada)
            AND (
                p_regimen_normativo IS NULL OR p_regimen_normativo = ''
                OR (p_regimen_normativo = 'sin_grupo' AND u.categoria_normalizada = 'nicho' AND u.grupo_id IS NULL)
                OR (
                    p_regimen_normativo IN ('sin_normativa_configurada', 'sin_configuracion')
                    AND (
                        (u.categoria_normalizada = 'nicho' AND u.grupo_id IS NOT NULL AND cfg_g.id IS NULL)
                        OR (u.categoria_normalizada <> 'nicho' AND cfg_c.id IS NULL)
                    )
                )
                OR (
                    p_regimen_normativo NOT IN ('sin_grupo', 'sin_normativa_configurada', 'sin_configuracion')
                    AND COALESCE(cfg_g.regimen_normativo, cfg_c.regimen_normativo)::TEXT = p_regimen_normativo
                )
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
            -- Filtros de vencimientos municipales (excluyen perpetuas y Grupo 28 Cooperativa)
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
            -- Solo revisión (excluye Grupo 28)
            AND (
                p_solo_revision IS NOT TRUE
                OR (c.requiere_revision IS TRUE AND NOT ((cfg_g.regimen_normativo = 'cooperativa_no_municipal') IS TRUE))
            )
            -- Búsqueda: exacta por número (con/sin ceros y con sufijos) o multi-palabra general
            AND (
                v_tokens IS NULL
                OR (
                    v_is_num_q IS TRUE
                    AND u.numero_original IS NOT NULL
                    AND public.normalizar_numero_busqueda(u.numero_original) = v_num_norm
                )
                OR (
                    v_is_num_q IS FALSE
                    AND NOT EXISTS (
                        SELECT 1
                        FROM unnest(v_tokens) tok
                        WHERE NOT (
                            (
                                public.es_busqueda_numero_unidad(tok)
                                AND u.numero_original IS NOT NULL
                                AND public.normalizar_numero_busqueda(u.numero_original) = public.normalizar_numero_busqueda(tok)
                            )
                            OR lower(public.unaccent(
                                COALESCE(u.numero_original, '') || ' ' ||
                                COALESCE(u.codigo_interno, '') || ' ' ||
                                COALESCE(u.categoria_normalizada::TEXT, '') || ' ' ||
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
                            )) LIKE '%' || tok || '%'
                        )
                    )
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
        CASE WHEN v_order_col IN ('numero', 'numero_original') AND v_order_asc THEN public.clave_orden_numero_unidad(f.numero_original) END ASC,
        CASE WHEN v_order_col IN ('numero', 'numero_original') AND NOT v_order_asc THEN public.clave_orden_numero_unidad(f.numero_original) END DESC,
        CASE WHEN v_order_col = 'regimen' AND v_order_asc THEN f.regimen_normalizado::TEXT END ASC,
        CASE WHEN v_order_col = 'regimen' AND NOT v_order_asc THEN f.regimen_normalizado::TEXT END DESC,
        CASE WHEN v_order_col = 'estado' AND v_order_asc THEN f.estado_calculado END ASC,
        CASE WHEN v_order_col = 'estado' AND NOT v_order_asc THEN f.estado_calculado END DESC,
        CASE WHEN v_order_col = 'titular' AND v_order_asc THEN lower(public.unaccent(f.titulares_vigentes_texto)) END ASC,
        CASE WHEN v_order_col = 'titular' AND NOT v_order_asc THEN lower(public.unaccent(f.titulares_vigentes_texto)) END DESC,
        f.categoria_normalizada ASC,
        COALESCE(f.grupo_codigo, 'ZZZ') ASC,
        public.clave_orden_numero_unidad(f.numero_original) ASC,
        f.concesion_id ASC
    LIMIT v_limit
    OFFSET v_offset;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. PADRÓN DE UNIDADES: SIN_GRUPO + BÚSQUEDA EXACTA POR NÚMERO + ORDEN NUMÉRICO
-- ----------------------------------------------------------------------------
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
    p_offset             INTEGER DEFAULT 0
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
    v_term     TEXT := NULLIF(trim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '\s+', ' ', 'g')), '');
    v_is_num_q BOOLEAN := FALSE;
    v_num_norm TEXT := NULL;
    v_tokens   TEXT[] := NULL;
    v_lim      INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off      INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_ord      TEXT := COALESCE(p_order_by, 'numero_original');
    v_asc      BOOLEAN := COALESCE(p_ascending, TRUE);
BEGIN
    IF v_term IS NOT NULL THEN
        v_is_num_q := public.es_busqueda_numero_unidad(v_term);
        IF v_is_num_q THEN
            v_num_norm := public.normalizar_numero_busqueda(v_term);
        END IF;
        v_tokens := regexp_split_to_array(v_term, '\s+');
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
                              public.es_busqueda_numero_unidad(tok)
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
                              COALESCE(v.categoria_original, '') || ' ' ||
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
-- 5. BUSCADOR UNIFICADO (TITULARES Y FALLECIDOS FILTRADOS): SOPORTE SIN_GRUPO
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.buscar_titulares_filtrados_unaccent(
    p_termino            TEXT,
    p_categoria          TEXT DEFAULT NULL,
    p_sector_codigo      TEXT DEFAULT NULL,
    p_grupo_codigo       TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision      BOOLEAN DEFAULT FALSE,
    p_limit              INTEGER DEFAULT 15,
    p_offset             INTEGER DEFAULT 0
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
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim  INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off  INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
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

    RETURN QUERY
    WITH unidades_filtradas AS (
        SELECT
            v.unidad_id,
            v.numero_original,
            v.codigo_interno,
            v.categoria_normalizada,
            v.sector_nombre,
            v.grupo_codigo,
            v.estado_vencimiento_calculado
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
        WHERE (
            public.unaccent(lower(COALESCE(t.nombre_completo, ''))) LIKE '%' || v_term || '%'
            OR public.unaccent(lower(COALESCE(t.telefono_principal, ''))) LIKE '%' || v_term || '%'
            OR public.unaccent(lower(COALESCE(t.telefono_original, ''))) LIKE '%' || v_term || '%'
            OR public.unaccent(lower(COALESCE(t.direccion, ''))) LIKE '%' || v_term || '%'
            OR public.unaccent(lower(COALESCE(t.dni_cuit, ''))) LIKE '%' || v_term || '%'
        )
        AND (
            NOT v_has_unit_filters
            OR EXISTS (
                SELECT 1
                FROM public.unidad_titulares ut
                JOIN unidades_filtradas uf ON uf.unidad_id = ut.unidad_id
                WHERE ut.titular_id = t.id
            )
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
                        'unidad_id', uf.unidad_id,
                        'numero_original', uf.numero_original,
                        'codigo_interno', uf.codigo_interno,
                        'categoria_normalizada', uf.categoria_normalizada,
                        'sector_nombre', uf.sector_nombre,
                        'grupo_codigo', uf.grupo_codigo,
                        'estado_vencimiento_calculado', uf.estado_vencimiento_calculado
                    )
                    ORDER BY ut.es_vigente DESC, public.clave_orden_numero_unidad(uf.numero_original) ASC
                )
                FROM public.unidad_titulares ut
                JOIN unidades_filtradas uf ON uf.unidad_id = ut.unidad_id
                WHERE ut.titular_id = ct.id
            ),
            '[]'::JSONB
        ) AS unidades_json,
        ct.total_count
    FROM contadas ct
    ORDER BY public.unaccent(lower(ct.nombre_completo)) ASC, ct.id ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.buscar_fallecidos_filtrados_unaccent(
    p_termino            TEXT,
    p_categoria          TEXT DEFAULT NULL,
    p_sector_codigo      TEXT DEFAULT NULL,
    p_grupo_codigo       TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision      BOOLEAN DEFAULT FALSE,
    p_limit              INTEGER DEFAULT 15,
    p_offset             INTEGER DEFAULT 0
)
RETURNS TABLE(
    id                   UUID,
    nombre_completo      TEXT,
    texto_original_celda TEXT,
    dni                  TEXT,
    ocupaciones_json     JSONB,
    total_count          BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim  INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off  INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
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

    RETURN QUERY
    WITH unidades_filtradas AS (
        SELECT
            v.unidad_id,
            v.numero_original,
            v.codigo_interno,
            v.categoria_normalizada,
            v.sector_nombre,
            v.grupo_codigo,
            v.estado_vencimiento_calculado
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
    ),
    coincidencias AS (
        SELECT
            f.id,
            f.nombre_completo,
            f.texto_original_celda,
            f.dni
        FROM public.fallecidos f
        WHERE (
            public.unaccent(lower(COALESCE(f.nombre_completo, ''))) LIKE '%' || v_term || '%'
            OR public.unaccent(lower(COALESCE(f.texto_original_celda, ''))) LIKE '%' || v_term || '%'
            OR public.unaccent(lower(COALESCE(f.dni, ''))) LIKE '%' || v_term || '%'
        )
        AND (
            NOT v_has_unit_filters
            OR EXISTS (
                SELECT 1
                FROM public.ocupaciones_fallecidos o
                JOIN unidades_filtradas uf ON uf.unidad_id = o.unidad_id
                WHERE o.fallecido_id = f.id
            )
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
        cf.id,
        cf.nombre_completo,
        cf.texto_original_celda,
        cf.dni,
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'activa', o.activa,
                        'posicion_orden', o.posicion_orden,
                        'unidad_id', uf.unidad_id,
                        'numero_original', uf.numero_original,
                        'codigo_interno', uf.codigo_interno,
                        'categoria_normalizada', uf.categoria_normalizada,
                        'sector_nombre', uf.sector_nombre,
                        'grupo_codigo', uf.grupo_codigo,
                        'estado_vencimiento_calculado', uf.estado_vencimiento_calculado
                    )
                    ORDER BY o.activa DESC, o.posicion_orden ASC
                )
                FROM public.ocupaciones_fallecidos o
                JOIN unidades_filtradas uf ON uf.unidad_id = o.unidad_id
                WHERE o.fallecido_id = cf.id
            ),
            '[]'::JSONB
        ) AS ocupaciones_json,
        cf.total_count
    FROM contadas cf
    ORDER BY public.unaccent(lower(cf.nombre_completo)) ASC, cf.id ASC;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. PADRÓN DE FALLECIDOS: SOPORTE SIN_GRUPO + BÚSQUEDA EXACTA POR NÚMERO
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.buscar_padron_fallecidos_unaccent(
    p_termino       TEXT DEFAULT NULL,
    p_sector_codigo TEXT DEFAULT NULL,
    p_grupo_codigo  TEXT DEFAULT NULL,
    p_categoria     TEXT DEFAULT NULL,
    p_situacion     TEXT DEFAULT NULL,
    p_solo_revision BOOLEAN DEFAULT FALSE,
    p_order_by      TEXT DEFAULT 'nombre_completo',
    p_ascending     BOOLEAN DEFAULT TRUE,
    p_limit         INTEGER DEFAULT 25,
    p_offset        INTEGER DEFAULT 0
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
    v_term     TEXT := NULLIF(btrim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '[,.;]+', ' ', 'g')), '');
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
        v_is_num_q := public.es_busqueda_numero_unidad(v_term);
        IF v_is_num_q THEN
            v_num_norm := public.normalizar_numero_busqueda(v_term);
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
                  v_is_num_q IS FALSE
                  AND NOT EXISTS (
                      SELECT 1
                      FROM unnest(v_tokens) AS tk
                      WHERE NOT (
                          (
                              public.es_busqueda_numero_unidad(tk)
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
-- 7. PERMISOS EXPLÍCITOS (SOLO authenticated; NUNCA PUBLIC/anon) + RELOAD PGRST
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.normalizar_numero_busqueda(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.normalizar_numero_busqueda(TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.es_busqueda_numero_unidad(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.es_busqueda_numero_unidad(TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.clave_orden_numero_unidad(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.clave_orden_numero_unidad(TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_resumen_concesiones_ar(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_concesiones_ar(DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_concesiones_unaccent(TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_concesiones_unaccent(TEXT, INTEGER, INTEGER, DATE, DATE, INTEGER, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, DATE, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_unidades_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_unidades_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_titulares_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_titulares_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_fallecidos_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_fallecidos_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_padron_fallecidos_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_padron_fallecidos_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

NOTIFY pgrst, 'reload schema';
