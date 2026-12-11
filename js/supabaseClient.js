/* ==========================================================================
   SUPABASE CLIENT GATEWAY — CAPA CENTRALIZADA DE ACCESO A SUPABASE
   ==========================================================================
   - SDK oficial @supabase/supabase-js v2.
   - Tratamiento centralizado de errores (red, sesión vencida, RLS, constraints).
   - Reintentos controlados solo para errores transitorios de red/5xx.
   - Prevención de solicitudes duplicadas en vuelo (deduplicación).
   - Helper de consultas paginadas y filtradas del lado de PostgreSQL.
   - Bloqueo estricto: ninguna consulta de negocio corre sin sesión verificada.
   ========================================================================== */

class SupabaseGateway {
    constructor() {
        this.config = window.SUPABASE_CONFIG || {};
        this.client = null;
        this.inFlight = new Map();
        this.connectionState = 'init'; // init | connected | offline | error | unconfigured
        this.stateListeners = [];
        this.initError = null;

        this._initClient();
        this._bindNetworkEvents();
    }

    _initClient() {
        if (!window.supabase || typeof window.supabase.createClient !== 'function') {
            this.connectionState = 'error';
            this.initError = 'No se pudo cargar el SDK oficial de Supabase. Verificá tu conexión a internet.';
            return;
        }

        if (!this.config.url || !this.config.anonKey) {
            this.connectionState = 'unconfigured';
            this.initError = 'Falta configurar la clave pública (publishable/anon) de Supabase en js/supabaseConfig.js.';
            return;
        }

        // Validación defensiva: impedir accidentalmente el uso de claves secretas/service_role en el navegador
        const keyStr = String(this.config.anonKey).trim();
        if (keyStr.startsWith('sb_secret_') || this._looksLikeServiceRoleJwt(keyStr)) {
            this.connectionState = 'error';
            this.initError = 'BLOQUEO DE SEGURIDAD: Se detectó una clave privilegiada en el frontend. Usá únicamente la clave publishable/anon.';
            return;
        }

        try {
            this.client = window.supabase.createClient(this.config.url, keyStr, {
                auth: {
                    persistSession: true,
                    autoRefreshToken: true,
                    detectSessionInUrl: true,
                    storageKey: 'cementerio_oncativo_auth_v1'
                },
                global: {
                    headers: { 'x-client-info': 'cementerio-oncativo-web/4.2' }
                }
            });
            this.connectionState = navigator.onLine ? 'connected' : 'offline';
        } catch (err) {
            this.connectionState = 'error';
            this.initError = `Error al inicializar cliente Supabase: ${err.message || err}`;
        }
    }

    _looksLikeServiceRoleJwt(token) {
        try {
            const parts = token.split('.');
            if (parts.length !== 3) return false;
            const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
            return payload && payload.role === 'service_role';
        } catch (_) {
            return false;
        }
    }

    _bindNetworkEvents() {
        window.addEventListener('online', () => {
            this._setConnectionState(this.client ? 'connected' : 'error');
        });
        window.addEventListener('offline', () => {
            this._setConnectionState('offline');
        });
    }

    onConnectionStateChange(listener) {
        this.stateListeners.push(listener);
        listener(this.connectionState, this.initError);
    }

    _setConnectionState(state, detail = null) {
        this.connectionState = state;
        if (detail !== null) this.initError = detail;
        this.stateListeners.forEach((fn) => {
            try { fn(this.connectionState, this.initError); } catch (_) {}
        });
    }

    isReady() {
        return Boolean(this.client);
    }

    getClient() {
        if (!this.client) {
            throw this.normalizeError(new Error(this.initError || 'Cliente Supabase no inicializado.'));
        }
        return this.client;
    }

    /**
     * Normaliza errores de Auth, PostgREST, PostgreSQL, Storage y Red a mensajes claros en español.
     */
    normalizeError(err) {
        if (!err) {
            return { code: 'UNKNOWN', message: 'Error desconocido.', retryable: false, isAuthExpired: false, isPermissionDenied: false };
        }
        if (err._normalized) return err;

        const rawMsg = String(err.message || err.error_description || err.msg || err);
        const code = String(err.code || err.status || '');
        const lower = rawMsg.toLowerCase();

        // Sin conexión / fallo de red
        if (!navigator.onLine || lower.includes('failed to fetch') || lower.includes('networkerror') || lower.includes('load failed') || lower.includes('network request failed')) {
            this._setConnectionState('offline');
            return {
                _normalized: true,
                code: 'NETWORK_ERROR',
                message: 'Sin conexión con el servidor de Supabase. Verificá tu conexión a internet e intentá nuevamente.',
                retryable: true,
                isAuthExpired: false,
                isPermissionDenied: false
            };
        }

        // Credenciales incorrectas
        if (lower.includes('invalid login credentials') || code === 'invalid_credentials') {
            return {
                _normalized: true,
                code: 'INVALID_CREDENTIALS',
                message: 'Correo electrónico o contraseña incorrectos.',
                retryable: false,
                isAuthExpired: false,
                isPermissionDenied: false
            };
        }

        // Sesión vencida / JWT inválido
        if (code === '401' || code === 'PGRST301' || lower.includes('jwt expired') || lower.includes('invalid jwt') || lower.includes('refresh token')) {
            return {
                _normalized: true,
                code: 'AUTH_EXPIRED',
                message: 'Tu sesión expiró o no es válida. Iniciá sesión nuevamente.',
                retryable: false,
                isAuthExpired: true,
                isPermissionDenied: false
            };
        }

        // Permiso denegado por RLS o privilegios PostgreSQL
        if (code === '42501' || code === '403' || lower.includes('permission denied') || lower.includes('row-level security') || lower.includes('violates row-level security')) {
            return {
                _normalized: true,
                code: 'PERMISSION_DENIED',
                message: 'No tenés permisos suficientes para realizar esta operación (bloqueado por seguridad de base de datos).',
                retryable: false,
                isAuthExpired: false,
                isPermissionDenied: true
            };
        }

        // Restricciones de integridad PostgreSQL
        if (code === '23505') {
            return { _normalized: true, code, message: 'Ya existe un registro con ese identificador único.', retryable: false, isAuthExpired: false, isPermissionDenied: false };
        }
        if (code === '23503') {
            return { _normalized: true, code, message: 'No se puede completar la operación porque el registro está vinculado a otros datos.', retryable: false, isAuthExpired: false, isPermissionDenied: false };
        }
        if (code === '23514') {
            return { _normalized: true, code, message: `Validación de integridad rechazada: ${rawMsg}`, retryable: false, isAuthExpired: false, isPermissionDenied: false };
        }

        // Errores 5xx transitorios
        if (/^5\d\d$/.test(code)) {
            return {
                _normalized: true,
                code,
                message: 'El servicio de Supabase respondió con un error temporal. Reintentá en unos segundos.',
                retryable: true,
                isAuthExpired: false,
                isPermissionDenied: false
            };
        }

        return {
            _normalized: true,
            code: code || 'APP_ERROR',
            message: rawMsg,
            retryable: false,
            isAuthExpired: false,
            isPermissionDenied: false
        };
    }

    /**
     * Ejecuta una operación con deduplicación opcional y reintentos controlados para fallos transitorios.
     */
    async execute(opFn, { dedupeKey = null, retries = null, requireAuth = true } = {}) {
        const runner = async () => {
            const client = this.getClient();
            if (requireAuth) {
                const { data: sessData, error: sessErr } = await client.auth.getSession();
                if (sessErr || !sessData || !sessData.session) {
                    const authErr = this.normalizeError({ code: '401', message: 'Sesión no autenticada.' });
                    if (window.auth && typeof window.auth.handleExpiredSession === 'function') {
                        window.auth.handleExpiredSession();
                    }
                    throw authErr;
                }
            }

            const maxRetries = retries !== null ? retries : (this.config.maxRetries ?? 2);
            const baseDelay = this.config.retryBaseDelayMs ?? 600;
            let lastErr = null;

            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    const result = await opFn(client);
                    if (result && result.error) {
                        throw result.error;
                    }
                    if (this.connectionState !== 'connected') {
                        this._setConnectionState('connected');
                    }
                    return result;
                } catch (err) {
                    const norm = this.normalizeError(err);
                    lastErr = norm;

                    if (norm.isAuthExpired && window.auth && typeof window.auth.handleExpiredSession === 'function') {
                        window.auth.handleExpiredSession();
                    }
                    if (!norm.retryable || attempt >= maxRetries) {
                        throw norm;
                    }
                    await new Promise((r) => setTimeout(r, baseDelay * Math.pow(2, attempt)));
                }
            }
            throw lastErr;
        };

        if (!dedupeKey) {
            return runner();
        }
        if (this.inFlight.has(dedupeKey)) {
            return this.inFlight.get(dedupeKey);
        }
        const promise = runner().finally(() => {
            this.inFlight.delete(dedupeKey);
        });
        this.inFlight.set(dedupeKey, promise);
        return promise;
    }

    /**
     * Escapa caracteres reservados de filtros PostgREST (.or / ilike) para evitar errores de sintaxis.
     */
    sanitizeFilterValue(raw) {
        return String(raw ?? '')
            .trim()
            .replace(/[\\%_*(),]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    /**
     * Consulta paginada y filtrada del lado de PostgreSQL (Etapa 4.2+).
     * Evita descargas masivas en el cliente.
     */
    async queryPaginated(tableOrView, {
        select = '*',
        page = 1,
        pageSize = null,
        filters = [],
        orFilter = null,
        orderBy = null,
        ascending = true,
        secondaryOrderBy = null,
        dedupeKey = null
    } = {}) {
        const size = Math.min(Math.max(parseInt(pageSize || this.config.defaultPageSize || 25, 10), 1), 100);
        const safePage = Math.max(parseInt(page || 1, 10), 1);
        const from = (safePage - 1) * size;
        const to = from + size - 1;

        const res = await this.execute(
            async (client) => {
                let q = client.from(tableOrView).select(select, { count: 'exact' });
                for (const f of filters) {
                    if (f && f.column && f.op && typeof q[f.op] === 'function') {
                        q = q[f.op](f.column, f.value);
                    }
                }
                if (orFilter) {
                    q = q.or(orFilter);
                }
                if (orderBy) {
                    q = q.order(orderBy, { ascending });
                }
                if (secondaryOrderBy && secondaryOrderBy !== orderBy) {
                    q = q.order(secondaryOrderBy, { ascending: true });
                }
                q = q.range(from, to);
                return await q;
            },
            { dedupeKey, requireAuth: true }
        );

        const total = typeof res.count === 'number' ? res.count : 0;
        return {
            rows: res.data || [],
            total,
            page: safePage,
            pageSize: size,
            totalPages: Math.max(1, Math.ceil(total / size))
        };
    }

    /**
     * Conteo liviano HEAD (sin descargar filas) para indicadores de resumen.
     */
    async countRows(tableOrView, { filters = [], dedupeKey = null } = {}) {
        const res = await this.execute(
            async (client) => {
                let q = client.from(tableOrView).select('*', { count: 'exact', head: true });
                for (const f of filters) {
                    if (f && f.column && f.op && typeof q[f.op] === 'function') {
                        q = q[f.op](f.column, f.value);
                    }
                }
                return await q;
            },
            { dedupeKey, requireAuth: true }
        );
        return typeof res.count === 'number' ? res.count : 0;
    }
}

window.supabaseGateway = new SupabaseGateway();
