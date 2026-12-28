# Requerimientos Registrados para la Futura Etapa 5 — Rediseño Visual y Usabilidad Integral

Documento de continuidad registrado durante la **Etapa 4.4.3** (sin ejecutar aún el rediseño estético integral, que corresponde formalmente a la **Etapa 5**).

## Lineamientos obligatorios para la Etapa 5

La Etapa 5 deberá contemplar tanto el **diseño visual** como la **usabilidad** de toda la aplicación municipal del Cementerio de Oncativo, incorporando los siguientes requerimientos definidos por el usuario:

1. **Simplificar la cantidad de filtros visibles:** reducir la sobrecarga inicial en las pantallas principales (*Panteones y Nichos*, *Gestión de Restos* y *Alquileres y Vencimientos*).
2. **Separar filtros principales y avanzados:** mostrar de forma inmediata los criterios cotidianos más frecuentes y agrupar los filtros específicos/avanzados en un panel desplegable limpio.
3. **Utilizar terminología administrativa sencilla:** reemplazar términos técnicos o ambiguos por vocabulario municipal claro y consistente en toda la aplicación.
4. **Reducir la saturación visual:** mejorar jerarquía tipográfica, espaciado, contraste (modos claro y oscuro), densidad de tablas y tarjetas resumen.
5. **Unificar criterios de búsqueda, navegación y formularios:** mantener un comportamiento homogéneo de buscadores, encabezados, accesos a fichas, confirmaciones y mensajes de estado en todos los módulos.
6. **Separar las configuraciones administrativas de las operaciones cotidianas:** ubicar parámetros de administración (como *Configuración Normativa*, gestión de usuarios y auditoría) en un espacio administrativo diferenciado de la operación diaria de ventanilla.
7. **Mejorar la experiencia de usuario de manera integral:** optimizar flujos frecuentes del personal municipal minimizando clics innecesarios y evitando confusiones entre estados administrativos, ubicación física y ocupación.

## Aportes adicionales registrados en la Etapa 4.5 (Relevamiento Histórico y Fotografías)

8. **Vista dual Tabla / Galería de tarjetas en Relevamiento Histórico:** incorporar un conmutador limpio entre el listado tabular actual y una grilla visual de miniaturas WebP para recorridos fotográficos rápidos por sector C1, C2 y C3.
9. **Gestos táctiles avanzados en el visor de fotografías:** sumar soporte nativo de *pinch-to-zoom* y deslizamiento lateral (*swipe*) en teléfonos y tablets municipales, complementando los botones y atajos de teclado ya implementados.
10. **Separación de diagnósticos técnicos de Storage:** mover el detalle extendido de cuota y consistencia del bucket privado (`cementerio-fotos`) al futuro panel administrativo unificado, dejando en el módulo operativo solo un indicador compacto.
11. **Comparador visual de pares SHA-256 en revisión:** ofrecer en la Etapa 5 una vista comparativa lado a lado para facilitar al administrador la revisión de los 3 pares de fotografías históricas con contenido idéntico sin alterar fuentes originales.

## Aportes adicionales registrados en la Etapa 4.6 (Inicio y Buscador General)

12. **Barra de búsqueda rápida global en encabezado (opcional en Etapa 5):** evaluar un atajo de teclado (`Ctrl+K` / `/`) desde cualquier módulo que lleve directamente al Buscador General de Inicio manteniendo el foco y la simplicidad visual.
13. **Jerarquía visual renovada para la Página de Inicio:** en la Etapa 5, aplicar tipografía, grilla de métricas y tarjetas de atención con mayor respiro visual, separación clara entre acciones frecuentes y herramientas administrativas, y vistas compactas en pantallas móviles.
14. **Bandeja unificada de atención administrativa (post-Etapa 4.7):** integrar los avisos de inconsistencias y auditoría directamente con el módulo de Auditoría e Inconsistencias una vez completada la Etapa 4.7.

## Aportes adicionales registrados en la Etapa 4.7 (Auditoría, Inconsistencias y Gestión de Usuarios)

15. **Espacio administrativo dedicado (Etapa 5):** agrupar *Configuración Normativa*, *Auditoría de Operaciones*, *Gestión de Usuarios* y *Estado y Seguridad* en un bloque administrativo diferenciado del menú operativo diario de ventanilla.
16. **Invitación directa de usuarios desde la aplicación (opcional con Edge Function):** cuando se disponga de despliegue administrado de Supabase Edge Functions (`supabase functions deploy`), incorporar una Edge Function verificada por JWT + rol `administrador` para emitir invitaciones por correo sin requerir ingresar al Supabase Dashboard, manteniendo el flujo actual de habilitación de perfil como respaldo.
