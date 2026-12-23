-- ============================================================================
-- ETAPA 4.4.2 — CORRECCIÓN DE CONFIGURACIÓN NORMATIVA Y ASIGNACIÓN DE GRUPOS
-- ============================================================================
-- Proyecto: Cementerio Municipal de Oncativo (Supabase PostgreSQL 17)
-- Base: commit e9fcdda (Etapa 4.4.1)
--
-- Alcance:
--   1. Optimización y ordenamiento numérico real de listar_configuracion_normativa()
--      (elimina subconsultas correlacionadas fila a fila; mantiene firma exacta).
--   2. Nueva RPC listar_grupos_con_normativa(): obtiene los grupos reales desde
--      public.grupos_galerias ordenados numéricamente (contemplando futuros G-27B
--      y G-29B) junto con su encuadre normativo activo (Ord. 2699/25 Art. 41).
--   3. Nueva RPC asignar_grupo_unidad(p_unidad_id, p_nuevo_grupo_id, p_motivo):
--      - Exclusiva para rol 'administrador' (SECURITY INVOKER + verificación RLS).
--      - Valida categoría 'nicho', existencia/actividad del grupo, compatibilidad
--        con el sector, motivo obligatorio y prevención de ubicaciones duplicadas.
--      - Actualiza ÚNICAMENTE grupo_id y updated_by (sin alterar titulares,
--        fallecidos, ocupaciones, movimientos, fotos, código interno ni fechas
--        o regímenes históricos de concesiones).
--      - Detecta y devuelve advertencias administrativas (sin regularizar ni
--        convertir concesiones perpetuas históricas automáticamente).
--      - Registra auditoría atómica con usuario, fecha/hora, grupo anterior/nuevo
--        y motivo mediante app.audit_context + trg_audit_unidades_funerarias.
--   4. Trigger anti-bypass trg_validar_cambio_grupo_unidad sobre unidades_funerarias:
--      - Impide cambiar grupo_id desde escrituras directas en tabla o por roles
--        distintos de 'administrador' (operador y consulta no pueden eludir la RPC).
--      - Valida compatibilidad de categoría/sector en altas nuevas con grupo_id.
--   5. Recarga explícita de schema cache de PostgREST (NOTIFY pgrst).
--
-- Cero modificaciones masivas sobre datos administrativos existentes.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. OPTIMIZACIÓN Y ORDENAMIENTO NUMÉRICO DE listar_configuracion_normativa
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
    WITH cnt_grupo AS (
        SELECT u.grupo_id, COUNT(*)::BIGINT AS total
          FROM public.unidades_funerarias u
         WHERE u.categoria_normalizada = 'nicho'
           AND u.grupo_id IS NOT NULL
         GROUP BY u.grupo_id
    ),
    cnt_cat AS (
        SELECT u.categoria_normalizada, COUNT(*)::BIGINT AS total
          FROM public.unidades_funerarias u
         GROUP BY u.categoria_normalizada
    )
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
            WHEN cfg.ambito = 'grupo_nicho' THEN COALESCE(cg.total, 0::BIGINT)
            ELSE COALESCE(cc.total, 0::BIGINT)
        END AS unidades_en_ambito,
        cfg.updated_at
    FROM public.configuracion_normativa_concesiones cfg
    LEFT JOIN public.grupos_galerias g ON g.id = cfg.grupo_id
    LEFT JOIN cnt_grupo cg ON cg.grupo_id = cfg.grupo_id AND cfg.ambito = 'grupo_nicho'
    LEFT JOIN cnt_cat cc ON cc.categoria_normalizada = cfg.categoria_unidad AND cfg.ambito = 'categoria_unidad'
    WHERE (p_incluir_historial IS TRUE OR cfg.estado = 'activa')
    ORDER BY
        CASE WHEN cfg.estado = 'activa' THEN 0 ELSE 1 END,
        CASE WHEN cfg.ambito = 'grupo_nicho' THEN 0 ELSE 1 END,
        NULLIF(regexp_replace(COALESCE(g.numero_grupo, g.codigo, ''), '[^0-9]', '', 'g'), '')::INTEGER NULLS LAST,
        COALESCE(g.codigo, cfg.categoria_unidad::TEXT),
        cfg.version DESC;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. LISTADO DE GRUPOS REALES CON ENCUADRE NORMATIVO (ORDEN NUMÉRICO)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.listar_grupos_con_normativa()
RETURNS TABLE (
    grupo_id                   UUID,
    codigo                     TEXT,
    numero_grupo               TEXT,
    nombre                     TEXT,
    sector_id                  UUID,
    sector_codigo              TEXT,
    sector_nombre              TEXT,
    activo                     BOOLEAN,
    configurada                BOOLEAN,
    configuracion_normativa_id UUID,
    regimen_normativo          public.enum_regimen_normativo,
    periodos_autorizados_anios INTEGER[],
    etiqueta_publica           TEXT,
    ordenanza_referencia       TEXT,
    articulo_referencia        TEXT,
    anio_vigencia              INTEGER,
    es_cooperativa             BOOLEAN,
    es_perpetua_normativa      BOOLEAN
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
        g.id AS grupo_id,
        g.codigo,
        g.numero_grupo,
        g.nombre,
        g.sector_id,
        s.codigo AS sector_codigo,
        s.nombre AS sector_nombre,
        g.activo,
        (cfg.id IS NOT NULL) AS configurada,
        cfg.id AS configuracion_normativa_id,
        cfg.regimen_normativo,
        COALESCE(cfg.periodos_autorizados_anios, '{}'::INTEGER[]) AS periodos_autorizados_anios,
        cfg.etiqueta_publica,
        cfg.ordenanza_referencia,
        cfg.articulo_referencia,
        cfg.anio_vigencia,
        COALESCE(cfg.regimen_normativo = 'cooperativa_no_municipal', FALSE) AS es_cooperativa,
        COALESCE(cfg.regimen_normativo = 'perpetuo', FALSE) AS es_perpetua_normativa
    FROM public.grupos_galerias g
    LEFT JOIN public.sectores s ON s.id = g.sector_id
    LEFT JOIN public.configuracion_normativa_concesiones cfg
           ON cfg.ambito = 'grupo_nicho'
          AND cfg.grupo_id = g.id
          AND cfg.estado = 'activa'
    WHERE g.activo = TRUE
    ORDER BY
        NULLIF(regexp_replace(COALESCE(g.numero_grupo, g.codigo, ''), '[^0-9]', '', 'g'), '')::INTEGER NULLS LAST,
        g.codigo ASC;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. TRIGGER ANTI-BYPASS PARA CAMBIOS DE GRUPO EN public.unidades_funerarias
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_validar_cambio_grupo_unidad()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_grp      RECORD;
    v_dup_id   UUID;
BEGIN
    -- Validación en INSERT cuando se informa grupo_id
    IF TG_OP = 'INSERT' THEN
        IF NEW.grupo_id IS NOT NULL THEN
            IF NEW.categoria_normalizada <> 'nicho' THEN
                RAISE EXCEPTION 'Solo las unidades de categoría Nicho admiten asignación de grupo/galería (categoría recibida: %).', NEW.categoria_normalizada
                    USING ERRCODE = '22023';
            END IF;

            SELECT g.id, g.codigo, g.sector_id, g.activo
              INTO v_grp
              FROM public.grupos_galerias g
             WHERE g.id = NEW.grupo_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'El grupo seleccionado no existe en el catálogo de grupos_galerias.'
                    USING ERRCODE = '22023';
            END IF;

            IF NOT v_grp.activo THEN
                RAISE EXCEPTION 'El grupo % no se encuentra activo.', v_grp.codigo
                    USING ERRCODE = '22023';
            END IF;

            IF NEW.sector_id IS NOT NULL AND v_grp.sector_id IS NOT NULL AND NEW.sector_id <> v_grp.sector_id THEN
                RAISE EXCEPTION 'El grupo % pertenece a otro sector y es incompatible con el sector de la unidad.', v_grp.codigo
                    USING ERRCODE = '22023';
            END IF;
        END IF;

        RETURN NEW;
    END IF;

    -- Validación en UPDATE: solo actúa si se intenta modificar grupo_id
    IF TG_OP = 'UPDATE' AND (NEW.grupo_id IS DISTINCT FROM OLD.grupo_id) THEN
        -- Si hay usuario autenticado (no migración directa de postgres sin JWT)
        IF current_user IN ('authenticated', 'anon') THEN
            IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
                RAISE EXCEPTION 'Operación restringida: únicamente un Administrador puede asignar o corregir el grupo de una unidad funeraria.'
                    USING ERRCODE = '42501';
            END IF;

            IF COALESCE(current_setting('app.cambio_grupo_autorizado', true), '') <> 'true' THEN
                RAISE EXCEPTION 'El cambio de grupo debe realizarse mediante la función autorizada asignar_grupo_unidad() con motivo y confirmación explícita.'
                    USING ERRCODE = '42501';
            END IF;
        END IF;

        IF NEW.grupo_id IS NOT NULL THEN
            IF NEW.categoria_normalizada <> 'nicho' THEN
                RAISE EXCEPTION 'Solo las unidades de categoría Nicho admiten asignación de grupo/galería (categoría actual: %).', NEW.categoria_normalizada
                    USING ERRCODE = '22023';
            END IF;

            SELECT g.id, g.codigo, g.sector_id, g.activo
              INTO v_grp
              FROM public.grupos_galerias g
             WHERE g.id = NEW.grupo_id;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'El grupo indicado no existe en el catálogo oficial de grupos_galerias.'
                    USING ERRCODE = '22023';
            END IF;

            IF NOT v_grp.activo THEN
                RAISE EXCEPTION 'El grupo % está inactivo y no puede asignarse.', v_grp.codigo
                    USING ERRCODE = '22023';
            END IF;

            IF NEW.sector_id IS NOT NULL AND v_grp.sector_id IS NOT NULL AND NEW.sector_id <> v_grp.sector_id THEN
                RAISE EXCEPTION 'Incompatibilidad de sector: el grupo % no corresponde al sector asignado a esta unidad.', v_grp.codigo
                    USING ERRCODE = '22023';
            END IF;

            -- Evitar generar una ubicación duplicada dentro del mismo grupo/sector
            IF NULLIF(trim(COALESCE(NEW.numero_original, '')), '') IS NOT NULL THEN
                SELECT u.id
                  INTO v_dup_id
                  FROM public.unidades_funerarias u
                 WHERE u.id <> NEW.id
                   AND u.categoria_normalizada = NEW.categoria_normalizada
                   AND u.grupo_id = NEW.grupo_id
                   AND lower(trim(COALESCE(u.numero_original, ''))) = lower(trim(NEW.numero_original))
                   AND (NEW.sector_id IS NULL OR u.sector_id IS NULL OR u.sector_id = NEW.sector_id)
                 LIMIT 1;

                IF v_dup_id IS NOT NULL THEN
                    RAISE EXCEPTION 'Ubicación duplicada: ya existe otra unidad N° % registrada en el grupo %.', NEW.numero_original, v_grp.codigo
                        USING ERRCODE = '23505';
                END IF;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validar_cambio_grupo_unidad ON public.unidades_funerarias;
CREATE TRIGGER trg_validar_cambio_grupo_unidad
    BEFORE INSERT OR UPDATE ON public.unidades_funerarias
    FOR EACH ROW EXECUTE FUNCTION public.fn_validar_cambio_grupo_unidad();

-- ----------------------------------------------------------------------------
-- 4. RPC TRANSACCIONAL AUTORIZADA: asignar_grupo_unidad (SOLO ADMINISTRADOR)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.asignar_grupo_unidad(
    p_unidad_id      UUID,
    p_nuevo_grupo_id UUID,
    p_motivo         TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid               UUID := auth.uid();
    v_motivo            TEXT := trim(COALESCE(p_motivo, ''));
    v_unidad            RECORD;
    v_old_grp_codigo    TEXT := NULL;
    v_old_grp_nombre    TEXT := NULL;
    v_new_grp           RECORD;
    v_norm_anterior     RECORD;
    v_norm_nueva        RECORD;
    v_conc              public.concesiones_alquileres%ROWTYPE;
    v_dup_id            UUID;
    v_advertencias      JSONB := '[]'::JSONB;
    v_req_rev_admin     BOOLEAN := FALSE;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación restringida: únicamente el Administrador puede asignar o corregir el grupo de una unidad funeraria.'
            USING ERRCODE = '42501';
    END IF;

    IF p_unidad_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicarse el identificador de la unidad funeraria.'
            USING ERRCODE = '22023';
    END IF;

    IF p_nuevo_grupo_id IS NULL THEN
        RAISE EXCEPTION 'Debe seleccionar un grupo válido del catálogo de grupos_galerias.'
            USING ERRCODE = '22023';
    END IF;

    IF length(v_motivo) < 5 THEN
        RAISE EXCEPTION 'Debe ingresar un motivo de modificación (mínimo 5 caracteres) para la auditoría.'
            USING ERRCODE = '22023';
    END IF;

    -- Bloqueo pesimista sobre la unidad para evitar condiciones de carrera
    BEGIN
        SELECT u.*, s.codigo AS sector_codigo, s.nombre AS sector_nombre
          INTO v_unidad
          FROM public.unidades_funerarias u
          LEFT JOIN public.sectores s ON s.id = u.sector_id
         WHERE u.id = p_unidad_id
           FOR UPDATE OF u NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
        RAISE EXCEPTION 'La unidad funeraria está siendo modificada en otra sesión. Reintentá en unos segundos.'
            USING ERRCODE = '55P03';
    END;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'No se encontró la unidad funeraria solicitada.'
            USING ERRCODE = 'P0002';
    END IF;

    IF v_unidad.categoria_normalizada <> 'nicho' THEN
        RAISE EXCEPTION 'No corresponde asignar grupo a una unidad de categoría % (solo aplica a nichos de galerías).', v_unidad.categoria_normalizada
            USING ERRCODE = '22023';
    END IF;

    -- Validar grupo destino existente, activo y compatible con el sector
    SELECT g.id, g.codigo, g.numero_grupo, g.nombre, g.sector_id, g.activo,
           s.codigo AS sector_codigo, s.nombre AS sector_nombre
      INTO v_new_grp
      FROM public.grupos_galerias g
      LEFT JOIN public.sectores s ON s.id = g.sector_id
     WHERE g.id = p_nuevo_grupo_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'El grupo seleccionado no existe en la base de datos.'
            USING ERRCODE = '22023';
    END IF;

    IF NOT v_new_grp.activo THEN
        RAISE EXCEPTION 'El grupo % no se encuentra activo.', v_new_grp.codigo
            USING ERRCODE = '22023';
    END IF;

    IF v_unidad.sector_id IS NOT NULL AND v_new_grp.sector_id IS NOT NULL AND v_unidad.sector_id <> v_new_grp.sector_id THEN
        RAISE EXCEPTION 'Incompatibilidad de sector: la unidad pertenece a % y el grupo % corresponde a %.',
            COALESCE(v_unidad.sector_nombre, v_unidad.sector_codigo, 'otro sector'),
            v_new_grp.codigo,
            COALESCE(v_new_grp.sector_nombre, v_new_grp.sector_codigo, 'otro sector')
            USING ERRCODE = '22023';
    END IF;

    IF v_unidad.grupo_id IS NOT DISTINCT FROM p_nuevo_grupo_id THEN
        RAISE EXCEPTION 'La unidad ya tiene asignado el grupo %.', v_new_grp.codigo
            USING ERRCODE = '22023';
    END IF;

    -- Prevenir ubicaciones duplicadas en el grupo destino
    IF NULLIF(trim(COALESCE(v_unidad.numero_original, '')), '') IS NOT NULL THEN
        SELECT u.id
          INTO v_dup_id
          FROM public.unidades_funerarias u
         WHERE u.id <> p_unidad_id
           AND u.categoria_normalizada = v_unidad.categoria_normalizada
           AND u.grupo_id = p_nuevo_grupo_id
           AND lower(trim(COALESCE(u.numero_original, ''))) = lower(trim(v_unidad.numero_original))
           AND (v_unidad.sector_id IS NULL OR u.sector_id IS NULL OR u.sector_id = v_unidad.sector_id)
         LIMIT 1;

        IF v_dup_id IS NOT NULL THEN
            RAISE EXCEPTION 'Ubicación duplicada: ya existe otra unidad N° % registrada en el grupo % (%). Verificá la ubicación física antes de continuar.',
                v_unidad.numero_original, v_new_grp.codigo, v_new_grp.nombre
                USING ERRCODE = '23505';
        END IF;
    END IF;

    -- Obtener datos del grupo anterior y encuadre normativo anterior
    IF v_unidad.grupo_id IS NOT NULL THEN
        SELECT g.codigo, g.nombre
          INTO v_old_grp_codigo, v_old_grp_nombre
          FROM public.grupos_galerias g
         WHERE g.id = v_unidad.grupo_id;
    END IF;

    SELECT * INTO v_norm_anterior FROM public.obtener_normativa_unidad(p_unidad_id) LIMIT 1;

    -- Autorizar en la transacción actual el trigger anti-bypass y el contexto de auditoría
    PERFORM set_config('app.cambio_grupo_autorizado', 'true', true);
    PERFORM set_config(
        'app.audit_context',
        format(
            'asignar_grupo_unidad | Unidad N° %s (%s) | Grupo: %s -> %s | Motivo: %s',
            COALESCE(v_unidad.numero_original, 'S/N'),
            COALESCE(v_unidad.codigo_interno, v_unidad.id::TEXT),
            COALESCE(v_old_grp_codigo, 'SIN_GRUPO'),
            v_new_grp.codigo,
            v_motivo
        ),
        true
    );

    -- Actualizar ÚNICAMENTE grupo_id y updated_by (sin alterar titulares, fallecidos,
    -- ocupaciones, movimientos, fotos, código interno ni concesiones históricas)
    UPDATE public.unidades_funerarias
       SET grupo_id = p_nuevo_grupo_id,
           updated_by = v_uid
     WHERE id = p_unidad_id;

    -- Consultar encuadre normativo resultante y concesión vigente (solo diagnóstico)
    SELECT * INTO v_norm_nueva FROM public.obtener_normativa_unidad(p_unidad_id) LIMIT 1;

    SELECT c.*
      INTO v_conc
      FROM public.concesiones_alquileres c
     WHERE c.unidad_id = p_unidad_id
       AND c.es_vigente = TRUE
     ORDER BY c.created_at DESC
     LIMIT 1;

    IF v_norm_nueva.configurada IS NOT TRUE THEN
        v_req_rev_admin := TRUE;
        v_advertencias := v_advertencias || jsonb_build_array(
            format('El grupo %s aún no cuenta con una regla activa en Configuración Normativa; las operaciones ordinarias permanecerán bloqueadas hasta configurarlo.', v_new_grp.codigo)
        );
    END IF;

    IF v_conc.id IS NOT NULL THEN
        IF v_conc.regimen_normalizado = 'perpetuo' AND v_norm_nueva.regimen_normativo = 'temporario_municipal' THEN
            v_advertencias := v_advertencias || jsonb_build_array(
                'Concesión perpetua histórica conservada: el encuadre del grupo es Temporario municipal, pero la concesión histórica existente permanece en régimen Perpetuo sin conversión automática.'
            );
        END IF;

        IF v_norm_nueva.es_cooperativa IS TRUE AND (v_conc.regimen_normalizado = 'alquilado' OR v_conc.fecha_vencimiento IS NOT NULL) THEN
            v_req_rev_admin := TRUE;
            v_advertencias := v_advertencias || jsonb_build_array(
                'Incompatibilidad administrativa detectada: el Grupo 28 pertenece a la Cooperativa (no sujeto a alquiler municipal), pero la unidad conserva un registro histórico de alquiler/vencimiento. Se preservó intacto para revisión administrativa.'
            );
        END IF;

        IF v_conc.regimen_normalizado IN ('desconocido', 'otro', 'prestado') OR v_conc.fecha_vencimiento_valida IS FALSE THEN
            v_req_rev_admin := TRUE;
            v_advertencias := v_advertencias || jsonb_build_array(
                'La concesión histórica conserva observaciones administrativas previas (régimen desconocido/ambiguo o fecha inválida en origen) que requieren revisión independiente.'
            );
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'ok', TRUE,
        'unidad_id', p_unidad_id,
        'numero_original', v_unidad.numero_original,
        'codigo_interno', v_unidad.codigo_interno,
        'sector_nombre', COALESCE(v_unidad.sector_nombre, v_new_grp.sector_nombre),
        'grupo_anterior_id', v_unidad.grupo_id,
        'grupo_anterior_codigo', v_old_grp_codigo,
        'grupo_anterior_nombre', v_old_grp_nombre,
        'grupo_nuevo_id', v_new_grp.id,
        'grupo_nuevo_codigo', v_new_grp.codigo,
        'grupo_nuevo_nombre', v_new_grp.nombre,
        'motivo', v_motivo,
        'encuadre_anterior', jsonb_build_object(
            'configurada', COALESCE(v_norm_anterior.configurada, FALSE),
            'regimen_normativo', v_norm_anterior.regimen_normativo,
            'etiqueta_publica', v_norm_anterior.etiqueta_publica,
            'periodos_autorizados_anios', COALESCE(v_norm_anterior.periodos_autorizados_anios, '{}'::INTEGER[])
        ),
        'encuadre_nuevo', jsonb_build_object(
            'configurada', COALESCE(v_norm_nueva.configurada, FALSE),
            'regimen_normativo', v_norm_nueva.regimen_normativo,
            'etiqueta_publica', v_norm_nueva.etiqueta_publica,
            'periodos_autorizados_anios', COALESCE(v_norm_nueva.periodos_autorizados_anios, '{}'::INTEGER[]),
            'ordenanza_referencia', v_norm_nueva.ordenanza_referencia,
            'articulo_referencia', v_norm_nueva.articulo_referencia,
            'anio_vigencia', v_norm_nueva.anio_vigencia,
            'es_cooperativa', COALESCE(v_norm_nueva.es_cooperativa, FALSE),
            'permite_alta_municipal', COALESCE(v_norm_nueva.permite_alta_municipal, FALSE),
            'permite_renovacion_muni', COALESCE(v_norm_nueva.permite_renovacion_muni, FALSE)
        ),
        'requiere_revision_administrativa', v_req_rev_admin,
        'advertencias', v_advertencias
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. PERMISOS EXPLÍCITOS (SOLO authenticated; NUNCA PUBLIC ni anon)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.listar_configuracion_normativa(BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.listar_configuracion_normativa(BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.listar_grupos_con_normativa() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.listar_grupos_con_normativa() TO authenticated;

REVOKE ALL ON FUNCTION public.asignar_grupo_unidad(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.asignar_grupo_unidad(UUID, UUID, TEXT) TO authenticated;

-- Forzar recarga inmediata del schema cache de PostgREST
NOTIFY pgrst, 'reload schema';
