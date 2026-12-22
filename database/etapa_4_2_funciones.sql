-- ============================================================================
-- ETAPA 4.2 — FUNCIONES TRANSACCIONALES Y BÚSQUEDA SIN ACENTOS (SECURITY INVOKER)
-- ============================================================================
-- Propósito:
--   1. Garantizar atomicidad transaccional al crear/vincular titulares o
--      registrar cambios de titularidad (evitando titulares huérfanos).
--   2. Permitir búsquedas insensibles a mayúsculas, minúsculas y acentos
--      mediante public.unaccent() con paginación determinística (tie-breaker
--      por UUID) y conteo exacto total_count sin omisiones silenciosas.
-- Seguridad:
--   - TODAS las funciones son SECURITY INVOKER: PostgreSQL aplica el 100% de
--     las políticas RLS y triggers de auditoría del usuario autenticado.
--   - Acceso revocado a PUBLIC y anon; habilitado solo para authenticated.
-- ============================================================================

-- 1. Alta/vinculación y cambio de titularidad en una única transacción ACID
CREATE OR REPLACE FUNCTION public.vincular_o_crear_titular_unidad(
    p_unidad_id UUID,
    p_titular_id UUID DEFAULT NULL,
    p_nombre_completo TEXT DEFAULT NULL,
    p_tipo_persona public.enum_tipo_persona DEFAULT 'fisica',
    p_dni_cuit TEXT DEFAULT NULL,
    p_telefono_principal TEXT DEFAULT NULL,
    p_direccion TEXT DEFAULT NULL,
    p_rol_titularidad public.enum_rol_titularidad DEFAULT 'titular_principal',
    p_fecha_inicio DATE DEFAULT CURRENT_DATE,
    p_motivo_cambio TEXT DEFAULT NULL,
    p_cerrar_vigente_mismo_rol BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
    titular_id UUID,
    unidad_titular_id UUID,
    titular_creado BOOLEAN,
    vinculos_cerrados INTEGER
)
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
    v_titular_id UUID;
    v_unidad_titular_id UUID;
    v_titular_creado BOOLEAN := FALSE;
    v_cerrados INTEGER := 0;
    v_nombre_limpio TEXT;
    v_dni_limpio TEXT;
BEGIN
    IF p_unidad_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar una unidad funeraria válida.' USING ERRCODE = '22023';
    END IF;

    -- Verificar existencia de unidad (bajo RLS del invocador)
    IF NOT EXISTS (SELECT 1 FROM public.unidades_funerarias u WHERE u.id = p_unidad_id) THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe o no es accesible.' USING ERRCODE = '23503';
    END IF;

    -- Resolver titular existente o crear uno nuevo en la misma transacción
    IF p_titular_id IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM public.titulares t WHERE t.id = p_titular_id) THEN
            RAISE EXCEPTION 'El titular seleccionado no existe.' USING ERRCODE = '23503';
        END IF;
        v_titular_id := p_titular_id;
    ELSE
        v_nombre_limpio := NULLIF(btrim(COALESCE(p_nombre_completo, '')), '');
        IF v_nombre_limpio IS NULL THEN
            RAISE EXCEPTION 'Debe seleccionar un titular existente o ingresar el nombre del nuevo titular.' USING ERRCODE = '22023';
        END IF;

        v_dni_limpio := NULLIF(btrim(COALESCE(p_dni_cuit, '')), '');
        IF v_dni_limpio IS NOT NULL AND EXISTS (
            SELECT 1 FROM public.titulares t WHERE btrim(t.dni_cuit) = v_dni_limpio
        ) THEN
            RAISE EXCEPTION 'Ya existe un titular registrado con el DNI/CUIT %. Buscalo y vinculalo en lugar de duplicarlo.', v_dni_limpio
                USING ERRCODE = '23505';
        END IF;

        INSERT INTO public.titulares (
            nombre_completo,
            tipo_persona,
            dni_cuit,
            telefono_principal,
            direccion
        ) VALUES (
            v_nombre_limpio,
            COALESCE(p_tipo_persona, 'fisica'),
            v_dni_limpio,
            NULLIF(btrim(COALESCE(p_telefono_principal, '')), ''),
            NULLIF(btrim(COALESCE(p_direccion, '')), '')
        )
        RETURNING id INTO v_titular_id;

        v_titular_creado := TRUE;
    END IF;

    -- Evitar duplicar exactamente el mismo titular vigente con el mismo rol en la misma unidad
    IF EXISTS (
        SELECT 1
        FROM public.unidad_titulares ut
        WHERE ut.unidad_id = p_unidad_id
          AND ut.titular_id = v_titular_id
          AND ut.rol_titularidad = p_rol_titularidad
          AND ut.es_vigente = TRUE
    ) THEN
        RAISE EXCEPTION 'Ese titular ya se encuentra vigente en esta unidad con el mismo rol.'
            USING ERRCODE = '23505';
    END IF;

    -- Si se solicitó cambio de titularidad atómico, cerrar la vigencia anterior del mismo rol conservando historial
    IF COALESCE(p_cerrar_vigente_mismo_rol, FALSE) THEN
        UPDATE public.unidad_titulares
        SET es_vigente = FALSE,
            fecha_fin = COALESCE(p_fecha_inicio, CURRENT_DATE),
            motivo_cambio = COALESCE(NULLIF(btrim(p_motivo_cambio), ''), 'Cambio de titularidad')
        WHERE unidad_id = p_unidad_id
          AND rol_titularidad = p_rol_titularidad
          AND es_vigente = TRUE;

        GET DIAGNOSTICS v_cerrados = ROW_COUNT;
    END IF;

    INSERT INTO public.unidad_titulares (
        unidad_id,
        titular_id,
        rol_titularidad,
        es_vigente,
        fecha_inicio,
        motivo_cambio
    ) VALUES (
        p_unidad_id,
        v_titular_id,
        p_rol_titularidad,
        TRUE,
        COALESCE(p_fecha_inicio, CURRENT_DATE),
        NULLIF(btrim(COALESCE(p_motivo_cambio, '')), '')
    )
    RETURNING id INTO v_unidad_titular_id;

    RETURN QUERY SELECT v_titular_id, v_unidad_titular_id, v_titular_creado, v_cerrados;
END;
$$;

-- 2. Búsqueda y filtrado paginado determinístico sobre v_unidades_resumen_ocupacion (insensible a acentos y mayúsculas)
CREATE OR REPLACE FUNCTION public.buscar_unidades_unaccent(
    p_termino TEXT DEFAULT NULL,
    p_categoria TEXT DEFAULT NULL,
    p_sector_codigo TEXT DEFAULT NULL,
    p_grupo_codigo TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision BOOLEAN DEFAULT FALSE,
    p_order_by TEXT DEFAULT 'numero_original',
    p_ascending BOOLEAN DEFAULT TRUE,
    p_limit INTEGER DEFAULT 25,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    unidad_id UUID,
    codigo_interno TEXT,
    numero_original TEXT,
    categoria_normalizada public.enum_categoria_unidad,
    categoria_original TEXT,
    sector_codigo TEXT,
    sector_nombre TEXT,
    grupo_codigo TEXT,
    numero_grupo TEXT,
    zona_original TEXT,
    calle_original TEXT,
    fila_original TEXT,
    nivel_planta TEXT,
    capacidad_fisica INTEGER,
    capacidad_verificada BOOLEAN,
    estado_disponibilidad public.enum_estado_disponibilidad,
    fallecidos_activos INTEGER,
    regimen_normalizado public.enum_regimen_concesion,
    fecha_vencimiento DATE,
    fecha_vencimiento_original TEXT,
    estado_vencimiento_calculado TEXT,
    requiere_revision BOOLEAN,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_ord TEXT := COALESCE(p_order_by, 'numero_original');
    v_asc BOOLEAN := COALESCE(p_ascending, TRUE);
BEGIN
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
          AND (NULLIF(p_grupo_codigo, '') IS NULL OR v.grupo_codigo = p_grupo_codigo)
          AND (NULLIF(p_estado_vencimiento, '') IS NULL OR v.estado_vencimiento_calculado = p_estado_vencimiento)
          AND (COALESCE(p_solo_revision, FALSE) = FALSE OR v.requiere_revision = TRUE)
          AND (
              v_term IS NULL
              OR public.unaccent(lower(COALESCE(v.numero_original, ''))) LIKE '%' || v_term || '%'
              OR public.unaccent(lower(COALESCE(v.codigo_interno, ''))) LIKE '%' || v_term || '%'
              OR public.unaccent(lower(COALESCE(v.calle_original, ''))) LIKE '%' || v_term || '%'
              OR public.unaccent(lower(COALESCE(v.zona_original, ''))) LIKE '%' || v_term || '%'
              OR public.unaccent(lower(COALESCE(v.grupo_codigo, ''))) LIKE '%' || v_term || '%'
              OR public.unaccent(lower(COALESCE(v.categoria_original, ''))) LIKE '%' || v_term || '%'
              OR public.unaccent(lower(COALESCE(v.sector_nombre, ''))) LIKE '%' || v_term || '%'
          )
    )
    SELECT
        f.*,
        COUNT(*) OVER() AS total_count
    FROM filtradas f
    ORDER BY
        CASE WHEN v_ord = 'numero_original' AND v_asc THEN f.numero_original END ASC NULLS LAST,
        CASE WHEN v_ord = 'numero_original' AND NOT v_asc THEN f.numero_original END DESC NULLS LAST,
        CASE WHEN v_ord = 'codigo_interno' AND v_asc THEN f.codigo_interno END ASC NULLS LAST,
        CASE WHEN v_ord = 'codigo_interno' AND NOT v_asc THEN f.codigo_interno END DESC NULLS LAST,
        CASE WHEN v_ord = 'fecha_vencimiento' AND v_asc THEN f.fecha_vencimiento END ASC NULLS LAST,
        CASE WHEN v_ord = 'fecha_vencimiento' AND NOT v_asc THEN f.fecha_vencimiento END DESC NULLS LAST,
        CASE WHEN v_ord = 'fallecidos_activos' AND v_asc THEN f.fallecidos_activos END ASC NULLS LAST,
        CASE WHEN v_ord = 'fallecidos_activos' AND NOT v_asc THEN f.fallecidos_activos END DESC NULLS LAST,
        f.unidad_id ASC
    LIMIT v_lim OFFSET v_off;
END;
$$;

-- 3. Búsqueda paginada de titulares insensible a mayúsculas y acentos
CREATE OR REPLACE FUNCTION public.buscar_titulares_unaccent(
    p_termino TEXT,
    p_limit INTEGER DEFAULT 15,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    id UUID,
    nombre_completo TEXT,
    telefono_principal TEXT,
    telefono_original TEXT,
    direccion TEXT,
    dni_cuit TEXT,
    unidades_json JSONB,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
BEGIN
    IF v_term IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH coincidencias AS (
        SELECT
            t.id,
            t.nombre_completo,
            t.telefono_principal,
            t.telefono_original,
            t.direccion,
            t.dni_cuit
        FROM public.titulares t
        WHERE public.unaccent(lower(COALESCE(t.nombre_completo, ''))) LIKE '%' || v_term || '%'
           OR public.unaccent(lower(COALESCE(t.telefono_principal, ''))) LIKE '%' || v_term || '%'
           OR public.unaccent(lower(COALESCE(t.telefono_original, ''))) LIKE '%' || v_term || '%'
           OR public.unaccent(lower(COALESCE(t.direccion, ''))) LIKE '%' || v_term || '%'
           OR public.unaccent(lower(COALESCE(t.dni_cuit, ''))) LIKE '%' || v_term || '%'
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
                        'unidad_id', u.id,
                        'numero_original', u.numero_original,
                        'codigo_interno', u.codigo_interno,
                        'categoria_normalizada', u.categoria_normalizada
                    )
                    ORDER BY ut.es_vigente DESC, u.numero_original ASC
                )
                FROM public.unidad_titulares ut
                JOIN public.unidades_funerarias u ON u.id = ut.unidad_id
                WHERE ut.titular_id = ct.id
            ),
            '[]'::JSONB
        ) AS unidades_json,
        ct.total_count
    FROM contadas ct
    ORDER BY public.unaccent(lower(ct.nombre_completo)) ASC, ct.id ASC;
END;
$$;

-- 4. Búsqueda paginada de fallecidos insensible a mayúsculas y acentos
CREATE OR REPLACE FUNCTION public.buscar_fallecidos_unaccent(
    p_termino TEXT,
    p_limit INTEGER DEFAULT 15,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    id UUID,
    nombre_completo TEXT,
    texto_original_celda TEXT,
    dni TEXT,
    ocupaciones_json JSONB,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
BEGIN
    IF v_term IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH coincidencias AS (
        SELECT
            f.id,
            f.nombre_completo,
            f.texto_original_celda,
            f.dni
        FROM public.fallecidos f
        WHERE public.unaccent(lower(COALESCE(f.nombre_completo, ''))) LIKE '%' || v_term || '%'
           OR public.unaccent(lower(COALESCE(f.texto_original_celda, ''))) LIKE '%' || v_term || '%'
           OR public.unaccent(lower(COALESCE(f.dni, ''))) LIKE '%' || v_term || '%'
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
                        'unidad_id', u.id,
                        'numero_original', u.numero_original,
                        'codigo_interno', u.codigo_interno,
                        'categoria_normalizada', u.categoria_normalizada
                    )
                    ORDER BY o.activa DESC, o.posicion_orden ASC
                )
                FROM public.ocupaciones_fallecidos o
                JOIN public.unidades_funerarias u ON u.id = o.unidad_id
                WHERE o.fallecido_id = cf.id
            ),
            '[]'::JSONB
        ) AS ocupaciones_json,
        cf.total_count
    FROM contadas cf
    ORDER BY public.unaccent(lower(cf.nombre_completo)) ASC, cf.id ASC;
END;
$$;

-- Permisos estrictos: prohibir acceso anónimo; solo usuarios autenticados (sujetos a RLS)
REVOKE ALL ON FUNCTION public.unaccent(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.unaccent(TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.vincular_o_crear_titular_unidad(UUID, UUID, TEXT, public.enum_tipo_persona, TEXT, TEXT, TEXT, public.enum_rol_titularidad, DATE, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vincular_o_crear_titular_unidad(UUID, UUID, TEXT, public.enum_tipo_persona, TEXT, TEXT, TEXT, public.enum_rol_titularidad, DATE, TEXT, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_unidades_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_unidades_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_titulares_unaccent(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_titulares_unaccent(TEXT, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_fallecidos_unaccent(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_fallecidos_unaccent(TEXT, INTEGER, INTEGER) TO authenticated;

-- ============================================================================
-- ETAPA 4.2.1 — BÚSQUEDA DE TITULARES Y FALLECIDOS COMPATIBLE CON FILTROS AND
-- ============================================================================
-- Mantiene intactas las 4 funciones previas y agrega 2 RPCs de solo lectura
-- (SECURITY INVOKER) que combinan búsqueda sin acentos con TODOS los filtros
-- activos de unidad (categoría, sector, grupo, estado de vencimiento, revisión)
-- mediante condiciones AND en PostgreSQL y conteo exacto total_count.

-- 5. Búsqueda paginada de titulares compatible con filtros combinados de unidad
CREATE OR REPLACE FUNCTION public.buscar_titulares_filtrados_unaccent(
    p_termino TEXT,
    p_categoria TEXT DEFAULT NULL,
    p_sector_codigo TEXT DEFAULT NULL,
    p_grupo_codigo TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision BOOLEAN DEFAULT FALSE,
    p_limit INTEGER DEFAULT 15,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    id UUID,
    nombre_completo TEXT,
    telefono_principal TEXT,
    telefono_original TEXT,
    direccion TEXT,
    dni_cuit TEXT,
    unidades_json JSONB,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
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
          AND (NULLIF(p_grupo_codigo, '') IS NULL OR v.grupo_codigo = p_grupo_codigo)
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
                    ORDER BY ut.es_vigente DESC, uf.numero_original ASC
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

-- 6. Búsqueda paginada de fallecidos compatible con filtros combinados de unidad
CREATE OR REPLACE FUNCTION public.buscar_fallecidos_filtrados_unaccent(
    p_termino TEXT,
    p_categoria TEXT DEFAULT NULL,
    p_sector_codigo TEXT DEFAULT NULL,
    p_grupo_codigo TEXT DEFAULT NULL,
    p_estado_vencimiento TEXT DEFAULT NULL,
    p_solo_revision BOOLEAN DEFAULT FALSE,
    p_limit INTEGER DEFAULT 15,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    id UUID,
    nombre_completo TEXT,
    texto_original_celda TEXT,
    dni TEXT,
    ocupaciones_json JSONB,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_term TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_termino, '')))), '');
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 15), 1), 100);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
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
          AND (NULLIF(p_grupo_codigo, '') IS NULL OR v.grupo_codigo = p_grupo_codigo)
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

REVOKE ALL ON FUNCTION public.buscar_titulares_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_titulares_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_fallecidos_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_fallecidos_filtrados_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;
