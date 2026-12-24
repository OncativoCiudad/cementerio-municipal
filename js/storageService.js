/* ==========================================================================
   STORAGE SERVICE — ACCESO SEGURO A SUPABASE STORAGE PRIVADO (ETAPA 4.5)
   ==========================================================================
   - Usa únicamente el bucket privado 'cementerio-fotos' vía SDK autenticado.
   - NO utiliza credenciales S3, enlaces públicos permanentes ni Google Drive.
   - Miniaturas WebP firmadas (batch por página) para vistas generales;
     originales JPEG/PNG/WebP solo bajo demanda al abrir visor ampliado.
   - Caché en memoria con expiración estricta + renovación forzada ante error
     (limpiada automáticamente al cerrar sesión).
   - Validación real de archivos (MIME, límite 10 MB, magic bytes binarios,
     dimensiones), cálculo SHA-256, generación de miniatura WebP en cliente,
     rutas opacas UUID sin PII y carga con upsert:false (jamás sobrescribe).
   ========================================================================== */

class PrivateStorageService {
    constructor() {
        this.urlCache = new Map(); // path -> { signedUrl, expiresAtMs }
        this.MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB (coincide con bucket file_size_limit)
        this.ALLOWED_MIMES = ['image/jpeg', 'image/png', 'image/webp'];
    }

    _getBucket() {
        return (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.storageBucket) || 'cementerio-fotos';
    }

    clearCache() {
        this.urlCache.clear();
    }

    invalidatePath(storagePath) {
        if (storagePath) this.urlCache.delete(storagePath);
    }

    /**
     * Genera una URL firmada temporal para un objeto del bucket privado.
     * Si forceRefresh = true, ignora la caché y renueva la firma ante Supabase.
     */
    async createSignedUrl(storagePath, ttlSeconds = 120, forceRefresh = false) {
        if (!storagePath) return null;

        const now = Date.now();
        if (!forceRefresh) {
            const cached = this.urlCache.get(storagePath);
            // Margen de seguridad de 15 segundos antes de la expiración real
            if (cached && cached.expiresAtMs - 15000 > now) {
                return cached.signedUrl;
            }
        } else {
            this.urlCache.delete(storagePath);
        }

        const bucket = this._getBucket();
        const safeTtl = Math.min(Math.max(parseInt(ttlSeconds, 10) || 120, 15), 600);

        const res = await window.supabaseGateway.execute(
            async (client) => {
                return await client.storage.from(bucket).createSignedUrl(storagePath, safeTtl);
            },
            { dedupeKey: forceRefresh ? null : `signed_url:${storagePath}`, requireAuth: true }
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
     * Genera URLs firmadas en lote (1 sola llamada HTTP para las miniaturas de una página).
     * Devuelve Map<storagePath, { signedUrl, error }>.
     */
    async createSignedUrlsBatch(storagePaths, ttlSeconds = 180, forceRefresh = false) {
        const result = new Map();
        const unique = Array.from(new Set((storagePaths || []).filter(Boolean)));
        if (!unique.length) return result;

        const now = Date.now();
        const toFetch = [];

        unique.forEach((p) => {
            if (!forceRefresh) {
                const cached = this.urlCache.get(p);
                if (cached && cached.expiresAtMs - 15000 > now) {
                    result.set(p, { signedUrl: cached.signedUrl, error: null });
                    return;
                }
            } else {
                this.urlCache.delete(p);
            }
            toFetch.push(p);
        });

        if (!toFetch.length) return result;

        const bucket = this._getBucket();
        const safeTtl = Math.min(Math.max(parseInt(ttlSeconds, 10) || 180, 15), 600);

        try {
            const res = await window.supabaseGateway.execute(
                async (client) => {
                    return await client.storage.from(bucket).createSignedUrls(toFetch, safeTtl);
                },
                { dedupeKey: forceRefresh ? null : `signed_batch:${toFetch.join('|').slice(0, 160)}`, requireAuth: true }
            );

            const items = Array.isArray(res?.data) ? res.data : [];
            items.forEach((item, idx) => {
                const p = item?.path || toFetch[idx];
                if (!p) return;
                if (item?.signedUrl && !item?.error) {
                    this.urlCache.set(p, {
                        signedUrl: item.signedUrl,
                        expiresAtMs: now + safeTtl * 1000
                    });
                    result.set(p, { signedUrl: item.signedUrl, error: null });
                } else {
                    result.set(p, {
                        signedUrl: null,
                        error: item?.error || 'Objeto no encontrado o inaccesible en Storage privado'
                    });
                }
            });
            // Asegurar entrada para cualquier path que no vino en la respuesta
            toFetch.forEach((p) => {
                if (!result.has(p)) {
                    result.set(p, { signedUrl: null, error: 'Archivo no disponible en Storage privado' });
                }
            });
        } catch (batchErr) {
            // Fallback por elemento individual para aislar archivos inexistentes de errores de red
            await Promise.allSettled(toFetch.map(async (p) => {
                try {
                    const url = await this.createSignedUrl(p, safeTtl, forceRefresh);
                    result.set(p, { signedUrl: url, error: url ? null : 'Sin URL firmada' });
                } catch (e) {
                    const norm = window.supabaseGateway ? window.supabaseGateway.normalizeError(e) : { message: String(e?.message || e) };
                    result.set(p, { signedUrl: null, error: norm.message });
                }
            }));
        }

        return result;
    }

    /**
     * Obtiene URL firmada temporal de la miniatura WebP para vistas de listado/tarjetas.
     */
    async getThumbnailUrl(fotoRecord, forceRefresh = false) {
        if (!fotoRecord) return null;
        const path = fotoRecord.storage_path_miniatura || fotoRecord.storage_path_original;
        const ttl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.signedUrlTtlThumbnailSec) || 180;
        return this.createSignedUrl(path, ttl, forceRefresh);
    }

    /**
     * Obtiene URL firmada temporal del archivo original únicamente cuando el usuario lo solicita.
     */
    async getOriginalUrl(fotoRecord, forceRefresh = false) {
        if (!fotoRecord || !fotoRecord.storage_path_original) return null;
        const ttl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.signedUrlTtlOriginalSec) || 120;
        return this.createSignedUrl(fotoRecord.storage_path_original, ttl, forceRefresh);
    }

    /* ======================================================================
       VALIDACIÓN REAL, SHA-256, MINIATURA WEBP Y CARGA SEGURA (ETAPA 4.5)
       ====================================================================== */

    /**
     * Detecta el formato real inspeccionando los magic bytes binarios del archivo
     * (evita aceptar archivos falsificados con extensión .jpg/.png/.webp).
     */
    _detectMimeFromMagicBytes(uint8) {
        if (!uint8 || uint8.length < 12) return null;
        // JPEG: FF D8 FF
        if (uint8[0] === 0xFF && uint8[1] === 0xD8 && uint8[2] === 0xFF) {
            return 'image/jpeg';
        }
        // PNG: 89 50 4E 47 0D 0A 1A 0A
        if (uint8[0] === 0x89 && uint8[1] === 0x50 && uint8[2] === 0x4E && uint8[3] === 0x47
            && uint8[4] === 0x0D && uint8[5] === 0x0A && uint8[6] === 0x1A && uint8[7] === 0x0A) {
            return 'image/png';
        }
        // WebP: RIFF....WEBP
        if (uint8[0] === 0x52 && uint8[1] === 0x49 && uint8[2] === 0x46 && uint8[3] === 0x46
            && uint8[8] === 0x57 && uint8[9] === 0x45 && uint8[10] === 0x42 && uint8[11] === 0x50) {
            return 'image/webp';
        }
        return null;
    }

    /**
     * Valida tamaño, contenido binario real (magic bytes) y dimensiones de la imagen.
     * Devuelve { mimeType, extension, sizeBytes, width, height, sha256 }.
     */
    async validateImageFile(file) {
        if (!file) {
            throw new Error('No se seleccionó ningún archivo de imagen.');
        }
        if (!file.size || file.size <= 0) {
            throw new Error('El archivo seleccionado está vacío.');
        }
        if (file.size > this.MAX_FILE_BYTES) {
            const mb = (file.size / (1024 * 1024)).toFixed(2);
            throw new Error(`La imagen pesa ${mb} MB y supera el límite máximo permitido de 10 MB.`);
        }

        const arrayBuf = await file.arrayBuffer();
        const headerBytes = new Uint8Array(arrayBuf.slice(0, 16));
        const realMime = this._detectMimeFromMagicBytes(headerBytes);
        if (!realMime || !this.ALLOWED_MIMES.includes(realMime)) {
            throw new Error('El contenido real del archivo no corresponde a una imagen válida JPEG, PNG o WebP.');
        }

        const extMap = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
        const [dims, sha256] = await Promise.all([
            this._readImageDimensions(file),
            this.computeSha256Hex(arrayBuf)
        ]);

        return {
            mimeType: realMime,
            extension: extMap[realMime] || 'jpg',
            sizeBytes: file.size,
            width: dims.width,
            height: dims.height,
            sha256
        };
    }

    _readImageDimensions(file) {
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                const width = img.naturalWidth || img.width || 0;
                const height = img.naturalHeight || img.height || 0;
                URL.revokeObjectURL(url);
                if (width <= 0 || height <= 0) {
                    reject(new Error('No se pudieron leer las dimensiones válidas de la imagen.'));
                    return;
                }
                resolve({ width, height });
            };
            img.onerror = () => {
                URL.revokeObjectURL(url);
                reject(new Error('La imagen está dañada o el navegador no puede decodificarla.'));
            };
            img.src = url;
        });
    }

    async computeSha256Hex(bufferOrFile) {
        const buf = bufferOrFile instanceof ArrayBuffer ? bufferOrFile : await bufferOrFile.arrayBuffer();
        if (typeof crypto === 'undefined' || !crypto.subtle) {
            throw new Error('Este navegador no soporta Web Crypto SHA-256 (requiere HTTPS o localhost).');
        }
        const hashBuf = await crypto.subtle.digest('SHA-256', buf);
        return Array.from(new Uint8Array(hashBuf))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
    }

    /**
     * Genera una miniatura WebP optimizada sin alterar el archivo original.
     */
    async generateWebpThumbnail(file, maxSide = 480, quality = 0.78) {
        const url = URL.createObjectURL(file);
        try {
            const img = await new Promise((resolve, reject) => {
                const i = new Image();
                i.onload = () => resolve(i);
                i.onerror = () => reject(new Error('No se pudo decodificar la imagen para generar la miniatura WebP.'));
                i.src = url;
            });

            const origW = img.naturalWidth || img.width;
            const origH = img.naturalHeight || img.height;
            const ratio = Math.min(1, maxSide / Math.max(origW, origH));
            const targetW = Math.max(1, Math.round(origW * ratio));
            const targetH = Math.max(1, Math.round(origH * ratio));

            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error('Contexto Canvas 2D no disponible.');
            ctx.drawImage(img, 0, 0, targetW, targetH);

            const blob = await new Promise((resolve, reject) => {
                canvas.toBlob(
                    (b) => (b ? resolve(b) : reject(new Error('No se pudo codificar la miniatura WebP.'))),
                    'image/webp',
                    quality
                );
            });

            return { blob, width: targetW, height: targetH, sizeBytes: blob.size };
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    /**
     * Construye rutas seguras en Storage privado con UUID (sin nombres, DNI ni PII).
     */
    buildSafeStoragePaths(scope = 'unidades', extension = 'jpg') {
        const now = new Date();
        const yyyy = String(now.getUTCFullYear());
        const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
        const safeScope = scope === 'historico' ? 'historico' : 'unidades';
        const safeExt = ['jpg', 'png', 'webp'].includes(extension) ? extension : 'jpg';
        const uid = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
            ? crypto.randomUUID()
            : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;

        return {
            originalPath: `originales/${safeScope}/uploads/${yyyy}/${mm}/${uid}.${safeExt}`,
            thumbnailPath: `miniaturas/${safeScope}/uploads/${yyyy}/${mm}/${uid}.webp`
        };
    }

    /**
     * Sube un objeto al bucket privado con upsert: false (nunca sobrescribe existentes).
     */
    async uploadFile(storagePath, blobOrFile, contentType) {
        const bucket = this._getBucket();
        return await window.supabaseGateway.execute(
            async (client) => {
                return await client.storage.from(bucket).upload(storagePath, blobOrFile, {
                    contentType: contentType || blobOrFile.type || 'application/octet-stream',
                    cacheControl: '3600',
                    upsert: false
                });
            },
            { requireAuth: true }
        );
    }

    /**
     * Limpieza controlada únicamente para compensar cargas pendientes abortadas.
     * Las políticas RLS de Storage bloquean cualquier eliminación de fotos
     * migradas, confirmadas o archivadas; devuelve { ok, removedCount, error }
     * para garantizar que PostgreSQL no pierda la referencia si falla la red.
     */
    async removeObjects(paths) {
        const list = Array.from(new Set((paths || []).filter(Boolean)));
        if (!list.length) return { ok: true, removedCount: 0, error: null };
        const bucket = this._getBucket();
        try {
            const res = await window.supabaseGateway.execute(
                async (client) => client.storage.from(bucket).remove(list),
                { requireAuth: true }
            );
            list.forEach((p) => this.invalidatePath(p));
            const removedCount = Array.isArray(res?.data) ? res.data.length : list.length;
            return { ok: true, removedCount, error: null };
        } catch (err) {
            const norm = window.supabaseGateway
                ? window.supabaseGateway.normalizeError(err)
                : { message: String(err?.message || err) };
            return { ok: false, removedCount: 0, error: norm.message };
        }
    }
}

window.storageService = new PrivateStorageService();
