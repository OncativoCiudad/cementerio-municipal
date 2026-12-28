/* ==========================================================================
   AUDITORÍA Y GESTIÓN DE USUARIOS MANAGER — ETAPA 4.7
   ==========================================================================
   - Módulo exclusivo del rol `administrador` (validado en UI y PostgreSQL).
   - Sub-vista 1: Panel de Auditoría General Inmutable (26.943+ eventos):
       * Diferencia explícitamente operaciones de usuarios, migración ETL y
         eventos del sistema sin inventar responsables históricos.
       * Paginación real en PostgreSQL (25/50/100), filtros combinables AND,
         detalle comparativo anterior vs. posterior con JSON técnico sanitizado,
         navegación verificada a la ficha afectada y exportación CSV segura.
   - Sub-vista 2: Gestión de Usuarios y Permisos:
       * Listado con último acceso confiable desde `auth.users.last_sign_in_at`
         (sin contraseñas ni secretos).
       * Edición de nombre, cambio de rol y activación/desactivación con motivo
         obligatorio, confirmación explícita y protección atómica del último
         administrador activo.
       * Transparencia sobre alta en Supabase Auth (sin botón simulado ni
         service_role en frontend) + detección y vinculación real de cuentas ya
         creadas/invitadas en Supabase Auth sin perfil en `usuarios_perfiles`.
   ========================================================================== */

class AuditoriaUsuariosManager {
    constructor() {
        this.initialized = false;
        this.activeSubTab = 'auditoria'; // 'auditoria' | 'usuarios'

        this.audSummary = null;
        this.audSummaryError = null;
        this.audState = {
            page: 1,
            pageSize: 25,
            total: 0,
            rows: [],
            origen: '',
            tabla: '',
            operacion: '',
            usuarioId: '',
            fechaDesde: '',
            fechaHasta: '',
            term: ''
        };

        this.users = [];
        this.usersError = null;
        this.unlinkedAuthUsers = [];
        this.editingUser = null;
        this.linkingAuthUser = null;

        this._audSummarySeq = 0;
        this._audListSeq = 0;
        this._audDetailSeq = 0;
        this._usersSeq = 0;
        this._searchTimer = null;
        this._submitting = false;
        this._exporting = false;
        this.MAX_EXPORT_ROWS = 5000;
    }

    esc(val) {
        if (window.ui && typeof window.ui.escapeHtml === 'function') {
            return window.ui.escapeHtml(val);
        }
        return String(val ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    fmtInt(val) {
        if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
        return Number(val).toLocaleString('es-AR');
    }

    fmtDateTimeAR(isoStr) {
        if (!isoStr) return 'Sin registro';
        try {
            const d = new Date(isoStr);
            if (Number.isNaN(d.getTime())) return String(isoStr);
            return d.toLocaleString('es-AR', {
                timeZone: 'America/Argentina/Cordoba',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit'
            });
        } catch (_e) {
            return String(isoStr);
        }
    }

    isAdmin() {
        return Boolean(window.auth && window.auth.isAdmin());
    }

    getTablaLabel(t) {
        const map = {
            unidades_funerarias: 'Unidades funerarias',
            titulares: 'Titulares',
            unidad_titulares: 'Vínculos unidad-titular',
            fallecidos: 'Fallecidos',
            ocupaciones_fallecidos: 'Ocupaciones de restos',
            movimientos_fallecidos: 'Movimientos de restos',
            concesiones_alquileres: 'Concesiones y alquileres',
            concesiones_renovaciones: 'Historial de renovaciones',
            configuracion_normativa_concesiones: 'Configuración normativa',
            relevamiento_historico: 'Relevamiento histórico C1–C3',
            relevamiento_vinculaciones_historial: 'Historial vinculaciones históricas',
            fotografias: 'Fotografías privadas',
            importaciones_inconsistencias: 'Inconsistencias ETL',
            inconsistencias_historial: 'Historial de inconsistencias',
            importaciones_lotes: 'Lotes de importación',
            sectores: 'Sectores',
            grupos_galerias: 'Grupos / Galerías',
            usuarios_perfiles: 'Perfiles de usuarios'
        };
        return map[t] || t || '—';
    }

    getOperacionBadge(op) {
        const o = String(op || '').toUpperCase();
        if (o === 'INSERT') return '<span class="tag-status green">Alta (INSERT)</span>';
        if (o === 'UPDATE') return '<span class="tag-status blue">Modificación (UPDATE)</span>';
        if (o === 'DELETE') return '<span class="tag-status red">Baja (DELETE)</span>';
        return `<span class="tag-status gray">${this.esc(o || '—')}</span>`;
    }

    getOrigenBadge(orig) {
        if (orig === 'usuario') return '<span class="tag-status green"><i class="fa-solid fa-user"></i> Usuario</span>';
        if (orig === 'migracion') return '<span class="tag-status purple"><i class="fa-solid fa-database"></i> Migración ETL</span>';
        return '<span class="tag-status gray"><i class="fa-solid fa-gears"></i> Sistema</span>';
    }

    getRolBadge(rol) {
        if (rol === 'administrador') return '<span class="tag-status purple">Administrador</span>';
        if (rol === 'operador') return '<span class="tag-status blue">Operador</span>';
        return '<span class="tag-status gray">Consulta</span>';
    }

    resetOnLogout() {
        clearTimeout(this._searchTimer);
        this.audSummary = null;
        this.audSummaryError = null;
        this.users = [];
        this.usersError = null;
        this.unlinkedAuthUsers = [];
        this.editingUser = null;
        this.linkingAuthUser = null;
        this._audSummarySeq++;
        this._audListSeq++;
        this._audDetailSeq++;
        this._usersSeq++;
        this.audState = {
            page: 1,
            pageSize: 25,
            total: 0,
            rows: [],
            origen: '',
            tabla: '',
            operacion: '',
            usuarioId: '',
            fechaDesde: '',
            fechaHasta: '',
            term: ''
        };
        ['aud-summary-grid', 'aud-active-filters', 'aud-table-body', 'aud-pagination', 'usr-table-body', 'usr-unlinked-box'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        });
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const searchEl = document.getElementById('aud-search-input');
        if (searchEl) {
            searchEl.addEventListener('input', () => {
                this.audState.term = searchEl.value.trim();
                this.audState.page = 1;
                clearTimeout(this._searchTimer);
                this._searchTimer = setTimeout(() => this.loadAuditList(), 320);
            });
            searchEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.audState.term = searchEl.value.trim();
                    this.audState.page = 1;
                    this.loadAuditList();
                }
            });
        }

        const bindControl = (id, key) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('change', () => {
                this.audState[key] = el.value || '';
                this.audState.page = 1;
                this.loadAuditList();
            });
        };

        bindControl('aud-filter-origen', 'origen');
        bindControl('aud-filter-tabla', 'tabla');
        bindControl('aud-filter-op', 'operacion');
        bindControl('aud-filter-usuario', 'usuarioId');
        bindControl('aud-filter-desde', 'fechaDesde');
        bindControl('aud-filter-hasta', 'fechaHasta');

        const psEl = document.getElementById('aud-page-size');
        if (psEl) {
            psEl.addEventListener('change', () => {
                const sz = parseInt(psEl.value, 10);
                this.audState.pageSize = [25, 50, 100].includes(sz) ? sz : 25;
                this.audState.page = 1;
                this.loadAuditList();
            });
        }
    }

    async onTabActivated(initialSubTab = null) {
        if (!window.auth || !window.auth.isLoggedIn) return;
        if (!this.isAdmin()) {
            window.ui?.showNotification('Acceso restringido: módulo exclusivo del rol Administrador.', 'error');
            return;
        }
        this.bindEvents();
        if (initialSubTab === 'usuarios' || initialSubTab === 'auditoria') {
            this.activeSubTab = initialSubTab;
        }
        this.switchSubTab(this.activeSubTab, false);

        await Promise.all([
            this.loadAuditSummary(false),
            this.loadUsers(false),
            this.loadAuditList()
        ]);
    }

    switchSubTab(sub, reload = true) {
        this.activeSubTab = sub === 'usuarios' ? 'usuarios' : 'auditoria';
        const btnAud = document.getElementById('subtab-btn-auditoria');
        const btnUsr = document.getElementById('subtab-btn-usuarios');
        const panAud = document.getElementById('subtab-auditoria-panel');
        const panUsr = document.getElementById('subtab-usuarios-panel');

        if (btnAud) btnAud.classList.toggle('active', this.activeSubTab === 'auditoria');
        if (btnUsr) btnUsr.classList.toggle('active', this.activeSubTab === 'usuarios');
        if (panAud) panAud.style.display = this.activeSubTab === 'auditoria' ? 'block' : 'none';
        if (panUsr) panUsr.style.display = this.activeSubTab === 'usuarios' ? 'block' : 'none';

        if (reload) {
            if (this.activeSubTab === 'usuarios') this.loadUsers(true);
            else this.loadAuditList();
        }
    }

    /* ======================================================================
       1. PANEL DE AUDITORÍA GENERAL (INMUTABLE, SOLO ADMINISTRADOR)
       ====================================================================== */
    _syncAuditInputs() {
        const setVal = (id, v) => {
            const el = document.getElementById(id);
            if (el) el.value = v || '';
        };
        setVal('aud-search-input', this.audState.term);
        setVal('aud-filter-origen', this.audState.origen);
        setVal('aud-filter-tabla', this.audState.tabla);
        setVal('aud-filter-op', this.audState.operacion);
        setVal('aud-filter-usuario', this.audState.usuarioId);
        setVal('aud-filter-desde', this.audState.fechaDesde);
        setVal('aud-filter-hasta', this.audState.fechaHasta);
        const ps = document.getElementById('aud-page-size');
        if (ps) ps.value = String(this.audState.pageSize);
    }

    clearAuditFilters() {
        clearTimeout(this._searchTimer);
        this.audState.origen = '';
        this.audState.tabla = '';
        this.audState.operacion = '';
        this.audState.usuarioId = '';
        this.audState.fechaDesde = '';
        this.audState.fechaHasta = '';
        this.audState.term = '';
        this.audState.page = 1;
        this._syncAuditInputs();
        this.loadAuditList();
    }

    applyAuditPreset(preset) {
        clearTimeout(this._searchTimer);
        this.audState.origen = '';
        this.audState.tabla = '';
        this.audState.operacion = '';
        this.audState.usuarioId = '';
        this.audState.fechaDesde = '';
        this.audState.fechaHasta = '';
        this.audState.term = '';
        this.audState.page = 1;

        if (preset === 'usuario' || preset === 'migracion' || preset === 'sistema') {
            this.audState.origen = preset;
        }
        this._syncAuditInputs();
        this.loadAuditList();
    }

    async loadAuditSummary(force = false) {
        if (!this.isAdmin()) return;
        const seq = ++this._audSummarySeq;
        const box = document.getElementById('aud-summary-grid');
        if (box && !this.audSummary) {
            box.innerHTML = '<div class="inicio-state-box"><i class="fa-solid fa-spinner fa-spin"></i> Consultando métricas de auditoría en PostgreSQL...</div>';
        }
        try {
            const res = await window.supabaseGateway.execute(
                (c) => c.rpc('obtener_resumen_auditoria_general'),
                { dedupeKey: force ? null : 'aud:resumen', requireAuth: true }
            );
            if (seq !== this._audSummarySeq) return;
            const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
            if (!row) throw new Error('Sin datos de resumen de auditoría.');
            this.audSummary = row;
            this.audSummaryError = null;
            this._populateTablasSelect(row.tablas_disponibles || []);
            this._renderAuditSummary();
        } catch (err) {
            if (seq !== this._audSummarySeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            this.audSummaryError = norm.message;
            this._renderAuditSummary();
        }
    }

    _populateTablasSelect(tablas) {
        const el = document.getElementById('aud-filter-tabla');
        if (!el || !Array.isArray(tablas)) return;
        const cur = this.audState.tabla;
        el.innerHTML = '<option value="">Todos los módulos / tablas</option>' +
            tablas.map((t) => `<option value="${this.esc(t)}">${this.esc(this.getTablaLabel(t))} (${this.esc(t)})</option>`).join('');
        el.value = cur;
    }

    _populateUsersFilterSelect() {
        const el = document.getElementById('aud-filter-usuario');
        if (!el) return;
        const cur = this.audState.usuarioId;
        el.innerHTML = '<option value="">Todos los usuarios</option>' +
            this.users.map((u) => `<option value="${this.esc(u.usuario_id)}">${this.esc(u.nombre_completo)} (${this.esc(u.rol)})</option>`).join('');
        el.value = cur;
    }

    _renderAuditSummary() {
        const box = document.getElementById('aud-summary-grid');
        if (!box) return;
        if (this.audSummaryError && !this.audSummary) {
            box.innerHTML = `<div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(this.audSummaryError)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="auditoriaUsuariosManager.loadAuditSummary(true)">Reintentar</button>
            </div>`;
            return;
        }
        const s = this.audSummary;
        if (!s) return;

        box.innerHTML = `
            <div class="conc-kpi-grid">
                <button type="button" class="conc-kpi-card" id="aud-kpi-total" style="--kpi-color:#0284c7;" onclick="auditoriaUsuariosManager.applyAuditPreset('todos')">
                    <span class="conc-kpi-label">Total eventos</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.total_eventos)}</strong>
                    <small class="conc-kpi-sub">Registro inmutable en PostgreSQL</small>
                </button>
                <button type="button" class="conc-kpi-card" id="aud-kpi-usuarios" style="--kpi-color:#10b981;" onclick="auditoriaUsuariosManager.applyAuditPreset('usuario')">
                    <span class="conc-kpi-label">Operaciones de usuarios</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.eventos_usuarios)}</strong>
                    <small class="conc-kpi-sub">${this.fmtInt(s.usuarios_activos_en_auditoria)} usuario(s) identificado(s)</small>
                </button>
                <button type="button" class="conc-kpi-card" id="aud-kpi-migracion" style="--kpi-color:#8b5cf6;" onclick="auditoriaUsuariosManager.applyAuditPreset('migracion')">
                    <span class="conc-kpi-label">Eventos de migración</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.eventos_migracion)}</strong>
                    <small class="conc-kpi-sub">Carga ETL inicial desde planillas</small>
                </button>
                <button type="button" class="conc-kpi-card" id="aud-kpi-sistema" style="--kpi-color:#64748b;" onclick="auditoriaUsuariosManager.applyAuditPreset('sistema')">
                    <span class="conc-kpi-label">Eventos del sistema</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.eventos_sistema)}</strong>
                    <small class="conc-kpi-sub">Operaciones de base / inicialización</small>
                </button>
                <div class="conc-kpi-card" style="--kpi-color:#f59e0b; cursor:default;">
                    <span class="conc-kpi-label">Actividad reciente</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.actividad_ultimos_30d)}</strong>
                    <small class="conc-kpi-sub">Últ. 30 días (${this.fmtInt(s.actividad_ultimos_7d)} en últ. 7 días)</small>
                </div>
            </div>
            <div class="inc-distinction-note">
                <i class="fa-solid fa-shield-halved" style="color:#10b981;"></i>
                <span>
                    <strong>Inmutabilidad garantizada:</strong> ningún usuario (incluido Administrador) puede editar, eliminar ni insertar manualmente eventos en <code>auditoria_operaciones</code>.
                    Los eventos de migración y sistema sin usuario autenticado se muestran con su origen real sin inventar responsables.
                </span>
            </div>
        `;
    }

    async loadAuditList() {
        if (!this.isAdmin()) return;
        const seq = ++this._audListSeq;
        const tbody = document.getElementById('aud-table-body');
        if (tbody) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.75rem;"><i class="fa-solid fa-spinner fa-spin"></i> Consultando eventos de auditoría en PostgreSQL...</td></tr>';
        }
        this._renderAuditFilterChips();

        const offset = (this.audState.page - 1) * this.audState.pageSize;
        try {
            const res = await window.supabaseGateway.execute(
                (c) => c.rpc('buscar_auditoria_operaciones', {
                    p_origen: this.audState.origen || null,
                    p_tabla: this.audState.tabla || null,
                    p_operacion: this.audState.operacion || null,
                    p_usuario_id: this.audState.usuarioId || null,
                    p_fecha_desde: this.audState.fechaDesde || null,
                    p_fecha_hasta: this.audState.fechaHasta || null,
                    p_termino: this.audState.term || null,
                    p_limit: this.audState.pageSize,
                    p_offset: offset
                }),
                { requireAuth: true }
            );
            if (seq !== this._audListSeq) return;
            const rows = Array.isArray(res?.data) ? res.data : [];
            const total = rows.length ? Number(rows[0].total_count || 0) : 0;
            this.audState.rows = rows;
            this.audState.total = total;
            this._renderAuditTable();
            this._renderAuditPagination();
        } catch (err) {
            if (seq !== this._audListSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="7" style="padding:1.5rem;">
                    <div class="detail-error-box">
                        <span><i class="fa-solid fa-triangle-exclamation"></i> Error al consultar auditoría: ${this.esc(norm.message)}</span>
                        <button type="button" class="btn btn-outline btn-sm" onclick="auditoriaUsuariosManager.loadAuditList()">Reintentar</button>
                    </div>
                </td></tr>`;
            }
        }
    }

    _renderAuditFilterChips() {
        const box = document.getElementById('aud-active-filters');
        if (!box) return;
        const chips = [];
        if (this.audState.term) chips.push(`Búsqueda: "${this.audState.term}"`);
        if (this.audState.origen) chips.push(`Origen: ${this.audState.origen}`);
        if (this.audState.tabla) chips.push(`Módulo: ${this.getTablaLabel(this.audState.tabla)}`);
        if (this.audState.operacion) chips.push(`Operación: ${this.audState.operacion}`);
        if (this.audState.usuarioId) {
            const u = this.users.find((x) => x.usuario_id === this.audState.usuarioId);
            chips.push(`Usuario: ${u ? u.nombre_completo : this.audState.usuarioId}`);
        }
        if (this.audState.fechaDesde) chips.push(`Desde: ${this.audState.fechaDesde}`);
        if (this.audState.fechaHasta) chips.push(`Hasta: ${this.audState.fechaHasta}`);

        if (!chips.length) {
            box.innerHTML = '';
            return;
        }
        box.innerHTML = `
            <div class="active-filters-bar">
                <span class="text-sm text-muted"><i class="fa-solid fa-filter"></i> Filtros activos:</span>
                ${chips.map((c) => `<span class="filter-chip">${this.esc(c)}</span>`).join('')}
                <button type="button" class="btn-link-inline" onclick="auditoriaUsuariosManager.clearAuditFilters()">Limpiar todos</button>
            </div>
        `;
    }

    _renderAuditTable() {
        const tbody = document.getElementById('aud-table-body');
        const metaEl = document.getElementById('aud-results-meta');
        if (metaEl) {
            metaEl.textContent = `${this.fmtInt(this.audState.total)} evento(s) de auditoría`;
        }
        if (!tbody) return;

        if (!this.audState.rows.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:2rem;">No se encontraron eventos de auditoría con los filtros aplicados.</td></tr>';
            return;
        }

        tbody.innerHTML = this.audState.rows.map((r) => {
            const actorHtml = r.usuario_id
                ? `<strong>${this.esc(r.usuario_nombre || r.usuario_email || 'Usuario')}</strong>
                   <div class="text-xs text-muted">${this.esc(r.usuario_rol || '')}</div>`
                : `${this.getOrigenBadge(r.origen_evento)}
                   <div class="text-xs text-muted">Sin usuario interactivo</div>`;

            const regShort = r.registro_id && r.registro_id.length > 14
                ? `${r.registro_id.slice(0, 8)}…${r.registro_id.slice(-4)}`
                : (r.registro_id || '—');

            return `
                <tr>
                    <td style="white-space:nowrap;">
                        <div class="text-sm">${this.esc(this.fmtDateTimeAR(r.fecha_hora))}</div>
                        <div class="text-xs text-muted">#${this.esc(r.evento_id)}</div>
                    </td>
                    <td>${actorHtml}</td>
                    <td>
                        <div style="font-weight:600;">${this.esc(this.getTablaLabel(r.tabla_afectada))}</div>
                        <div class="text-xs text-muted"><code>${this.esc(r.tabla_afectada)}</code></div>
                    </td>
                    <td>${this.getOperacionBadge(r.operacion)}</td>
                    <td><code title="${this.esc(r.registro_id || '')}">${this.esc(regShort)}</code></td>
                    <td style="max-width:320px;">
                        <div class="text-sm">${this.esc(r.resumen_cambio || '—')}</div>
                    </td>
                    <td style="white-space:nowrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="auditoriaUsuariosManager.openAuditoriaDetail(${Number(r.evento_id)})">
                            <i class="fa-solid fa-eye"></i> Detalle
                        </button>
                    </td>
                </tr>
            `;
        }).join('');
    }

    _renderAuditPagination() {
        const box = document.getElementById('aud-pagination');
        if (!box) return;
        const totalPages = Math.max(1, Math.ceil(this.audState.total / this.audState.pageSize));
        const p = Math.min(this.audState.page, totalPages);
        const start = this.audState.total === 0 ? 0 : (p - 1) * this.audState.pageSize + 1;
        const end = Math.min(this.audState.total, p * this.audState.pageSize);

        box.innerHTML = `
            <span class="text-sm text-muted">Mostrando ${this.fmtInt(start)}–${this.fmtInt(end)} de ${this.fmtInt(this.audState.total)} · Página ${p} de ${totalPages}</span>
            <div style="display:flex; gap:0.4rem;">
                <button type="button" class="btn btn-outline btn-sm" ${p <= 1 ? 'disabled' : ''} onclick="auditoriaUsuariosManager.goToAuditPage(${p - 1})">
                    <i class="fa-solid fa-chevron-left"></i> Anterior
                </button>
                <button type="button" class="btn btn-outline btn-sm" ${p >= totalPages ? 'disabled' : ''} onclick="auditoriaUsuariosManager.goToAuditPage(${p + 1})">
                    Siguiente <i class="fa-solid fa-chevron-right"></i>
                </button>
            </div>
        `;
    }

    goToAuditPage(p) {
        const totalPages = Math.max(1, Math.ceil(this.audState.total / this.audState.pageSize));
        const next = Math.max(1, Math.min(totalPages, p));
        if (next === this.audState.page) return;
        this.audState.page = next;
        this.loadAuditList();
    }

    async openAuditoriaDetail(eventoId) {
        if (!this.isAdmin()) return;
        const seq = ++this._audDetailSeq;
        const titleEl = document.getElementById('aud-detalle-title');
        const bodyEl = document.getElementById('aud-detalle-body');
        if (titleEl) titleEl.innerHTML = `<i class="fa-solid fa-file-shield"></i> Evento de Auditoría #${this.esc(eventoId)}`;
        if (bodyEl) {
            bodyEl.innerHTML = '<div class="inicio-state-box"><i class="fa-solid fa-spinner fa-spin"></i> Cargando comparación detallada de cambios...</div>';
        }
        window.ui?.openModal('modal-auditoria-detalle');

        try {
            const res = await window.supabaseGateway.execute(
                (c) => c.rpc('obtener_detalle_auditoria', { p_evento_id: Number(eventoId) }),
                { requireAuth: true }
            );
            if (seq !== this._audDetailSeq) return;
            const ev = res?.data;
            if (!ev) throw new Error('Evento de auditoría no encontrado.');
            this._renderAuditDetailModal(ev);
        } catch (err) {
            if (seq !== this._audDetailSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (bodyEl) {
                bodyEl.innerHTML = `<div class="detail-error-box">
                    <span><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(norm.message)}</span>
                </div>`;
            }
        }
    }

    _formatDiffVal(v) {
        if (v === null || v === undefined) return '<span class="text-muted">—</span>';
        if (typeof v === 'object') return `<code>${this.esc(JSON.stringify(v))}</code>`;
        return this.esc(String(v));
    }

    _renderAuditDetailModal(ev) {
        const bodyEl = document.getElementById('aud-detalle-body');
        if (!bodyEl) return;

        const antes = (ev.datos_anteriores && typeof ev.datos_anteriores === 'object') ? ev.datos_anteriores : {};
        const despues = (ev.datos_nuevos && typeof ev.datos_nuevos === 'object') ? ev.datos_nuevos : {};
        const modSet = new Set(Array.isArray(ev.campos_modificados) ? ev.campos_modificados : []);
        const allKeys = Array.from(new Set([...Object.keys(antes), ...Object.keys(despues)])).sort((a, b) => {
            const am = modSet.has(a) ? 0 : 1;
            const bm = modSet.has(b) ? 0 : 1;
            return am !== bm ? am - bm : a.localeCompare(b);
        });

        const diffRowsHtml = allKeys.length
            ? allKeys.map((k) => {
                const changed = modSet.has(k) || JSON.stringify(antes[k]) !== JSON.stringify(despues[k]);
                return `
                    <tr class="${changed ? 'aud-diff-changed' : ''}">
                        <td>
                            <code>${this.esc(k)}</code>
                            ${changed ? '<span class="tag-status yellow" style="margin-left:4px;">Modificado</span>' : ''}
                        </td>
                        <td class="aud-diff-cell">${this._formatDiffVal(antes[k])}</td>
                        <td class="aud-diff-cell">${this._formatDiffVal(despues[k])}</td>
                    </tr>
                `;
            }).join('')
            : '<tr><td colspan="3" class="text-center text-muted">Sin campos detallados en este evento.</td></tr>';

        let navBtnHtml = '';
        if (ev.navegacion && ev.navegacion.tipo && ev.navegacion.id) {
            const n = ev.navegacion;
            let onclick = '';
            if (n.tipo === 'unidad') onclick = `padronManager.openUnitDetail('${this.esc(n.id)}')`;
            else if (n.tipo === 'fallecido') onclick = `fallecidosManager.openFallecidoDetail('${this.esc(n.id)}')`;
            else if (n.tipo === 'concesion') onclick = `concesionesManager.openConcesionDetail('${this.esc(n.id)}')`;
            else if (n.tipo === 'historico') onclick = `historicoManager.openHistoricoDetail('${this.esc(n.id)}')`;
            else if (n.tipo === 'inconsistencia') onclick = `inconsistenciasManager.openInconsistenciaDetail('${this.esc(n.id)}')`;
            if (onclick) {
                navBtnHtml = `<button type="button" class="btn btn-primary btn-sm" onclick="${onclick}">
                    <i class="fa-solid fa-up-right-from-square"></i> Abrir ${this.esc(n.label || 'ficha relacionada')}
                </button>`;
            }
        }

        const actorStr = ev.usuario_id
            ? `${ev.usuario_nombre || ev.usuario_email || 'Usuario'}${ev.usuario_rol ? ` (${ev.usuario_rol})` : ''}`
            : (ev.origen_evento === 'migracion' ? 'Migración ETL (sin usuario interactivo)' : 'Sistema PostgreSQL (sin usuario interactivo)');

        bodyEl.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.85rem;">
                <div style="display:flex; gap:0.45rem; flex-wrap:wrap; align-items:center;">
                    ${this.getOperacionBadge(ev.operacion)}
                    ${this.getOrigenBadge(ev.origen_evento)}
                    <span class="tag-status gray">${this.esc(this.getTablaLabel(ev.tabla_afectada))}</span>
                </div>
                ${navBtnHtml}
            </div>

            <div class="detail-card">
                <div class="detail-kv-grid">
                    <div><small class="text-muted">Fecha y hora (AR)</small><div><strong>${this.esc(this.fmtDateTimeAR(ev.fecha_hora))}</strong></div></div>
                    <div><small class="text-muted">Responsable / Origen</small><div>${this.esc(actorStr)}</div></div>
                    <div><small class="text-muted">Tabla afectada</small><div><code>${this.esc(ev.tabla_afectada)}</code></div></div>
                    <div><small class="text-muted">ID de registro</small><div><code>${this.esc(ev.registro_id || '—')}</code></div></div>
                    <div style="grid-column:1/-1;"><small class="text-muted">Contexto / Motivo administrativo</small><div>${this.esc(ev.contexto || 'Sin contexto adicional')}</div></div>
                </div>
            </div>

            <div class="detail-card">
                <h4 style="margin-top:0;"><i class="fa-solid fa-code-compare"></i> Comparación de Valores (Anterior vs. Posterior)</h4>
                <div class="table-responsive" style="max-height:320px; overflow:auto;">
                    <table class="data-table aud-diff-table">
                        <thead>
                            <tr>
                                <th>Campo</th>
                                <th>Valor anterior</th>
                                <th>Valor posterior</th>
                            </tr>
                        </thead>
                        <tbody>${diffRowsHtml}</tbody>
                    </table>
                </div>
            </div>

            <details class="aud-json-details">
                <summary><i class="fa-solid fa-code"></i> Ver datos técnicos JSON originales (sanitizados, sin secretos)</summary>
                <div class="aud-json-grid">
                    <div>
                        <small class="text-muted">datos_anteriores</small>
                        <pre>${this.esc(JSON.stringify(ev.datos_anteriores, null, 2))}</pre>
                    </div>
                    <div>
                        <small class="text-muted">datos_nuevos</small>
                        <pre>${this.esc(JSON.stringify(ev.datos_nuevos, null, 2))}</pre>
                    </div>
                </div>
            </details>
        `;
    }

    _sanitizeCsvCell(val) {
        let s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
        if (/^[=+\-@\t\r]/.test(s)) {
            s = `'${s}`;
        }
        return `"${s.replace(/"/g, '""')}"`;
    }

    async exportAuditCsv() {
        if (!this.isAdmin() || this._exporting) return;
        this._exporting = true;
        const btn = document.getElementById('aud-btn-export-csv');
        if (btn) btn.disabled = true;

        try {
            const allRows = [];
            let offset = 0;
            let total = null;
            const batchSize = 100;

            while (offset < this.MAX_EXPORT_ROWS) {
                const res = await window.supabaseGateway.execute(
                    (c) => c.rpc('buscar_auditoria_operaciones', {
                        p_origen: this.audState.origen || null,
                        p_tabla: this.audState.tabla || null,
                        p_operacion: this.audState.operacion || null,
                        p_usuario_id: this.audState.usuarioId || null,
                        p_fecha_desde: this.audState.fechaDesde || null,
                        p_fecha_hasta: this.audState.fechaHasta || null,
                        p_termino: this.audState.term || null,
                        p_limit: batchSize,
                        p_offset: offset
                    }),
                    { requireAuth: true }
                );
                const rows = Array.isArray(res?.data) ? res.data : [];
                if (!rows.length) break;
                if (total === null) total = Number(rows[0].total_count || rows.length);
                allRows.push(...rows);
                offset += rows.length;
                if (rows.length < batchSize || offset >= total) break;
            }

            if (!allRows.length) {
                window.ui?.showNotification('No hay eventos filtrados para exportar.', 'warning');
                return;
            }

            const headers = [
                'ID Evento', 'Fecha y hora AR', 'Origen', 'Usuario', 'Email', 'Rol',
                'Modulo', 'Tabla', 'Operacion', 'Registro ID', 'Campos modificados', 'Resumen', 'Contexto'
            ];
            const lines = [headers.map((h) => this._sanitizeCsvCell(h)).join(';')];
            for (const r of allRows) {
                lines.push([
                    r.evento_id,
                    this.fmtDateTimeAR(r.fecha_hora),
                    r.origen_evento,
                    r.usuario_nombre || '',
                    r.usuario_email || '',
                    r.usuario_rol || '',
                    this.getTablaLabel(r.tabla_afectada),
                    r.tabla_afectada,
                    r.operacion,
                    r.registro_id || '',
                    Array.isArray(r.campos_modificados) ? r.campos_modificados.join(', ') : '',
                    r.resumen_cambio || '',
                    r.contexto || ''
                ].map((c) => this._sanitizeCsvCell(c)).join(';'));
            }

            const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const stamp = new Date().toISOString().slice(0, 10);
            a.href = url;
            a.download = `auditoria_cementerio_${stamp}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1500);

            const trunc = total && total > this.MAX_EXPORT_ROWS
                ? ` (límite de ${this.MAX_EXPORT_ROWS.toLocaleString('es-AR')} filas aplicado; usá los filtros de fecha/módulo para acotar)`
                : '';
            window.ui?.showNotification(`Auditoría exportada (${allRows.length.toLocaleString('es-AR')} eventos)${trunc}.`, 'success');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(`Error al exportar auditoría: ${norm.message}`, 'error');
        } finally {
            this._exporting = false;
            if (btn) btn.disabled = false;
        }
    }

    /* ======================================================================
       2. GESTIÓN DE USUARIOS Y PERMISOS (SOLO ADMINISTRADOR)
       ====================================================================== */
    async loadUsers(force = false) {
        if (!this.isAdmin()) return;
        const seq = ++this._usersSeq;
        const tbody = document.getElementById('usr-table-body');
        if (tbody && !this.users.length) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted" style="padding:1.5rem;"><i class="fa-solid fa-spinner fa-spin"></i> Consultando usuarios y último acceso...</td></tr>';
        }
        try {
            const [resUsers, resUnlinked] = await Promise.all([
                window.supabaseGateway.execute(
                    (c) => c.rpc('listar_usuarios_administracion'),
                    { dedupeKey: force ? null : 'usr:lista', requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (c) => c.rpc('listar_cuentas_auth_sin_perfil'),
                    { dedupeKey: force ? null : 'usr:auth_sin_perfil', requireAuth: true }
                )
            ]);
            if (seq !== this._usersSeq) return;
            this.users = Array.isArray(resUsers?.data) ? resUsers.data : [];
            this.unlinkedAuthUsers = Array.isArray(resUnlinked?.data) ? resUnlinked.data : [];
            this.usersError = null;
            this._populateUsersFilterSelect();
            this._renderUsersTable();
            this._renderUnlinkedAuthUsers();
        } catch (err) {
            if (seq !== this._usersSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            this.usersError = norm.message;
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="6" style="padding:1.25rem;">
                    <div class="detail-error-box">
                        <span><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(norm.message)}</span>
                        <button type="button" class="btn btn-outline btn-sm" onclick="auditoriaUsuariosManager.loadUsers(true)">Reintentar</button>
                    </div>
                </td></tr>`;
            }
        }
    }

    _countActiveAdmins() {
        return this.users.filter((u) => u.rol === 'administrador' && u.activo === true).length;
    }

    _renderUsersTable() {
        const tbody = document.getElementById('usr-table-body');
        const countEl = document.getElementById('usr-summary-meta');
        if (countEl) {
            const activos = this.users.filter((u) => u.activo).length;
            const admins = this._countActiveAdmins();
            countEl.textContent = `${this.users.length} perfil(es) registrado(s) · ${activos} activo(s) · ${admins} administrador(es) activo(s)`;
        }
        if (!tbody) return;

        if (!this.users.length) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted" style="padding:1.5rem;">No hay perfiles registrados.</td></tr>';
            return;
        }

        tbody.innerHTML = this.users.map((u) => `
            <tr>
                <td>
                    <strong>${this.esc(u.nombre_completo)}</strong>
                    ${u.es_usuario_actual ? ' <span class="tag-status green">Tu cuenta</span>' : ''}
                </td>
                <td>
                    <div>${this.esc(u.email)}</div>
                    <div class="text-xs text-muted">${u.email_confirmado ? '<i class="fa-solid fa-circle-check" style="color:#10b981;"></i> Correo verificado' : '<i class="fa-solid fa-clock" style="color:#f59e0b;"></i> Pendiente de confirmación'}</div>
                </td>
                <td>${this.getRolBadge(u.rol)}</td>
                <td>${u.activo ? '<span class="tag-status green">Activo</span>' : '<span class="tag-status red">Inactivo</span>'}</td>
                <td>
                    <div class="text-sm">${this.esc(this.fmtDateTimeAR(u.created_at))}</div>
                    <div class="text-xs text-muted">Último acceso: ${u.ultimo_acceso ? this.esc(this.fmtDateTimeAR(u.ultimo_acceso)) : 'Sin ingresos registrados'}</div>
                </td>
                <td style="white-space:nowrap;">
                    <button type="button" class="btn btn-outline btn-sm" onclick="auditoriaUsuariosManager.openEditUserModal('${this.esc(u.usuario_id)}')">
                        <i class="fa-solid fa-user-pen"></i> Gestionar
                    </button>
                </td>
            </tr>
        `).join('');
    }

    _renderUnlinkedAuthUsers() {
        const box = document.getElementById('usr-unlinked-box');
        if (!box) return;
        if (!this.unlinkedAuthUsers.length) {
            box.innerHTML = '<p class="text-sm text-muted" style="margin:0;"><i class="fa-solid fa-circle-check" style="color:#10b981;"></i> No hay cuentas pendientes de habilitar en Supabase Auth. Cuando invites o crees un nuevo usuario en Supabase Dashboard, aparecerá automáticamente aquí para asignarle su rol y habilitarlo.</p>';
            return;
        }
        box.innerHTML = `
            <p class="text-sm" style="margin:0 0 0.65rem;"><strong>${this.unlinkedAuthUsers.length} cuenta(s) en Supabase Auth sin perfil asignado:</strong></p>
            <div style="display:flex; flex-direction:column; gap:0.5rem;">
                ${this.unlinkedAuthUsers.map((au) => `
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:0.75rem; flex-wrap:wrap; padding:0.65rem 0.85rem; border:1px solid var(--border-color); border-radius:8px;">
                        <div>
                            <strong>${this.esc(au.email)}</strong>
                            <div class="text-xs text-muted">Creada en Auth: ${this.esc(this.fmtDateTimeAR(au.created_at))} · ${au.email_confirmado ? 'Correo confirmado' : 'Invitación pendiente'}</div>
                        </div>
                        <button type="button" class="btn btn-primary btn-sm" onclick="auditoriaUsuariosManager.openLinkAuthUserModal('${this.esc(au.auth_user_id)}')">
                            <i class="fa-solid fa-user-check"></i> Habilitar Perfil y Rol
                        </button>
                    </div>
                `).join('')}
            </div>
        `;
    }

    openEditUserModal(usuarioId) {
        if (!this.isAdmin()) return;
        const u = this.users.find((x) => x.usuario_id === usuarioId);
        if (!u) return;
        this.editingUser = u;

        const isLastAdmin = u.rol === 'administrador' && u.activo === true && this._countActiveAdmins() <= 1;

        document.getElementById('uedit-email').textContent = u.email;
        document.getElementById('uedit-nombre').value = u.nombre_completo || '';
        document.getElementById('uedit-rol').value = u.rol;
        document.getElementById('uedit-activo').value = u.activo ? 'true' : 'false';
        document.getElementById('uedit-motivo').value = '';
        const chk = document.getElementById('uedit-confirm-sensitive');
        if (chk) chk.checked = false;

        const warnBox = document.getElementById('uedit-last-admin-warn');
        if (warnBox) {
            warnBox.classList.toggle('hidden', !isLastAdmin);
        }

        window.ui?.openModal('modal-usuario-editar');
    }

    async onEditUserSubmit(event) {
        event.preventDefault();
        if (this._submitting || !this.isAdmin() || !this.editingUser) return;

        const nombre = (document.getElementById('uedit-nombre')?.value || '').trim();
        const rol = document.getElementById('uedit-rol')?.value || this.editingUser.rol;
        const activo = (document.getElementById('uedit-activo')?.value || 'true') === 'true';
        const motivo = (document.getElementById('uedit-motivo')?.value || '').trim();
        const confirmed = Boolean(document.getElementById('uedit-confirm-sensitive')?.checked);

        if (nombre.length < 3) {
            window.ui?.showNotification('El nombre completo debe tener al menos 3 caracteres.', 'warning');
            return;
        }

        const isSensitive = rol !== this.editingUser.rol || activo !== this.editingUser.activo;
        if (isSensitive && motivo.length < 5) {
            window.ui?.showNotification('Los cambios de rol o estado activo requieren un motivo (mínimo 5 caracteres).', 'warning');
            return;
        }
        if (isSensitive && !confirmed) {
            window.ui?.showNotification('Marcá la casilla de confirmación antes de cambiar el rol o desactivar/activar el usuario.', 'warning');
            return;
        }

        this._submitting = true;
        const btn = document.getElementById('uedit-submit-btn');
        if (btn) btn.disabled = true;

        try {
            await window.supabaseGateway.execute(
                (c) => c.rpc('administrar_perfil_usuario', {
                    p_usuario_id: this.editingUser.usuario_id,
                    p_nombre_completo: nombre,
                    p_rol: rol,
                    p_activo: activo,
                    p_motivo: motivo || null
                }),
                { requireAuth: true }
            );
            window.ui?.closeModal('modal-usuario-editar');
            window.ui?.showNotification('Perfil de usuario actualizado y registrado en auditoría.', 'success');
            await Promise.all([
                this.loadUsers(true),
                this.loadAuditSummary(true),
                this.loadAuditList()
            ]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._submitting = false;
            if (btn) btn.disabled = false;
        }
    }

    openLinkAuthUserModal(authUserId) {
        if (!this.isAdmin()) return;
        const au = this.unlinkedAuthUsers.find((x) => x.auth_user_id === authUserId);
        if (!au) return;
        this.linkingAuthUser = au;

        document.getElementById('ulink-email').textContent = au.email;
        document.getElementById('ulink-nombre').value = '';
        document.getElementById('ulink-rol').value = 'consulta';
        document.getElementById('ulink-activo').value = 'true';
        document.getElementById('ulink-motivo').value = '';

        window.ui?.openModal('modal-usuario-vincular');
    }

    async onLinkAuthUserSubmit(event) {
        event.preventDefault();
        if (this._submitting || !this.isAdmin() || !this.linkingAuthUser) return;

        const nombre = (document.getElementById('ulink-nombre')?.value || '').trim();
        const rol = document.getElementById('ulink-rol')?.value || 'consulta';
        const activo = (document.getElementById('ulink-activo')?.value || 'true') === 'true';
        const motivo = (document.getElementById('ulink-motivo')?.value || '').trim();

        if (nombre.length < 3) {
            window.ui?.showNotification('El nombre completo es obligatorio (mínimo 3 caracteres).', 'warning');
            return;
        }

        this._submitting = true;
        const btn = document.getElementById('ulink-submit-btn');
        if (btn) btn.disabled = true;

        try {
            await window.supabaseGateway.execute(
                (c) => c.rpc('vincular_perfil_usuario_auth', {
                    p_auth_user_id: this.linkingAuthUser.auth_user_id,
                    p_nombre_completo: nombre,
                    p_rol: rol,
                    p_activo: activo,
                    p_motivo: motivo || null
                }),
                { requireAuth: true }
            );
            window.ui?.closeModal('modal-usuario-vincular');
            window.ui?.showNotification('Perfil municipal habilitado y auditado correctamente.', 'success');
            await Promise.all([
                this.loadUsers(true),
                this.loadAuditSummary(true),
                this.loadAuditList()
            ]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._submitting = false;
            if (btn) btn.disabled = false;
        }
    }
}

window.auditoriaUsuariosManager = new AuditoriaUsuariosManager();
