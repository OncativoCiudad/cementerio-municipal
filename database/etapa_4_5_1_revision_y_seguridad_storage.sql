-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — ETAPA 4.5.1
-- CORRECCIÓN DINÁMICA DE REVISIÓN HISTÓRICA Y ENDURECIMIENTO DE STORAGE
-- ============================================================================
-- Reglas garantizadas:
--   1. El indicador "Requieren revisión" y el filtro `p_solo_revision` usan
--      exactamente el mismo criterio dinámico en PostgreSQL por ficha (`r.id`),
--      sin doble conteo aunque existan varias inconsistencias en la misma ficha.
--   2. Ningún rol (incluido Administrador) puede eliminar ni sobrescribir vía
--      API directa de Storage fotografías migradas, confirmadas o archivadas
--      lógicamente (las archivadas conservan siempre sus archivos físicos).
--   3. La eliminación de archivos temporales en Storage solo se autoriza para
--      objetos vinculados a una fila en `estado_archivo = 'pendiente_carga'`
--      (Administrador: cualquiera pendiente; Operador: solo sus propias cargas
--      pendientes), bloqueando siempre las rutas históricas migradas `C1/C2/C3`.
--   4. `cancelar_carga_fotografia_pendiente` exige que los archivos temporales
--      hayan sido eliminados previamente de Storage antes de retirar la fila
--      `pendiente_carga`, impidiendo perder la referencia ante fallos de red.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. CÁLCULO DINÁMICO UNIFICADO DE "REQUIEREN REVISIÓN" (SIN DOBLE CONTEO)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_resumen_relevamiento_historico()
RETURNS TABLE(
    total_fichas                  INTEGER,
    total_c1                      INTEGER,
    total_c2                      INTEGER,
    total_c3                      INTEGER,
    fichas_con_foto               INTEGER,
    fichas_sin_foto               INTEGER,
    fichas_vinculadas             INTEGER,
    fichas_pendientes_vinculacion INTEGER,
    fichas_requiere_revision      INTEGER,
    total_fotos_activas           INTEGER,
    fotos_duplicadas_revision     INTEGER,
    fotos_archivadas              INTEGER,
    fotos_pendientes_carga        INTEGER,
    fotos_en_unidades_directas    INTEGER
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
    WITH fotos_por_ficha AS (
        SELECT
            f.relevamiento_historico_id,
            count(*) FILTER (WHERE f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')) AS cnt_activas,
            bool_or(f.estado_archivo IN ('duplicado_contenido_en_revision', 'enlace_roto')) AS tiene_foto_en_revision
        FROM public.fotografias f
        WHERE f.relevamiento_historico_id IS NOT NULL
        GROUP BY f.relevamiento_historico_id
    ),
    r_eval AS (
        SELECT
            r.id,
            r.sector_codigo,
            (COALESCE(fa.cnt_activas, 0) > 0) AS tiene_foto,
            (r.unidad_funeraria_id IS NOT NULL AND r.vinculo_unidad_verificado = TRUE) AS esta_vinculada,
            (
                r.requiere_revision = TRUE
                OR COALESCE(fa.cnt_activas, 0) = 0
                OR COALESCE(fa.tiene_foto_en_revision, FALSE) = TRUE
                OR EXISTS (
                    SELECT 1
                    FROM public.importaciones_inconsistencias i
                    WHERE i.origen_planilla = r.origen_planilla
                      AND COALESCE(i.origen_hoja, '') = COALESCE(r.origen_hoja, '')
                      AND i.origen_fila = r.origen_fila
                      AND i.resuelto_at IS NULL
                )
            ) AS requiere_revision_efectivo
        FROM public.relevamiento_historico r
        LEFT JOIN fotos_por_ficha fa ON fa.relevamiento_historico_id = r.id
    ),
    r_stats AS (
        SELECT
            count(*)::INTEGER AS total_fichas,
            count(*) FILTER (WHERE sector_codigo = 'C1')::INTEGER AS total_c1,
            count(*) FILTER (WHERE sector_codigo = 'C2')::INTEGER AS total_c2,
            count(*) FILTER (WHERE sector_codigo = 'C3')::INTEGER AS total_c3,
            count(*) FILTER (WHERE tiene_foto)::INTEGER AS fichas_con_foto,
            count(*) FILTER (WHERE NOT tiene_foto)::INTEGER AS fichas_sin_foto,
            count(*) FILTER (WHERE esta_vinculada)::INTEGER AS fichas_vinculadas,
            count(*) FILTER (WHERE NOT esta_vinculada)::INTEGER AS fichas_pendientes_vinculacion,
            count(*) FILTER (WHERE requiere_revision_efectivo)::INTEGER AS fichas_requiere_revision
        FROM r_eval
    ),
    f_stats AS (
        SELECT
            count(*) FILTER (WHERE estado_archivo IN ('disponible', 'duplicado_contenido_en_revision'))::INTEGER AS total_fotos_activas,
            count(*) FILTER (WHERE estado_archivo = 'duplicado_contenido_en_revision')::INTEGER AS fotos_duplicadas_revision,
            count(*) FILTER (WHERE estado_archivo = 'archivada')::INTEGER AS fotos_archivadas,
            count(*) FILTER (WHERE estado_archivo = 'pendiente_carga')::INTEGER AS fotos_pendientes_carga,
            count(*) FILTER (WHERE unidad_funeraria_id IS NOT NULL AND estado_archivo IN ('disponible', 'duplicado_contenido_en_revision'))::INTEGER AS fotos_en_unidades_directas
        FROM public.fotografias
    )
    SELECT
        r_stats.total_fichas,
        r_stats.total_c1,
        r_stats.total_c2,
        r_stats.total_c3,
        r_stats.fichas_con_foto,
        r_stats.fichas_sin_foto,
        r_stats.fichas_vinculadas,
        r_stats.fichas_pendientes_vinculacion,
        r_stats.fichas_requiere_revision,
        f_stats.total_fotos_activas,
        f_stats.fotos_duplicadas_revision,
        f_stats.fotos_archivadas,
        f_stats.fotos_pendientes_carga,
        f_stats.fotos_en_unidades_directas
    FROM r_stats, f_stats;
$$;

CREATE OR REPLACE FUNCTION public.buscar_relevamiento_historico_unaccent(
    p_termino        TEXT DEFAULT NULL,
    p_sector_codigo  TEXT DEFAULT NULL,
    p_con_foto       TEXT DEFAULT NULL,
    p_vinculacion    TEXT DEFAULT NULL,
    p_solo_revision  BOOLEAN DEFAULT FALSE,
    p_order_by       TEXT DEFAULT 'codigo_historico',
    p_ascending      BOOLEAN DEFAULT TRUE,
    p_limit          INTEGER DEFAULT 25,
    p_offset         INTEGER DEFAULT 0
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
    v_is_num    BOOLEAN := public.es_busqueda_numero_unidad(v_clean);
    v_num_norm  TEXT    := public.normalizar_numero_busqueda(v_clean);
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
-- 2. SEGURIDAD DE STORAGE: FUNCIONES DE AUTORIZACIÓN DE CARGAS PENDIENTES
-- ----------------------------------------------------------------------------
-- Protege contra borrado directo o sobrescritura:
--   * Los 650 originales y miniaturas migrados (C1, C2, C3).
--   * Toda fotografía nueva confirmada ('disponible', 'duplicado_contenido_en_revision').
--   * Toda fotografía archivada lógicamente ('archivada') — conserva archivo físico.
-- Permite inserción y limpieza controlada únicamente sobre rutas vinculadas a
-- una fila `pendiente_carga` (Admin: cualquier pendiente; Operador: solo propias).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.puede_insertar_objeto_storage_pendiente(
    p_bucket_id   TEXT,
    p_object_name TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
    v_uid      UUID := auth.uid();
    v_is_admin BOOLEAN;
    v_is_op    BOOLEAN;
BEGIN
    IF v_uid IS NULL OR p_bucket_id <> 'cementerio-fotos' OR p_object_name IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Solo prefijos válidos de imágenes gestionadas
    IF NOT (p_object_name LIKE 'originales/%' OR p_object_name LIKE 'miniaturas/%') THEN
        RETURN FALSE;
    END IF;

    -- Blindaje explícito: jamás permitir insertar/tocar rutas históricas migradas C1/C2/C3
    IF p_object_name LIKE 'originales/historico/C%/%' OR p_object_name LIKE 'miniaturas/historico/C%/%' THEN
        RETURN FALSE;
    END IF;

    v_is_admin := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);
    v_is_op    := public.has_any_role(ARRAY['operador'::public.enum_rol_usuario]);
    IF NOT (v_is_admin OR v_is_op) THEN
        RETURN FALSE;
    END IF;

    -- Jamás permitir escribir sobre una ruta referenciada por una foto ya confirmada o archivada
    IF EXISTS (
        SELECT 1
        FROM public.fotografias f
        WHERE f.estado_archivo <> 'pendiente_carga'
          AND (f.storage_path_original = p_object_name OR f.storage_path_miniatura = p_object_name)
    ) THEN
        RETURN FALSE;
    END IF;

    -- Exigir ticket válido en fase 1 (`pendiente_carga`) perteneciente al usuario (o cualquiera si es Admin)
    RETURN EXISTS (
        SELECT 1
        FROM public.fotografias f
        WHERE f.storage_bucket = 'cementerio-fotos'
          AND f.estado_archivo = 'pendiente_carga'
          AND (f.storage_path_original = p_object_name OR f.storage_path_miniatura = p_object_name)
          AND (v_is_admin OR f.subida_por = v_uid)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.puede_eliminar_objeto_storage_pendiente(
    p_bucket_id   TEXT,
    p_object_name TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
    v_uid      UUID := auth.uid();
    v_is_admin BOOLEAN;
    v_is_op    BOOLEAN;
BEGIN
    IF v_uid IS NULL OR p_bucket_id <> 'cementerio-fotos' OR p_object_name IS NULL THEN
        RETURN FALSE;
    END IF;

    -- Blindaje absoluto: jamás eliminar objetos de las carpetas históricas migradas C1/C2/C3
    IF p_object_name LIKE 'originales/historico/C%/%' OR p_object_name LIKE 'miniaturas/historico/C%/%' THEN
        RETURN FALSE;
    END IF;

    v_is_admin := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);
    v_is_op    := public.has_any_role(ARRAY['operador'::public.enum_rol_usuario]);
    IF NOT (v_is_admin OR v_is_op) THEN
        RETURN FALSE;
    END IF;

    -- Protección absoluta: si cualquier fotografía confirmada, duplicada en revisión,
    -- con enlace roto o archivada lógicamente referencia esta ruta, BLOQUEAR eliminación
    IF EXISTS (
        SELECT 1
        FROM public.fotografias f
        WHERE f.estado_archivo <> 'pendiente_carga'
          AND (f.storage_path_original = p_object_name OR f.storage_path_miniatura = p_object_name)
    ) THEN
        RETURN FALSE;
    END IF;

    -- Permitir eliminación ÚNICAMENTE para archivos temporales de una carga en estado pendiente_carga
    -- (Administrador: cualquier pendiente; Operador: exclusivamente sus propias cargas pendientes)
    RETURN EXISTS (
        SELECT 1
        FROM public.fotografias f
        WHERE f.storage_bucket = 'cementerio-fotos'
          AND f.estado_archivo = 'pendiente_carga'
          AND (f.storage_path_original = p_object_name OR f.storage_path_miniatura = p_object_name)
          AND (v_is_admin OR f.subida_por = v_uid)
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. POLÍTICAS DEFINITIVAS DE STORAGE EN `storage.objects`
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS pol_storage_fotos_select ON storage.objects;
CREATE POLICY pol_storage_fotos_select
ON storage.objects
FOR SELECT
TO authenticated
USING (
    bucket_id = 'cementerio-fotos'
    AND (SELECT public.is_active_user())
);

DROP POLICY IF EXISTS pol_storage_fotos_insert ON storage.objects;
CREATE POLICY pol_storage_fotos_insert
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'cementerio-fotos'
    AND public.puede_insertar_objeto_storage_pendiente(bucket_id, name)
);

-- Eliminar política UPDATE: ningún rol puede sobrescribir objetos existentes (`upsert: true` bloqueado)
DROP POLICY IF EXISTS pol_storage_fotos_update ON storage.objects;

-- Política DELETE estricta: solo temporales en estado `pendiente_carga` (Admin cualquiera / Operador propios)
DROP POLICY IF EXISTS pol_storage_fotos_delete ON storage.objects;
CREATE POLICY pol_storage_fotos_delete
ON storage.objects
FOR DELETE
TO authenticated
USING (
    bucket_id = 'cementerio-fotos'
    AND public.puede_eliminar_objeto_storage_pendiente(bucket_id, name)
);

-- ----------------------------------------------------------------------------
-- 4. REFUERZO DE `cancelar_carga_fotografia_pendiente` (NO PERDER REFERENCIA)
-- ----------------------------------------------------------------------------
-- Garantiza la secuencia correcta:
--   Paso 1: El usuario autorizado elimina los objetos temporales en Storage
--           mientras la fila sigue en `estado_archivo = 'pendiente_carga'`.
--   Paso 2: Invoca `cancelar_carga_fotografia_pendiente(p_fotografia_id)`.
--           PostgreSQL comprueba que no queden objetos físicos en Storage
--           antes de borrar la fila pendiente, evitando huérfanos sin rastro.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancelar_carga_fotografia_pendiente(
    p_fotografia_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
    v_uid           UUID := auth.uid();
    v_is_admin      BOOLEAN;
    v_foto          public.fotografias%ROWTYPE;
    v_orig_presente BOOLEAN := FALSE;
    v_mini_presente BOOLEAN := FALSE;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    v_is_admin := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);

    SELECT * INTO v_foto
    FROM public.fotografias
    WHERE id = p_fotografia_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', TRUE, 'ya_eliminada', TRUE);
    END IF;

    IF v_foto.estado_archivo <> 'pendiente_carga' THEN
        RAISE EXCEPTION 'Solo pueden cancelarse cargas en estado pendiente_carga (estado actual: %).', v_foto.estado_archivo
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NOT v_is_admin AND v_foto.subida_por IS DISTINCT FROM v_uid THEN
        RAISE EXCEPTION 'Operación denegada: un Operador solo puede cancelar sus propias cargas pendientes.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Verificar que los archivos temporales ya fueron eliminados de Storage antes de borrar la referencia
    IF v_foto.storage_path_original IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM storage.objects
            WHERE bucket_id = v_foto.storage_bucket
              AND name = v_foto.storage_path_original
        ) INTO v_orig_presente;
    END IF;

    IF v_foto.storage_path_miniatura IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM storage.objects
            WHERE bucket_id = v_foto.storage_bucket
              AND name = v_foto.storage_path_miniatura
        ) INTO v_mini_presente;
    END IF;

    IF v_orig_presente OR v_mini_presente THEN
        RAISE EXCEPTION 'No se puede cancelar el registro pendiente mientras existan archivos temporales en Storage (% %): elimine primero los objetos temporales para no perder su referencia.',
            CASE WHEN v_orig_presente THEN 'original' ELSE '' END,
            CASE WHEN v_mini_presente THEN 'miniatura' ELSE '' END
            USING ERRCODE = 'object_in_use';
    END IF;

    DELETE FROM public.fotografias WHERE id = p_fotografia_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_eliminada', FALSE,
        'fotografia_id', p_fotografia_id,
        'storage_path_original', v_foto.storage_path_original,
        'storage_path_miniatura', v_foto.storage_path_miniatura
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. PERMISOS EXPLÍCITOS (REVOCAR PUBLIC/ANON, HABILITAR SOLO AUTHENTICATED)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.obtener_resumen_relevamiento_historico() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_relevamiento_historico() TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_relevamiento_historico_unaccent(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_relevamiento_historico_unaccent(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.puede_insertar_objeto_storage_pendiente(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.puede_insertar_objeto_storage_pendiente(TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.puede_eliminar_objeto_storage_pendiente(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.puede_eliminar_objeto_storage_pendiente(TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.cancelar_carga_fotografia_pendiente(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancelar_carga_fotografia_pendiente(UUID) TO authenticated;

-- Asegurar también en `pol_fotografias_delete` que un Operador solo pueda borrar sus propias filas `pendiente_carga`
DROP POLICY IF EXISTS pol_fotografias_delete ON public.fotografias;
CREATE POLICY pol_fotografias_delete
ON public.fotografias
FOR DELETE
TO authenticated
USING (
    estado_archivo = 'pendiente_carga'
    AND (
        (SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]))
        OR (
            (SELECT public.has_any_role(ARRAY['operador'::public.enum_rol_usuario]))
            AND subida_por = (SELECT auth.uid())
        )
    )
);

COMMIT;

NOTIFY pgrst, 'reload schema';
