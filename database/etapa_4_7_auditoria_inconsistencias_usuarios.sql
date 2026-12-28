-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — ETAPA 4.7
-- AUDITORÍA DE OPERACIONES, REVISIÓN DE INCONSISTENCIAS Y GESTIÓN DE USUARIOS
-- ============================================================================
-- Reglas garantizadas:
--   1. No modifica ni elimina ninguno de los 26.943 eventos históricos de
--      auditoría ni las 539 inconsistencias migradas ni usuarios reales.
--   2. Historial inmutable `public.inconsistencias_historial` (19.ª tabla con
--      RLS InitPlan y trigger de auditoría).
--   3. Bloqueo de DELETE en `importaciones_inconsistencias` y `usuarios_perfiles`
--      + triggers anti-bypass que impiden eludir los flujos controlados.
--   4. Protección concurrente (FOR UPDATE + trigger) del último administrador activo.
--   5. Verificación real de condiciones corregibles antes de aceptar resolución
--      como `dato_corregido` (ej. `foto_faltante` sigue sin foto -> rechaza,
--      salvo `cierre_excepcional` explícito y justificado).
--   6. Todas las nuevas RPCs revocadas a PUBLIC/anon y otorgadas solo a
--      authenticated, con validación estricta de rol en PostgreSQL.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ÍNDICES DE RENDIMIENTO PARA AUDITORÍA E INCONSISTENCIAS
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_auditoria_fecha_id
    ON public.auditoria_operaciones (fecha_hora DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_auditoria_tabla_op_fecha
    ON public.auditoria_operaciones (tabla_afectada, operacion, fecha_hora DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_inconsistencias_estado_planilla_tipo
    ON public.importaciones_inconsistencias (estado_revision, origen_planilla, tipo_inconsistencia);

-- ----------------------------------------------------------------------------
-- 2. COLUMNAS ADITIVAS EN `importaciones_inconsistencias` + HISTORIAL INMUTABLE
-- ----------------------------------------------------------------------------
ALTER TABLE public.importaciones_inconsistencias
    ADD COLUMN IF NOT EXISTS tipo_resolucion TEXT,
    ADD COLUMN IF NOT EXISTS accion_realizada TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_inconsistencias_tipo_resolucion'
          AND conrelid = 'public.importaciones_inconsistencias'::regclass
    ) THEN
        ALTER TABLE public.importaciones_inconsistencias
            ADD CONSTRAINT chk_inconsistencias_tipo_resolucion
            CHECK (
                tipo_resolucion IS NULL
                OR tipo_resolucion IN (
                    'dato_corregido',
                    'verificado_correcto',
                    'duplicado_comprobado',
                    'no_aplicable',
                    'cierre_excepcional'
                )
            );
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.inconsistencias_historial (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    inconsistencia_id UUID NOT NULL REFERENCES public.importaciones_inconsistencias(id) ON DELETE RESTRICT,
    estado_anterior   public.enum_estado_revision,
    estado_nuevo      public.enum_estado_revision NOT NULL,
    tipo_resolucion   TEXT,
    motivo            TEXT NOT NULL,
    accion_realizada  TEXT,
    observaciones     TEXT,
    usuario_id        UUID REFERENCES public.usuarios_perfiles(id),
    usuario_email     TEXT,
    usuario_rol       TEXT,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_inconsistencias_historial_inc_fecha
    ON public.inconsistencias_historial (inconsistencia_id, created_at DESC);

ALTER TABLE public.inconsistencias_historial ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.inconsistencias_historial FROM PUBLIC, anon;
GRANT SELECT, INSERT ON TABLE public.inconsistencias_historial TO authenticated;

DROP POLICY IF EXISTS pol_inc_hist_select ON public.inconsistencias_historial;
CREATE POLICY pol_inc_hist_select
ON public.inconsistencias_historial
FOR SELECT
TO authenticated
USING (
    (SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]))
);

DROP POLICY IF EXISTS pol_inc_hist_insert ON public.inconsistencias_historial;
CREATE POLICY pol_inc_hist_insert
ON public.inconsistencias_historial
FOR INSERT
TO authenticated
WITH CHECK (
    (SELECT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]))
    AND current_setting('app.inc_rpc', true) = '1'
);

-- Inmutabilidad del historial de inconsistencias
CREATE OR REPLACE FUNCTION public.trg_fn_inconsistencias_historial_inmutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    RAISE EXCEPTION 'El historial de resolución de inconsistencias es inmutable: no se permiten modificaciones ni eliminaciones.'
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER IF EXISTS trg_inconsistencias_historial_inmutable ON public.inconsistencias_historial;
CREATE TRIGGER trg_inconsistencias_historial_inmutable
BEFORE UPDATE OR DELETE ON public.inconsistencias_historial
FOR EACH ROW
EXECUTE FUNCTION public.trg_fn_inconsistencias_historial_inmutable();

-- Trigger de auditoría automática sobre la 19.ª tabla (manteniendo 100 % cobertura)
DROP TRIGGER IF EXISTS trg_audit_inconsistencias_historial ON public.inconsistencias_historial;
CREATE TRIGGER trg_audit_inconsistencias_historial
AFTER INSERT OR UPDATE OR DELETE ON public.inconsistencias_historial
FOR EACH ROW
EXECUTE FUNCTION public.fn_auditar_cambios();

-- ----------------------------------------------------------------------------
-- 3. PROTECCIÓN ANTI-BYPASS Y NO-BORRADO EN `importaciones_inconsistencias`
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS pol_inconsistencias_delete_admin ON public.importaciones_inconsistencias;

CREATE OR REPLACE FUNCTION public.trg_fn_proteger_inconsistencias()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'No se permite eliminar físicamente registros de inconsistencias de migración.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Preservar campos originales de migración inmutables
    IF NEW.origen_planilla IS DISTINCT FROM OLD.origen_planilla
       OR NEW.origen_hoja IS DISTINCT FROM OLD.origen_hoja
       OR NEW.origen_fila IS DISTINCT FROM OLD.origen_fila
       OR NEW.origen_columna IS DISTINCT FROM OLD.origen_columna
       OR NEW.tipo_inconsistencia IS DISTINCT FROM OLD.tipo_inconsistencia
       OR NEW.valor_original IS DISTINCT FROM OLD.valor_original
       OR NEW.descripcion IS DISTINCT FROM OLD.descripcion
       OR NEW.importacion_lote_id IS DISTINCT FROM OLD.importacion_lote_id THEN
        RAISE EXCEPTION 'Los datos originales de migración de una inconsistencia no pueden alterarse.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Exigir que cambios de estado/resolución pasen exclusivamente por las RPCs controladas
    IF current_user = 'authenticated' AND COALESCE(current_setting('app.inc_rpc', true), '') <> '1' THEN
        RAISE EXCEPTION 'Los cambios de estado, observaciones o resolución de inconsistencias deben realizarse mediante los procedimientos administrativos autorizados.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_proteger_inconsistencias ON public.importaciones_inconsistencias;
CREATE TRIGGER trg_proteger_inconsistencias
BEFORE UPDATE OR DELETE ON public.importaciones_inconsistencias
FOR EACH ROW
EXECUTE FUNCTION public.trg_fn_proteger_inconsistencias();

-- ----------------------------------------------------------------------------
-- 4. PROTECCIÓN DE `usuarios_perfiles` (ÚLTIMO ADMIN + NO BORRADO + ANTI-BYPASS)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_fn_proteger_usuarios_perfiles()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_otros_admins INTEGER;
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF current_user = 'authenticated' THEN
            RAISE EXCEPTION 'No se permite eliminar físicamente perfiles de usuario: desactivelos para conservar trazabilidad e historial de auditoría.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
        RETURN OLD;
    END IF;

    IF current_user = 'authenticated' THEN
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.email IS DISTINCT FROM OLD.email THEN
            RAISE EXCEPTION 'No se permite modificar el identificador ni el correo de un perfil desde esta operación.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;

        IF (NEW.rol IS DISTINCT FROM OLD.rol OR NEW.activo IS DISTINCT FROM OLD.activo)
           AND COALESCE(current_setting('app.user_mgmt_rpc', true), '') <> '1' THEN
            RAISE EXCEPTION 'Los cambios de rol o estado activo deben ejecutarse mediante el procedimiento controlado administrar_perfil_usuario.'
                USING ERRCODE = 'insufficient_privilege';
        END IF;
    END IF;

    -- Garantizar siempre al menos 1 administrador activo (también contra UPDATE directo)
    IF OLD.rol = 'administrador' AND OLD.activo = TRUE
       AND (NEW.rol <> 'administrador' OR NEW.activo = FALSE) THEN
        SELECT count(*) INTO v_otros_admins
        FROM public.usuarios_perfiles
        WHERE rol = 'administrador'
          AND activo = TRUE
          AND id <> OLD.id;

        IF v_otros_admins < 1 THEN
            RAISE EXCEPTION 'Operación bloqueada: no se puede desactivar ni degradar al último administrador activo del sistema.'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_proteger_usuarios_perfiles ON public.usuarios_perfiles;
CREATE TRIGGER trg_proteger_usuarios_perfiles
BEFORE UPDATE OR DELETE ON public.usuarios_perfiles
FOR EACH ROW
EXECUTE FUNCTION public.trg_fn_proteger_usuarios_perfiles();

-- ----------------------------------------------------------------------------
-- 5. FUNCIÓN AUXILIAR DE SANITIZACIÓN DE JSONB PARA AUDITORÍA (SIN SECRETOS)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.sanitizar_jsonb_auditoria(p_doc JSONB)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
AS $$
    SELECT CASE
        WHEN p_doc IS NULL THEN NULL
        WHEN jsonb_typeof(p_doc) <> 'object' THEN p_doc
        ELSE COALESCE(
            (
                SELECT jsonb_object_agg(
                    k,
                    CASE
                        WHEN lower(k) ~ '(password|passwd|secret|token|signed_url|api_key|service_role|private_key)' THEN to_jsonb('[REDACTADO]'::TEXT)
                        ELSE v
                    END
                )
                FROM jsonb_each(p_doc) AS kv(k, v)
            ),
            '{}'::JSONB
        )
    END;
$$;

-- ----------------------------------------------------------------------------
-- 6. RPCs DE AUDITORÍA GENERAL (SOLO ADMINISTRADOR, SECURITY INVOKER)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_resumen_auditoria_general()
RETURNS TABLE(
    total_eventos                 BIGINT,
    eventos_usuarios              BIGINT,
    eventos_migracion             BIGINT,
    eventos_sistema               BIGINT,
    actividad_ultimos_7d          BIGINT,
    actividad_ultimos_30d         BIGINT,
    usuarios_activos_en_auditoria BIGINT,
    ultimo_evento_at              TIMESTAMPTZ,
    tablas_disponibles            TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_hoy_ar DATE := public.hoy_argentina();
    v_desde_7d  TIMESTAMPTZ := ((v_hoy_ar - 7)::TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba');
    v_desde_30d TIMESTAMPTZ := ((v_hoy_ar - 30)::TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba');
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: el módulo de Auditoría General es exclusivo del rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN QUERY
    SELECT
        count(*)::BIGINT AS total_eventos,
        count(*) FILTER (WHERE a.usuario_id IS NOT NULL)::BIGINT AS eventos_usuarios,
        count(*) FILTER (WHERE a.usuario_id IS NULL AND COALESCE(a.contexto, '') LIKE 'etl_%')::BIGINT AS eventos_migracion,
        count(*) FILTER (WHERE a.usuario_id IS NULL AND COALESCE(a.contexto, '') NOT LIKE 'etl_%')::BIGINT AS eventos_sistema,
        count(*) FILTER (WHERE a.fecha_hora >= v_desde_7d)::BIGINT AS actividad_ultimos_7d,
        count(*) FILTER (WHERE a.fecha_hora >= v_desde_30d)::BIGINT AS actividad_ultimos_30d,
        count(DISTINCT a.usuario_id) FILTER (WHERE a.usuario_id IS NOT NULL)::BIGINT AS usuarios_activos_en_auditoria,
        max(a.fecha_hora) AS ultimo_evento_at,
        COALESCE(
            (SELECT array_agg(DISTINCT a2.tabla_afectada ORDER BY a2.tabla_afectada) FROM public.auditoria_operaciones a2),
            ARRAY[]::TEXT[]
        ) AS tablas_disponibles
    FROM public.auditoria_operaciones a;
END;
$$;

CREATE OR REPLACE FUNCTION public.buscar_auditoria_operaciones(
    p_origen      TEXT DEFAULT NULL,   -- 'usuario' | 'migracion' | 'sistema'
    p_tabla       TEXT DEFAULT NULL,
    p_operacion   TEXT DEFAULT NULL,   -- 'INSERT' | 'UPDATE' | 'DELETE'
    p_usuario_id  UUID DEFAULT NULL,
    p_fecha_desde DATE DEFAULT NULL,
    p_fecha_hasta DATE DEFAULT NULL,
    p_termino     TEXT DEFAULT NULL,
    p_limit       INTEGER DEFAULT 25,
    p_offset      INTEGER DEFAULT 0
)
RETURNS TABLE(
    evento_id          BIGINT,
    fecha_hora         TIMESTAMPTZ,
    origen_evento      TEXT,
    usuario_id         UUID,
    usuario_nombre     TEXT,
    usuario_email      TEXT,
    usuario_rol        TEXT,
    tabla_afectada     TEXT,
    operacion          TEXT,
    registro_id        TEXT,
    campos_modificados TEXT[],
    contexto           TEXT,
    resumen_cambio     TEXT,
    total_count        BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_lim       INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off       INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_term      TEXT    := NULLIF(btrim(public.unaccent(lower(COALESCE(p_termino, '')))), '');
    v_desde_ts  TIMESTAMPTZ := CASE WHEN p_fecha_desde IS NOT NULL THEN (p_fecha_desde::TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba') ELSE NULL END;
    v_hasta_ts  TIMESTAMPTZ := CASE WHEN p_fecha_hasta IS NOT NULL THEN ((p_fecha_hasta + 1)::TIMESTAMP AT TIME ZONE 'America/Argentina/Cordoba') ELSE NULL END;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: la consulta de auditoría general es exclusiva del rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN QUERY
    WITH filtrada AS (
        SELECT
            a.id AS evento_id,
            a.fecha_hora,
            CASE
                WHEN a.usuario_id IS NOT NULL THEN 'usuario'
                WHEN COALESCE(a.contexto, '') LIKE 'etl_%' THEN 'migracion'
                ELSE 'sistema'
            END AS origen_evento,
            a.usuario_id,
            up.nombre_completo AS usuario_nombre,
            COALESCE(a.usuario_email, up.email) AS usuario_email,
            a.usuario_rol,
            a.tabla_afectada,
            a.operacion,
            a.registro_id,
            a.campos_modificados,
            a.contexto,
            CASE
                WHEN a.operacion = 'INSERT' AND COALESCE(a.contexto, '') LIKE 'etl_%' THEN
                    'Alta inicial durante migración (' || a.contexto || ')'
                WHEN a.operacion = 'INSERT' THEN
                    'Alta de registro' || COALESCE(' — ' || NULLIF(btrim(a.contexto), ''), '')
                WHEN a.operacion = 'UPDATE' AND a.campos_modificados IS NOT NULL AND array_length(a.campos_modificados, 1) > 0 THEN
                    'Modificación de ' || array_length(a.campos_modificados, 1)::TEXT || ' campo(s): ' ||
                    array_to_string(a.campos_modificados[1:4], ', ') ||
                    CASE WHEN array_length(a.campos_modificados, 1) > 4 THEN '…' ELSE '' END
                WHEN a.operacion = 'UPDATE' THEN
                    'Actualización de registro' || COALESCE(' — ' || NULLIF(btrim(a.contexto), ''), '')
                WHEN a.operacion = 'DELETE' THEN
                    'Eliminación de registro' || COALESCE(' — ' || NULLIF(btrim(a.contexto), ''), '')
                ELSE a.operacion
            END AS resumen_cambio
        FROM public.auditoria_operaciones a
        LEFT JOIN public.usuarios_perfiles up ON up.id = a.usuario_id
        WHERE (NULLIF(p_tabla, '') IS NULL OR a.tabla_afectada = p_tabla)
          AND (NULLIF(p_operacion, '') IS NULL OR a.operacion = upper(btrim(p_operacion)))
          AND (p_usuario_id IS NULL OR a.usuario_id = p_usuario_id)
          AND (v_desde_ts IS NULL OR a.fecha_hora >= v_desde_ts)
          AND (v_hasta_ts IS NULL OR a.fecha_hora < v_hasta_ts)
          AND (
              NULLIF(p_origen, '') IS NULL
              OR (p_origen = 'usuario' AND a.usuario_id IS NOT NULL)
              OR (p_origen = 'migracion' AND a.usuario_id IS NULL AND COALESCE(a.contexto, '') LIKE 'etl_%')
              OR (p_origen = 'sistema' AND a.usuario_id IS NULL AND COALESCE(a.contexto, '') NOT LIKE 'etl_%')
          )
          AND (
              v_term IS NULL
              OR public.unaccent(lower(
                  COALESCE(a.registro_id, '') || ' ' ||
                  COALESCE(a.tabla_afectada, '') || ' ' ||
                  COALESCE(a.usuario_email, '') || ' ' ||
                  COALESCE(up.nombre_completo, '') || ' ' ||
                  COALESCE(a.contexto, '') || ' ' ||
                  COALESCE(array_to_string(a.campos_modificados, ' '), '')
              )) LIKE '%' || v_term || '%'
          )
    )
    SELECT
        f.*,
        count(*) OVER()::BIGINT AS total_count
    FROM filtrada f
    ORDER BY f.fecha_hora DESC, f.evento_id DESC
    LIMIT v_lim OFFSET v_off;
END;
$$;

CREATE OR REPLACE FUNCTION public.obtener_detalle_auditoria(p_evento_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_ev         RECORD;
    v_nav_tipo   TEXT := NULL;
    v_nav_id     TEXT := NULL;
    v_nav_label  TEXT := NULL;
    v_reg_uuid   UUID := NULL;
    v_tmp_uuid   UUID := NULL;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: solo el Administrador puede ver el detalle completo de auditoría.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT
        a.*,
        up.nombre_completo AS usuario_nombre
    INTO v_ev
    FROM public.auditoria_operaciones a
    LEFT JOIN public.usuarios_perfiles up ON up.id = a.usuario_id
    WHERE a.id = p_evento_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Evento de auditoría no encontrado.' USING ERRCODE = 'no_data_found';
    END IF;

    -- Resolver enlace verificado hacia la entidad afectada si aún existe
    IF v_ev.registro_id ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN
        v_reg_uuid := v_ev.registro_id::UUID;

        IF v_ev.tabla_afectada = 'unidades_funerarias' THEN
            SELECT u.id, 'Unidad N° ' || COALESCE(u.numero_original, 'S/N')
            INTO v_tmp_uuid, v_nav_label
            FROM public.unidades_funerarias u WHERE u.id = v_reg_uuid;
            IF FOUND THEN v_nav_tipo := 'unidad'; v_nav_id := v_tmp_uuid::TEXT; END IF;

        ELSIF v_ev.tabla_afectada = 'fallecidos' THEN
            SELECT f.id, COALESCE(f.nombre_completo, 'Fallecido')
            INTO v_tmp_uuid, v_nav_label
            FROM public.fallecidos f WHERE f.id = v_reg_uuid;
            IF FOUND THEN v_nav_tipo := 'fallecido'; v_nav_id := v_tmp_uuid::TEXT; END IF;

        ELSIF v_ev.tabla_afectada = 'relevamiento_historico' THEN
            SELECT r.id, r.sector_codigo || ' / ' || r.id_historico
            INTO v_tmp_uuid, v_nav_label
            FROM public.relevamiento_historico r WHERE r.id = v_reg_uuid;
            IF FOUND THEN v_nav_tipo := 'historico'; v_nav_id := v_tmp_uuid::TEXT; END IF;

        ELSIF v_ev.tabla_afectada = 'concesiones_alquileres' THEN
            SELECT c.id, 'Concesión de Unidad N° ' || COALESCE(u.numero_original, 'S/N')
            INTO v_tmp_uuid, v_nav_label
            FROM public.concesiones_alquileres c
            JOIN public.unidades_funerarias u ON u.id = c.unidad_id
            WHERE c.id = v_reg_uuid;
            IF FOUND THEN v_nav_tipo := 'concesion'; v_nav_id := v_tmp_uuid::TEXT; END IF;

        ELSIF v_ev.tabla_afectada = 'importaciones_inconsistencias' THEN
            SELECT i.id, 'Inconsistencia (' || i.tipo_inconsistencia::TEXT || ')'
            INTO v_tmp_uuid, v_nav_label
            FROM public.importaciones_inconsistencias i WHERE i.id = v_reg_uuid;
            IF FOUND THEN v_nav_tipo := 'inconsistencia'; v_nav_id := v_tmp_uuid::TEXT; END IF;

        ELSIF v_ev.tabla_afectada IN ('unidad_titulares', 'ocupaciones_fallecidos') THEN
            v_tmp_uuid := COALESCE(
                NULLIF(v_ev.datos_nuevos->>'unidad_id', '')::UUID,
                NULLIF(v_ev.datos_anteriores->>'unidad_id', '')::UUID
            );
            IF v_tmp_uuid IS NOT NULL AND EXISTS (SELECT 1 FROM public.unidades_funerarias WHERE id = v_tmp_uuid) THEN
                v_nav_tipo := 'unidad';
                v_nav_id := v_tmp_uuid::TEXT;
                v_nav_label := 'Unidad relacionada';
            END IF;

        ELSIF v_ev.tabla_afectada = 'movimientos_fallecidos' THEN
            v_tmp_uuid := COALESCE(
                NULLIF(v_ev.datos_nuevos->>'fallecido_id', '')::UUID,
                NULLIF(v_ev.datos_anteriores->>'fallecido_id', '')::UUID
            );
            IF v_tmp_uuid IS NOT NULL THEN
                SELECT f.id, COALESCE(f.nombre_completo, 'Fallecido relacionado')
                INTO v_tmp_uuid, v_nav_label
                FROM public.fallecidos f WHERE f.id = v_tmp_uuid;
                IF FOUND THEN v_nav_tipo := 'fallecido'; v_nav_id := v_tmp_uuid::TEXT; END IF;
            END IF;

        ELSIF v_ev.tabla_afectada = 'titulares' THEN
            SELECT ut.unidad_id, 'Unidad de titular ' || COALESCE(t.nombre_completo, '')
            INTO v_tmp_uuid, v_nav_label
            FROM public.titulares t
            JOIN public.unidad_titulares ut ON ut.titular_id = t.id
            WHERE t.id = v_reg_uuid
            ORDER BY ut.es_vigente DESC, ut.created_at DESC
            LIMIT 1;
            IF FOUND AND v_tmp_uuid IS NOT NULL THEN
                v_nav_tipo := 'unidad';
                v_nav_id := v_tmp_uuid::TEXT;
            END IF;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'evento_id', v_ev.id,
        'fecha_hora', v_ev.fecha_hora,
        'origen_evento', CASE
            WHEN v_ev.usuario_id IS NOT NULL THEN 'usuario'
            WHEN COALESCE(v_ev.contexto, '') LIKE 'etl_%' THEN 'migracion'
            ELSE 'sistema'
        END,
        'usuario_id', v_ev.usuario_id,
        'usuario_nombre', v_ev.usuario_nombre,
        'usuario_email', v_ev.usuario_email,
        'usuario_rol', v_ev.usuario_rol,
        'tabla_afectada', v_ev.tabla_afectada,
        'operacion', v_ev.operacion,
        'registro_id', v_ev.registro_id,
        'campos_modificados', COALESCE(v_ev.campos_modificados, ARRAY[]::TEXT[]),
        'contexto', v_ev.contexto,
        'datos_anteriores', public.sanitizar_jsonb_auditoria(v_ev.datos_anteriores),
        'datos_nuevos', public.sanitizar_jsonb_auditoria(v_ev.datos_nuevos),
        'navegacion', CASE
            WHEN v_nav_tipo IS NOT NULL THEN jsonb_build_object('tipo', v_nav_tipo, 'id', v_nav_id, 'label', v_nav_label)
            ELSE NULL
        END
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 7. RPCs DE INCONSISTENCIAS (ADMINISTRADOR Y OPERADOR; REAPERTURA SOLO ADMIN)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.obtener_resumen_inconsistencias()
RETURNS TABLE(
    total_inconsistencias                  BIGINT,
    pendientes                             BIGINT,
    en_revision                            BIGINT,
    resueltas                              BIGINT,
    descartadas                            BIGINT,
    inconsistencias_padron                 BIGINT,
    inconsistencias_padron_activas         BIGINT,
    inconsistencias_historico              BIGINT,
    inconsistencias_historico_activas      BIGINT,
    inconsistencias_sin_entidad            BIGINT,
    unidades_afectadas_total               BIGINT,
    unidades_afectadas_activas             BIGINT,
    unidades_multiples_inconsistencias     BIGINT,
    fichas_historicas_afectadas_total      BIGINT,
    fichas_historicas_afectadas_activas    BIGINT,
    planillas_disponibles                  TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: la revisión de inconsistencias requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN QUERY
    WITH enlazadas AS (
        SELECT
            i.id,
            i.estado_revision,
            i.origen_planilla,
            (i.origen_planilla IN ('03_historico_C1.xlsx', '04_historico_C2.xlsx', '05_historico_C3.xlsx')) AS es_hist,
            (i.estado_revision IN ('pendiente', 'en_revision')) AS es_activa,
            u.id AS unidad_id,
            r.id AS relevamiento_id
        FROM public.importaciones_inconsistencias i
        LEFT JOIN public.unidades_funerarias u
               ON u.origen_planilla = i.origen_planilla
              AND u.origen_fila = i.origen_fila
        LEFT JOIN public.relevamiento_historico r
               ON r.origen_planilla = i.origen_planilla
              AND COALESCE(r.origen_hoja, '') = COALESCE(i.origen_hoja, '')
              AND r.origen_fila = i.origen_fila
    ),
    multi_u AS (
        SELECT count(*)::BIGINT AS cnt
        FROM (
            SELECT unidad_id
            FROM enlazadas
            WHERE unidad_id IS NOT NULL
            GROUP BY unidad_id
            HAVING count(*) > 1
        ) x
    )
    SELECT
        count(*)::BIGINT AS total_inconsistencias,
        count(*) FILTER (WHERE e.estado_revision = 'pendiente')::BIGINT AS pendientes,
        count(*) FILTER (WHERE e.estado_revision = 'en_revision')::BIGINT AS en_revision,
        count(*) FILTER (WHERE e.estado_revision = 'resuelta')::BIGINT AS resueltas,
        count(*) FILTER (WHERE e.estado_revision = 'descartada')::BIGINT AS descartadas,
        count(*) FILTER (WHERE NOT e.es_hist)::BIGINT AS inconsistencias_padron,
        count(*) FILTER (WHERE NOT e.es_hist AND e.es_activa)::BIGINT AS inconsistencias_padron_activas,
        count(*) FILTER (WHERE e.es_hist)::BIGINT AS inconsistencias_historico,
        count(*) FILTER (WHERE e.es_hist AND e.es_activa)::BIGINT AS inconsistencias_historico_activas,
        count(*) FILTER (WHERE e.unidad_id IS NULL AND e.relevamiento_id IS NULL)::BIGINT AS inconsistencias_sin_entidad,
        count(DISTINCT e.unidad_id)::BIGINT AS unidades_afectadas_total,
        count(DISTINCT e.unidad_id) FILTER (WHERE e.es_activa)::BIGINT AS unidades_afectadas_activas,
        (SELECT cnt FROM multi_u) AS unidades_multiples_inconsistencias,
        count(DISTINCT e.relevamiento_id)::BIGINT AS fichas_historicas_afectadas_total,
        count(DISTINCT e.relevamiento_id) FILTER (WHERE e.es_activa)::BIGINT AS fichas_historicas_afectadas_activas,
        COALESCE(
            (SELECT array_agg(DISTINCT i2.origen_planilla ORDER BY i2.origen_planilla) FROM public.importaciones_inconsistencias i2),
            ARRAY[]::TEXT[]
        ) AS planillas_disponibles
    FROM enlazadas e;
END;
$$;

CREATE OR REPLACE FUNCTION public.buscar_inconsistencias_admin(
    p_estado          TEXT DEFAULT NULL,   -- 'activas' | 'pendiente' | 'en_revision' | 'resuelta' | 'descartada'
    p_tipo            TEXT DEFAULT NULL,
    p_modulo          TEXT DEFAULT NULL,   -- 'padron' | 'historico' | 'sin_entidad'
    p_sector_codigo   TEXT DEFAULT NULL,
    p_grupo_codigo    TEXT DEFAULT NULL,
    p_origen_planilla TEXT DEFAULT NULL,
    p_termino         TEXT DEFAULT NULL,
    p_limit           INTEGER DEFAULT 25,
    p_offset          INTEGER DEFAULT 0
)
RETURNS TABLE(
    inconsistencia_id      UUID,
    estado_revision        TEXT,
    tipo_inconsistencia    TEXT,
    severidad              TEXT,
    modulo_afectado        TEXT,
    origen_planilla        TEXT,
    origen_hoja            TEXT,
    origen_fila            INTEGER,
    origen_columna         TEXT,
    valor_original         TEXT,
    descripcion            TEXT,
    tipo_resolucion        TEXT,
    accion_realizada       TEXT,
    notas_resolucion       TEXT,
    resuelto_at            TIMESTAMPTZ,
    resuelto_por_nombre    TEXT,
    unidad_id              UUID,
    unidad_numero_original TEXT,
    unidad_codigo_interno  TEXT,
    unidad_categoria       TEXT,
    sector_codigo          TEXT,
    sector_nombre          TEXT,
    grupo_codigo           TEXT,
    relevamiento_id        UUID,
    relev_sector_codigo    TEXT,
    relev_id_historico     TEXT,
    relev_denominacion     TEXT,
    total_count            BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_lim      INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_off      INTEGER := GREATEST(COALESCE(p_offset, 0), 0);
    v_clean    TEXT    := btrim(COALESCE(p_termino, ''));
    v_is_num   BOOLEAN := public.es_busqueda_numero_unidad(v_clean);
    v_num_norm TEXT    := CASE WHEN v_is_num THEN public.normalizar_numero_busqueda(v_clean) ELSE NULL END;
    v_tokens   TEXT[]  := NULL;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: la consulta de inconsistencias requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_clean <> '' AND NOT v_is_num THEN
        v_tokens := array_remove(regexp_split_to_array(public.unaccent(lower(v_clean)), '\s+'), '');
        IF array_length(v_tokens, 1) IS NULL THEN v_tokens := NULL; END IF;
    END IF;

    RETURN QUERY
    WITH base AS (
        SELECT
            i.id AS inconsistencia_id,
            i.estado_revision::TEXT AS estado_revision,
            i.tipo_inconsistencia::TEXT AS tipo_inconsistencia,
            i.severidad,
            CASE
                WHEN i.origen_planilla IN ('03_historico_C1.xlsx', '04_historico_C2.xlsx', '05_historico_C3.xlsx') THEN 'historico'
                WHEN u.id IS NOT NULL THEN 'padron'
                ELSE 'sin_entidad'
            END AS modulo_afectado,
            i.origen_planilla,
            i.origen_hoja,
            i.origen_fila,
            i.origen_columna,
            i.valor_original,
            i.descripcion,
            i.tipo_resolucion,
            i.accion_realizada,
            i.notas_resolucion,
            i.resuelto_at,
            up.nombre_completo AS resuelto_por_nombre,
            u.id AS unidad_id,
            u.numero_original AS unidad_numero_original,
            u.codigo_interno AS unidad_codigo_interno,
            u.categoria_normalizada::TEXT AS unidad_categoria,
            COALESCE(su.codigo, r.sector_codigo) AS sector_codigo,
            COALESCE(su.nombre, sr.nombre) AS sector_nombre,
            gu.codigo AS grupo_codigo,
            r.id AS relevamiento_id,
            r.sector_codigo AS relev_sector_codigo,
            r.id_historico AS relev_id_historico,
            r.denominacion_original AS relev_denominacion
        FROM public.importaciones_inconsistencias i
        LEFT JOIN public.usuarios_perfiles up ON up.id = i.resuelto_por
        LEFT JOIN public.unidades_funerarias u
               ON u.origen_planilla = i.origen_planilla
              AND u.origen_fila = i.origen_fila
        LEFT JOIN public.sectores su ON su.id = u.sector_id
        LEFT JOIN public.grupos_galerias gu ON gu.id = u.grupo_id
        LEFT JOIN public.relevamiento_historico r
               ON r.origen_planilla = i.origen_planilla
              AND COALESCE(r.origen_hoja, '') = COALESCE(i.origen_hoja, '')
              AND r.origen_fila = i.origen_fila
        LEFT JOIN public.sectores sr ON sr.id = r.sector_id
    ),
    filtrada AS (
        SELECT b.*
        FROM base b
        WHERE (
            NULLIF(p_estado, '') IS NULL
            OR (p_estado = 'activas' AND b.estado_revision IN ('pendiente', 'en_revision'))
            OR (p_estado <> 'activas' AND b.estado_revision = p_estado)
        )
        AND (NULLIF(p_tipo, '') IS NULL OR b.tipo_inconsistencia = p_tipo)
        AND (
            NULLIF(p_modulo, '') IS NULL
            OR (p_modulo = 'padron' AND b.modulo_afectado IN ('padron', 'sin_entidad'))
            OR (p_modulo = 'padron_vinculado' AND b.modulo_afectado = 'padron')
            OR (p_modulo = 'historico' AND b.modulo_afectado = 'historico')
            OR (p_modulo = 'sin_entidad' AND b.modulo_afectado = 'sin_entidad')
        )
        AND (NULLIF(p_sector_codigo, '') IS NULL OR b.sector_codigo = p_sector_codigo)
        AND (
            NULLIF(p_grupo_codigo, '') IS NULL
            OR (p_grupo_codigo = 'SIN_GRUPO' AND b.unidad_categoria = 'nicho' AND b.grupo_codigo IS NULL)
            OR (p_grupo_codigo <> 'SIN_GRUPO' AND b.grupo_codigo = p_grupo_codigo)
        )
        AND (NULLIF(p_origen_planilla, '') IS NULL OR b.origen_planilla = p_origen_planilla)
        AND (
            v_clean = ''
            OR (
                v_is_num AND (
                    (b.unidad_numero_original IS NOT NULL AND public.normalizar_numero_busqueda(b.unidad_numero_original) = v_num_norm)
                    OR (b.relev_denominacion IS NOT NULL AND public.normalizar_numero_busqueda(b.relev_denominacion) = v_num_norm)
                    OR (b.relev_id_historico IS NOT NULL AND public.normalizar_numero_busqueda(regexp_replace(b.relev_id_historico, '^HIST-?', '', 'i')) = v_num_norm)
                    OR (b.origen_fila IS NOT NULL AND b.origen_fila::TEXT = v_num_norm)
                )
            )
            OR (
                NOT v_is_num AND NOT EXISTS (
                    SELECT 1 FROM unnest(v_tokens) AS tk
                    WHERE public.unaccent(lower(
                        COALESCE(b.descripcion, '') || ' ' ||
                        COALESCE(b.valor_original, '') || ' ' ||
                        COALESCE(b.tipo_inconsistencia, '') || ' ' ||
                        COALESCE(b.origen_planilla, '') || ' ' ||
                        COALESCE(b.unidad_numero_original, '') || ' ' ||
                        COALESCE(b.unidad_codigo_interno, '') || ' ' ||
                        COALESCE(b.grupo_codigo, '') || ' ' ||
                        COALESCE(b.sector_codigo, '') || ' ' ||
                        COALESCE(b.sector_nombre, '') || ' ' ||
                        COALESCE(b.relev_id_historico, '') || ' ' ||
                        COALESCE(b.relev_sector_codigo, '') || ' ' ||
                        COALESCE(b.notas_resolucion, '')
                    )) NOT LIKE '%' || tk || '%'
                )
            )
        )
    )
    SELECT
        f.*,
        count(*) OVER()::BIGINT AS total_count
    FROM filtrada f
    ORDER BY
        CASE f.estado_revision
            WHEN 'en_revision' THEN 1
            WHEN 'pendiente' THEN 2
            WHEN 'resuelta' THEN 3
            ELSE 4
        END ASC,
        CASE f.severidad
            WHEN 'error' THEN 1
            WHEN 'advertencia' THEN 2
            ELSE 3
        END ASC,
        f.origen_planilla ASC,
        f.origen_fila ASC NULLS LAST,
        f.inconsistencia_id ASC
    LIMIT v_lim OFFSET v_off;
END;
$$;

CREATE OR REPLACE FUNCTION public.obtener_detalle_inconsistencia(p_inconsistencia_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_inc            RECORD;
    v_u              RECORD;
    v_h              RECORD;
    v_hist           JSONB;
    v_conc_id        UUID := NULL;
    v_conc_regimen   TEXT := NULL;
    v_conc_venc      DATE := NULL;
    v_conc_valida    BOOLEAN := NULL;
    v_titulares      JSONB := '[]'::JSONB;
    v_fallecidos     JSONB := '[]'::JSONB;
    v_fotos          INTEGER := 0;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT i.*, up.nombre_completo AS resuelto_por_nombre, up.email AS resuelto_por_email
    INTO v_inc
    FROM public.importaciones_inconsistencias i
    LEFT JOIN public.usuarios_perfiles up ON up.id = i.resuelto_por
    WHERE i.id = p_inconsistencia_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inconsistencia no encontrada.' USING ERRCODE = 'no_data_found';
    END IF;

    SELECT u.id, u.numero_original, u.codigo_interno, u.categoria_normalizada::TEXT AS categoria,
           s.codigo AS sector_codigo, s.nombre AS sector_nombre,
           g.id AS grupo_id, g.codigo AS grupo_codigo, g.nombre AS grupo_nombre,
           u.requiere_revision
    INTO v_u
    FROM public.unidades_funerarias u
    LEFT JOIN public.sectores s ON s.id = u.sector_id
    LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
    WHERE u.origen_planilla = v_inc.origen_planilla
      AND u.origen_fila = v_inc.origen_fila
    LIMIT 1;

    IF v_u.id IS NOT NULL THEN
        SELECT c.id, c.regimen_normalizado::TEXT, c.fecha_vencimiento, c.fecha_vencimiento_valida
        INTO v_conc_id, v_conc_regimen, v_conc_venc, v_conc_valida
        FROM public.concesiones_alquileres c
        WHERE c.unidad_id = v_u.id
        ORDER BY c.es_vigente DESC, c.created_at DESC
        LIMIT 1;

        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', t.id,
                    'nombre_completo', t.nombre_completo,
                    'dni_cuit', t.dni_cuit,
                    'es_vigente', ut.es_vigente
                )
                ORDER BY ut.es_vigente DESC, t.nombre_completo ASC
            ),
            '[]'::JSONB
        )
        INTO v_titulares
        FROM public.unidad_titulares ut
        JOIN public.titulares t ON t.id = ut.titular_id
        WHERE ut.unidad_id = v_u.id;

        SELECT COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'id', f.id,
                    'nombre_completo', f.nombre_completo,
                    'es_actual', oc.activa
                )
                ORDER BY oc.activa DESC, f.nombre_completo ASC
            ),
            '[]'::JSONB
        )
        INTO v_fallecidos
        FROM public.ocupaciones_fallecidos oc
        JOIN public.fallecidos f ON f.id = oc.fallecido_id
        WHERE oc.unidad_id = v_u.id;
    END IF;

    SELECT r.id, r.sector_codigo, r.id_historico, r.denominacion_original,
           r.familia_titular_historico, r.unidad_funeraria_id, r.vinculo_unidad_verificado,
           r.requiere_revision
    INTO v_h
    FROM public.relevamiento_historico r
    WHERE r.origen_planilla = v_inc.origen_planilla
      AND COALESCE(r.origen_hoja, '') = COALESCE(v_inc.origen_hoja, '')
      AND r.origen_fila = v_inc.origen_fila
    LIMIT 1;

    IF v_h.id IS NOT NULL THEN
        SELECT count(*)::INTEGER INTO v_fotos
        FROM public.fotografias f
        WHERE f.relevamiento_historico_id = v_h.id
          AND f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision');
    END IF;

    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', h.id,
                'estado_anterior', h.estado_anterior::TEXT,
                'estado_nuevo', h.estado_nuevo::TEXT,
                'tipo_resolucion', h.tipo_resolucion,
                'motivo', h.motivo,
                'accion_realizada', h.accion_realizada,
                'observaciones', h.observaciones,
                'usuario_nombre', COALESCE(up2.nombre_completo, h.usuario_email, 'Sistema'),
                'usuario_rol', h.usuario_rol,
                'created_at', h.created_at
            )
            ORDER BY h.created_at DESC
        ),
        '[]'::JSONB
    )
    INTO v_hist
    FROM public.inconsistencias_historial h
    LEFT JOIN public.usuarios_perfiles up2 ON up2.id = h.usuario_id
    WHERE h.inconsistencia_id = p_inconsistencia_id;

    RETURN jsonb_build_object(
        'inconsistencia', jsonb_build_object(
            'id', v_inc.id,
            'estado_revision', v_inc.estado_revision::TEXT,
            'tipo_inconsistencia', v_inc.tipo_inconsistencia::TEXT,
            'severidad', v_inc.severidad,
            'origen_planilla', v_inc.origen_planilla,
            'origen_hoja', v_inc.origen_hoja,
            'origen_fila', v_inc.origen_fila,
            'origen_columna', v_inc.origen_columna,
            'valor_original', v_inc.valor_original,
            'descripcion', v_inc.descripcion,
            'tipo_resolucion', v_inc.tipo_resolucion,
            'accion_realizada', v_inc.accion_realizada,
            'notas_resolucion', v_inc.notas_resolucion,
            'resuelto_at', v_inc.resuelto_at,
            'resuelto_por_nombre', v_inc.resuelto_por_nombre,
            'created_at', v_inc.created_at,
            'updated_at', v_inc.updated_at
        ),
        'unidad', CASE WHEN v_u.id IS NOT NULL THEN jsonb_build_object(
            'id', v_u.id,
            'numero_original', v_u.numero_original,
            'codigo_interno', v_u.codigo_interno,
            'categoria', v_u.categoria,
            'sector_codigo', v_u.sector_codigo,
            'sector_nombre', v_u.sector_nombre,
            'grupo_id', v_u.grupo_id,
            'grupo_codigo', v_u.grupo_codigo,
            'grupo_nombre', v_u.grupo_nombre,
            'concesion_id', v_conc_id,
            'concesion_regimen', v_conc_regimen,
            'concesion_vencimiento', v_conc_venc,
            'concesion_fecha_valida', v_conc_valida,
            'titulares', v_titulares,
            'fallecidos', v_fallecidos
        ) ELSE NULL END,
        'relevamiento', CASE WHEN v_h.id IS NOT NULL THEN jsonb_build_object(
            'id', v_h.id,
            'sector_codigo', v_h.sector_codigo,
            'id_historico', v_h.id_historico,
            'denominacion_original', v_h.denominacion_original,
            'familia_titular_historico', v_h.familia_titular_historico,
            'fotos_activas_count', v_fotos,
            'vinculo_unidad_verificado', v_h.vinculo_unidad_verificado,
            'unidad_funeraria_id', v_h.unidad_funeraria_id
        ) ELSE NULL END,
        'historial', v_hist
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.pasar_inconsistencia_a_revision(
    p_inconsistencia_id UUID,
    p_observaciones     TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid   UUID := auth.uid();
    v_prof  RECORD;
    v_inc   public.importaciones_inconsistencias%ROWTYPE;
    v_obs   TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT id, email, rol::TEXT AS rol INTO v_prof FROM public.usuarios_perfiles WHERE id = v_uid;

    SELECT * INTO v_inc FROM public.importaciones_inconsistencias WHERE id = p_inconsistencia_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inconsistencia no encontrada.' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_inc.estado_revision IN ('resuelta', 'descartada') THEN
        RAISE EXCEPTION 'La inconsistencia ya está cerrada (%). Solo el Administrador puede reabrirla.', v_inc.estado_revision
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM set_config('app.inc_rpc', '1', true);
    PERFORM set_config('app.audit_context', 'inconsistencia_en_revision: ' || COALESCE(v_obs, 'Pasada a revisión administrativa'), true);

    UPDATE public.importaciones_inconsistencias
    SET estado_revision = 'en_revision',
        notas_resolucion = COALESCE(v_obs, notas_resolucion)
    WHERE id = p_inconsistencia_id;

    INSERT INTO public.inconsistencias_historial (
        inconsistencia_id, estado_anterior, estado_nuevo, motivo, observaciones,
        usuario_id, usuario_email, usuario_rol
    ) VALUES (
        p_inconsistencia_id, v_inc.estado_revision, 'en_revision',
        CASE WHEN v_inc.estado_revision = 'pendiente' THEN 'Inicio de revisión administrativa' ELSE 'Actualización de observaciones en revisión' END,
        v_obs, v_uid, v_prof.email, v_prof.rol
    );

    PERFORM set_config('app.inc_rpc', '', true);

    RETURN jsonb_build_object(
        'ok', TRUE,
        'inconsistencia_id', p_inconsistencia_id,
        'estado_anterior', v_inc.estado_revision::TEXT,
        'estado_nuevo', 'en_revision'
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.resolver_inconsistencia(
    p_inconsistencia_id UUID,
    p_tipo_resolucion   TEXT,
    p_motivo            TEXT,
    p_accion_realizada  TEXT DEFAULT NULL,
    p_observaciones     TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid         UUID := auth.uid();
    v_prof        RECORD;
    v_inc         public.importaciones_inconsistencias%ROWTYPE;
    v_tipo        TEXT := lower(btrim(COALESCE(p_tipo_resolucion, '')));
    v_motivo      TEXT := btrim(COALESCE(p_motivo, ''));
    v_accion      TEXT := NULLIF(btrim(COALESCE(p_accion_realizada, '')), '');
    v_obs         TEXT := NULLIF(btrim(COALESCE(p_observaciones, '')), '');
    v_fotos_cnt   INTEGER;
    v_u_grupo     UUID;
    v_u_cat       TEXT;
    v_conc_ok     BOOLEAN;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario, 'operador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: requiere rol Operador o Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF v_tipo NOT IN ('dato_corregido', 'verificado_correcto', 'duplicado_comprobado', 'no_aplicable', 'cierre_excepcional') THEN
        RAISE EXCEPTION 'Tipo de resolución inválido (%). Valores permitidos: dato_corregido, verificado_correcto, duplicado_comprobado, no_aplicable o cierre_excepcional.', v_tipo
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_tipo = 'cierre_excepcional' AND length(v_motivo) < 15 THEN
        RAISE EXCEPTION 'Un cierre excepcional requiere una justificación detallada de al menos 15 caracteres.'
            USING ERRCODE = 'invalid_parameter_value';
    ELSIF length(v_motivo) < 10 THEN
        RAISE EXCEPTION 'El motivo de resolución es obligatorio (mínimo 10 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT id, email, rol::TEXT AS rol INTO v_prof FROM public.usuarios_perfiles WHERE id = v_uid;

    SELECT * INTO v_inc FROM public.importaciones_inconsistencias WHERE id = p_inconsistencia_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inconsistencia no encontrada.' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_inc.estado_revision = 'resuelta' THEN
        RAISE EXCEPTION 'La inconsistencia ya se encuentra resuelta.'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Validaciones verificables antes de aceptar resolución efectiva como 'dato_corregido'
    IF v_inc.tipo_inconsistencia = 'foto_faltante' AND v_tipo <> 'cierre_excepcional' THEN
        SELECT count(*)::INTEGER INTO v_fotos_cnt
        FROM public.relevamiento_historico r
        JOIN public.fotografias f ON f.relevamiento_historico_id = r.id
        WHERE r.origen_planilla = v_inc.origen_planilla
          AND COALESCE(r.origen_hoja, '') = COALESCE(v_inc.origen_hoja, '')
          AND r.origen_fila = v_inc.origen_fila
          AND f.estado_archivo IN ('disponible', 'duplicado_contenido_en_revision');

        IF COALESCE(v_fotos_cnt, 0) = 0 THEN
            RAISE EXCEPTION 'No se puede marcar como resuelta una fotografía faltante mientras la ficha siga sin fotografía activa. Incorporá primero la fotografía desde Relevamiento Histórico o utilizá un Cierre excepcional debidamente justificado.'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    IF v_inc.tipo_inconsistencia = 'fecha_invalida' AND v_tipo = 'dato_corregido' THEN
        SELECT EXISTS (
            SELECT 1
            FROM public.unidades_funerarias u
            JOIN public.concesiones_alquileres c ON c.unidad_id = u.id AND c.es_vigente = TRUE
            LEFT JOIN public.grupos_galerias g ON g.id = u.grupo_id
            WHERE u.origen_planilla = v_inc.origen_planilla
              AND u.origen_fila = v_inc.origen_fila
              AND (c.fecha_vencimiento_valida = TRUE OR c.regimen_normalizado = 'perpetuo' OR g.codigo = 'G-28')
        ) INTO v_conc_ok;

        IF NOT COALESCE(v_conc_ok, FALSE) THEN
            RAISE EXCEPTION 'No se puede resolver como "Dato corregido": la concesión vigente asociada todavía presenta una fecha de vencimiento inválida. Corregila primero desde Alquileres y Vencimientos.'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    IF v_inc.tipo_inconsistencia = 'otro' AND v_inc.origen_planilla = '02_nicheras.xlsx' AND v_tipo = 'dato_corregido' THEN
        SELECT u.grupo_id, u.categoria_normalizada::TEXT
        INTO v_u_grupo, v_u_cat
        FROM public.unidades_funerarias u
        WHERE u.origen_planilla = v_inc.origen_planilla
          AND u.origen_fila = v_inc.origen_fila
        LIMIT 1;

        IF v_u_cat = 'nicho' AND v_u_grupo IS NULL THEN
            RAISE EXCEPTION 'No se puede resolver como "Dato corregido": el nicho asociado todavía no tiene grupo físico asignado. Asigná el grupo primero desde la Ficha de Unidad Funeraria.'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    PERFORM set_config('app.inc_rpc', '1', true);
    PERFORM set_config('app.audit_context', 'inconsistencia_resuelta [' || v_tipo || ']: ' || v_motivo, true);

    UPDATE public.importaciones_inconsistencias
    SET estado_revision = 'resuelta',
        tipo_resolucion = v_tipo,
        accion_realizada = COALESCE(v_accion, v_motivo),
        notas_resolucion = COALESCE(v_obs, v_motivo),
        resuelto_por = v_uid,
        resuelto_at = now()
    WHERE id = p_inconsistencia_id;

    INSERT INTO public.inconsistencias_historial (
        inconsistencia_id, estado_anterior, estado_nuevo, tipo_resolucion,
        motivo, accion_realizada, observaciones,
        usuario_id, usuario_email, usuario_rol
    ) VALUES (
        p_inconsistencia_id, v_inc.estado_revision, 'resuelta', v_tipo,
        v_motivo, COALESCE(v_accion, v_motivo), v_obs,
        v_uid, v_prof.email, v_prof.rol
    );

    PERFORM set_config('app.inc_rpc', '', true);

    RETURN jsonb_build_object(
        'ok', TRUE,
        'inconsistencia_id', p_inconsistencia_id,
        'estado_anterior', v_inc.estado_revision::TEXT,
        'estado_nuevo', 'resuelta',
        'tipo_resolucion', v_tipo
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.reabrir_inconsistencia(
    p_inconsistencia_id UUID,
    p_motivo            TEXT,
    p_estado_destino    TEXT DEFAULT 'en_revision'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_uid     UUID := auth.uid();
    v_prof    RECORD;
    v_inc     public.importaciones_inconsistencias%ROWTYPE;
    v_motivo  TEXT := btrim(COALESCE(p_motivo, ''));
    v_dest    public.enum_estado_revision;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Operación denegada: solo el Administrador puede reabrir inconsistencias resueltas.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF length(v_motivo) < 10 THEN
        RAISE EXCEPTION 'El motivo de reapertura es obligatorio (mínimo 10 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF p_estado_destino NOT IN ('en_revision', 'pendiente') THEN
        RAISE EXCEPTION 'Estado de reapertura inválido (%). Use en_revision o pendiente.', p_estado_destino
            USING ERRCODE = 'invalid_parameter_value';
    END IF;
    v_dest := p_estado_destino::public.enum_estado_revision;

    SELECT id, email, rol::TEXT AS rol INTO v_prof FROM public.usuarios_perfiles WHERE id = v_uid;

    SELECT * INTO v_inc FROM public.importaciones_inconsistencias WHERE id = p_inconsistencia_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Inconsistencia no encontrada.' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_inc.estado_revision NOT IN ('resuelta', 'descartada') THEN
        RAISE EXCEPTION 'Solo pueden reabrirse inconsistencias resueltas o descartadas (estado actual: %).', v_inc.estado_revision
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM set_config('app.inc_rpc', '1', true);
    PERFORM set_config('app.audit_context', 'inconsistencia_reabierta: ' || v_motivo, true);

    UPDATE public.importaciones_inconsistencias
    SET estado_revision = v_dest,
        tipo_resolucion = NULL,
        resuelto_por = NULL,
        resuelto_at = NULL,
        notas_resolucion = v_motivo
    WHERE id = p_inconsistencia_id;

    INSERT INTO public.inconsistencias_historial (
        inconsistencia_id, estado_anterior, estado_nuevo, motivo,
        usuario_id, usuario_email, usuario_rol
    ) VALUES (
        p_inconsistencia_id, v_inc.estado_revision, v_dest, v_motivo,
        v_uid, v_prof.email, v_prof.rol
    );

    PERFORM set_config('app.inc_rpc', '', true);

    RETURN jsonb_build_object(
        'ok', TRUE,
        'inconsistencia_id', p_inconsistencia_id,
        'estado_anterior', v_inc.estado_revision::TEXT,
        'estado_nuevo', v_dest::TEXT
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 8. ACTUALIZAR `obtener_resumen_inicio_ar` (ESTADO REAL + ENTIDADES DIFERENCIADAS)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.obtener_resumen_inicio_ar(DATE);

CREATE OR REPLACE FUNCTION public.obtener_resumen_inicio_ar(
    p_fecha_referencia DATE DEFAULT NULL
)
RETURNS TABLE(
    fecha_referencia_ar                  DATE,
    total_unidades                       BIGINT,
    total_titulares                      BIGINT,
    total_fallecidos                     BIGINT,
    total_fichas_historicas              BIGINT,
    total_concesiones                    BIGINT,
    total_fotografias_activas            BIGINT,
    alquileres_vencidos                  BIGINT,
    alquileres_proximos_30d              BIGINT,
    nichos_sin_grupo                     BIGINT,
    fichas_historicas_revision           BIGINT,
    inconsistencias_pendientes_total     BIGINT,
    inconsistencias_pendientes_padron    BIGINT,
    unidades_con_inconsistencias_activas BIGINT,
    eventos_auditoria_total              BIGINT,
    puede_ver_inconsistencias            BOOLEAN,
    puede_ver_auditoria                  BOOLEAN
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
    v_inc_uni    BIGINT := NULL;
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
            count(*) FILTER (WHERE i.estado_revision IN ('pendiente', 'en_revision'))::BIGINT,
            count(*) FILTER (
                WHERE i.estado_revision IN ('pendiente', 'en_revision')
                  AND COALESCE(i.origen_planilla, '') NOT IN ('03_historico_C1.xlsx', '04_historico_C2.xlsx', '05_historico_C3.xlsx')
            )::BIGINT,
            count(DISTINCT u.id) FILTER (WHERE i.estado_revision IN ('pendiente', 'en_revision'))::BIGINT
        INTO v_inc_tot, v_inc_pad, v_inc_uni
        FROM public.importaciones_inconsistencias i
        LEFT JOIN public.unidades_funerarias u
               ON u.origen_planilla = i.origen_planilla
              AND u.origen_fila = i.origen_fila;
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
        v_inc_uni,
        v_aud_tot,
        v_can_inc,
        v_can_aud;
END;
$$;

-- ----------------------------------------------------------------------------
-- 9. GESTIÓN DE USUARIOS (EXCLUSIVA ADMINISTRADOR, PROTECCIÓN ÚLTIMO ADMIN)
-- ----------------------------------------------------------------------------
-- Justificación SECURITY DEFINER: necesita leer `auth.users.last_sign_in_at` y
-- `auth.users.email_confirmed_at` (nunca contraseñas ni tokens) para mostrar
-- último acceso confiable y detectar cuentas Auth pendientes de vincular perfil.
CREATE OR REPLACE FUNCTION public.listar_usuarios_administracion()
RETURNS TABLE(
    usuario_id       UUID,
    nombre_completo  TEXT,
    email            TEXT,
    rol              TEXT,
    activo           BOOLEAN,
    created_at       TIMESTAMPTZ,
    updated_at       TIMESTAMPTZ,
    ultimo_acceso    TIMESTAMPTZ,
    email_confirmado BOOLEAN,
    es_usuario_actual BOOLEAN
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: la gestión de usuarios es exclusiva del rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN QUERY
    SELECT
        up.id AS usuario_id,
        up.nombre_completo,
        up.email,
        up.rol::TEXT AS rol,
        up.activo,
        up.created_at,
        up.updated_at,
        au.last_sign_in_at AS ultimo_acceso,
        (au.email_confirmed_at IS NOT NULL) AS email_confirmado,
        (up.id = v_uid) AS es_usuario_actual
    FROM public.usuarios_perfiles up
    LEFT JOIN auth.users au ON au.id = up.id
    ORDER BY up.activo DESC,
             CASE up.rol WHEN 'administrador' THEN 1 WHEN 'operador' THEN 2 ELSE 3 END ASC,
             public.unaccent(lower(up.nombre_completo)) ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.listar_cuentas_auth_sin_perfil()
RETURNS TABLE(
    auth_user_id     UUID,
    email            TEXT,
    created_at       TIMESTAMPTZ,
    email_confirmado BOOLEAN
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: exclusivo del rol Administrador.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    RETURN QUERY
    SELECT
        au.id AS auth_user_id,
        au.email::TEXT,
        au.created_at,
        (au.email_confirmed_at IS NOT NULL) AS email_confirmado
    FROM auth.users au
    LEFT JOIN public.usuarios_perfiles up ON up.id = au.id
    WHERE up.id IS NULL
      AND au.email IS NOT NULL
    ORDER BY au.created_at DESC;
END;
$$;

CREATE OR REPLACE FUNCTION public.vincular_perfil_usuario_auth(
    p_auth_user_id    UUID,
    p_nombre_completo TEXT,
    p_rol             public.enum_rol_usuario,
    p_activo          BOOLEAN DEFAULT TRUE,
    p_motivo          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_email  TEXT;
    v_nombre TEXT := btrim(COALESCE(p_nombre_completo, ''));
    v_motivo TEXT := NULLIF(btrim(COALESCE(p_motivo, '')), '');
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: solo el Administrador puede habilitar perfiles de usuario.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF length(v_nombre) < 3 THEN
        RAISE EXCEPTION 'El nombre completo es obligatorio (mínimo 3 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    SELECT au.email::TEXT INTO v_email FROM auth.users au WHERE au.id = p_auth_user_id;
    IF NOT FOUND OR v_email IS NULL THEN
        RAISE EXCEPTION 'La cuenta indicada no existe en Supabase Auth.' USING ERRCODE = 'no_data_found';
    END IF;

    IF EXISTS (SELECT 1 FROM public.usuarios_perfiles WHERE id = p_auth_user_id) THEN
        RAISE EXCEPTION 'Esta cuenta ya posee un perfil registrado.' USING ERRCODE = 'unique_violation';
    END IF;

    PERFORM set_config('app.user_mgmt_rpc', '1', true);
    PERFORM set_config('app.audit_context', 'alta_perfil_usuario [' || p_rol::TEXT || ']: ' || COALESCE(v_motivo, 'Habilitación de perfil por Administrador'), true);

    INSERT INTO public.usuarios_perfiles (id, email, nombre_completo, rol, activo)
    VALUES (p_auth_user_id, v_email, v_nombre, p_rol, COALESCE(p_activo, TRUE));

    PERFORM set_config('app.user_mgmt_rpc', '', true);

    RETURN jsonb_build_object(
        'ok', TRUE,
        'usuario_id', p_auth_user_id,
        'email', v_email,
        'nombre_completo', v_nombre,
        'rol', p_rol::TEXT,
        'activo', COALESCE(p_activo, TRUE)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.administrar_perfil_usuario(
    p_usuario_id      UUID,
    p_nombre_completo TEXT,
    p_rol             public.enum_rol_usuario,
    p_activo          BOOLEAN,
    p_motivo          TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    v_target       public.usuarios_perfiles%ROWTYPE;
    v_nombre       TEXT := btrim(COALESCE(p_nombre_completo, ''));
    v_motivo       TEXT := btrim(COALESCE(p_motivo, ''));
    v_admins_lock  INTEGER;
    v_es_sensible  BOOLEAN;
BEGIN
    IF NOT public.has_any_role(ARRAY['administrador'::public.enum_rol_usuario]) THEN
        RAISE EXCEPTION 'Acceso denegado: solo el Administrador puede modificar perfiles, roles o estados de usuario.'
            USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF length(v_nombre) < 3 THEN
        RAISE EXCEPTION 'El nombre completo es obligatorio (mínimo 3 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Bloqueo pesimista ordenado de todos los administradores activos para prevenir
    -- condiciones de carrera concurrentes que dejen el sistema sin administradores
    PERFORM up.id
    FROM public.usuarios_perfiles up
    WHERE up.rol = 'administrador' AND up.activo = TRUE
    ORDER BY up.id
    FOR UPDATE;

    SELECT * INTO v_target
    FROM public.usuarios_perfiles
    WHERE id = p_usuario_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Perfil de usuario no encontrado.' USING ERRCODE = 'no_data_found';
    END IF;

    v_es_sensible := (v_target.rol IS DISTINCT FROM p_rol OR v_target.activo IS DISTINCT FROM p_activo);
    IF v_es_sensible AND length(v_motivo) < 5 THEN
        RAISE EXCEPTION 'Los cambios de rol o activación/desactivación requieren indicar un motivo (mínimo 5 caracteres).'
            USING ERRCODE = 'invalid_parameter_value';
    END IF;

    IF v_target.rol = 'administrador' AND v_target.activo = TRUE
       AND (p_rol <> 'administrador' OR p_activo = FALSE) THEN
        SELECT count(*)::INTEGER INTO v_admins_lock
        FROM public.usuarios_perfiles
        WHERE rol = 'administrador'
          AND activo = TRUE
          AND id <> v_target.id;

        IF v_admins_lock < 1 THEN
            RAISE EXCEPTION 'Operación bloqueada: no se puede desactivar ni cambiar el rol del último administrador activo del sistema.'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;

    PERFORM set_config('app.user_mgmt_rpc', '1', true);
    PERFORM set_config(
        'app.audit_context',
        'administrar_perfil_usuario [' || v_target.rol::TEXT || '->' || p_rol::TEXT ||
        ', activo:' || v_target.activo::TEXT || '->' || p_activo::TEXT || ']: ' ||
        COALESCE(NULLIF(v_motivo, ''), 'Actualización de nombre completo'),
        true
    );

    UPDATE public.usuarios_perfiles
    SET nombre_completo = v_nombre,
        rol = p_rol,
        activo = p_activo
    WHERE id = p_usuario_id;

    PERFORM set_config('app.user_mgmt_rpc', '', true);

    RETURN jsonb_build_object(
        'ok', TRUE,
        'usuario_id', p_usuario_id,
        'nombre_completo', v_nombre,
        'rol_anterior', v_target.rol::TEXT,
        'rol_nuevo', p_rol::TEXT,
        'activo_anterior', v_target.activo,
        'activo_nuevo', p_activo
    );
END;
$$;

-- ----------------------------------------------------------------------------
-- 10. PERMISOS EXPLÍCITOS (REVOCAR PUBLIC/ANON, OTORGAR SOLO AUTHENTICATED)
-- ----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.obtener_resumen_auditoria_general() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_auditoria_general() TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_auditoria_operaciones(TEXT, TEXT, TEXT, UUID, DATE, DATE, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_auditoria_operaciones(TEXT, TEXT, TEXT, UUID, DATE, DATE, TEXT, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_detalle_auditoria(BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_detalle_auditoria(BIGINT) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_resumen_inconsistencias() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_inconsistencias() TO authenticated;

REVOKE ALL ON FUNCTION public.buscar_inconsistencias_admin(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.buscar_inconsistencias_admin(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_detalle_inconsistencia(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_detalle_inconsistencia(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.pasar_inconsistencia_a_revision(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pasar_inconsistencia_a_revision(UUID, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.resolver_inconsistencia(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolver_inconsistencia(UUID, TEXT, TEXT, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.reabrir_inconsistencia(UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reabrir_inconsistencia(UUID, TEXT, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.obtener_resumen_inicio_ar(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.obtener_resumen_inicio_ar(DATE) TO authenticated;

REVOKE ALL ON FUNCTION public.listar_usuarios_administracion() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.listar_usuarios_administracion() TO authenticated;

REVOKE ALL ON FUNCTION public.listar_cuentas_auth_sin_perfil() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.listar_cuentas_auth_sin_perfil() TO authenticated;

REVOKE ALL ON FUNCTION public.vincular_perfil_usuario_auth(UUID, TEXT, public.enum_rol_usuario, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.vincular_perfil_usuario_auth(UUID, TEXT, public.enum_rol_usuario, BOOLEAN, TEXT) TO authenticated;

REVOKE ALL ON FUNCTION public.administrar_perfil_usuario(UUID, TEXT, public.enum_rol_usuario, BOOLEAN, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.administrar_perfil_usuario(UUID, TEXT, public.enum_rol_usuario, BOOLEAN, TEXT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
