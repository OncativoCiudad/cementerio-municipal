/* ==========================================================================
   SUPABASE CONFIG — CONFIGURACIÓN PÚBLICA DE CONEXIÓN (SOLO CLAVE ANON/PUBLISHABLE)
   ==========================================================================
   SEGURIDAD:
   - Este archivo SOLO puede contener la URL pública del proyecto y la clave
     pública (publishable / anon) restringida por Row Level Security (RLS).
   - NUNCA colocar aquí service_role, DATABASE_URL ni claves S3.
   - Permite sobreescritura controlada mediante window.__CEMETERY_CONFIG__
     para entornos locales o staging aislados.
   ========================================================================== */

(function initSupabaseConfig() {
    const runtimeOverride = (typeof window !== 'undefined' && window.__CEMETERY_CONFIG__) || {};

    const SUPABASE_CONFIG = Object.freeze({
        url: runtimeOverride.supabaseUrl || 'https://nsykljbhzyikzgnqjnpr.supabase.co',
        // Clave pública publishable/anon (restringida 100% por RLS en PostgreSQL).
        // Se completa con la clave publishable del proyecto o vía runtimeOverride en local.
        anonKey: runtimeOverride.supabaseAnonKey || 'sb_publishable_RpTacOlALDdSQ-KIPVwDdg_RoG7-u0Q',
        storageBucket: runtimeOverride.storageBucket || 'cementerio-fotos',
        signedUrlTtlThumbnailSec: 180, // 3 minutos para miniaturas WebP
        signedUrlTtlOriginalSec: 120,  // 2 minutos para originales JPEG bajo demanda
        defaultPageSize: 25,
        maxRetries: 2,
        retryBaseDelayMs: 600
    });

    if (typeof window !== 'undefined') {
        window.SUPABASE_CONFIG = SUPABASE_CONFIG;
    }
})();
