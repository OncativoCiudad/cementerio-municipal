-- ============================================================================
-- ETAPA 4.3 — FALLECIDOS Y MOVIMIENTOS DE RESTOS (MIGRACIÓN ADITIVA Y RPCs)
-- ============================================================================
-- Principios:
--   - 100% aditiva y no destructiva: 0 registros migrados modificados ni borrados.
--   - TODAS las funciones nuevas son SECURITY INVOKER: aplican el 100% de las
--     políticas RLS (con optimización InitPlan de v4.2.1) y triggers de auditoría.
--   - Operaciones atómicas ACID con bloqueo FOR UPDATE, orden determinístico de
--     bloqueos de unidades (anti-deadlock), control de capacidad sin inferir
--     capacidad_fisica, clave de idempotencia anti-doble clic/reintentos y
--     rectificación administrativa auditable (solo administrador, sin DELETE).
--   - Acceso revocado a PUBLIC y anon; habilitado exclusivamente a authenticated.
-- ============================================================================

-- 1. Ampliación aditiva de ENUM enum_tipo_movimiento (fuera de bloque explícito si se requiere)
ALTER TYPE public.enum_tipo_movimiento ADD VALUE IF NOT EXISTS 'ingreso_externo';
ALTER TYPE public.enum_tipo_movimiento ADD VALUE IF NOT EXISTS 'rectificacion';

-- 2. Columnas aditivas opcionales en fallecidos y movimientos_fallecidos
ALTER TABLE public.fallecidos
    ADD COLUMN IF NOT EXISTS fecha_nacimiento date NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_fallecidos_fechas_nac_def'
          AND conrelid = 'public.fallecidos'::regclass
    ) THEN
        ALTER TABLE public.fallecidos
            ADD CONSTRAINT chk_fallecidos_fechas_nac_def CHECK (
                fecha_nacimiento IS NULL OR fecha_defuncion IS NULL OR fecha_defuncion >= fecha_nacimiento
            );
    END IF;
END $$;

ALTER TABLE public.movimientos_fallecidos
    ADD COLUMN IF NOT EXISTS procedencia_externa text NULL,
    ADD COLUMN IF NOT EXISTS observaciones text NULL,
    ADD COLUMN IF NOT EXISTS movimiento_rectificado_id uuid NULL REFERENCES public.movimientos_fallecidos(id) ON DELETE RESTRICT,
    ADD COLUMN IF NOT EXISTS idempotency_key text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_movimientos_idempotency_key
    ON public.movimientos_fallecidos (idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_movimientos_rectificado_unico
    ON public.movimientos_fallecidos (movimiento_rectificado_id)
    WHERE movimiento_rectificado_id IS NOT NULL;

-- Actualizar restricción de reglas origen/destino para incluir ingreso_externo y rectificacion
ALTER TABLE public.movimientos_fallecidos
    DROP CONSTRAINT IF EXISTS chk_movimientos_reglas_origen_destino;

ALTER TABLE public.movimientos_fallecidos
    ADD CONSTRAINT chk_movimientos_reglas_origen_destino CHECK (
        (tipo_movimiento IN ('ingreso_inicial', 'ingreso_externo') AND unidad_origen_id IS NULL AND unidad_destino_id IS NOT NULL)
        OR (tipo_movimiento = 'traslado_interno' AND unidad_origen_id IS NOT NULL AND unidad_destino_id IS NOT NULL AND unidad_origen_id <> unidad_destino_id)
        OR (tipo_movimiento IN ('traslado_externo', 'exhumacion') AND unidad_origen_id IS NOT NULL AND unidad_destino_id IS NULL)
        OR (tipo_movimiento = 'reduccion' AND unidad_origen_id IS NOT NULL)
        OR (tipo_movimiento = 'rectificacion' AND movimiento_rectificado_id IS NOT NULL)
    );

-- Índice de apoyo para vinculación de inconsistencias ETL con fallecidos y unidades por origen
CREATE INDEX IF NOT EXISTS idx_inconsistencias_origen_planilla_fila
    ON public.importaciones_inconsistencias (origen_planilla, origen_fila);

-- ============================================================================
-- 3. PADRÓN PAGINADO DE FALLECIDOS (BÚSQUEDA SIN ACENTOS + FILTROS AND)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.buscar_padron_fallecidos_unaccent(
    p_termino TEXT DEFAULT NULL,
    p_sector_codigo TEXT DEFAULT NULL,
    p_grupo_codigo TEXT DEFAULT NULL,
    p_categoria TEXT DEFAULT NULL,
    p_situacion TEXT DEFAULT NULL,
    p_solo_revision BOOLEAN DEFAULT FALSE,
    p_order_by TEXT DEFAULT 'nombre_completo',
    p_ascending BOOLEAN DEFAULT TRUE,
    p_limit INTEGER DEFAULT 25,
    p_offset INTEGER DEFAULT 0
)
RETURNS TABLE (
    fallecido_id UUID,
    nombre_completo TEXT,
    texto_original_celda TEXT,
    dni TEXT,
    fecha_nacimiento DATE,
    fecha_defuncion DATE,
    fecha_defuncion_original TEXT,
    acta_folio TEXT,
    tipo_restos public.enum_tipo_restos,
    requiere_revision BOOLEAN,
    alojado_actualmente BOOLEAN,
    ocupacion_id UUID,
    fecha_ingreso DATE,
    fecha_ingreso_original TEXT,
    fecha_egreso DATE,
    motivo_egreso TEXT,
    unidad_id UUID,
    unidad_numero_original TEXT,
    unidad_codigo_interno TEXT,
    unidad_categoria public.enum_categoria_unidad,
    sector_codigo TEXT,
    sector_nombre TEXT,
    grupo_codigo TEXT,
    zona_original TEXT,
    calle_original TEXT,
    fila_original TEXT,
    nivel_planta TEXT,
    movimientos_count INTEGER,
    origen_planilla TEXT,
    origen_fila INTEGER,
    origen_columna TEXT,
    total_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_term TEXT := NULLIF(btrim(regexp_replace(public.unaccent(lower(COALESCE(p_termino, ''))), '[,.;]+', ' ', 'g')), '');
    v_tokens TEXT[] := NULL;
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_ord TEXT := COALESCE(p_order_by, 'nombre_completo');
    v_asc BOOLEAN := COALESCE(p_ascending, TRUE);
    v_sit TEXT := NULLIF(btrim(COALESCE(p_situacion, '')), '');
BEGIN
    IF v_term IS NOT NULL THEN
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
          AND (NULLIF(p_grupo_codigo, '') IS NULL OR b.grupo_codigo = p_grupo_codigo)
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
              OR NOT EXISTS (
                  SELECT 1
                  FROM unnest(v_tokens) AS tk
                  WHERE public.unaccent(lower(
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
                  )) NOT LIKE '%' || tk || '%'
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
        CASE WHEN v_ord = 'unidad_numero' AND v_asc THEN fl.unidad_numero_original END ASC NULLS LAST,
        CASE WHEN v_ord = 'unidad_numero' AND NOT v_asc THEN fl.unidad_numero_original END DESC NULLS LAST,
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

-- ============================================================================
-- 4. BÚSQUEDA DE POSIBLES COINCIDENCIAS ANTES DEL ALTA (SIN AUTO-FUSIÓN)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.buscar_posibles_coincidencias_fallecido(
    p_nombre TEXT DEFAULT NULL,
    p_dni TEXT DEFAULT NULL,
    p_limit INTEGER DEFAULT 8
)
RETURNS TABLE (
    fallecido_id UUID,
    nombre_completo TEXT,
    dni TEXT,
    fecha_defuncion DATE,
    alojado_actualmente BOOLEAN,
    unidad_numero_original TEXT,
    unidad_categoria public.enum_categoria_unidad,
    motivo_coincidencia TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_nom TEXT := NULLIF(public.unaccent(lower(btrim(COALESCE(p_nombre, '')))), '');
    v_dni TEXT := NULLIF(btrim(COALESCE(p_dni, '')), '');
    v_lim INTEGER := LEAST(GREATEST(COALESCE(p_limit, 8), 1), 25);
BEGIN
    IF v_nom IS NULL AND v_dni IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        f.id AS fallecido_id,
        f.nombre_completo,
        f.dni,
        f.fecha_defuncion,
        (o.id IS NOT NULL) AS alojado_actualmente,
        u.numero_original AS unidad_numero_original,
        u.categoria_normalizada AS unidad_categoria,
        CASE
            WHEN v_dni IS NOT NULL AND f.dni IS NOT NULL AND btrim(f.dni) = v_dni THEN 'DNI idéntico'
            ELSE 'Nombre similar'
        END AS motivo_coincidencia
    FROM public.fallecidos f
    LEFT JOIN public.ocupaciones_fallecidos o ON o.fallecido_id = f.id AND o.activa = TRUE
    LEFT JOIN public.unidades_funerarias u ON u.id = o.unidad_id
    WHERE (v_dni IS NOT NULL AND f.dni IS NOT NULL AND btrim(f.dni) = v_dni)
       OR (
           v_nom IS NOT NULL
           AND length(v_nom) >= 3
           AND (
               public.unaccent(lower(f.nombre_completo)) LIKE '%' || v_nom || '%'
               OR similarity(public.unaccent(lower(f.nombre_completo)), v_nom) >= 0.45
           )
       )
    ORDER BY
        (v_dni IS NOT NULL AND f.dni IS NOT NULL AND btrim(f.dni) = v_dni) DESC,
        similarity(public.unaccent(lower(f.nombre_completo)), COALESCE(v_nom, '')) DESC,
        f.id ASC
    LIMIT v_lim;
END;
$$;

-- ============================================================================
-- 5. VISTA PREVIA DE CAPACIDAD Y ESTADO DE UNA UNIDAD ANTES DE MOVIMIENTO
-- ============================================================================
CREATE OR REPLACE FUNCTION public.obtener_capacidad_unidad_preview(
    p_unidad_id UUID
)
RETURNS TABLE (
    unidad_id UUID,
    numero_original TEXT,
    codigo_interno TEXT,
    categoria_normalizada public.enum_categoria_unidad,
    sector_nombre TEXT,
    grupo_codigo TEXT,
    capacidad_fisica INTEGER,
    capacidad_verificada BOOLEAN,
    fallecidos_activos INTEGER,
    estado_disponibilidad public.enum_estado_disponibilidad,
    bloqueada_por_capacidad BOOLEAN,
    advertencia_capacidad TEXT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $$
DECLARE
    v_row RECORD;
    v_bloq BOOLEAN := FALSE;
    v_adv TEXT := NULL;
BEGIN
    SELECT
        v.unidad_id,
        v.numero_original,
        v.codigo_interno,
        v.categoria_normalizada,
        v.sector_nombre,
        v.grupo_codigo,
        v.capacidad_fisica,
        v.capacidad_verificada,
        v.fallecidos_activos,
        v.estado_disponibilidad
    INTO v_row
    FROM public.v_unidades_resumen_ocupacion v
    WHERE v.unidad_id = p_unidad_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'La unidad funeraria indicada no existe o no es accesible.' USING ERRCODE = '23503';
    END IF;

    IF v_row.capacidad_fisica IS NOT NULL AND v_row.capacidad_verificada IS TRUE THEN
        IF v_row.fallecidos_activos >= v_row.capacidad_fisica THEN
            v_bloq := TRUE;
            v_adv := format(
                'Capacidad física verificada completa (%s ocupados de %s). No se permite ingresar otro fallecido.',
                v_row.fallecidos_activos, v_row.capacidad_fisica
            );
        END IF;
    ELSIF v_row.capacidad_fisica IS NULL THEN
        v_adv := format(
            'Capacidad física desconocida (actualmente %s fallecidos alojados). Verificá disponibilidad física en el cementerio antes de confirmar; el sistema no infiere capacidad automáticamente.',
            v_row.fallecidos_activos
        );
    ELSE
        v_adv := format(
            'Capacidad física registrada (%s) aún no verificada (actualmente %s alojados). Confirmá disponibilidad física en campo.',
            v_row.capacidad_fisica, v_row.fallecidos_activos
        );
    END IF;

    RETURN QUERY SELECT
        v_row.unidad_id,
        v_row.numero_original,
        v_row.codigo_interno,
        v_row.categoria_normalizada,
        v_row.sector_nombre,
        v_row.grupo_codigo,
        v_row.capacidad_fisica,
        v_row.capacidad_verificada,
        v_row.fallecidos_activos,
        v_row.estado_disponibilidad,
        v_bloq,
        v_adv;
END;
$$;

-- ============================================================================
-- 6. REGISTRO ATÓMICO DE MOVIMIENTO DE RESTOS (SECURITY INVOKER + RLS + ACID)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.registrar_movimiento_fallecido_v2(
    p_fallecido_id UUID,
    p_tipo_movimiento public.enum_tipo_movimiento,
    p_unidad_origen_id UUID DEFAULT NULL,
    p_unidad_destino_id UUID DEFAULT NULL,
    p_motivo TEXT DEFAULT NULL,
    p_destino_externo TEXT DEFAULT NULL,
    p_procedencia_externa TEXT DEFAULT NULL,
    p_ordenanza_autorizacion TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_fecha_movimiento TIMESTAMPTZ DEFAULT now(),
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    movimiento_id UUID,
    ocupacion_origen_id UUID,
    ocupacion_destino_id UUID,
    advertencia_capacidad TEXT,
    ya_registrado BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_motivo TEXT := NULLIF(btrim(COALESCE(p_motivo, '')), '');
    v_dest_ext TEXT := NULLIF(btrim(COALESCE(p_destino_externo, '')), '');
    v_proc_ext TEXT := NULLIF(btrim(COALESCE(p_procedencia_externa, '')), '');
    v_ord_aut TEXT := NULLIF(btrim(COALESCE(p_ordenanza_autorizacion, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_fecha TIMESTAMPTZ := COALESCE(p_fecha_movimiento, now());
    v_existing RECORD;
    v_ocup_act RECORD;
    v_ocup_origen_id UUID := NULL;
    v_ocup_destino_id UUID := NULL;
    v_mov_id UUID;
    v_cap INTEGER;
    v_cap_ver BOOLEAN;
    v_ocup_cnt INTEGER;
    v_adv TEXT := NULL;
    v_lock_id UUID;
BEGIN
    -- Autorización explícita (refuerza las políticas RLS)
    IF NOT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador u Operador activo puede registrar movimientos de restos.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN
        v_uid := auth.uid();
    EXCEPTION WHEN OTHERS THEN
        v_uid := NULL;
    END;

    IF p_fallecido_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar un fallecido válido.' USING ERRCODE = '22023';
    END IF;

    IF p_tipo_movimiento = 'rectificacion' THEN
        RAISE EXCEPTION 'Para rectificar un movimiento utilice la operación autorizada de rectificación (solo Administrador).'
            USING ERRCODE = '22023';
    END IF;

    IF v_motivo IS NULL THEN
        RAISE EXCEPTION 'El motivo del movimiento es obligatorio.' USING ERRCODE = '22023';
    END IF;

    -- Bloquear registro de fallecido para serializar operaciones concurrentes sobre la misma persona
    PERFORM 1 FROM public.fallecidos f WHERE f.id = p_fallecido_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'El fallecido indicado no existe o no es accesible.' USING ERRCODE = '23503';
    END IF;

    -- Protección anti-doble clic / reintentos mediante idempotency_key
    IF v_idem IS NOT NULL THEN
        SELECT m.id, m.ocupacion_origen_id, m.ocupacion_destino_id
          INTO v_existing
          FROM public.movimientos_fallecidos m
         WHERE m.idempotency_key = v_idem
           AND m.fallecido_id = p_fallecido_id;
        IF FOUND THEN
            RETURN QUERY SELECT v_existing.id, v_existing.ocupacion_origen_id, v_existing.ocupacion_destino_id, NULL::TEXT, TRUE;
            RETURN;
        END IF;
    END IF;

    -- Bloquear unidades involucradas en orden determinístico por UUID para evitar deadlocks concurrentes
    FOR v_lock_id IN
        SELECT DISTINCT uid_val
        FROM (VALUES (p_unidad_origen_id), (p_unidad_destino_id)) AS t(uid_val)
        WHERE uid_val IS NOT NULL
        ORDER BY uid_val ASC
    LOOP
        PERFORM 1 FROM public.unidades_funerarias u WHERE u.id = v_lock_id FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'La unidad funeraria % no existe o no es accesible.', v_lock_id USING ERRCODE = '23503';
        END IF;
    END LOOP;

    -- Consultar ocupación activa actual del fallecido (si existe)
    SELECT o.id, o.unidad_id, o.fecha_ingreso
      INTO v_ocup_act
      FROM public.ocupaciones_fallecidos o
     WHERE o.fallecido_id = p_fallecido_id
       AND o.activa = TRUE
       FOR UPDATE;

    -- Helper inline de advertencia de capacidad sobre unidad destino (sin modificar ni inferir capacidad_fisica)
    IF p_unidad_destino_id IS NOT NULL AND (p_unidad_origen_id IS NULL OR p_unidad_destino_id <> p_unidad_origen_id) THEN
        SELECT u.capacidad_fisica, u.capacidad_verificada
          INTO v_cap, v_cap_ver
          FROM public.unidades_funerarias u
         WHERE u.id = p_unidad_destino_id;

        SELECT COUNT(*)::INTEGER
          INTO v_ocup_cnt
          FROM public.ocupaciones_fallecidos o
         WHERE o.unidad_id = p_unidad_destino_id
           AND o.activa = TRUE;

        IF v_cap IS NOT NULL AND v_cap_ver IS TRUE THEN
            IF v_ocup_cnt >= v_cap THEN
                RAISE EXCEPTION 'Capacidad física verificada excedida en la unidad destino (% ocupados de % permitidos).',
                    v_ocup_cnt, v_cap
                    USING ERRCODE = '23514';
            END IF;
        ELSIF v_cap IS NULL THEN
            v_adv := format('Capacidad física desconocida en la unidad destino (%s fallecidos alojados antes del movimiento).', v_ocup_cnt);
        ELSE
            v_adv := format('Capacidad física registrada (%s) no verificada en la unidad destino (%s alojados antes del movimiento).', v_cap, v_ocup_cnt);
        END IF;
    END IF;

    -- Reglas específicas por tipo de movimiento
    IF p_tipo_movimiento IN ('ingreso_inicial', 'ingreso_externo') THEN
        IF p_unidad_origen_id IS NOT NULL OR p_unidad_destino_id IS NULL THEN
            RAISE EXCEPTION 'Una inhumación o ingreso externo requiere unidad de destino válida y sin unidad de origen.'
                USING ERRCODE = '22023';
        END IF;
        IF p_tipo_movimiento = 'ingreso_externo' AND v_proc_ext IS NULL THEN
            RAISE EXCEPTION 'Para registrar un ingreso proveniente de otro cementerio debe indicar la procedencia externa.'
                USING ERRCODE = '22023';
        END IF;
        IF v_ocup_act.id IS NOT NULL THEN
            RAISE EXCEPTION 'El fallecido ya posee una ocupación activa en otra unidad; utilice Traslado interno o Reducción.'
                USING ERRCODE = '23505';
        END IF;

        INSERT INTO public.ocupaciones_fallecidos (
            fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
        ) VALUES (
            p_fallecido_id,
            p_unidad_destino_id,
            v_fecha::date,
            TRUE,
            COALESCE(v_obs, v_motivo)
        )
        RETURNING id INTO v_ocup_destino_id;

    ELSIF p_tipo_movimiento = 'traslado_interno' THEN
        IF p_unidad_origen_id IS NULL OR p_unidad_destino_id IS NULL THEN
            RAISE EXCEPTION 'Un traslado interno requiere unidad de origen y unidad de destino válidas.'
                USING ERRCODE = '22023';
        END IF;
        IF p_unidad_origen_id = p_unidad_destino_id THEN
            RAISE EXCEPTION 'La unidad de destino no puede ser la misma que la unidad de origen.'
                USING ERRCODE = '22023';
        END IF;
        IF v_ocup_act.id IS NULL OR v_ocup_act.unidad_id <> p_unidad_origen_id THEN
            RAISE EXCEPTION 'El fallecido no registra una ocupación activa en la unidad de origen indicada.'
                USING ERRCODE = '23514';
        END IF;
        IF v_ocup_act.fecha_ingreso IS NOT NULL AND v_fecha::date < v_ocup_act.fecha_ingreso THEN
            RAISE EXCEPTION 'La fecha del traslado (%) no puede ser anterior a la fecha de ingreso actual (%).',
                v_fecha::date, v_ocup_act.fecha_ingreso
                USING ERRCODE = '23514';
        END IF;

        v_ocup_origen_id := v_ocup_act.id;

        UPDATE public.ocupaciones_fallecidos
           SET activa = FALSE,
               fecha_egreso = v_fecha::date,
               motivo_egreso = 'Traslado interno: ' || v_motivo
         WHERE id = v_ocup_origen_id;

        INSERT INTO public.ocupaciones_fallecidos (
            fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
        ) VALUES (
            p_fallecido_id,
            p_unidad_destino_id,
            v_fecha::date,
            TRUE,
            COALESCE(v_obs, v_motivo)
        )
        RETURNING id INTO v_ocup_destino_id;

    ELSIF p_tipo_movimiento IN ('exhumacion', 'traslado_externo') THEN
        IF p_unidad_origen_id IS NULL OR p_unidad_destino_id IS NOT NULL THEN
            RAISE EXCEPTION 'Una exhumación o traslado externo requiere unidad de origen y no debe llevar unidad destino interna.'
                USING ERRCODE = '22023';
        END IF;
        IF p_tipo_movimiento = 'traslado_externo' AND v_dest_ext IS NULL THEN
            RAISE EXCEPTION 'Para registrar un traslado hacia otro cementerio debe indicar el destino externo.'
                USING ERRCODE = '22023';
        END IF;
        IF v_ocup_act.id IS NULL OR v_ocup_act.unidad_id <> p_unidad_origen_id THEN
            RAISE EXCEPTION 'El fallecido no registra una ocupación activa en la unidad de origen indicada.'
                USING ERRCODE = '23514';
        END IF;
        IF v_ocup_act.fecha_ingreso IS NOT NULL AND v_fecha::date < v_ocup_act.fecha_ingreso THEN
            RAISE EXCEPTION 'La fecha de egreso (%) no puede ser anterior a la fecha de ingreso actual (%).',
                v_fecha::date, v_ocup_act.fecha_ingreso
                USING ERRCODE = '23514';
        END IF;

        v_ocup_origen_id := v_ocup_act.id;

        UPDATE public.ocupaciones_fallecidos
           SET activa = FALSE,
               fecha_egreso = v_fecha::date,
               motivo_egreso = CASE
                   WHEN p_tipo_movimiento = 'traslado_externo'
                   THEN 'Traslado externo (' || v_dest_ext || '): ' || v_motivo
                   ELSE 'Exhumación: ' || v_motivo
               END
         WHERE id = v_ocup_origen_id;

    ELSIF p_tipo_movimiento = 'reduccion' THEN
        IF p_unidad_origen_id IS NULL THEN
            RAISE EXCEPTION 'Una reducción requiere indicar la unidad actual del fallecido.'
                USING ERRCODE = '22023';
        END IF;
        IF v_ocup_act.id IS NULL OR v_ocup_act.unidad_id <> p_unidad_origen_id THEN
            RAISE EXCEPTION 'El fallecido no registra una ocupación activa en la unidad indicada.'
                USING ERRCODE = '23514';
        END IF;

        v_ocup_origen_id := v_ocup_act.id;

        UPDATE public.fallecidos
           SET tipo_restos = 'reducido'
         WHERE id = p_fallecido_id;

        IF p_unidad_destino_id IS NOT NULL AND p_unidad_destino_id <> p_unidad_origen_id THEN
            IF v_ocup_act.fecha_ingreso IS NOT NULL AND v_fecha::date < v_ocup_act.fecha_ingreso THEN
                RAISE EXCEPTION 'La fecha de la reducción/reubicación (%) no puede ser anterior a la fecha de ingreso actual (%).',
                    v_fecha::date, v_ocup_act.fecha_ingreso
                    USING ERRCODE = '23514';
            END IF;

            UPDATE public.ocupaciones_fallecidos
               SET activa = FALSE,
                   fecha_egreso = v_fecha::date,
                   motivo_egreso = 'Reducción con reubicación: ' || v_motivo
             WHERE id = v_ocup_origen_id;

            INSERT INTO public.ocupaciones_fallecidos (
                fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
            ) VALUES (
                p_fallecido_id,
                p_unidad_destino_id,
                v_fecha::date,
                TRUE,
                COALESCE(v_obs, v_motivo)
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
        procedencia_externa,
        fecha_movimiento,
        ordenanza_autorizacion,
        motivo_observacion,
        observaciones,
        operador_id,
        ocupacion_origen_id,
        ocupacion_destino_id,
        idempotency_key
    ) VALUES (
        p_fallecido_id,
        p_tipo_movimiento,
        p_unidad_origen_id,
        p_unidad_destino_id,
        v_dest_ext,
        v_proc_ext,
        v_fecha,
        v_ord_aut,
        v_motivo,
        v_obs,
        v_uid,
        v_ocup_origen_id,
        v_ocup_destino_id,
        v_idem
    )
    RETURNING id INTO v_mov_id;

    RETURN QUERY SELECT v_mov_id, v_ocup_origen_id, v_ocup_destino_id, v_adv, FALSE;
END;
$$;

-- ============================================================================
-- 7. ALTA ATÓMICA DE FALLECIDO CON INHUMACIÓN / INGRESO INICIAL OPCIONAL
-- ============================================================================
CREATE OR REPLACE FUNCTION public.crear_fallecido_con_inhumacion(
    p_nombre_completo TEXT,
    p_dni TEXT DEFAULT NULL,
    p_fecha_nacimiento DATE DEFAULT NULL,
    p_fecha_defuncion DATE DEFAULT NULL,
    p_acta_folio TEXT DEFAULT NULL,
    p_tipo_restos public.enum_tipo_restos DEFAULT 'desconocido',
    p_observaciones TEXT DEFAULT NULL,
    p_unidad_destino_id UUID DEFAULT NULL,
    p_tipo_ingreso public.enum_tipo_movimiento DEFAULT 'ingreso_inicial',
    p_fecha_inhumacion DATE DEFAULT NULL,
    p_procedencia_externa TEXT DEFAULT NULL,
    p_ordenanza_autorizacion TEXT DEFAULT NULL,
    p_motivo_ingreso TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    fallecido_id UUID,
    ocupacion_id UUID,
    movimiento_id UUID,
    advertencia_capacidad TEXT
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_nombre TEXT := NULLIF(btrim(COALESCE(p_nombre_completo, '')), '');
    v_dni TEXT := NULLIF(btrim(COALESCE(p_dni, '')), '');
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_existing RECORD;
    v_fallecido_id UUID;
    v_mov_rec RECORD;
    v_fecha_mov TIMESTAMPTZ;
    v_motivo TEXT;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador u Operador activo puede dar de alta fallecidos.'
            USING ERRCODE = '42501';
    END IF;

    -- Protección idempotente temprana anti-doble clic / reintentos de red
    IF v_idem IS NOT NULL THEN
        SELECT m.fallecido_id, m.ocupacion_destino_id, m.id AS movimiento_id
          INTO v_existing
          FROM public.movimientos_fallecidos m
         WHERE m.idempotency_key = v_idem;
        IF FOUND THEN
            RETURN QUERY SELECT v_existing.fallecido_id, v_existing.ocupacion_destino_id, v_existing.movimiento_id, NULL::TEXT;
            RETURN;
        END IF;
    END IF;

    IF v_nombre IS NULL THEN
        RAISE EXCEPTION 'El nombre y apellido del fallecido es obligatorio.' USING ERRCODE = '22023';
    END IF;

    IF p_fecha_nacimiento IS NOT NULL AND p_fecha_defuncion IS NOT NULL AND p_fecha_defuncion < p_fecha_nacimiento THEN
        RAISE EXCEPTION 'La fecha de fallecimiento no puede ser anterior a la fecha de nacimiento.' USING ERRCODE = '22023';
    END IF;

    -- Regla obligatoria de unidad destino vs registro excepcional sin ubicación asignada
    IF p_unidad_destino_id IS NULL THEN
        IF p_tipo_ingreso IS NOT NULL THEN
            RAISE EXCEPTION 'Para registrar una inhumación inicial o un ingreso desde otro cementerio debe seleccionar una unidad funeraria de destino.'
                USING ERRCODE = '22023';
        END IF;
        IF NULLIF(btrim(COALESCE(p_motivo_ingreso, '')), '') IS NULL THEN
            RAISE EXCEPTION 'El registro excepcional sin ubicación asignada requiere indicar un motivo administrativo obligatorio.'
                USING ERRCODE = '22023';
        END IF;
    ELSE
        IF p_tipo_ingreso IS NULL OR p_tipo_ingreso NOT IN ('ingreso_inicial', 'ingreso_externo') THEN
            RAISE EXCEPTION 'El tipo de ingreso inicial con unidad destino debe ser ingreso_inicial o ingreso_externo.'
                USING ERRCODE = '22023';
        END IF;
        IF p_tipo_ingreso = 'ingreso_externo' AND NULLIF(btrim(COALESCE(p_procedencia_externa, '')), '') IS NULL THEN
            RAISE EXCEPTION 'Para registrar un ingreso proveniente de otro cementerio debe indicar la procedencia externa.'
                USING ERRCODE = '22023';
        END IF;
        IF p_fecha_defuncion IS NOT NULL AND p_fecha_inhumacion IS NOT NULL AND p_fecha_inhumacion < p_fecha_defuncion THEN
            RAISE EXCEPTION 'La fecha de inhumación/ingreso (%) no puede ser anterior a la fecha de fallecimiento (%).',
                p_fecha_inhumacion, p_fecha_defuncion
                USING ERRCODE = '22023';
        END IF;
    END IF;

    IF v_dni IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.fallecidos f WHERE btrim(f.dni) = v_dni
    ) THEN
        RAISE EXCEPTION 'Ya existe un fallecido registrado con el DNI %. Verificá el registro existente en lugar de duplicarlo.', v_dni
            USING ERRCODE = '23505';
    END IF;

    INSERT INTO public.fallecidos (
        nombre_completo,
        dni,
        fecha_nacimiento,
        fecha_defuncion,
        acta_folio,
        tipo_restos,
        observaciones
    ) VALUES (
        v_nombre,
        v_dni,
        p_fecha_nacimiento,
        p_fecha_defuncion,
        NULLIF(btrim(COALESCE(p_acta_folio, '')), ''),
        COALESCE(p_tipo_restos, 'desconocido'),
        CASE
            WHEN p_unidad_destino_id IS NULL THEN
                trim(both E' \n' FROM concat_ws(
                    E'\n',
                    NULLIF(btrim(COALESCE(p_observaciones, '')), ''),
                    '[Registro excepcional sin ubicación asignada — Motivo: ' || btrim(p_motivo_ingreso) || ']'
                ))
            ELSE
                NULLIF(btrim(COALESCE(p_observaciones, '')), '')
        END
    )
    RETURNING id INTO v_fallecido_id;

    -- Si se indicó unidad destino, registrar inhumación / ingreso en la misma transacción ACID
    IF p_unidad_destino_id IS NOT NULL THEN
        v_fecha_mov := COALESCE(p_fecha_inhumacion::timestamptz, now());
        v_motivo := COALESCE(
            NULLIF(btrim(COALESCE(p_motivo_ingreso, '')), ''),
            CASE WHEN p_tipo_ingreso = 'ingreso_externo' THEN 'Ingreso de restos desde otro cementerio' ELSE 'Inhumación inicial' END
        );

        SELECT m.movimiento_id, m.ocupacion_destino_id, m.advertencia_capacidad
          INTO v_mov_rec
          FROM public.registrar_movimiento_fallecido_v2(
              p_fallecido_id := v_fallecido_id,
              p_tipo_movimiento := p_tipo_ingreso,
              p_unidad_origen_id := NULL,
              p_unidad_destino_id := p_unidad_destino_id,
              p_motivo := v_motivo,
              p_destino_externo := NULL,
              p_procedencia_externa := p_procedencia_externa,
              p_ordenanza_autorizacion := p_ordenanza_autorizacion,
              p_observaciones := p_observaciones,
              p_fecha_movimiento := v_fecha_mov,
              p_idempotency_key := p_idempotency_key
          ) m;

        RETURN QUERY SELECT v_fallecido_id, v_mov_rec.ocupacion_destino_id, v_mov_rec.movimiento_id, v_mov_rec.advertencia_capacidad;
        RETURN;
    END IF;

    RETURN QUERY SELECT v_fallecido_id, NULL::UUID, NULL::UUID, NULL::TEXT;
END;
$$;

-- ============================================================================
-- 8. RECTIFICACIÓN AUTORIZADA Y AUDITABLE DE MOVIMIENTO (SOLO ADMINISTRADOR)
-- ============================================================================
-- Nunca elimina ni sobrescribe registros históricos; inserta un asiento
-- compensatorio 'rectificacion' vinculado a movimiento_rectificado_id y
-- restituye atómicamente el estado de ocupación previo.
CREATE OR REPLACE FUNCTION public.rectificar_movimiento_fallecido(
    p_movimiento_id UUID,
    p_motivo_rectificacion TEXT,
    p_ordenanza_autorizacion TEXT DEFAULT NULL,
    p_observaciones TEXT DEFAULT NULL,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS TABLE (
    rectificacion_movimiento_id UUID,
    ocupacion_cerrada_id UUID,
    ocupacion_restaurada_id UUID,
    advertencia_capacidad TEXT
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
AS $$
DECLARE
    v_uid UUID;
    v_motivo TEXT := NULLIF(btrim(COALESCE(p_motivo_rectificacion, '')), '');
    v_ord_aut TEXT := NULLIF(btrim(COALESCE(p_ordenanza_autorizacion, '')), '');
    v_obs TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_idem TEXT := NULLIF(btrim(COALESCE(p_idempotency_key, '')), '');
    v_mov RECORD;
    v_latest_id UUID;
    v_ocup_cerrada UUID := NULL;
    v_ocup_restaurada UUID := NULL;
    v_rect_id UUID;
    v_cap INTEGER;
    v_cap_ver BOOLEAN;
    v_ocup_cnt INTEGER;
    v_adv TEXT := NULL;
    v_existing RECORD;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[]) THEN
        RAISE EXCEPTION 'Permiso denegado: solo un Administrador activo puede rectificar movimientos.'
            USING ERRCODE = '42501';
    END IF;

    BEGIN
        v_uid := auth.uid();
    EXCEPTION WHEN OTHERS THEN
        v_uid := NULL;
    END;

    IF p_movimiento_id IS NULL THEN
        RAISE EXCEPTION 'Debe indicar el movimiento a rectificar.' USING ERRCODE = '22023';
    END IF;

    IF v_motivo IS NULL THEN
        RAISE EXCEPTION 'Debe ingresar el motivo de la rectificación administrativa.' USING ERRCODE = '22023';
    END IF;

    -- Idempotencia
    IF v_idem IS NOT NULL THEN
        SELECT m.id, m.ocupacion_origen_id, m.ocupacion_destino_id
          INTO v_existing
          FROM public.movimientos_fallecidos m
         WHERE m.idempotency_key = v_idem
           AND m.tipo_movimiento = 'rectificacion';
        IF FOUND THEN
            RETURN QUERY SELECT v_existing.id, v_existing.ocupacion_origen_id, v_existing.ocupacion_destino_id, NULL::TEXT;
            RETURN;
        END IF;
    END IF;

    SELECT * INTO v_mov FROM public.movimientos_fallecidos WHERE id = p_movimiento_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'El movimiento indicado no existe.' USING ERRCODE = '23503';
    END IF;

    -- Bloquear fallecido para serializar contra otros movimientos
    PERFORM 1 FROM public.fallecidos WHERE id = v_mov.fallecido_id FOR UPDATE;

    IF v_mov.tipo_movimiento = 'rectificacion' THEN
        RAISE EXCEPTION 'No se puede rectificar un asiento que ya es una rectificación.' USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.movimientos_fallecidos WHERE movimiento_rectificado_id = p_movimiento_id
    ) THEN
        RAISE EXCEPTION 'Este movimiento ya fue rectificado anteriormente.' USING ERRCODE = '23505';
    END IF;

    -- Garantizar que se rectifica únicamente el último movimiento efectivo del fallecido (evita corromper cadenas intermedias)
    SELECT m.id
      INTO v_latest_id
      FROM public.movimientos_fallecidos m
     WHERE m.fallecido_id = v_mov.fallecido_id
       AND m.tipo_movimiento <> 'rectificacion'
       AND NOT EXISTS (
           SELECT 1 FROM public.movimientos_fallecidos r WHERE r.movimiento_rectificado_id = m.id
       )
     ORDER BY m.fecha_movimiento DESC, m.created_at DESC
     LIMIT 1;

    IF v_latest_id IS DISTINCT FROM p_movimiento_id THEN
        RAISE EXCEPTION 'Solo se puede rectificar el último movimiento vigente del fallecido para preservar la consistencia cronológica.'
            USING ERRCODE = '23514';
    END IF;

    -- 1. Si el movimiento había creado una ocupación destino activa distinta a la origen, cerrarla conservando historial
    IF v_mov.ocupacion_destino_id IS NOT NULL
       AND (v_mov.ocupacion_origen_id IS NULL OR v_mov.ocupacion_destino_id <> v_mov.ocupacion_origen_id) THEN
        UPDATE public.ocupaciones_fallecidos
           SET activa = FALSE,
               fecha_egreso = GREATEST(COALESCE(fecha_ingreso, CURRENT_DATE), CURRENT_DATE),
               motivo_egreso = 'Rectificación administrativa: ' || v_motivo
         WHERE id = v_mov.ocupacion_destino_id
           AND activa = TRUE
        RETURNING id INTO v_ocup_cerrada;
    END IF;

    -- 2. Si el movimiento había cerrado una ocupación en unidad_origen_id, restituir ocupación activa en unidad_origen_id
    IF v_mov.unidad_origen_id IS NOT NULL
       AND v_mov.tipo_movimiento IN ('traslado_interno', 'exhumacion', 'traslado_externo', 'reduccion')
       AND (v_mov.tipo_movimiento <> 'reduccion' OR (v_mov.unidad_destino_id IS NOT NULL AND v_mov.unidad_destino_id <> v_mov.unidad_origen_id)) THEN
        -- Bloquear unidad a restituir y revisar capacidad
        SELECT u.capacidad_fisica, u.capacidad_verificada
          INTO v_cap, v_cap_ver
          FROM public.unidades_funerarias u
         WHERE u.id = v_mov.unidad_origen_id
           FOR UPDATE;

        SELECT COUNT(*)::INTEGER
          INTO v_ocup_cnt
          FROM public.ocupaciones_fallecidos o
         WHERE o.unidad_id = v_mov.unidad_origen_id
           AND o.activa = TRUE;

        IF v_cap IS NOT NULL AND v_cap_ver IS TRUE AND v_ocup_cnt >= v_cap THEN
            RAISE EXCEPTION 'No se puede restituir la ocupación en la unidad origen porque su capacidad física verificada está completa (% de %).',
                v_ocup_cnt, v_cap
                USING ERRCODE = '23514';
        ELSIF v_cap IS NULL THEN
            v_adv := format('Restitución efectuada en unidad con capacidad física desconocida (%s alojados previos).', v_ocup_cnt);
        END IF;

        INSERT INTO public.ocupaciones_fallecidos (
            fallecido_id, unidad_id, fecha_ingreso, activa, observaciones
        ) VALUES (
            v_mov.fallecido_id,
            v_mov.unidad_origen_id,
            CURRENT_DATE,
            TRUE,
            'Restitución por rectificación de movimiento ' || v_mov.id::text || ': ' || v_motivo
        )
        RETURNING id INTO v_ocup_restaurada;
    END IF;

    -- 3. Registrar asiento compensatorio inmutable en movimientos_fallecidos
    INSERT INTO public.movimientos_fallecidos (
        fallecido_id,
        tipo_movimiento,
        unidad_origen_id,
        unidad_destino_id,
        fecha_movimiento,
        ordenanza_autorizacion,
        motivo_observacion,
        observaciones,
        operador_id,
        ocupacion_origen_id,
        ocupacion_destino_id,
        movimiento_rectificado_id,
        idempotency_key
    ) VALUES (
        v_mov.fallecido_id,
        'rectificacion',
        v_mov.unidad_destino_id,
        v_mov.unidad_origen_id,
        now(),
        v_ord_aut,
        'Rectificación de ' || v_mov.tipo_movimiento::text || ': ' || v_motivo,
        v_obs,
        v_uid,
        v_ocup_cerrada,
        v_ocup_restaurada,
        p_movimiento_id,
        v_idem
    )
    RETURNING id INTO v_rect_id;

    RETURN QUERY SELECT v_rect_id, v_ocup_cerrada, v_ocup_restaurada, v_adv;
END;
$$;

-- ============================================================================
-- 9. PERMISOS ESTRICTOS: REVOCAR PUBLIC/anon, HABILITAR SOLO authenticated
-- ============================================================================
REVOKE ALL ON FUNCTION public.buscar_padron_fallecidos_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_padron_fallecidos_unaccent(TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_posibles_coincidencias_fallecido(TEXT, TEXT, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_posibles_coincidencias_fallecido(TEXT, TEXT, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_capacidad_unidad_preview(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_capacidad_unidad_preview(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.registrar_movimiento_fallecido_v2(UUID, public.enum_tipo_movimiento, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.registrar_movimiento_fallecido_v2(UUID, public.enum_tipo_movimiento, UUID, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.crear_fallecido_con_inhumacion(TEXT, TEXT, DATE, DATE, TEXT, public.enum_tipo_restos, TEXT, UUID, public.enum_tipo_movimiento, DATE, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.crear_fallecido_con_inhumacion(TEXT, TEXT, DATE, DATE, TEXT, public.enum_tipo_restos, TEXT, UUID, public.enum_tipo_movimiento, DATE, TEXT, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.rectificar_movimiento_fallecido(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rectificar_movimiento_fallecido(UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;
