-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — POLÍTICAS ROW LEVEL SECURITY (RLS)
-- Principio de mínimo privilegio para roles: administrador, operador, consulta.
-- Acceso completamente bloqueado para usuarios no autenticados (anon).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. PRIVILEGIOS BASE A NIVEL DE ESQUEMA Y TABLAS
-- ----------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon;

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- Revocar explícitamente escritura directa sobre auditoria_operaciones y movimientos (inmutabilidad)
REVOKE INSERT, UPDATE, DELETE ON public.auditoria_operaciones FROM authenticated;
REVOKE UPDATE, DELETE ON public.movimientos_fallecidos FROM authenticated;

-- ----------------------------------------------------------------------------
-- 2. FUNCIONES AUXILIARES DE SEGURIDAD (SECURITY DEFINER, SIN RECURSIÓN RLS)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
    SELECT EXISTS (
        SELECT 1
          FROM public.usuarios_perfiles
         WHERE id = auth.uid()
           AND activo = true
    );
$$;

CREATE OR REPLACE FUNCTION public.current_user_role()
RETURNS public.enum_rol_usuario
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
    SELECT rol
      FROM public.usuarios_perfiles
     WHERE id = auth.uid()
       AND activo = true
     LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.has_any_role(p_roles public.enum_rol_usuario[])
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
    SELECT COALESCE(public.current_user_role() = ANY(p_roles), false);
$$;

GRANT EXECUTE ON FUNCTION public.is_active_user() TO authenticated;
GRANT EXECUTE ON FUNCTION public.current_user_role() TO authenticated;
GRANT EXECUTE ON FUNCTION public.has_any_role(public.enum_rol_usuario[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_movimiento_fallecido(
    uuid, public.enum_tipo_movimiento, uuid, uuid, text, text, text, timestamptz
) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. HABILITAR Y FORZAR RLS EN TODAS LAS TABLAS EXPUESTAS
-- ----------------------------------------------------------------------------
ALTER TABLE public.usuarios_perfiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sectores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.grupos_galerias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unidades_funerarias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.titulares ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unidad_titulares ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fallecidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ocupaciones_fallecidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.movimientos_fallecidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.concesiones_alquileres ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.concesiones_renovaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.relevamiento_historico ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fotografias ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auditoria_operaciones ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.importaciones_lotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.importaciones_inconsistencias ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 4. POLÍTICAS POR TABLA
-- ----------------------------------------------------------------------------

-- 4.1 usuarios_perfiles
DROP POLICY IF EXISTS pol_usuarios_select_propio_o_admin ON public.usuarios_perfiles;
CREATE POLICY pol_usuarios_select_propio_o_admin
    ON public.usuarios_perfiles FOR SELECT TO authenticated
    USING (
        id = (SELECT auth.uid())
        OR (SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[]))
    );

DROP POLICY IF EXISTS pol_usuarios_insert_admin ON public.usuarios_perfiles;
CREATE POLICY pol_usuarios_insert_admin
    ON public.usuarios_perfiles FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

DROP POLICY IF EXISTS pol_usuarios_update_admin ON public.usuarios_perfiles;
CREATE POLICY pol_usuarios_update_admin
    ON public.usuarios_perfiles FOR UPDATE TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])))
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

-- Sin DELETE físico de perfiles (se desactivan vía activo = false)

-- 4.2 sectores y grupos_galerias (lectura todos los activos; gestión solo administrador)
DROP POLICY IF EXISTS pol_sectores_select ON public.sectores;
CREATE POLICY pol_sectores_select
    ON public.sectores FOR SELECT TO authenticated
    USING ((SELECT public.is_active_user()));

DROP POLICY IF EXISTS pol_sectores_write_admin ON public.sectores;
CREATE POLICY pol_sectores_write_admin
    ON public.sectores FOR ALL TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])))
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

DROP POLICY IF EXISTS pol_grupos_select ON public.grupos_galerias;
CREATE POLICY pol_grupos_select
    ON public.grupos_galerias FOR SELECT TO authenticated
    USING ((SELECT public.is_active_user()));

DROP POLICY IF EXISTS pol_grupos_write_admin ON public.grupos_galerias;
CREATE POLICY pol_grupos_write_admin
    ON public.grupos_galerias FOR ALL TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])))
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

-- 4.3 Tablas operativas estándar:
--     SELECT: administrador, operador, consulta (activos)
--     INSERT / UPDATE: administrador, operador
--     DELETE: solo administrador (restringido por ON DELETE RESTRICT en FKs)
DO $$
DECLARE
    tbl text;
    operational_tables text[] := ARRAY[
        'unidades_funerarias',
        'titulares',
        'unidad_titulares',
        'fallecidos',
        'ocupaciones_fallecidos',
        'concesiones_alquileres',
        'relevamiento_historico',
        'fotografias'
    ];
BEGIN
    FOREACH tbl IN ARRAY operational_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS pol_%I_select ON public.%I', tbl, tbl);
        EXECUTE format(
            'CREATE POLICY pol_%I_select ON public.%I FOR SELECT TO authenticated USING ((SELECT public.is_active_user()))',
            tbl, tbl
        );

        EXECUTE format('DROP POLICY IF EXISTS pol_%I_insert ON public.%I', tbl, tbl);
        EXECUTE format(
            'CREATE POLICY pol_%I_insert ON public.%I FOR INSERT TO authenticated WITH CHECK ((SELECT public.has_any_role(ARRAY[''administrador'',''operador'']::public.enum_rol_usuario[])))',
            tbl, tbl
        );

        EXECUTE format('DROP POLICY IF EXISTS pol_%I_update ON public.%I', tbl, tbl);
        EXECUTE format(
            'CREATE POLICY pol_%I_update ON public.%I FOR UPDATE TO authenticated USING ((SELECT public.has_any_role(ARRAY[''administrador'',''operador'']::public.enum_rol_usuario[]))) WITH CHECK ((SELECT public.has_any_role(ARRAY[''administrador'',''operador'']::public.enum_rol_usuario[])))',
            tbl, tbl
        );

        EXECUTE format('DROP POLICY IF EXISTS pol_%I_delete ON public.%I', tbl, tbl);
        EXECUTE format(
            'CREATE POLICY pol_%I_delete ON public.%I FOR DELETE TO authenticated USING ((SELECT public.has_any_role(ARRAY[''administrador'']::public.enum_rol_usuario[])))',
            tbl, tbl
        );
    END LOOP;
END $$;

-- 4.4 movimientos_fallecidos (append-only: lectura activos, inserción admin/operador vía RPC, sin UPDATE/DELETE)
DROP POLICY IF EXISTS pol_movimientos_select ON public.movimientos_fallecidos;
CREATE POLICY pol_movimientos_select
    ON public.movimientos_fallecidos FOR SELECT TO authenticated
    USING ((SELECT public.is_active_user()));

DROP POLICY IF EXISTS pol_movimientos_insert ON public.movimientos_fallecidos;
CREATE POLICY pol_movimientos_insert
    ON public.movimientos_fallecidos FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])));

-- 4.5 concesiones_renovaciones (historial append-only: lectura activos, alta admin/operador, sin DELETE)
DROP POLICY IF EXISTS pol_renovaciones_select ON public.concesiones_renovaciones;
CREATE POLICY pol_renovaciones_select
    ON public.concesiones_renovaciones FOR SELECT TO authenticated
    USING ((SELECT public.is_active_user()));

DROP POLICY IF EXISTS pol_renovaciones_insert ON public.concesiones_renovaciones;
CREATE POLICY pol_renovaciones_insert
    ON public.concesiones_renovaciones FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])));

-- 4.6 auditoria_operaciones (SOLO SELECT para administrador; escritura exclusiva por triggers SECURITY DEFINER)
DROP POLICY IF EXISTS pol_auditoria_select_admin ON public.auditoria_operaciones;
CREATE POLICY pol_auditoria_select_admin
    ON public.auditoria_operaciones FOR SELECT TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

-- 4.7 importaciones_lotes (solo administrador)
DROP POLICY IF EXISTS pol_importaciones_lotes_admin ON public.importaciones_lotes;
CREATE POLICY pol_importaciones_lotes_admin
    ON public.importaciones_lotes FOR ALL TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])))
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

-- 4.8 importaciones_inconsistencias (lectura/resolución admin y operador; creación/borrado solo admin)
DROP POLICY IF EXISTS pol_inconsistencias_select ON public.importaciones_inconsistencias;
CREATE POLICY pol_inconsistencias_select
    ON public.importaciones_inconsistencias FOR SELECT TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])));

DROP POLICY IF EXISTS pol_inconsistencias_insert_admin ON public.importaciones_inconsistencias;
CREATE POLICY pol_inconsistencias_insert_admin
    ON public.importaciones_inconsistencias FOR INSERT TO authenticated
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

DROP POLICY IF EXISTS pol_inconsistencias_update ON public.importaciones_inconsistencias;
CREATE POLICY pol_inconsistencias_update
    ON public.importaciones_inconsistencias FOR UPDATE TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])))
    WITH CHECK ((SELECT public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])));

DROP POLICY IF EXISTS pol_inconsistencias_delete_admin ON public.importaciones_inconsistencias;
CREATE POLICY pol_inconsistencias_delete_admin
    ON public.importaciones_inconsistencias FOR DELETE TO authenticated
    USING ((SELECT public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])));

COMMIT;
