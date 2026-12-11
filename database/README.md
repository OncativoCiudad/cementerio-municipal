# Base de Datos Definitiva — Cementerio Municipal de Oncativo (PostgreSQL / Supabase)

Esta carpeta contiene los scripts SQL diseñados en la **Etapa 2** para migrar progresivamente la aplicación desde Google Sheets hacia **Supabase (PostgreSQL + Auth + Storage)**.

## Archivos incluidos

1. [`schema.sql`](schema.sql): Extensiones (`pgcrypto`, `pg_trgm`, `unaccent`), 16 tipos enumerados, 16 tablas normalizadas, restricciones de integridad, índices B-Tree/GIN/parciales, triggers `updated_at`, trigger de protección de capacidad física, función transaccional `registrar_movimiento_fallecido(...)`, auditoría inmutable del lado de la base de datos y vistas operativas con `security_invoker = true`.
2. [`rls_policies.sql`](rls_policies.sql): Habilitación de Row Level Security (RLS) en las 16 tablas, revocación total para `anon`, funciones `SECURITY DEFINER` de rol y políticas de mínimo privilegio para `administrador`, `operador` y `consulta`.
3. [`storage_policies.sql`](storage_policies.sql): Creación del bucket privado `cementerio-fotos` (límite 10 MB, JPEG/PNG/WebP) y políticas RLS sobre `storage.objects`.
4. [`seed_test.sql`](seed_test.sql): Datos **100 % ficticios y anonimizados** para pruebas locales y validación automática. **No ejecutar nunca en producción.**

## Orden de ejecución en Supabase (SQL Editor o Supabase CLI)

```bash
# 1. Crear esquema relacional, funciones, triggers y vistas
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/schema.sql

# 2. Aplicar políticas Row Level Security (RLS)
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/rls_policies.sql

# 3. Configurar bucket privado y políticas de Storage
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/storage_policies.sql

# 4. (SOLO EN ENTORNOS DE PRUEBA / LOCAL) Cargar datos ficticios
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f database/seed_test.sql
```

## Principios de diseño aplicados

- **Identidad estable:** Cada entidad usa UUID interno independiente de la numeración física (`numero_original` como `text` para conservar alfanuméricos como `12A`, `12B`).
- **No pérdida de datos:** Se preservan valores originales (`categoria_original`, `regimen_original`, `fecha_vencimiento_original`, `texto_original_celda`, `datos_origen_jsonb`) y trazabilidad hasta planilla/hoja/fila.
- **Separación conceptual:** Capacidad física, fallecidos alojados, disponibilidad administrativa, titularidad y vencimientos están desacoplados; nunca se infiere disponibilidad ni perpetuidad por ausencia de datos.
- **Trazabilidad inviolable:** `auditoria_operaciones` registra cambios desde triggers de PostgreSQL e impide `UPDATE`/`DELETE` por cualquier rol.
- **Sin secretos ni datos reales:** Ningún archivo en `database/` contiene datos personales reales ni claves de acceso.
