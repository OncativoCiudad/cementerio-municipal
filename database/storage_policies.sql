-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — POLÍTICAS DE SUPABASE STORAGE PRIVADO
-- Bucket privado 'cementerio-fotos' para fotografías patrimoniales y operativas.
-- Acceso 100% denegado a usuarios anónimos; consumo mediante URLs firmadas.
-- ============================================================================

BEGIN;

-- 1. Crear bucket privado con límites de tamaño (10 MB por archivo) y MIME permitidos
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
    'cementerio-fotos',
    'cementerio-fotos',
    false,
    10485760,
    ARRAY['image/jpeg', 'image/png', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Convención de rutas dentro del bucket:
--   originales/historico/{sector}/{id_historico}/{uuid}.jpg
--   miniaturas/historico/{sector}/{id_historico}/{uuid}.webp
--   originales/unidades/{unidad_uuid}/{uuid}.jpg
--   miniaturas/unidades/{unidad_uuid}/{uuid}.webp

-- 2. Lectura de objetos: únicamente usuarios autenticados activos (administrador, operador, consulta)
DROP POLICY IF EXISTS pol_storage_fotos_select ON storage.objects;
CREATE POLICY pol_storage_fotos_select
    ON storage.objects FOR SELECT TO authenticated
    USING (
        bucket_id = 'cementerio-fotos'
        AND public.is_active_user()
    );

-- 3. Carga de nuevas fotografías y miniaturas: administrador y operador activos
DROP POLICY IF EXISTS pol_storage_fotos_insert ON storage.objects;
CREATE POLICY pol_storage_fotos_insert
    ON storage.objects FOR INSERT TO authenticated
    WITH CHECK (
        bucket_id = 'cementerio-fotos'
        AND public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])
        AND (
            name LIKE 'originales/%'
            OR name LIKE 'miniaturas/%'
        )
    );

-- 4. Actualización de metadatos/reemplazo controlado: administrador y operador activos
DROP POLICY IF EXISTS pol_storage_fotos_update ON storage.objects;
CREATE POLICY pol_storage_fotos_update
    ON storage.objects FOR UPDATE TO authenticated
    USING (
        bucket_id = 'cementerio-fotos'
        AND public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])
    )
    WITH CHECK (
        bucket_id = 'cementerio-fotos'
        AND public.has_any_role(ARRAY['administrador', 'operador']::public.enum_rol_usuario[])
    );

-- 5. Eliminación física de archivos en Storage: exclusivamente administrador
DROP POLICY IF EXISTS pol_storage_fotos_delete ON storage.objects;
CREATE POLICY pol_storage_fotos_delete
    ON storage.objects FOR DELETE TO authenticated
    USING (
        bucket_id = 'cementerio-fotos'
        AND public.has_any_role(ARRAY['administrador']::public.enum_rol_usuario[])
    );

COMMIT;
