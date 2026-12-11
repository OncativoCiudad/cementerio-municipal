# Matriz de Permisos y Seguridad — Cementerio Municipal de Oncativo

**Arquitectura:** Supabase Auth + PostgreSQL Row Level Security (RLS) + Supabase Storage privado.  
**Principio aplicado:** Mínimo privilegio (*Least Privilege*). Ningún usuario no autenticado (`anon`) puede consultar ni modificar tablas, vistas, funciones RPC ni fotografías.

---

## 1. Definición de Roles

| Rol | Tipo en Supabase | Descripción operativa |
| :--- | :--- | :--- |
| **`anon`** | Rol no autenticado | Visitante sin sesión válida. **Bloqueado al 100 %** sobre datos administrativos, históricos y Storage. |
| **`consulta`** | `authenticated` (`usuarios_perfiles.rol = 'consulta'`) | Personal municipal habilitado solo para búsqueda y lectura (atención al público, consultas de ubicación, catálogo patrimonial). |
| **`operador`** | `authenticated` (`usuarios_perfiles.rol = 'operador'`) | Personal administrativo del cementerio habilitado para cargar y actualizar unidades, titulares, fallecidos, movimientos (vía RPC transaccional), renovaciones, fichas históricas, fotografías y resolver inconsistencias. **Sin borrado físico** ni administración de usuarios/catálogos. |
| **`administrador`** | `authenticated` (`usuarios_perfiles.rol = 'administrador'`) | Dirección/Administración del sistema. Gestiona usuarios y roles, sectores y galerías, lotes de importación, borrados controlados (protegidos por `ON DELETE RESTRICT`), eliminación en Storage y **lectura exclusiva de `auditoria_operaciones`**. |
| **`service_role`** | Solo backend/ETL (NUNCA en frontend) | Reservado exclusivamente para scripts ETL controlados del servidor y tareas de mantenimiento. Nunca debe exponerse en código cliente ni variables `VITE_*` / `NEXT_PUBLIC_*`. |

> **Nota sobre cuentas desactivadas:** Toda política RLS valida `usuarios_perfiles.activo = true` mediante `public.is_active_user()` / `public.has_any_role(...)`. Desactivar un usuario revoca inmediatamente todo acceso a datos y fotografías sin necesidad de borrar su historial ni romper referencias de auditoría.

---

## 2. Matriz de Permisos por Tabla, Vista, RPC y Storage

Leyenda: `R` = SELECT (Lectura), `C` = INSERT (Alta), `U` = UPDATE (Modificación), `D` = DELETE (Eliminación física), `X` = EXECUTE, `—` = Denegado.

| Recurso | `anon` | `consulta` | `operador` | `administrador` | Reglas adicionales / Protecciones |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `usuarios_perfiles` | — | `R` *(solo propio)* | `R` *(solo propio)* | `R, C, U` | Sin `DELETE` físico (se usa `activo = false`). Nadie salvo `administrador` puede cambiar roles. |
| `sectores` | — | `R` | `R` | `R, C, U, D` | `ON DELETE RESTRICT` impide borrar sectores en uso. |
| `grupos_galerias` | — | `R` | `R` | `R, C, U, D` | `ON DELETE RESTRICT` impide borrar grupos con unidades asociadas. |
| `unidades_funerarias` | — | `R` | `R, C, U` | `R, C, U, D` | Toda operación dispara trigger de auditoría. |
| `titulares` | — | `R` | `R, C, U` | `R, C, U, D` | Acceso restringido a usuarios autenticados activos (protección Ley 25.326). |
| `unidad_titulares` | — | `R` | `R, C, U` | `R, C, U, D` | Conserva historial de titularidad (`es_vigente = false`, `fecha_fin`). |
| `fallecidos` | — | `R` | `R, C, U` | `R, C, U, D` | Sin borrado por operadores; trazabilidad completa. |
| `ocupaciones_fallecidos` | — | `R` | `R, C, U` | `R, C, U, D` | Índice único impide doble ocupación activa; trigger impide exceder capacidad verificada. |
| `movimientos_fallecidos` | — | `R` | `R, C` *(vía RPC)* | `R, C` *(vía RPC)* | **Append-only:** `UPDATE` y `DELETE` revocados para todos los roles. |
| `concesiones_alquileres` | — | `R` | `R, C, U` | `R, C, U, D` | Máximo una concesión `es_vigente = true` por unidad. |
| `concesiones_renovaciones` | — | `R` | `R, C` | `R, C` | Historial append-only; sin borrado físico. |
| `relevamiento_historico` | — | `R` | `R, C, U` | `R, C, U, D` | Unicidad compuesta `(sector_codigo, id_historico)`. |
| `fotografias` | — | `R` | `R, C, U` | `R, C, U, D` | Metadatos de archivos del bucket privado. |
| `auditoria_operaciones` | — | — | — | `R` | **Inmutable:** escritura solo por triggers `SECURITY DEFINER`; trigger `BEFORE UPDATE OR DELETE` bloquea alteraciones incluso para `administrador`. |
| `importaciones_lotes` | — | — | — | `R, C, U, D` | Gestión administrativa de lotes ETL. |
| `importaciones_inconsistencias` | — | — | `R, U` | `R, C, U, D` | Operadores pueden revisar y resolver inconsistencias; creación/borrado solo admin. |
| `v_unidades_resumen_ocupacion` *(Vista)* | — | `R` | `R` | `R` | Configurada con `security_invoker = true` (aplica RLS de las tablas subyacentes). |
| `v_fallecidos_ubicacion_actual` *(Vista)* | — | `R` | `R` | `R` | Configurada con `security_invoker = true` (aplica RLS). |
| `registrar_movimiento_fallecido(...)` *(RPC)* | — | — | `X` | `X` | Valida internamente `activo = true` y rol `administrador`/`operador`; bloquea filas con `FOR UPDATE`. |
| **Storage:** bucket `cementerio-fotos` | — | `R` *(URL firmada)* | `R, C, U` *(en `originales/` y `miniaturas/`)* | `R, C, U, D` | Bucket `public = false`, límite 10 MB, solo `image/jpeg`, `image/png`, `image/webp`. |

---

## 3. Reglas de Seguridad de Frontend y Credenciales

1. El frontend solo utilizará `SUPABASE_URL` y `SUPABASE_ANON_KEY` (clave pública restringida por RLS).
2. `SUPABASE_SERVICE_ROLE_KEY` y `DATABASE_URL` residirán exclusivamente en variables de entorno de scripts backend/ETL locales o servidores privados, nunca en GitHub ni en el navegador.
3. No se almacenarán contraseñas en `localStorage` ni en código fuente; la sesión JWT será gestionada únicamente por el cliente oficial de Supabase Auth con expiración y renovación automática.
4. Las fotografías privadas se visualizarán generando URLs firmadas de corta duración (`createSignedUrl(path, 300)` — 5 minutos).
