/* ==========================================================================
   APP UI CONTROLLER — ETAPA 4.1 (CONEXIÓN EXCLUSIVA CON SUPABASE Y AUTH REAL)
   ==========================================================================
   - Elimina toda dependencia de Google Sheets, GViz, Apps Script y localStorage
     administrativo.
   - Carga datos livianos (conteos HEAD) ÚNICAMENTE tras verificar sesión y rol.
   - Mantiene deshabilitados los módulos operativos aún no migrados (Etapa 4.2+)
     para evitar mostrar información antigua como si fuera actual.
   ========================================================================== */

class AppUI {
    constructor() {
        this.activeTab = 'inicio';
        this._hasLoadedSummary = false;
        this._sampleFoto = null;
    }

    async init() {
        this.setupTabNavigation();
        this.setupThemeToggle();
        this.setupGlobalModalEvents();

        // Escuchar estado de conexión de SupabaseGateway
        if (window.supabaseGateway) {
            window.supabaseGateway.onConnectionStateChange((state, detail) => {
                this.updateConnectionBadge(state, detail);
            });
        }

        // Reaccionar al ciclo de vida de autenticación real
        if (window.auth) {
            window.auth.onAuthChange((eventName, authState) => {
                if (authState.isLoggedIn) {
                    this.applyRoleNavigation(authState.role);
                    this.switchTab('inicio');
                } else {
                    this._hasLoadedSummary = false;
                    this._sampleFoto = null;
                    this.clearSensitiveUI();
                }
            });

            await window.auth.init();
        }
    }

    updateConnectionBadge(state, detail) {
        const badge = document.getElementById('cloud-sync-badge');
        if (!badge) return;
        const dot = badge.querySelector('.pulse-dot');
        const text = badge.querySelector('.sync-text');

        if (state === 'connected') {
            if (dot) dot.className = 'pulse-dot green';
            if (text) text.textContent = 'Supabase: Conectado';
            badge.title = 'Conexión segura activa con Supabase';
        } else if (state === 'offline') {
            if (dot) dot.className = 'pulse-dot red';
            if (text) text.textContent = 'Supabase: Sin conexión';
            badge.title = 'Sin conexión a internet';
        } else if (state === 'unconfigured') {
            if (dot) dot.className = 'pulse-dot yellow';
            if (text) text.textContent = 'Supabase: Pendiente de clave pública';
            badge.title = detail || 'Falta configurar SUPABASE_ANON_KEY';
        } else {
            if (dot) dot.className = 'pulse-dot red';
            if (text) text.textContent = 'Supabase: Error de conexión';
            badge.title = detail || 'Error de conexión con Supabase';
        }
    }

    applyRoleNavigation(role) {
        const isAdmin = role === 'administrador';
        const canWrite = role === 'administrador' || role === 'operador';

        document.querySelectorAll('[data-requires-role]').forEach((el) => {
            const req = el.getAttribute('data-requires-role');
            let visible = true;
            if (req === 'administrador') visible = isAdmin;
            else if (req === 'operador') visible = canWrite;
            el.style.display = visible ? '' : 'none';
        });

        const roleBadge = document.getElementById('panel-role-badge');
        const userSummary = document.getElementById('panel-user-summary');
        const permsSummary = document.getElementById('panel-permissions-summary');

        if (window.auth && window.auth.profile) {
            const p = window.auth.profile;
            if (roleBadge) roleBadge.textContent = window.auth.getRoleLabel();
            if (userSummary) userSummary.textContent = `${p.nombre_completo} — ${p.email}`;
            if (permsSummary) {
                if (isAdmin) {
                    permsSummary.textContent = 'Acceso integral (administración de usuarios, auditoría inviolable, inconsistencias y operación completa con RLS).';
                } else if (canWrite) {
                    permsSummary.textContent = 'Acceso operativo (consultas, altas/modificaciones autorizadas, movimientos transaccionales y revisión de inconsistencias; sin auditoría ni elevación de rol).';
                } else {
                    permsSummary.textContent = 'Acceso de solo lectura (consulta de padrón, restos y catálogo histórico; escritura y auditoría bloqueadas en PostgreSQL por RLS).';
                }
            }
        }
    }

    clearSensitiveUI() {
        ['kpi-unidades', 'kpi-fallecidos', 'kpi-historico', 'kpi-fotos', 'kpi-inconsistencias', 'kpi-auditoria', 'stat-unidades', 'stat-fotos'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.textContent = '—';
        });
        const padronBadge = document.getElementById('badge-padron-count');
        if (padronBadge) padronBadge.textContent = '—';
        const falBadge = document.getElementById('badge-fallecidos-count');
        if (falBadge) falBadge.textContent = '—';
        const concBadge = document.getElementById('badge-concesiones-count');
        if (concBadge) concBadge.textContent = '—';
        const histBadge = document.getElementById('badge-historico-count');
        if (histBadge) histBadge.textContent = '—';
        const previewBox = document.getElementById('storage-test-preview');
        if (previewBox) {
            previewBox.innerHTML = '<p class="text-muted text-sm">Presioná el botón para solicitar una URL firmada temporal (miniatura WebP) desde Supabase Storage privado.</p>';
        }
        if (window.storageService && typeof window.storageService.clearCache === 'function') {
            window.storageService.clearCache();
        }
        if (window.padronManager && typeof window.padronManager.resetOnLogout === 'function') {
            window.padronManager.resetOnLogout();
        }
        if (window.fallecidosManager && typeof window.fallecidosManager.resetOnLogout === 'function') {
            window.fallecidosManager.resetOnLogout();
        }
        if (window.concesionesManager && typeof window.concesionesManager.resetOnLogout === 'function') {
            window.concesionesManager.resetOnLogout();
        }
        if (window.historicoManager && typeof window.historicoManager.resetOnLogout === 'function') {
            window.historicoManager.resetOnLogout();
        }
        if (window.inicioManager && typeof window.inicioManager.resetOnLogout === 'function') {
            window.inicioManager.resetOnLogout();
        }
        if (window.inconsistenciasManager && typeof window.inconsistenciasManager.resetOnLogout === 'function') {
            window.inconsistenciasManager.resetOnLogout();
        }
        if (window.auditoriaUsuariosManager && typeof window.auditoriaUsuariosManager.resetOnLogout === 'function') {
            window.auditoriaUsuariosManager.resetOnLogout();
        }
    }

    /**
     * Carga ÚNICAMENTE conteos livianos (HEAD count) tras verificar sesión autenticada.
     * Nunca descarga las 4.414 unidades ni los datos personales al iniciar sesión.
     */
    async loadAuthenticatedSummary(force = false) {
        if (!window.auth || !window.auth.isLoggedIn) return;
        if (this._hasLoadedSummary && !force) return;
        this._hasLoadedSummary = true;

        const statusEl = document.getElementById('db-connectivity-status');
        if (statusEl) {
            statusEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Consultando estado en PostgreSQL...';
        }

        try {
            const gw = window.supabaseGateway;
            const canInc = window.auth.canViewInconsistencies();
            const canAud = window.auth.canViewAudit();

            const [cUnidades, cFallecidos, cConcesiones, cHistorico, cFotos, cInc, cAud] = await Promise.all([
                gw.countRows('unidades_funerarias', { dedupeKey: 'count:unidades' }),
                gw.countRows('fallecidos', { dedupeKey: 'count:fallecidos' }),
                gw.countRows('concesiones_alquileres', { dedupeKey: 'count:concesiones' }),
                gw.countRows('relevamiento_historico', { dedupeKey: 'count:historico' }),
                gw.countRows('fotografias', { dedupeKey: 'count:fotos' }),
                canInc ? gw.countRows('importaciones_inconsistencias', { dedupeKey: 'count:inconsistencias' }) : Promise.resolve(null),
                canAud ? gw.countRows('auditoria_operaciones', { dedupeKey: 'count:auditoria' }) : Promise.resolve(null)
            ]);

            this._setText('kpi-unidades', cUnidades.toLocaleString('es-AR'));
            this._setText('kpi-fallecidos', cFallecidos.toLocaleString('es-AR'));
            this._setText('kpi-historico', cHistorico.toLocaleString('es-AR'));
            this._setText('kpi-fotos', cFotos.toLocaleString('es-AR'));
            this._setText('stat-unidades', cUnidades.toLocaleString('es-AR'));
            this._setText('stat-fotos', cFotos.toLocaleString('es-AR'));
            this._setText('badge-padron-count', cUnidades.toLocaleString('es-AR'));
            this._setText('badge-fallecidos-count', cFallecidos.toLocaleString('es-AR'));
            this._setText('badge-concesiones-count', cConcesiones.toLocaleString('es-AR'));
            this._setText('badge-historico-count', cHistorico.toLocaleString('es-AR'));
            this._setText('kpi-inconsistencias', canInc && cInc !== null ? cInc.toLocaleString('es-AR') : 'Restringido');
            this._setText('kpi-auditoria', canAud && cAud !== null ? cAud.toLocaleString('es-AR') : 'Solo Admin');

            if (statusEl) {
                statusEl.innerHTML = '<span style="color:#10b981;"><i class="fa-solid fa-circle-check"></i> Conectado y autenticado en PostgreSQL con RLS activo (carga diferida sin descarga masiva).</span>';
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            if (statusEl) {
                statusEl.innerHTML = `<span style="color:#f87171;"><i class="fa-solid fa-triangle-exclamation"></i> ${this.escapeHtml(norm.message)}</span>`;
            }
            this.showNotification(norm.message, 'error');
        }
    }

    /**
     * Prueba controlada bajo demanda de acceso a Storage privado (miniatura WebP primero).
     */
    async testPrivateStorageThumbnail() {
        const box = document.getElementById('storage-test-preview');
        if (!box) return;
        box.innerHTML = '<p class="text-sm text-muted"><i class="fa-solid fa-spinner fa-spin"></i> Solicitando URL firmada temporal para miniatura WebP...</p>';

        try {
            const page = await window.supabaseGateway.queryPaginated('fotografias', {
                select: 'id, storage_path_original, storage_path_miniatura, mime_type, tamano_bytes, estado_archivo',
                page: 1,
                pageSize: 1,
                orderBy: 'created_at',
                ascending: true,
                dedupeKey: 'sample:foto:1'
            });

            if (!page.rows.length) {
                box.innerHTML = '<p class="text-sm text-muted">No hay fotografías registradas para previsualizar.</p>';
                return;
            }

            const foto = page.rows[0];
            this._sampleFoto = foto;
            const thumbUrl = await window.storageService.getThumbnailUrl(foto);

            box.innerHTML = `
                <div style="display:flex; gap:1rem; align-items:center; flex-wrap:wrap;">
                    <img src="${this.escapeHtml(thumbUrl)}" alt="Miniatura WebP verificada" loading="lazy"
                         style="width:140px; height:105px; object-fit:cover; border-radius:8px; border:1px solid var(--border-color);" />
                    <div style="flex:1; min-width:220px;">
                        <p class="text-sm" style="margin-bottom:6px; color:#10b981; font-weight:600;">
                            <i class="fa-solid fa-shield-halved"></i> Miniatura WebP cargada mediante URL firmada temporal (TTL 180 s)
                        </p>
                        <p class="text-sm text-muted" style="margin-bottom:8px;">
                            Ruta privada: <code>${this.escapeHtml(foto.storage_path_miniatura || '')}</code>
                        </p>
                        <button type="button" class="btn btn-outline btn-sm" onclick="ui.openSampleOriginalPhoto()">
                            <i class="fa-solid fa-expand"></i> Solicitar Original JPEG (bajo demanda)
                        </button>
                    </div>
                </div>
            `;
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            box.innerHTML = `<p class="text-sm" style="color:#f87171;"><i class="fa-solid fa-triangle-exclamation"></i> ${this.escapeHtml(norm.message)}</p>`;
        }
    }

    async openSampleOriginalPhoto() {
        if (!this._sampleFoto) return;
        try {
            const origUrl = await window.storageService.getOriginalUrl(this._sampleFoto);
            if (origUrl) {
                window.open(origUrl, '_blank', 'noopener,noreferrer');
                this.showNotification('URL firmada temporal del original JPEG generada (TTL 120 s).', 'info');
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            this.showNotification(norm.message, 'error');
        }
    }

    _setText(id, val) {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    }

    escapeHtml(str) {
        return String(str ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /**
     * Formateo visual determinístico de numeración a 4 dígitos conservando sufijos
     * alfabéticos (ej.: '1' -> '0001', '10' -> '0010', '618B' -> '0618B', '158 A' -> '0158 A').
     * Solo afecta presentación visual; nunca modifica numero_original en PostgreSQL.
     */
    formatUnitNumber(raw) {
        if (raw === null || raw === undefined) return 'S/N';
        const s = String(raw).trim();
        if (!s || s.toUpperCase() === 'S/N') return 'S/N';
        const m = s.match(/^(\d+)(\s*[A-Za-z].*)?$/);
        if (!m) return s;
        const digits = m[1];
        const suffix = m[2] || '';
        return `${digits.padStart(4, '0')}${suffix}`;
    }

    setupTabNavigation() {
        const navItems = document.querySelectorAll('.nav-item[data-tab]');
        navItems.forEach((item) => {
            item.addEventListener('click', () => {
                const targetTab = item.getAttribute('data-tab');
                if (targetTab) {
                    this.switchTab(targetTab);
                }
            });
        });
    }

    switchTab(tabId) {
        if (!window.auth || !window.auth.isLoggedIn) return;
        if (tabId === 'auditoria' && !window.auth.canViewAudit()) {
            this.showNotification('Acceso restringido: solo el rol Administrador puede ingresar a Auditoría y Usuarios.', 'error');
            return;
        }
        if (tabId === 'inconsistencias' && !window.auth.canViewInconsistencies()) {
            this.showNotification('Acceso restringido: requiere rol Operador o Administrador.', 'error');
            return;
        }
        this.activeTab = tabId;

        document.querySelectorAll('.nav-item[data-tab]').forEach((nav) => {
            nav.classList.toggle('active', nav.getAttribute('data-tab') === tabId);
        });

        document.querySelectorAll('.tab-content').forEach((section) => {
            section.classList.remove('active');
            section.style.setProperty('display', 'none', 'important');
        });

        const targetSection = document.getElementById(`tab-${tabId}`);
        if (targetSection) {
            targetSection.classList.add('active');
            targetSection.style.setProperty('display', 'block', 'important');
        }

        if (tabId === 'inicio' && window.inicioManager && typeof window.inicioManager.onTabActivated === 'function') {
            window.inicioManager.onTabActivated();
        }
        if (tabId === 'conexion') {
            this.loadAuthenticatedSummary(false);
        }
        if (tabId === 'panteones' && window.padronManager && typeof window.padronManager.onTabActivated === 'function') {
            window.padronManager.onTabActivated();
        }
        if (tabId === 'cuerpos' && window.fallecidosManager && typeof window.fallecidosManager.onTabActivated === 'function') {
            window.fallecidosManager.onTabActivated();
        }
        if (tabId === 'alquileres' && window.concesionesManager && typeof window.concesionesManager.onTabActivated === 'function') {
            window.concesionesManager.onTabActivated();
        }
        if (tabId === 'historico' && window.historicoManager && typeof window.historicoManager.onTabActivated === 'function') {
            window.historicoManager.onTabActivated();
        }
        if (tabId === 'inconsistencias' && window.inconsistenciasManager && typeof window.inconsistenciasManager.onTabActivated === 'function') {
            window.inconsistenciasManager.onTabActivated();
        }
        if (tabId === 'auditoria' && window.auditoriaUsuariosManager && typeof window.auditoriaUsuariosManager.onTabActivated === 'function') {
            window.auditoriaUsuariosManager.onTabActivated();
        }
    }

    closeModal(modalId) {
        const modal = document.getElementById(modalId);
        if (modal) {
            modal.classList.add('hidden');
            modal.style.setProperty('display', 'none', 'important');
            modal.style.opacity = '';
            modal.style.pointerEvents = '';
        }
    }

    closeModals() {
        if (window.historicoManager && typeof window.historicoManager.closePhotoViewer === 'function') {
            window.historicoManager.closePhotoViewer();
        }
        document.querySelectorAll('.modal-backdrop').forEach((modal) => {
            modal.classList.add('hidden');
            modal.style.setProperty('display', 'none', 'important');
            modal.style.opacity = '';
            modal.style.pointerEvents = '';
        });
        this._modalZIndex = 1050;
    }

    openModal(modalId) {
        const modal = document.getElementById(modalId);
        if (modal) {
            this._modalZIndex = Math.max(this._modalZIndex || 1055, 1055) + 5;
            modal.style.zIndex = String(this._modalZIndex);
            modal.classList.remove('hidden');
            modal.style.setProperty('display', 'flex', 'important');
            modal.style.opacity = '1';
            modal.style.pointerEvents = 'auto';
            const body = modal.querySelector('.modal-body');
            if (body) body.scrollTop = 0;
        }
    }

    setupGlobalModalEvents() {
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' || e.key === 'Esc') {
                this.closeModals();
            }
        });

        document.querySelectorAll('.modal-backdrop').forEach((modal) => {
            modal.addEventListener('click', (e) => {
                if (e.target === modal) {
                    this.closeModals();
                }
            });
        });
    }

    setupThemeToggle() {
        const themeBtn = document.getElementById('theme-toggle-btn');
        if (!themeBtn) return;

        const updateThemeUI = (theme) => {
            if (theme === 'light') {
                document.body.classList.add('light-theme');
                document.documentElement.setAttribute('data-theme', 'light');
                themeBtn.innerHTML = '<i class="fa-solid fa-sun" style="font-size: 1.1rem; color: #f59e0b;"></i>';
                themeBtn.title = 'Cambiar a Modo Oscuro';
            } else {
                document.body.classList.remove('light-theme');
                document.documentElement.setAttribute('data-theme', 'dark');
                themeBtn.innerHTML = '<i class="fa-solid fa-moon" style="font-size: 1.1rem; color: #f5b800;"></i>';
                themeBtn.title = 'Cambiar a Modo Claro';
            }
        };

        const savedTheme = localStorage.getItem('cemetery_theme') || 'dark';
        updateThemeUI(savedTheme);

        themeBtn.addEventListener('click', () => {
            const currentTheme = localStorage.getItem('cemetery_theme') || 'dark';
            const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
            localStorage.setItem('cemetery_theme', newTheme);
            updateThemeUI(newTheme);
        });
    }

    showNotification(msg, type = 'info') {
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;
        const iconMap = {
            success: 'fa-circle-check',
            error: 'fa-circle-exclamation',
            warning: 'fa-triangle-exclamation',
            info: 'fa-circle-info'
        };
        const icon = iconMap[type] || 'fa-circle-info';
        toast.innerHTML = `<i class="fa-solid ${icon}"></i> <span>${this.escapeHtml(msg)}</span>`;
        document.body.appendChild(toast);

        setTimeout(() => toast.classList.add('show'), 30);
        setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 300);
        }, 3800);
    }
}

window.ui = new AppUI();

document.addEventListener('DOMContentLoaded', () => {
    window.ui.init();
});
