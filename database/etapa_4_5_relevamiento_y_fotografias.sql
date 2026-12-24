-- ============================================================================
-- ETAPA 4.5 — RELEVAMIENTO HISTÓRICO (C1, C2, C3) Y GESTIÓN DE FOTOGRAFÍAS
-- ============================================================================
-- Propósito:
--   1. Extender de forma no destructiva public.fotografias (fecha_captura,
--      idempotency_key, tamano_miniatura_bytes y metadatos de baja lógica).
--   2. Incorporar public.relevamiento_vinculaciones_historial (inmutable,
--      con RLS + InitPlan y auditoría automática) soportando cardinalidad N:1
--      (múltiples fichas históricas por unidad funeraria).
--   3. Blindar mediante triggers BEFORE UPDATE/DELETE la inmutabilidad de
--      datos originales del relevamiento y las restricciones por rol ante
--      llamadas directas a PostgREST.
--   4. Proveer RPCs optimizadas (InitPlan / SECURITY INVOKER cuando aplica):
--        * obtener_resumen_relevamiento_historico()
--        * obtener_estado_almacenamiento_fotos()
--        * buscar_relevamiento_historico_unaccent(...)
--        * vincular_relevamiento_a_unidad(...)
--        * desvincular_relevamiento_unidad(...)
--        * actualizar_observaciones_relevamiento(...)
--        * iniciar_carga_fotografia(...)         [Fase 1: pendiente_carga]
--        * confirmar_carga_fotografia(...)       [Fase 2: verifica Storage]
--        * cancelar_carga_fotografia_pendiente() [Compensación segura]
--        * actualizar_metadatos_fotografia(...)
--        * archivar_fotografia_logica(...)       [Solo Administrador]
--
-- Garantías:
--   - CERO modificaciones sobre las 368 fichas históricas ni las 325 fotos
--     migradas (650 objetos en Storage).
--   - Bucket privado 'cementerio-fotos' sin enlaces públicos.
--   - Acceso anónimo completamente bloqueado.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. EXTENSIONES NO DESTRUCTIVAS EN public.fotografias
-- ----------------------------------------------------------------------------
ALTER TABLE public.fotografias
    ADD COLUMN IF NOT EXISTS fecha_captura DATE NULL,
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL,
    ADD COLUMN IF NOT EXISTS tamano_miniatura_bytes BIGINT NULL,
    ADD COLUMN IF NOT EXISTS motivo_baja TEXT NULL,
    ADD COLUMN IF NOT EXISTS archivada_por UUID NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS archivada_at TIMESTAMPTZ NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_fotografias_tamano_miniatura_pos'
          AND conrelid = 'public.fotografias'::regclass
    ) THEN
        ALTER TABLE public.fotografias
            ADD CONSTRAINT chk_fotografias_tamano_miniatura_pos
            CHECK (tamano_miniatura_bytes IS NULL OR tamano_miniatura_bytes > 0);
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fotografias_idempotency_key
    ON public.fotografias (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_fotografias_estado
    ON public.fotografias (estado_archivo);

-- ----------------------------------------------------------------------------
-- 2. HISTORIAL INMUTABLE DE VINCULACIONES HISTÓRICAS (CARDINALIDAD N:1)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.relevamiento_vinculaciones_historial (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    relevamiento_historico_id UUID NOT NULL REFERENCES public.relevamiento_historico(id) ON DELETE RESTRICT,
    accion                    TEXT NOT NULL CHECK (accion IN ('vinculacion', 'rectificacion', 'desvinculacion')),
    unidad_anterior_id        UUID NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    unidad_nueva_id           UUID NULL REFERENCES public.unidades_funerarias(id) ON DELETE RESTRICT,
    motivo                    TEXT NOT NULL CHECK (length(btrim(motivo)) >= 5),
    observaciones             TEXT NULL,
    idempotency_key           TEXT NULL UNIQUE,
    usuario_id                UUID NULL REFERENCES public.usuarios_perfiles(id) ON DELETE RESTRICT,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_relev_vinc_hist_relev
    ON public.relevamiento_vinculaciones_historial (relevamiento_historico_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_relev_vinc_hist_unidad_nueva
    ON public.relevamiento_vinculaciones_historial (unidad_nueva_id)
    WHERE unidad_nueva_id IS NOT NULL;

ALTER TABLE public.relevamiento_vinculaciones_historial ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pol_relev_vinc_hist_select ON public.relevamiento_vinculaciones_historial;
CREATE POLICY pol_relev_vinc_hist_select
    ON public.relevamiento_vinculaciones_historial
    FOR SELECT
    TO authenticated
    USING ((SELECT public.is_active_user()));

DROP POLICY IF EXISTS pol_relev_vinc_hist_insert ON public.relevamiento_vinculaciones_historial;
CREATE POLICY pol_relev_vinc_hist_insert
    ON public.relevamiento_vinculaciones_historial
    FOR INSERT
    TO authenticated
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario])));

-- Inmutable: no se otorgan políticas de UPDATE ni DELETE sobre el historial
REVOKE ALL ON public.relevamiento_vinculaciones_historial FROM PUBLIC, anon;
GRANT SELECT, INSERT ON public.relevamiento_vinculaciones_historial TO authenticated;

DROP TRIGGER IF EXISTS trg_audit_relev_vinc_hist ON public.relevamiento_vinculaciones_historial;
CREATE TRIGGER trg_audit_relev_vinc_hist
    AFTER INSERT OR UPDATE OR DELETE ON public.relevamiento_vinculaciones_historial
    FOR EACH ROW EXECUTE FUNCTION public.fn_auditar_cambios();

-- ----------------------------------------------------------------------------
-- 3. BLINDAJE DE INTEGRIDAD Y PERMISOS ANTE ESCRITURAS DIRECTAS A TABLAS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_proteger_relevamiento_historico()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_is_admin BOOLEAN;
BEGIN
    -- Permitir mantenimiento directo por superusuario/service_role fuera de rol authenticated
    IF current_user <> 'authenticated' THEN
        RETURN NEW;
    END IF;

    -- Preservar inmutables los datos originales del relevamiento histórico
    IF NEW.sector_id IS DISTINCT FROM OLD.sector_id
       OR NEW.sector_codigo IS DISTINCT FROM OLD.sector_codigo
       OR NEW.id_historico IS DISTINCT FROM OLD.id_historico
       OR NEW.fila_original IS DISTINCT FROM OLD.fila_original
       OR NEW.calle_original IS DISTINCT FROM OLD.calle_original
       OR NEW.denominacion_original IS DISTINCT FROM OLD.denominacion_original
       OR NEW.tipo_estructura_estilo IS DISTINCT FROM OLD.tipo_estructura_estilo
       OR NEW.familia_titular_historico IS DISTINCT FROM OLD.familia_titular_historico
       OR NEW.fechas_registradas IS DISTINCT FROM OLD.fechas_registradas
       OR NEW.placas_transcripcion IS DISTINCT FROM OLD.placas_transcripcion
       OR NEW.estado_conservacion_original IS DISTINCT FROM OLD.estado_conservacion_original
       OR NEW.foto_referencia_original IS DISTINCT FROM OLD.foto_referencia_original
       OR NEW.importacion_lote_id IS DISTINCT FROM OLD.importacion_lote_id
       OR NEW.origen_planilla IS DISTINCT FROM OLD.origen_planilla
       OR NEW.origen_hoja IS DISTINCT FROM OLD.origen_hoja
       OR NEW.origen_fila IS DISTINCT FROM OLD.origen_fila THEN
        RAISE EXCEPTION 'Los datos originales del relevamiento histórico son inmutables y no pueden alterarse.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Solo Administrador puede vincular, rectificar o desvincular unidades funerarias
    IF NEW.unidad_funeraria_id IS DISTINCT FROM OLD.unidad_funeraria_id
       OR NEW.vinculo_unidad_verificado IS DISTINCT FROM OLD.vinculo_unidad_verificado THEN
        v_is_admin := public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]);
        IF NOT COALESCE(v_is_admin, FALSE) THEN
            RAISE EXCEPTION 'Operación denegada: solo el Administrador puede vincular o rectificar fichas históricas.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_proteger_relevamiento_historico ON public.relevamiento_historico;
CREATE TRIGGER trg_proteger_relevamiento_historico
    BEFORE UPDATE ON public.relevamiento_historico
    FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_relevamiento_historico();

CREATE OR REPLACE FUNCTION public.fn_proteger_fotografias()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_is_admin BOOLEAN;
BEGIN
    IF current_user <> 'authenticated' THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        RETURN NEW;
    END IF;

    v_is_admin := COALESCE(public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]), FALSE);

    IF TG_OP = 'DELETE' THEN
        -- Jamás permitir eliminación física de fotografías confirmadas o migradas;
        -- únicamente se permite compensación de cargas 'pendiente_carga' abortadas.
        IF OLD.estado_archivo <> 'pendiente_carga' THEN
            RAISE EXCEPTION 'No se permite eliminar físicamente fotografías confirmadas o históricas. Utilice baja lógica (solo Administrador).'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN OLD;
    END IF;

    -- UPDATE: preservar rutas originales y sha256 inmutables
    IF NEW.storage_bucket IS DISTINCT FROM OLD.storage_bucket
       OR NEW.storage_path_original IS DISTINCT FROM OLD.storage_path_original
       OR NEW.sha256 IS DISTINCT FROM OLD.sha256 THEN
        RAISE EXCEPTION 'Las rutas y huella SHA-256 de una fotografía registrada son inmutables.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Cambio de estado a/desde archivada o cambio de vinculación => solo Administrador
    IF (NEW.estado_archivo IS DISTINCT FROM OLD.estado_archivo
        AND NOT (OLD.estado_archivo = 'pendiente_carga' AND NEW.estado_archivo = 'disponible'))
       OR NEW.relevamiento_historico_id IS DISTINCT FROM OLD.relevamiento_historico_id
       OR NEW.unidad_funeraria_id IS DISTINCT FROM OLD.unidad_funeraria_id THEN
        IF NOT v_is_admin THEN
            RAISE EXCEPTION 'Operación denegada: solo el Administrador puede archivar fotografías o modificar su asociación.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_proteger_fotografias ON public.fotografias;
CREATE TRIGGER trg_proteger_fotografias
    BEFORE UPDATE OR DELETE ON public.fotografias
    FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_fotografias();

-- Actualizar política DELETE de fotografias para permitir al operador limpiar SOLO sus propios registros pendiente_carga abortados
-- (el trigger trg_proteger_fotografias bloquea cualquier DELETE si estado_archivo <> 'pendiente_carga').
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

-- ----------------------------------------------------------------------------
-- 4. RESUMEN DEL RELEVAMIENTO HISTÓRICO (PARTICIONES EXCLUYENTES + TRANSVERSALES)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_resumen_relevamiento_historico()
RETURNS TABLE(
    total_fichas                 INTEGER,
    total_c1                     INTEGER,
    total_c2                     INTEGER,
    total_c3                     INTEGER,
    fichas_con_foto              INTEGER,
    fichas_sin_foto              INTEGER,
    fichas_vinculadas            INTEGER,
    fichas_pendientes_vinculacion INTEGER,
    fichas_requiere_revision     INTEGER,
    total_fotos_activas          INTEGER,
    fotos_duplicadas_revision    INTEGER,
    fotos_archivadas             INTEGER,
    fotos_pendientes_carga       INTEGER,
    fotos_en_unidades_directas   INTEGER
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
    WITH fotos_activas_por_ficha AS (
        SELECT
            f.relevamiento_historico_id,
            count(*) AS cnt
        FROM public.fotografias f
        WHERE f.relevamiento_historico_id IS NOT NULL
          AND f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')
        GROUP BY f.relevamiento_historico_id
    ),
    r_stats AS (
        SELECT
            count(*)::INTEGER AS total_fichas,
            count(*) FILTER (WHERE r.sector_codigo = 'C1')::INTEGER AS total_c1,
            count(*) FILTER (WHERE r.sector_codigo = 'C2')::INTEGER AS total_c2,
            count(*) FILTER (WHERE r.sector_codigo = 'C3')::INTEGER AS total_c3,
            count(*) FILTER (WHERE COALESCE(fa.cnt, 0) > 0)::INTEGER AS fichas_con_foto,
            count(*) FILTER (WHERE COALESCE(fa.cnt, 0) = 0)::INTEGER AS fichas_sin_foto,
            count(*) FILTER (WHERE r.unidad_funeraria_id IS NOT NULL AND r.vinculo_unidad_verificado = TRUE)::INTEGER AS fichas_vinculadas,
            count(*) FILTER (WHERE r.unidad_funeraria_id IS NULL OR r.vinculo_unidad_verificado = FALSE)::INTEGER AS fichas_pendientes_vinculacion,
            count(*) FILTER (WHERE r.requiere_revision = TRUE)::INTEGER AS fichas_requiere_revision
        FROM public.relevamiento_historico r
        LEFT JOIN fotos_activas_por_ficha fa ON fa.relevamiento_historico_id = r.id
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

-- ----------------------------------------------------------------------------
-- 5. ESTADO REAL DE ALMACENAMIENTO Y CONSISTENCIA STORAGE <-> POSTGRESQL
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_estado_almacenamiento_fotos()
RETURNS TABLE(
    bucket_id                  TEXT,
    bucket_publico             BOOLEAN,
    limite_archivo_bytes       BIGINT,
    plan_cuota_storage_mb      NUMERIC,
    total_objetos_storage      INTEGER,
    objetos_originales         INTEGER,
    objetos_miniaturas         INTEGER,
    bytes_originales           BIGINT,
    bytes_miniaturas           BIGINT,
    bytes_totales              BIGINT,
    mb_totales                 NUMERIC,
    porcentaje_cuota_usado     NUMERIC,
    mb_disponibles             NUMERIC,
    total_registros_db         INTEGER,
    registros_disponibles      INTEGER,
    registros_duplicados_rev   INTEGER,
    registros_pendiente_carga  INTEGER,
    registros_archivados       INTEGER,
    grupos_sha256_duplicados   INTEGER,
    metadatos_sin_archivo      INTEGER,
    archivos_huerfanos         INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, storage
AS $$
BEGIN
    IF NOT public.is_active_user() THEN
        RAISE EXCEPTION 'Acceso denegado: requiere usuario autenticado activo.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN QUERY
    WITH b AS (
        SELECT bk.id, bk.public, bk.file_size_limit
        FROM storage.buckets bk
        WHERE bk.id = 'cementerio-fotos'
        LIMIT 1
    ),
    obj AS (
        SELECT
            o.name,
            COALESCE((o.metadata->>'size')::BIGINT, 0) AS sz
        FROM storage.objects o
        WHERE o.bucket_id = 'cementerio-fotos'
    ),
    obj_stats AS (
        SELECT
            count(*)::INTEGER AS total_objs,
            count(*) FILTER (WHERE name LIKE 'originales/%')::INTEGER AS cnt_orig,
            count(*) FILTER (WHERE name LIKE 'miniaturas/%')::INTEGER AS cnt_mini,
            COALESCE(sum(sz) FILTER (WHERE name LIKE 'originales/%'), 0)::BIGINT AS b_orig,
            COALESCE(sum(sz) FILTER (WHERE name LIKE 'miniaturas/%'), 0)::BIGINT AS b_mini,
            COALESCE(sum(sz), 0)::BIGINT AS b_tot
        FROM obj
    ),
    refs AS (
        SELECT storage_path_original AS p FROM public.fotografias WHERE storage_path_original IS NOT NULL
        UNION ALL
        SELECT storage_path_miniatura AS p FROM public.fotografias WHERE storage_path_miniatura IS NOT NULL
    ),
    cons AS (
        SELECT
            (SELECT count(*)::INTEGER FROM refs r LEFT JOIN obj o ON o.name = r.p WHERE o.name IS NULL) AS meta_sin_arch,
            (SELECT count(*)::INTEGER FROM obj o LEFT JOIN refs r ON r.p = o.name WHERE r.p IS NULL) AS arch_huerf
    ),
    db_stats AS (
        SELECT
            count(*)::INTEGER AS total_db,
            count(*) FILTER (WHERE estado_archivo = 'disponible')::INTEGER AS disp,
            count(*) FILTER (WHERE estado_archivo = 'duplicado_contenido_en_revision')::INTEGER AS dup_rev,
            count(*) FILTER (WHERE estado_archivo = 'pendiente_carga')::INTEGER AS pend,
            count(*) FILTER (WHERE estado_archivo = 'archivada')::INTEGER AS arch
        FROM public.fotografias
    ),
    dup_g AS (
        SELECT count(*)::INTEGER AS grp_cnt
        FROM (
            SELECT sha256
            FROM public.fotografias
            WHERE estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')
              AND sha256 IS NOT NULL AND btrim(sha256) <> ''
            GROUP BY sha256
            HAVING count(*) > 1
        ) x
    )
    SELECT
        COALESCE(b.id, 'cementerio-fotos')::TEXT,
        COALESCE(b.public, FALSE),
        COALESCE(b.file_size_limit, 10485760)::BIGINT,
        1024.0::NUMERIC AS plan_cuota_storage_mb,
        obj_stats.total_objs,
        obj_stats.cnt_orig,
        obj_stats.cnt_mini,
        obj_stats.b_orig,
        obj_stats.b_mini,
        obj_stats.b_tot,
        round(obj_stats.b_tot / 1048576.0, 2) AS mb_totales,
        round((obj_stats.b_tot / 1048576.0) / 1024.0 * 100.0, 2) AS porcentaje_cuota_usado,
        GREATEST(round(1024.0 - (obj_stats.b_tot / 1048576.0), 2), 0.0) AS mb_disponibles,
        db_stats.total_db,
        db_stats.disp,
        db_stats.dup_rev,
        db_stats.pend,
        db_stats.arch,
        dup_g.grp_cnt,
        cons.meta_sin_arch,
        cons.arch_huerf
    FROM obj_stats, cons, db_stats, dup_g
    LEFT JOIN b ON TRUE;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. BÚSQUEDA Y LISTADO PAGINADO DEL RELEVAMIENTO HISTÓRICO (UNACCENT + AND)
-- ----------------------------------------------------------------------------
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
            count(*)::INTEGER AS fotos_count,
            (ARRAY_AGG(f.id ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC))[1] AS foto_principal_id,
            (ARRAY_AGG(f.storage_path_miniatura ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC))[1] AS foto_path_miniatura,
            (ARRAY_AGG(f.storage_path_original ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC))[1] AS foto_path_original,
            (ARRAY_AGG(f.estado_archivo::TEXT ORDER BY f.es_principal DESC, f.orden ASC, f.created_at ASC))[1] AS foto_estado
        FROM public.fotografias f
        WHERE f.relevamiento_historico_id IS NOT NULL
          AND f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')
        GROUP BY f.relevamiento_historico_id
    ),
    base AS (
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
            r.requiere_revision,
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
        WHERE
            (p_sector_codigo IS NULL OR btrim(p_sector_codigo) = '' OR r.sector_codigo = btrim(p_sector_codigo))
            AND (
                p_con_foto IS NULL OR btrim(p_con_foto) = ''
                OR (p_con_foto = 'con_foto' AND COALESCE(fa.fotos_count, 0) > 0)
                OR (p_con_foto = 'sin_foto' AND COALESCE(fa.fotos_count, 0) = 0)
            )
            AND (
                p_vinculacion IS NULL OR btrim(p_vinculacion) = ''
                OR (p_vinculacion = 'vinculada' AND r.unidad_funeraria_id IS NOT NULL AND r.vinculo_unidad_verificado = TRUE)
                OR (p_vinculacion = 'sin_vincular' AND (r.unidad_funeraria_id IS NULL OR r.vinculo_unidad_verificado = FALSE))
            )
            AND (NOT COALESCE(p_solo_revision, FALSE) OR r.requiere_revision = TRUE)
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
        f.requiere_revision,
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
        CASE WHEN p_order_by = 'familia' AND p_ascending THEN COALESCE(public.unaccent(lower(f.familia_titular_historico)), 'zzzz') END ASC,
        CASE WHEN p_order_by = 'familia' AND NOT p_ascending THEN COALESCE(public.unaccent(lower(f.familia_titular_historico)), '') END DESC,
        CASE WHEN p_order_by = 'denominacion' AND p_ascending THEN public.clave_orden_numero_unidad(f.denominacion_original) END ASC,
        CASE WHEN p_order_by = 'denominacion' AND NOT p_ascending THEN public.clave_orden_numero_unidad(f.denominacion_original) END DESC,
        CASE WHEN p_order_by = 'estado_conservacion' AND p_ascending THEN f.estado_conservacion_normalizado END ASC,
        CASE WHEN p_order_by = 'estado_conservacion' AND NOT p_ascending THEN f.estado_conservacion_normalizado END DESC,
        CASE WHEN p_order_by = 'codigo_historico' AND p_ascending THEN f.sector_codigo END ASC,
        CASE WHEN p_order_by = 'codigo_historico' AND p_ascending THEN f.id_historico END ASC,
        CASE WHEN p_order_by = 'codigo_historico' AND NOT p_ascending THEN f.sector_codigo END DESC,
        CASE WHEN p_order_by = 'codigo_historico' AND NOT p_ascending THEN f.id_historico END DESC,
        f.sector_codigo ASC,
        f.id_historico ASC,
        f.relevamiento_id ASC
    LIMIT v_lim OFFSET v_off;
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. VINCULACIÓN MANUAL Y RECTIFICACIÓN DE FICHA HISTÓRICA (SOLO ADMINISTRADOR)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.vincular_relevamiento_a_unidad(
    p_relevamiento_id UUID,
    p_unidad_id       UUID,
    p_motivo          TEXT,
    p_observaciones   TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_relev       public.relevamiento_historico%ROWTYPE;
    v_unit        RECORD;
    v_existing    RECORD;
    v_accion      TEXT;
    v_hist_id     UUID;
    v_uid         UUID := auth.uid();
    v_motivo      TEXT := btrim(COALESCE(p_motivo, ''));
    v_idem        TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación restringida exclusivamente al rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_motivo = '' OR length(v_motivo) < 5 THEN
        RAISE EXCEPTION 'El motivo de vinculación o rectificación es obligatorio (mínimo 5 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_idem IS NOT NULL THEN
        SELECT id, accion, unidad_anterior_id, unidad_nueva_id
        INTO v_existing
        FROM public.relevamiento_vinculaciones_historial
        WHERE idempotency_key = v_idem;
        IF FOUND THEN
            RETURN jsonb_build_object(
                'ok', TRUE,
                'ya_registrado', TRUE,
                'historial_id', v_existing.id,
                'accion', v_existing.accion,
                'unidad_anterior_id', v_existing.unidad_anterior_id,
                'unidad_nueva_id', v_existing.unidad_nueva_id
            );
        END IF;
    END IF;

    SELECT * INTO v_relev
    FROM public.relevamiento_historico
    WHERE id = p_relevamiento_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'No se encontró la ficha histórica solicitada.'
            USING ERRCODE = 'no_data_found';
    END IF;

    SELECT u.id, u.numero_original, u.codigo_interno, u.categoria_normalizada
    INTO v_unit
    FROM public.unidades_funerarias u
    WHERE u.id = p_unidad_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La unidad funeraria seleccionada no existe en el padrón.'
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    IF v_relev.unidad_funeraria_id = p_unidad_id AND v_relev.vinculo_unidad_verificado = TRUE THEN
        RAISE EXCEPTION 'Esta ficha histórica ya se encuentra vinculada y verificada con la unidad seleccionada.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    v_accion := CASE WHEN v_relev.unidad_funeraria_id IS NULL THEN 'vinculacion' ELSE 'rectificacion' END;

    UPDATE public.relevamiento_historico
    SET unidad_funeraria_id = p_unidad_id,
        vinculo_unidad_verificado = TRUE
    WHERE id = p_relevamiento_id;

    INSERT INTO public.relevamiento_vinculaciones_historial (
        relevamiento_historico_id,
        accion,
        unidad_anterior_id,
        unidad_nueva_id,
        motivo,
        observaciones,
        idempotency_key,
        usuario_id
    ) VALUES (
        p_relevamiento_id,
        v_accion,
        v_relev.unidad_funeraria_id,
        p_unidad_id,
        v_motivo,
        NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
        v_idem,
        v_uid
    )
    RETURNING id INTO v_hist_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'historial_id', v_hist_id,
        'accion', v_accion,
        'relevamiento_id', v_relev.id,
        'sector_codigo', v_relev.sector_codigo,
        'id_historico', v_relev.id_historico,
        'unidad_anterior_id', v_relev.unidad_funeraria_id,
        'unidad_nueva_id', v_unit.id,
        'unidad_numero_original', v_unit.numero_original,
        'unidad_categoria', v_unit.categoria_normalizada
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.desvincular_relevamiento_unidad(
    p_relevamiento_id UUID,
    p_motivo          TEXT,
    p_observaciones   TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_relev    public.relevamiento_historico%ROWTYPE;
    v_existing RECORD;
    v_hist_id  UUID;
    v_uid      UUID := auth.uid();
    v_motivo   TEXT := btrim(COALESCE(p_motivo, ''));
    v_idem     TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación restringida exclusivamente al rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_motivo = '' OR length(v_motivo) < 5 THEN
        RAISE EXCEPTION 'El motivo de desvinculación/rectificación es obligatorio (mínimo 5 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_idem IS NOT NULL THEN
        SELECT id, unidad_anterior_id INTO v_existing
        FROM public.relevamiento_vinculaciones_historial
        WHERE idempotency_key = v_idem;
        IF FOUND THEN
            RETURN jsonb_build_object(
                'ok', TRUE,
                'ya_registrado', TRUE,
                'historial_id', v_existing.id,
                'accion', 'desvinculacion',
                'unidad_anterior_id', v_existing.unidad_anterior_id
            );
        END IF;
    END IF;

    SELECT * INTO v_relev
    FROM public.relevamiento_historico
    WHERE id = p_relevamiento_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'No se encontró la ficha histórica solicitada.'
            USING ERRCODE = 'no_data_found';
    END IF;

    IF v_relev.unidad_funeraria_id IS NULL THEN
        RAISE EXCEPTION 'La ficha histórica no tiene ninguna unidad funeraria vinculada actualmente.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.relevamiento_historico
    SET unidad_funeraria_id = NULL,
        vinculo_unidad_verificado = FALSE
    WHERE id = p_relevamiento_id;

    INSERT INTO public.relevamiento_vinculaciones_historial (
        relevamiento_historico_id,
        accion,
        unidad_anterior_id,
        unidad_nueva_id,
        motivo,
        observaciones,
        idempotency_key,
        usuario_id
    ) VALUES (
        p_relevamiento_id,
        'desvinculacion',
        v_relev.unidad_funeraria_id,
        NULL,
        v_motivo,
        NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
        v_idem,
        v_uid
    )
    RETURNING id INTO v_hist_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrado', FALSE,
        'historial_id', v_hist_id,
        'accion', 'desvinculacion',
        'unidad_anterior_id', v_relev.unidad_funeraria_id
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. EDICIÓN DE OBSERVACIONES / METADATOS OPERATIVOS DE FICHA HISTÓRICA
--    (Admin u Operador — jamás altera campos originales del relevamiento)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.actualizar_observaciones_relevamiento(
    p_relevamiento_id     UUID,
    p_observaciones       TEXT DEFAULT NULL,
    p_estado_conservacion TEXT DEFAULT NULL,
    p_requiere_revision   BOOLEAN DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_relev public.relevamiento_historico%ROWTYPE;
    v_est   public.enum_estado_conservacion;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_relev
    FROM public.relevamiento_historico
    WHERE id = p_relevamiento_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'No se encontró la ficha histórica.'
            USING ERRCODE = 'no_data_found';
    END IF;

    v_est := COALESCE(
        NULLIF(btrim(COALESCE(p_estado_conservacion, '')), '')::public.enum_estado_conservacion,
        v_relev.estado_conservacion_normalizado
    );

    UPDATE public.relevamiento_historico
    SET observaciones = NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
        estado_conservacion_normalizado = v_est,
        requiere_revision = COALESCE(p_requiere_revision, v_relev.requiere_revision)
    WHERE id = p_relevamiento_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'relevamiento_id', p_relevamiento_id,
        'estado_conservacion_normalizado', v_est::TEXT
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. FLUJO CONSISTENTE DE CARGA FOTOGRÁFICA EN DOS FASES (STORAGE <-> DB)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.iniciar_carga_fotografia(
    p_relevamiento_id          UUID DEFAULT NULL,
    p_unidad_id                UUID DEFAULT NULL,
    p_storage_path_original    TEXT DEFAULT NULL,
    p_storage_path_miniatura   TEXT DEFAULT NULL,
    p_nombre_archivo_original  TEXT DEFAULT NULL,
    p_mime_type                TEXT DEFAULT NULL,
    p_tamano_bytes             BIGINT DEFAULT NULL,
    p_sha256                   TEXT DEFAULT NULL,
    p_ancho_px                 INTEGER DEFAULT NULL,
    p_alto_px                  INTEGER DEFAULT NULL,
    p_fecha_captura            DATE DEFAULT NULL,
    p_observaciones            TEXT DEFAULT NULL,
    p_es_principal             BOOLEAN DEFAULT FALSE,
    p_idempotency_key          TEXT DEFAULT NULL,
    p_permitir_duplicado       BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_idem        TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_sha         TEXT := lower(btrim(COALESCE(p_sha256, '')));
    v_path_orig   TEXT := btrim(COALESCE(p_storage_path_original, ''));
    v_path_mini   TEXT := NULLIF(btrim(COALESCE(p_storage_path_miniatura, '')), '');
    v_mime        TEXT := lower(btrim(COALESCE(p_mime_type, '')));
    v_existing    RECORD;
    v_dup_same    RECORD;
    v_dup_other   INTEGER := 0;
    v_next_orden  INTEGER := 1;
    v_new_id      UUID;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: solo Operador o Administrador pueden incorporar fotografías.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF p_relevamiento_id IS NULL AND p_unidad_id IS NULL THEN
        RAISE EXCEPTION 'La fotografía debe asociarse a una ficha histórica o a una unidad funeraria.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_mime NOT IN ('image/jpeg', 'image/png', 'image/webp') THEN
        RAISE EXCEPTION 'Formato de imagen no admitido (%). Solo se aceptan JPEG, PNG o WebP.', v_mime
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_tamano_bytes IS NULL OR p_tamano_bytes <= 0 OR p_tamano_bytes > 10485760 THEN
        RAISE EXCEPTION 'El tamaño del archivo debe ser mayor a 0 y no superar los 10 MB (10.485.760 bytes).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_path_orig NOT LIKE 'originales/%' OR position('..' in v_path_orig) > 0 THEN
        RAISE EXCEPTION 'Ruta de almacenamiento original inválida. Debe residir bajo originales/.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_path_mini IS NOT NULL AND (v_path_mini NOT LIKE 'miniaturas/%' OR position('..' in v_path_mini) > 0) THEN
        RAISE EXCEPTION 'Ruta de almacenamiento de miniatura inválida. Debe residir bajo miniaturas/.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_sha = '' OR length(v_sha) <> 64 OR v_sha !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'Huella SHA-256 inválida (debe tener 64 caracteres hexadecimales).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Idempotencia ante reintento o doble clic
    IF v_idem IS NOT NULL THEN
        SELECT id, estado_archivo, storage_path_original, storage_path_miniatura
        INTO v_existing
        FROM public.fotografias
        WHERE idempotency_key = v_idem;
        IF FOUND THEN
            RETURN jsonb_build_object(
                'ok', TRUE,
                'ya_registrada', (v_existing.estado_archivo <> 'pendiente_carga'),
                'reanudable', (v_existing.estado_archivo = 'pendiente_carga'),
                'fotografia_id', v_existing.id,
                'estado_archivo', v_existing.estado_archivo::TEXT,
                'storage_path_original', v_existing.storage_path_original,
                'storage_path_miniatura', v_existing.storage_path_miniatura
            );
        END IF;
    END IF;

    -- Validar destino existente
    IF p_relevamiento_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.relevamiento_historico WHERE id = p_relevamiento_id) THEN
        RAISE EXCEPTION 'La ficha histórica indicada no existe.' USING ERRCODE = 'foreign_key_violation';
    END IF;
    IF p_unidad_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.unidades_funerarias WHERE id = p_unidad_id) THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe.' USING ERRCODE = 'foreign_key_violation';
    END IF;

    -- Prevención de duplicado accidental por SHA-256 en el mismo destino
    SELECT id, nombre_archivo_original
    INTO v_dup_same
    FROM public.fotografias
    WHERE sha256 = v_sha
      AND estado_archivo IN ('disponible', 'duplicado_contenido_en_revision')
      AND (
          (p_relevamiento_id IS NOT NULL AND relevamiento_historico_id = p_relevamiento_id)
          OR (p_unidad_id IS NOT NULL AND unidad_funeraria_id = p_unidad_id)
      )
    LIMIT 1;

    IF FOUND AND NOT COALESCE(p_permitir_duplicado, FALSE) THEN
        RAISE EXCEPTION 'Esta misma fotografía (huella SHA-256 idéntica) ya está asociada a este registro. Operación cancelada para evitar duplicados.'
            USING ERRCODE = 'unique_violation';
    END IF;

    SELECT count(*)::INTEGER INTO v_dup_other
    FROM public.fotografias
    WHERE sha256 = v_sha
      AND estado_archivo IN ('disponible', 'duplicado_contenido_en_revision');

    -- Calcular próximo orden determinístico
    SELECT COALESCE(max(orden), 0) + 1 INTO v_next_orden
    FROM public.fotografias
    WHERE (p_relevamiento_id IS NOT NULL AND relevamiento_historico_id = p_relevamiento_id)
       OR (p_unidad_id IS NOT NULL AND unidad_funeraria_id = p_unidad_id);

    INSERT INTO public.fotografias (
        relevamiento_historico_id,
        unidad_funeraria_id,
        storage_bucket,
        storage_path_original,
        storage_path_miniatura,
        nombre_archivo_original,
        mime_type,
        tamano_bytes,
        sha256,
        ancho_px,
        alto_px,
        es_principal,
        orden,
        estado_archivo,
        fecha_captura,
        observaciones,
        subida_por,
        idempotency_key
    ) VALUES (
        p_relevamiento_id,
        p_unidad_id,
        'cementerio-fotos',
        v_path_orig,
        v_path_mini,
        COALESCE(NULLIF(btrim(COALESCE(p_nombre_archivo_original, '')), ''), 'imagen_capturada'),
        v_mime,
        p_tamano_bytes,
        v_sha,
        p_ancho_px,
        p_alto_px,
        COALESCE(p_es_principal, FALSE),
        v_next_orden,
        'pendiente_carga',
        p_fecha_captura,
        NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
        v_uid,
        v_idem
    )
    RETURNING id INTO v_new_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_registrada', FALSE,
        'reanudable', FALSE,
        'fotografia_id', v_new_id,
        'estado_archivo', 'pendiente_carga',
        'storage_path_original', v_path_orig,
        'storage_path_miniatura', v_path_mini,
        'existe_en_otro_registro', (v_dup_other > 0)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.confirmar_carga_fotografia(
    p_fotografia_id          UUID,
    p_tamano_miniatura_bytes BIGINT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
    v_foto      public.fotografias%ROWTYPE;
    v_orig_ok   BOOLEAN := FALSE;
    v_mini_ok   BOOLEAN := FALSE;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: solo Operador o Administrador pueden confirmar cargas fotográficas.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_foto
    FROM public.fotografias
    WHERE id = p_fotografia_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'No se encontró el registro de fotografía pendiente.'
            USING ERRCODE = 'no_data_found';
    END IF;

    IF v_foto.estado_archivo = 'disponible' THEN
        RETURN jsonb_build_object(
            'ok', TRUE,
            'ya_confirmada', TRUE,
            'fotografia_id', v_foto.id,
            'estado_archivo', 'disponible'
        );
    END IF;

    IF v_foto.estado_archivo <> 'pendiente_carga' THEN
        RAISE EXCEPTION 'La fotografía se encuentra en estado "%" y no puede confirmarse como nueva carga.', v_foto.estado_archivo
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Verificar existencia física real en Storage antes de confirmar
    SELECT EXISTS (
        SELECT 1 FROM storage.objects
        WHERE bucket_id = v_foto.storage_bucket
          AND name = v_foto.storage_path_original
    ) INTO v_orig_ok;

    IF NOT v_orig_ok THEN
        RAISE EXCEPTION 'Confirmación abortada: el archivo original (%) no existe en el bucket privado Storage.', v_foto.storage_path_original
            USING ERRCODE = 'no_data_found';
    END IF;

    IF v_foto.storage_path_miniatura IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM storage.objects
            WHERE bucket_id = v_foto.storage_bucket
              AND name = v_foto.storage_path_miniatura
        ) INTO v_mini_ok;

        IF NOT v_mini_ok THEN
            RAISE EXCEPTION 'Confirmación abortada: la miniatura WebP (%) no existe en el bucket privado Storage.', v_foto.storage_path_miniatura
                USING ERRCODE = 'no_data_found';
        END IF;
    END IF;

    -- Si se marcó como principal, desmarcar otras principales del mismo destino
    IF v_foto.es_principal THEN
        UPDATE public.fotografias
        SET es_principal = FALSE
        WHERE id <> v_foto.id
          AND es_principal = TRUE
          AND (
              (v_foto.relevamiento_historico_id IS NOT NULL AND relevamiento_historico_id = v_foto.relevamiento_historico_id)
              OR (v_foto.unidad_funeraria_id IS NOT NULL AND unidad_funeraria_id = v_foto.unidad_funeraria_id)
          );
    END IF;

    UPDATE public.fotografias
    SET estado_archivo = 'disponible',
        tamano_miniatura_bytes = COALESCE(p_tamano_miniatura_bytes, tamano_miniatura_bytes)
    WHERE id = v_foto.id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'ya_confirmada', FALSE,
        'fotografia_id', v_foto.id,
        'estado_archivo', 'disponible',
        'storage_path_original', v_foto.storage_path_original,
        'storage_path_miniatura', v_foto.storage_path_miniatura
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.cancelar_carga_fotografia_pendiente(
    p_fotografia_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_foto public.fotografias%ROWTYPE;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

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
-- 10. EDICIÓN DE METADATOS Y BAJA LÓGICA DE FOTOGRAFÍAS
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.actualizar_metadatos_fotografia(
    p_fotografia_id UUID,
    p_observaciones TEXT DEFAULT NULL,
    p_fecha_captura DATE DEFAULT NULL,
    p_es_principal  BOOLEAN DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_foto public.fotografias%ROWTYPE;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT * INTO v_foto
    FROM public.fotografias
    WHERE id = p_fotografia_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fotografía no encontrada.' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_foto.estado_archivo = 'archivada' THEN
        RAISE EXCEPTION 'No se pueden editar metadatos de una fotografía archivada.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF COALESCE(p_es_principal, FALSE) = TRUE THEN
        UPDATE public.fotografias
        SET es_principal = FALSE
        WHERE id <> v_foto.id
          AND es_principal = TRUE
          AND (
              (v_foto.relevamiento_historico_id IS NOT NULL AND relevamiento_historico_id = v_foto.relevamiento_historico_id)
              OR (v_foto.unidad_funeraria_id IS NOT NULL AND unidad_funeraria_id = v_foto.unidad_funeraria_id)
          );
    END IF;

    UPDATE public.fotografias
    SET observaciones = NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
        fecha_captura = p_fecha_captura,
        es_principal = COALESCE(p_es_principal, v_foto.es_principal)
    WHERE id = p_fotografia_id;

    RETURN jsonb_build_object('ok', TRUE, 'fotografia_id', p_fotografia_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.archivar_fotografia_logica(
    p_fotografia_id UUID,
    p_motivo        TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_foto   public.fotografias%ROWTYPE;
    v_motivo TEXT := btrim(COALESCE(p_motivo, ''));
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación restringida exclusivamente al rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_motivo = '' OR length(v_motivo) < 5 THEN
        RAISE EXCEPTION 'El motivo de baja lógica/archivo es obligatorio (mínimo 5 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT * INTO v_foto
    FROM public.fotografias
    WHERE id = p_fotografia_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fotografía no encontrada.' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_foto.estado_archivo = 'archivada' THEN
        RAISE EXCEPTION 'La fotografía ya se encuentra archivada.' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    UPDATE public.fotografias
    SET estado_archivo = 'archivada',
        es_principal = FALSE,
        motivo_baja = v_motivo,
        archivada_por = auth.uid(),
        archivada_at = now()
    WHERE id = p_fotografia_id;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'fotografia_id', p_fotografia_id,
        'estado_archivo', 'archivada'
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 11. PERMISOS DE EJECUCIÓN (BLOQUEO TOTAL A PUBLIC Y ANON)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.obtener_resumen_relevamiento_historico() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_relevamiento_historico() TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_estado_almacenamiento_fotos() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_estado_almacenamiento_fotos() TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_relevamiento_historico_unaccent(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_relevamiento_historico_unaccent(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.vincular_relevamiento_a_unidad(UUID, UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vincular_relevamiento_a_unidad(UUID, UUID, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.desvincular_relevamiento_unidad(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.desvincular_relevamiento_unidad(UUID, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.actualizar_observaciones_relevamiento(UUID, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.actualizar_observaciones_relevamiento(UUID, TEXT, TEXT, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.iniciar_carga_fotografia(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, INTEGER, INTEGER, DATE, TEXT, BOOLEAN, TEXT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.iniciar_carga_fotografia(UUID, UUID, TEXT, TEXT, TEXT, TEXT, BIGINT, TEXT, INTEGER, INTEGER, DATE, TEXT, BOOLEAN, TEXT, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.confirmar_carga_fotografia(UUID, BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirmar_carga_fotografia(UUID, BIGINT) TO authenticated;

REVOKE ALL ON FUNCTION public.cancelar_carga_fotografia_pendiente(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancelar_carga_fotografia_pendiente(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.actualizar_metadatos_fotografia(UUID, TEXT, DATE, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.actualizar_metadatos_fotografia(UUID, TEXT, DATE, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.archivar_fotografia_logica(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.archivar_fotografia_logica(UUID, TEXT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
