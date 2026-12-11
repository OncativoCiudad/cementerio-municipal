/* ==========================================================================
   STORAGE SERVICE — ACCESO SEGURO A SUPABASE STORAGE PRIVADO (URLs FIRMADAS)
   ==========================================================================
   - Usa únicamente el bucket privado 'cementerio-fotos' vía SDK autenticado.
   - NO utiliza credenciales S3 ni enlaces públicos de Google Drive.
   - Miniaturas WebP para vistas generales; originales JPEG solo bajo demanda.
   - Caché en memoria con expiración estricta (limpiada al cerrar sesión).
   ========================================================================== */

class PrivateStorageService {
    constructor() {
        this.urlCache = new Map(); // path -> { signedUrl, expiresAtMs }
    }

    _getBucket() {
        return (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.storageBucket) || 'cementerio-fotos';
    }

    clearCache() {
        this.urlCache.clear();
    }

    /**
     * Genera una URL firmada temporal para un objeto del bucket privado.
     * Requiere sesión autenticada válida (verificada en cliente y por RLS en Supabase Storage).
     */
    async createSignedUrl(storagePath, ttlSeconds = 120) {
        if (!storagePath) return null;

        const now = Date.now();
        const cached = this.urlCache.get(storagePath);
        // Margen de seguridad de 15 segundos antes de la expiración real
        if (cached && cached.expiresAtMs - 15000 > now) {
            return cached.signedUrl;
        }

        const bucket = this._getBucket();
        const safeTtl = Math.min(Math.max(parseInt(ttlSeconds, 10) || 120, 15), 600);

        const res = await window.supabaseGateway.execute(
            async (client) => {
                return await client.storage.from(bucket).createSignedUrl(storagePath, safeTtl);
            },
            { dedupeKey: `signed_url:${storagePath}`, requireAuth: true }
        );

        const signedUrl = res && res.data ? res.data.signedUrl : null;
        if (signedUrl) {
            this.urlCache.set(storagePath, {
                signedUrl,
                expiresAtMs: now + safeTtl * 1000
            });
        }
        return signedUrl;
    }

    /**
     * Obtiene URL firmada temporal de la miniatura WebP para vistas de listado/tarjetas.
     */
    async getThumbnailUrl(fotoRecord) {
        if (!fotoRecord) return null;
        const path = fotoRecord.storage_path_miniatura || fotoRecord.storage_path_original;
        const ttl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.signedUrlTtlThumbnailSec) || 180;
        return this.createSignedUrl(path, ttl);
    }

    /**
     * Obtiene URL firmada temporal del archivo original JPEG únicamente cuando el usuario lo solicita.
     */
    async getOriginalUrl(fotoRecord) {
        if (!fotoRecord || !fotoRecord.storage_path_original) return null;
        const ttl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.signedUrlTtlOriginalSec) || 120;
        return this.createSignedUrl(fotoRecord.storage_path_original, ttl);
    }
}

window.storageService = new PrivateStorageService();
