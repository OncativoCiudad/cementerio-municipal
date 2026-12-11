# Migración ETL — Cementerio Municipal de Oncativo (Etapa 3)

Este directorio contiene exclusivamente el **código de migración ETL** (sin datos personales reales ni credenciales).

## Requisitos previos
```bash
pip install -r migration/requirements.txt
```

## Modos de uso

1. **Simulación (`--dry-run`):** Verifica SHA-256 de los respaldos de Etapa 1, genera las 325 miniaturas WebP optimizadas fuera del repositorio y muestra el resumen anonimizado sin escribir en base de datos.
   ```bash
   python3 migration/etl_migrate.py --dry-run
   ```

2. **Migración a PostgreSQL / Supabase (`--execute-db`):** Carga transaccional e idempotente (`ON CONFLICT`) en la base de datos apuntada por `DATABASE_URL`. Puede re-ejecutarse sin duplicar registros.
   ```bash
   export DATABASE_URL="postgresql://..."
   python3 migration/etl_migrate.py --execute-db
   ```

3. **Carga de fotografías a Supabase Storage privado (`--upload-storage`):** Sube los 325 originales JPEG + 325 miniaturas WebP al bucket privado `cementerio-fotos`.
   ```bash
   export SUPABASE_URL="https://<proyecto>.supabase.co"
   export SUPABASE_SERVICE_ROLE_KEY="<clave-privada-solo-servidor>"
   python3 migration/etl_migrate.py --upload-storage
   ```

4. **Reversión de un lote (`--rollback-lote`):** Elimina en orden inverso de claves foráneas un lote específico y lo marca como `revertido`.
   ```bash
   python3 migration/etl_migrate.py --rollback-lote ETL_V1_03_HISTORICO_C1
   ```
