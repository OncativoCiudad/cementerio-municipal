-- ============================================================================
-- CEMENTERIO MUNICIPAL DE ONCATIVO — DATOS DE PRUEBA 100% FICTICIOS
-- ADVERTENCIA: Contiene EXCLUSIVAMENTE datos inventados para pruebas locales.
--              NO ejecutar sobre bases de datos de producción.
-- ============================================================================

BEGIN;

-- Contexto de auditoría para el seed de prueba
SELECT set_config('app.audit_context', 'seed_test_etapa2', true);

-- ----------------------------------------------------------------------------
-- 1. USUARIOS FICTICIOS DE PRUEBA (requiere registros en auth.users)
-- ----------------------------------------------------------------------------
INSERT INTO auth.users (id, email)
VALUES
    ('11111111-1111-1111-1111-111111111111', 'admin.prueba@ejemplo.invalid'),
    ('22222222-2222-2222-2222-222222222222', 'operador.prueba@ejemplo.invalid'),
    ('33333333-3333-3333-3333-333333333333', 'consulta.prueba@ejemplo.invalid')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.usuarios_perfiles (id, email, nombre_completo, rol, activo)
VALUES
    ('11111111-1111-1111-1111-111111111111', 'admin.prueba@ejemplo.invalid', 'Administrador Ficticio', 'administrador', true),
    ('22222222-2222-2222-2222-222222222222', 'operador.prueba@ejemplo.invalid', 'Operador Ficticio', 'operador', true),
    ('33333333-3333-3333-3333-333333333333', 'consulta.prueba@ejemplo.invalid', 'Usuario Consulta Ficticio', 'consulta', true)
ON CONFLICT (id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 2. SECTORES Y GRUPOS/GALERÍAS (CATÁLOGO BASE)
-- ----------------------------------------------------------------------------
INSERT INTO public.sectores (id, codigo, nombre, tipo_sector, descripcion)
VALUES
    ('aaaaaaaa-0001-4000-8000-000000000001', 'ZONA_NORTE', 'Zona Norte (Padrón Panteones)', 'administrativo', 'Sector administrativo de referencia norte'),
    ('aaaaaaaa-0002-4000-8000-000000000002', 'ZONA_SUR', 'Zona Sur (Padrón Panteones)', 'administrativo', 'Sector administrativo de referencia sur'),
    ('aaaaaaaa-0003-4000-8000-000000000003', 'GALERIAS_NICHERAS', 'Galerías de Nicheras', 'administrativo', 'Conjunto de grupos/galerías 1 a 30'),
    ('aaaaaaaa-0004-4000-8000-000000000004', 'HISTORICO_C1', 'Sector Patrimonial C1', 'historico', 'Relevamiento histórico sector C1'),
    ('aaaaaaaa-0005-4000-8000-000000000005', 'HISTORICO_C2', 'Sector Patrimonial C2', 'historico', 'Relevamiento histórico sector C2'),
    ('aaaaaaaa-0006-4000-8000-000000000006', 'HISTORICO_C3', 'Sector Patrimonial C3', 'historico', 'Relevamiento histórico sector C3')
ON CONFLICT (codigo) DO NOTHING;

INSERT INTO public.grupos_galerias (id, codigo, numero_grupo, nombre, sector_id, planta_nivel, referencia_mapa_svg)
VALUES
    ('bbbbbbbb-0001-4000-8000-000000000001', 'G-01', '1', 'Grupo 1', 'aaaaaaaa-0003-4000-8000-000000000003', 'unica', 'GRUPO_1'),
    ('bbbbbbbb-0002-4000-8000-000000000005', 'G-05', '5', 'Grupo 5 (ausente en SVG legado)', 'aaaaaaaa-0003-4000-8000-000000000003', 'unica', NULL),
    ('bbbbbbbb-0003-4000-8000-000000000015', 'G-15', '15', 'Grupo 15 - Planta Baja', 'aaaaaaaa-0003-4000-8000-000000000003', 'planta_baja', 'BAJA_15'),
    ('bbbbbbbb-0004-4000-8000-000000000028', 'G-28', '28', 'Grupo 28 (Coop. Eléctrica)', 'aaaaaaaa-0003-4000-8000-000000000003', 'desconocido', 'G_28')
ON CONFLICT (codigo) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 3. LOTE DE IMPORTACIÓN FICTICIO (CON METADATOS CONTROL)
-- ----------------------------------------------------------------------------
INSERT INTO public.importaciones_lotes (
    id, codigo_lote, fuente_nombre, fuente_hoja, hash_archivo_sha256, estado,
    total_filas_leidas, total_insertados, total_inconsistencias, metadatos_control,
    ejecutado_por, finalizado_at, observaciones
) VALUES (
    'cccccccc-0001-4000-8000-000000000001',
    'LOTE-DEMO-2026-01',
    'demo_ficticio.xlsx',
    'Hoja1',
    '0000000000000000000000000000000000000000000000000000000000000000',
    'completado_con_observaciones',
    10, 8, 3,
    '{"Archivo origen": "demo_ficticio.xlsx", "Criterio ID": "Compuesto (sector, id_historico)"}'::jsonb,
    '11111111-1111-1111-1111-111111111111',
    now(),
    'Lote estrictamente ficticio para verificación de esquema Etapa 2'
) ON CONFLICT (codigo_lote) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 4. UNIDADES FUNERARIAS FICTICIAS
--    Cubre: alfanuméricos, categorías distintas, número físico repetido en distinta
--           ubicación, capacidad NULL no verificada vs verificada, disponibilidad separada.
-- ----------------------------------------------------------------------------
INSERT INTO public.unidades_funerarias (
    id, codigo_interno, numero_original, categoria_normalizada, categoria_original,
    sector_id, grupo_id, zona_original, grupo_original, calle_original, fila_original,
    capacidad_fisica, capacidad_verificada, estado_disponibilidad, observaciones,
    importacion_lote_id, origen_planilla, origen_hoja, origen_fila, requiere_revision
) VALUES
    -- U1: Panteón alfanumérico con capacidad física verificada = 2
    ('dddddddd-0001-4000-8000-000000000001', 'UNI-DEMO-0001', '12A', 'panteon', 'PANTEON',
     'aaaaaaaa-0001-4000-8000-000000000001', NULL, 'NORTE', NULL, '4', NULL,
     2, true, 'ocupada_parcial', 'Unidad ficticia con número alfanumérico y capacidad verificada',
     'cccccccc-0001-4000-8000-000000000001', 'demo_panteones.xlsx', 'Hoja1', 2, false),

    -- U2: Túmulo sin capacidad relevada (capacidad_fisica = NULL) y 0 fallecidos -> NO disponible automático
    ('dddddddd-0002-4000-8000-000000000002', 'UNI-DEMO-0002', '12A', 'tumulo', 'TUMULO',
     'aaaaaaaa-0002-4000-8000-000000000002', NULL, 'SUR', NULL, '9', NULL,
     NULL, false, 'pendiente_relevamiento', 'Mismo número físico 12A en distinta zona/categoría (NO es duplicado)',
     'cccccccc-0001-4000-8000-000000000001', 'demo_panteones.xlsx', 'Hoja1', 3, true),

    -- U3: Nicho alquilado vencido en Grupo 1
    ('dddddddd-0003-4000-8000-000000000003', 'UNI-DEMO-0003', '105', 'nicho', 'Alquilado',
     'aaaaaaaa-0003-4000-8000-000000000003', 'bbbbbbbb-0001-4000-8000-000000000001', NULL, '1', '3', '2',
     1, true, 'ocupada_completa', 'Nicho con alquiler vencido ficticio',
     'cccccccc-0001-4000-8000-000000000001', 'demo_nicheras.xlsx', 'Hoja1', 10, false),

    -- U4: Nicho próximo a vencer (<30 días) en Grupo 15
    ('dddddddd-0004-4000-8000-000000000004', 'UNI-DEMO-0004', '208B', 'nicho', 'Alquilado',
     'aaaaaaaa-0003-4000-8000-000000000003', 'bbbbbbbb-0003-4000-8000-000000000015', NULL, '15', '4', '1',
     2, true, 'ocupada_parcial', 'Nicho próximo a vencer ficticio',
     'cccccccc-0001-4000-8000-000000000001', 'demo_nicheras.xlsx', 'Hoja1', 11, false),

    -- U5: Nicho prestado con fecha inválida textual en Grupo 5
    ('dddddddd-0005-4000-8000-000000000005', 'UNI-DEMO-0005', '312', 'nicho', 'Prestado',
     'aaaaaaaa-0003-4000-8000-000000000003', 'bbbbbbbb-0002-4000-8000-000000000005', NULL, '5', '2', '3',
     NULL, false, 'desconocido', 'Nicho prestado con fecha textual #VALUE! para revisión',
     'cccccccc-0001-4000-8000-000000000001', 'demo_nicheras.xlsx', 'Hoja1', 12, true)
ON CONFLICT (id) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 5. TITULARES Y RELACIONES N:M (CON HISTORIAL DE CAMBIO DE TITULARIDAD)
-- ----------------------------------------------------------------------------
INSERT INTO public.titulares (
    id, nombre_completo, tipo_persona, dni_cuit, telefono_principal, telefono_original,
    email, direccion, codigo_postal
) VALUES
    ('eeeeeeee-0001-4000-8000-000000000001', 'Titular Ficticio Uno', 'fisica', '20000001', '3572000001', '3572-000001', 'uno@ejemplo.invalid', 'Calle Ficticia 100', '5986'),
    ('eeeeeeee-0002-4000-8000-000000000002', 'Titular Ficticio Dos', 'fisica', '20000002', '3572000002', '03572 15-000002', 'dos@ejemplo.invalid', 'Calle Ficticia 200', '5986'),
    -- Homónimo sin DNI: demuestra que NO se fusionan personas automáticamente solo por nombre
    ('eeeeeeee-0003-4000-8000-000000000003', 'Titular Ficticio Uno', 'fisica', NULL, NULL, NULL, NULL, 'Otra Calle 300', '5986')
ON CONFLICT (id) DO NOTHING;

-- Unidad U1 tuvo titular anterior (histórico) y hoy tiene titular principal + cotitular;
-- además Titular Uno también es titular de U3 (relación N:M verificada).
INSERT INTO public.unidad_titulares (
    unidad_id, titular_id, rol_titularidad, es_vigente, fecha_inicio, fecha_fin, motivo_cambio
) VALUES
    ('dddddddd-0001-4000-8000-000000000001', 'eeeeeeee-0002-4000-8000-000000000002', 'titular_principal', false, '2015-01-10', '2023-05-01', 'Transferencia familiar ficticia'),
    ('dddddddd-0001-4000-8000-000000000001', 'eeeeeeee-0001-4000-8000-000000000001', 'titular_principal', true,  '2023-05-02', NULL, 'Actualización de titularidad'),
    ('dddddddd-0001-4000-8000-000000000001', 'eeeeeeee-0002-4000-8000-000000000002', 'responsable_contacto', true, '2023-05-02', NULL, 'Contacto secundario'),
    ('dddddddd-0003-4000-8000-000000000003', 'eeeeeeee-0001-4000-8000-000000000001', 'titular_principal', true,  '2020-01-01', NULL, NULL),
    ('dddddddd-0004-4000-8000-000000000004', 'eeeeeeee-0003-4000-8000-000000000003', 'titular_principal', true,  '2022-01-01', NULL, NULL);

-- ----------------------------------------------------------------------------
-- 6. FALLECIDOS, OCUPACIONES Y MOVIMIENTOS TRANSACCIONALES
-- ----------------------------------------------------------------------------
INSERT INTO public.fallecidos (
    id, nombre_completo, texto_original_celda, dni, fecha_defuncion, acta_folio, tipo_restos, requiere_revision
) VALUES
    ('ffffffff-0001-4000-8000-000000000001', 'Fallecido Ficticio Alfa', 'Fallecido Ficticio Alfa', '10000001', '2023-04-10', 'Tomo I - F. 10', 'ataud', false),
    ('ffffffff-0002-4000-8000-000000000002', 'Fallecido Ficticio Beta (cenizas)', 'Fallecido Ficticio Beta (cenizas) / nota', NULL, NULL, NULL, 'urna_cenizas', true),
    ('ffffffff-0003-4000-8000-000000000003', 'Fallecido Ficticio Gamma', 'Fallecido Ficticio Gamma', '10000003', '2024-08-19', 'Tomo II - F. 22', 'ataud', false)
ON CONFLICT (id) DO NOTHING;

-- Registrar ingresos iniciales y un traslado interno mediante la función transaccional
SELECT public.registrar_movimiento_fallecido(
    'ffffffff-0001-4000-8000-000000000001', 'ingreso_inicial', NULL,
    'dddddddd-0001-4000-8000-000000000001', 'Ingreso inicial ficticio en Panteón 12A',
    NULL, 'ACTA-DEMO-001', '2023-04-11 10:00:00-03'
);

SELECT public.registrar_movimiento_fallecido(
    'ffffffff-0002-4000-8000-000000000002', 'ingreso_inicial', NULL,
    'dddddddd-0003-4000-8000-000000000003', 'Ingreso inicial ficticio en Nicho 105',
    NULL, 'ACTA-DEMO-002', '2024-01-15 11:00:00-03'
);

SELECT public.registrar_movimiento_fallecido(
    'ffffffff-0003-4000-8000-000000000003', 'ingreso_inicial', NULL,
    'dddddddd-0004-4000-8000-000000000004', 'Ingreso inicial ficticio en Nicho 208B',
    NULL, 'ACTA-DEMO-003', '2024-08-20 09:30:00-03'
);

-- Traslado interno de Fallecido Gamma desde Nicho 208B hacia Panteón 12A (conserva historial)
SELECT public.registrar_movimiento_fallecido(
    'ffffffff-0003-4000-8000-000000000003', 'traslado_interno',
    'dddddddd-0004-4000-8000-000000000004',
    'dddddddd-0001-4000-8000-000000000001',
    'Traslado interno ficticio por solicitud familiar',
    NULL, 'ORD-DEMO-2025-12', '2025-02-01 15:00:00-03'
);

-- ----------------------------------------------------------------------------
-- 7. CONCESIONES, VENCIMIENTOS Y RENOVACIONES (SIN MONTOS INVENTADOS)
-- ----------------------------------------------------------------------------
INSERT INTO public.concesiones_alquileres (
    id, unidad_id, regimen_normalizado, regimen_original, fecha_inicio, fecha_vencimiento,
    fecha_vencimiento_original, fecha_vencimiento_valida, es_vigente, estado_administrativo, requiere_revision
) VALUES
    ('99999999-0001-4000-8000-000000000001', 'dddddddd-0001-4000-8000-000000000001', 'perpetuo', 'PERPETUO', NULL, NULL, NULL, true, true, 'perpetuo', false),
    ('99999999-0002-4000-8000-000000000002', 'dddddddd-0003-4000-8000-000000000003', 'alquilado', 'Alquilado', '2020-01-01', (CURRENT_DATE - INTERVAL '90 days')::date, '2025-03-15', true, true, 'vencido', false),
    ('99999999-0003-4000-8000-000000000003', 'dddddddd-0004-4000-8000-000000000004', 'alquilado', 'Alquilado', '2022-01-01', (CURRENT_DATE + INTERVAL '15 days')::date, '2026-12-25', true, true, 'proximo_vencer', false),
    ('99999999-0004-4000-8000-000000000004', 'dddddddd-0005-4000-8000-000000000005', 'prestado', 'Prestado', NULL, NULL, '#VALUE!', false, true, 'dato_invalido', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.concesiones_renovaciones (
    concesion_id, tipo_evento, fecha_tramite, fecha_vencimiento_anterior, fecha_vencimiento_nueva,
    numero_expediente_recibo, observaciones, registrado_por
) VALUES (
    '99999999-0003-4000-8000-000000000003',
    'prorroga',
    (CURRENT_DATE - INTERVAL '30 days')::date,
    (CURRENT_DATE - INTERVAL '15 days')::date,
    (CURRENT_DATE + INTERVAL '15 days')::date,
    'EXP-DEMO-2026-09',
    'Prórroga de prueba sin montos inventados',
    '22222222-2222-2222-2222-222222222222'
);

-- ----------------------------------------------------------------------------
-- 8. RELEVAMIENTO HISTÓRICO Y FOTOGRAFÍAS
--    Cubre: mismo ID_HISTORICO ('HIST-0001') repetido entre C1, C2 y C3;
--           ficha sin fotografía; par con SHA-256 idéntico conservado sin fusionar;
--           múltiples fotos en una ficha; vínculo opcional NULL por defecto.
-- ----------------------------------------------------------------------------
INSERT INTO public.relevamiento_historico (
    id, sector_id, sector_codigo, id_historico, fila_original, calle_original,
    denominacion_original, tipo_estructura_estilo, familia_titular_historico,
    fechas_registradas, placas_transcripcion, estado_conservacion_normalizado,
    estado_conservacion_original, foto_referencia_original, observaciones,
    unidad_funeraria_id, vinculo_unidad_verificado, requiere_revision
) VALUES
    ('77777777-0001-4000-8000-000000000001', 'aaaaaaaa-0004-4000-8000-000000000004', 'C1', 'HIST-0001',
     'PASAJE 1', 'Entre 1 y 2', '101', 'Neoclásico', 'Familia Patrimonial Ficticia 1',
     '1920 - 1960', 'Epitafio de prueba anonimizado', 'bueno', 'Bueno', 'ref_demo_c1_0001',
     'Ficha con 2 fotos (principal + detalle)', NULL, false, false),

    ('77777777-0002-4000-8000-000000000002', 'aaaaaaaa-0005-4000-8000-000000000005', 'C2', 'HIST-0001',
     'PASAJE 3', 'Entre 3 y 4', '201', 'Granito', 'Familia Patrimonial Ficticia 2',
     '1935 - 1975', 'Placa ficticia', 'regular', 'Regular', NULL,
     'Mismo ID HIST-0001 en sector C2 y SIN fotografía (conservada)', NULL, false, true),

    ('77777777-0003-4000-8000-000000000003', 'aaaaaaaa-0006-4000-8000-000000000006', 'C3', 'HIST-0001',
     'PASAJE 5', 'Entre 5 y 6', '301', 'Hierro forjado', 'Familia Patrimonial Ficticia 3',
     '1915 - 1950', 'Inscripción ficticia', 'deteriorado_herrumbrado', 'herrumbrada', 'ref_demo_c3_0001',
     'Mismo ID HIST-0001 en sector C3', NULL, false, false),

    ('77777777-0004-4000-8000-000000000004', 'aaaaaaaa-0004-4000-8000-000000000004', 'C1', 'HIST-0135',
     'PASAJE 2', 'Entre 2 y 3', '135', 'Mampostería', 'Familia Patrimonial Ficticia 4',
     '1940 - 1980', 'Placa A', 'malo', 'Malo', 'ref_demo_dup_a',
     'Par con fotografía idéntica por SHA-256 (mantenida)', NULL, false, true),

    ('77777777-0005-4000-8000-000000000005', 'aaaaaaaa-0004-4000-8000-000000000004', 'C1', 'HIST-0136',
     'PASAJE 2', 'Entre 2 y 3', '136', 'Mampostería', 'Familia Patrimonial Ficticia 5',
     '1942 - 1982', 'Placa B', 'malo', 'Malo', 'ref_demo_dup_b',
     'Par con fotografía idéntica por SHA-256 (mantenida)', NULL, false, true)
ON CONFLICT (sector_codigo, id_historico) DO NOTHING;

INSERT INTO public.fotografias (
    relevamiento_historico_id, storage_bucket, storage_path_original, storage_path_miniatura,
    nombre_archivo_original, mime_type, tamano_bytes, sha256, es_principal, orden, estado_archivo, observaciones
) VALUES
    -- Dos fotografías asociadas a la misma ficha C1/HIST-0001
    ('77777777-0001-4000-8000-000000000001', 'cementerio-fotos',
     'originales/historico/C1/HIST-0001/frente.jpg', 'miniaturas/historico/C1/HIST-0001/frente.webp',
     'HIST-0001.jpg', 'image/jpeg', 950000, 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111', true, 1, 'disponible', 'Vista frontal'),
    ('77777777-0001-4000-8000-000000000001', 'cementerio-fotos',
     'originales/historico/C1/HIST-0001/placa.jpg', 'miniaturas/historico/C1/HIST-0001/placa.webp',
     'HIST-0001_placa.jpg', 'image/jpeg', 420000, 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222', false, 2, 'disponible', 'Detalle de placa'),
    -- Par con SHA-256 idéntico en C1/HIST-0135 y C1/HIST-0136 (NO fusionado)
    ('77777777-0004-4000-8000-000000000004', 'cementerio-fotos',
     'originales/historico/C1/HIST-0135/foto.jpg', 'miniaturas/historico/C1/HIST-0135/foto.webp',
     'HIST-0135.jpg', 'image/jpeg', 880000, 'cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333', true, 1, 'duplicado_contenido_en_revision', 'Contenido idéntico a C1/HIST-0136'),
    ('77777777-0005-4000-8000-000000000005', 'cementerio-fotos',
     'originales/historico/C1/HIST-0136/foto.jpg', 'miniaturas/historico/C1/HIST-0136/foto.webp',
     'HIST-0136.jpg', 'image/jpeg', 880000, 'cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333cccc3333', true, 1, 'duplicado_contenido_en_revision', 'Contenido idéntico a C1/HIST-0135');

-- ----------------------------------------------------------------------------
-- 9. REGISTRO DE INCONSISTENCIAS DETECTADAS EN EL LOTE FICTICIO
-- ----------------------------------------------------------------------------
INSERT INTO public.importaciones_inconsistencias (
    importacion_lote_id, origen_planilla, origen_hoja, origen_fila, origen_columna,
    tipo_inconsistencia, severidad, valor_original, descripcion, tabla_destino, registro_destino_id
) VALUES
    ('cccccccc-0001-4000-8000-000000000001', 'demo_panteones.xlsx', 'Hoja1', 3, 'N°.',
     'numero_repetido', 'advertencia', '12A', 'Número físico repetido en distinta zona/categoría; conservado sin fusionar',
     'unidades_funerarias', 'dddddddd-0002-4000-8000-000000000002'),
    ('cccccccc-0001-4000-8000-000000000001', 'demo_nicheras.xlsx', 'Hoja1', 12, 'fecha de vencimiento',
     'fecha_invalida', 'error', '#VALUE!', 'Valor no interpretable como fecha en planilla original',
     'concesiones_alquileres', '99999999-0004-4000-8000-000000000004'),
    ('cccccccc-0001-4000-8000-000000000001', 'demo_historico_C2.xlsx', 'BASE_HISTORICA', 2, 'FOTO',
     'foto_faltante', 'info', '', 'Ficha histórica sin fotografía asociada; conservada para carga posterior',
     'relevamiento_historico', '77777777-0002-4000-8000-000000000002');

COMMIT;
