/* ==========================================================================
   INCONSISTENCIAS MANAGER — ETAPA 4.7
   ==========================================================================
   - Módulo centralizado de revisión y resolución de inconsistencias ETL.
   - Acceso exclusivo para roles `administrador` y `operador` (reapertura solo
     `administrador`; `consulta` bloqueado en UI y PostgreSQL RLS).
   - Diferencia explícitamente registros individuales (539), unidades afectadas
     distintas (400), fichas históricas afectadas (49) y registros sin entidad
     vinculada (1), sin ocultarlos ni asociarlos artificialmente.
   - Flujo controlado por RPCs `SECURITY INVOKER` con historial inmutable en
     `inconsistencias_historial` y validación verificable real antes de aceptar
     `dato_corregido` (ej. foto faltante o grupo faltante).
   - Exportación CSV UTF-8 BOM compatible con Excel AR y saneamiento
     anti-inyección de fórmulas (límite máximo documentado: 5.000 filas).
   ========================================================================== */

class InconsistenciasManager {
    constructor() {
        this.initialized = false;
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.summary = null;
        this.summaryError = null;
        this.activeDetail = null;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            rows: [],
            estado: '',
            tipo: '',
            modulo: '',
            sector: '',
            grupo: '',
            planilla: '',
            term: ''
        };

        this._summaryReqSeq = 0;
        this._listReqSeq = 0;
        this._detailReqSeq = 0;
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

    fmtNum(val) {
        if (window.ui && typeof window.ui.formatUnitNumber === 'function') {
            return window.ui.formatUnitNumber(val);
        }
        return val || 'S/N';
    }

    fmtInt(val) {
        if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
        return Number(val).toLocaleString('es-AR');
    }

    fmtDateTimeAR(isoStr) {
        if (!isoStr) return 'Sin fecha registrada';
        try {
            const d = new Date(isoStr);
            if (Number.isNaN(d.getTime())) return String(isoStr);
            return d.toLocaleString('es-AR', {
                timeZone: 'America/Argentina/Cordoba',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit'
            });
        } catch (_e) {
            return String(isoStr);
        }
    }

    fmtDateOnly(dateStr) {
        if (!dateStr) return 'Sin fecha registrada';
        const parts = String(dateStr).slice(0, 10).split('-');
        return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : String(dateStr);
    }

    canView() {
        return Boolean(window.auth && window.auth.canViewInconsistencies());
    }

    isAdmin() {
        return Boolean(window.auth && window.auth.isAdmin());
    }

    getTipoLabel(tipo) {
        const map = {
            numero_repetido: 'Número de unidad repetido en planilla',
            numero_vacio: 'Unidad sin número informado',
            categoria_ambigua: 'Categoría de unidad ambigua',
            regimen_ambiguo: 'Régimen de concesión ambiguo o no especificado',
            fecha_invalida: 'Fecha de vencimiento inválida en origen',
            encabezado_incrustado: 'Encabezado o fila no tabular en planilla',
            fallecido_texto_ambiguo: 'Datos de fallecido en texto ambiguo',
            columna_sin_encabezado: 'Dato en columna sin encabezado',
            foto_faltante: 'Ficha histórica sin fotografía',
            foto_contenido_duplicado: 'Fotografía con contenido SHA-256 duplicado',
            otro: 'Observación administrativa de migración (ej. nicho sin grupo)'
        };
        return map[tipo] || tipo || 'Observación';
    }

    getEstadoLabel(est) {
        const map = {
            pendiente: 'Pendiente',
            en_revision: 'En revisión',
            resuelta: 'Resuelta',
            descartada: 'Descartada'
        };
        return map[est] || est || '—';
    }

    getEstadoBadge(est) {
        const cls = {
            pendiente: 'yellow',
            en_revision: 'blue',
            resuelta: 'green',
            descartada: 'gray'
        }[est] || 'gray';
        return `<span class="tag-status ${cls}">${this.esc(this.getEstadoLabel(est))}</span>`;
    }

    getSeveridadBadge(sev) {
        const s = String(sev || '').toLowerCase();
        if (s === 'error') return '<span class="tag-status red">Error</span>';
        if (s === 'advertencia') return '<span class="tag-status yellow">Advertencia</span>';
        return `<span class="tag-status blue">${this.esc(sev || 'Info')}</span>`;
    }

    getResolucionLabel(tipo) {
        const map = {
            dato_corregido: 'Dato corregido',
            verificado_correcto: 'Información verificada como correcta',
            duplicado_comprobado: 'Duplicado comprobado',
            no_aplicable: 'Inconsistencia no aplicable (justificada)',
            cierre_excepcional: 'Cierre excepcional justificado'
        };
        return map[tipo] || tipo || '—';
    }

    getModuloLabel(mod) {
        if (mod === 'padron') return 'Padrón de Unidades';
        if (mod === 'historico') return 'Relevamiento Histórico';
        if (mod === 'sin_entidad') return 'Sin entidad vinculada';
        return mod || '—';
    }

    resetOnLogout() {
        clearTimeout(this._searchTimer);
        this.summary = null;
        this.summaryError = null;
        this.activeDetail = null;
        this.catalogsLoaded = false;
        this._summaryReqSeq++;
        this._listReqSeq++;
        this._detailReqSeq++;
        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            rows: [],
            estado: '',
            tipo: '',
            modulo: '',
            sector: '',
            grupo: '',
            planilla: '',
            term: ''
        };
        ['inc-summary-grid', 'inc-active-filters', 'inc-table-body', 'inc-pagination'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        });
        const badge = document.getElementById('badge-inconsistencias-count');
        if (badge) badge.textContent = '—';
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const searchEl = document.getElementById('inc-search-input');
        if (searchEl) {
            searchEl.addEventListener('input', () => {
                this.state.term = searchEl.value.trim();
                this.state.page = 1;
                clearTimeout(this._searchTimer);
                this._searchTimer = setTimeout(() => this.loadList(), 320);
            });
            searchEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.state.term = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadList();
                }
            });
        }

        const bindSelect = (id, key) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('change', () => {
                this.state[key] = el.value || '';
                this.state.page = 1;
                this.loadList();
            });
        };

        bindSelect('inc-filter-estado', 'estado');
        bindSelect('inc-filter-tipo', 'tipo');
        bindSelect('inc-filter-modulo', 'modulo');
        bindSelect('inc-filter-planilla', 'planilla');
        bindSelect('inc-filter-sector', 'sector');
        bindSelect('inc-filter-grupo', 'grupo');

        const pageSizeEl = document.getElementById('inc-page-size');
        if (pageSizeEl) {
            pageSizeEl.addEventListener('change', () => {
                const sz = parseInt(pageSizeEl.value, 10);
                this.state.pageSize = [25, 50, 100].includes(sz) ? sz : 25;
                this.state.page = 1;
                this.loadList();
            });
        }
    }

    async onTabActivated() {
        if (!window.auth || !window.auth.isLoggedIn) return;
        if (!this.canView()) {
            const box = document.getElementById('inc-table-body');
            if (box) {
                box.innerHTML = '<tr><td colspan="6" class="text-center text-muted" style="padding:2rem;">Acceso restringido: requiere rol Operador o Administrador.</td></tr>';
            }
            return;
        }
        this.bindEvents();
        await this.ensureCatalogs();
        await Promise.all([
            this.loadSummary(false),
            this.loadList()
        ]);
    }

    async ensureCatalogs() {
        if (this.catalogsLoaded) return;
        try {
            const [resSec, resGrp] = await Promise.all([
                window.supabaseGateway.execute(
                    (c) => c.from('sectores').select('codigo, nombre').order('codigo', { ascending: true }),
                    { dedupeKey: 'inc:cat:sectores', requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (c) => c.from('grupos_galerias').select('codigo, nombre').order('codigo', { ascending: true }),
                    { dedupeKey: 'inc:cat:grupos', requireAuth: true }
                )
            ]);
            this.sectores = resSec?.data || [];
            this.grupos = (resGrp?.data || []).sort((a, b) => {
                const ma = String(a.codigo || '').match(/(\d+)/);
                const mb = String(b.codigo || '').match(/(\d+)/);
                const na = ma ? parseInt(ma[1], 10) : 9999;
                const nb = mb ? parseInt(mb[1], 10) : 9999;
                return na !== nb ? na - nb : String(a.codigo || '').localeCompare(String(b.codigo || ''));
            });
            this._populateCatalogSelects();
            this.catalogsLoaded = true;
        } catch (_err) {
            // No bloquear el módulo si falla el catálogo auxiliar
        }
    }

    _populateCatalogSelects() {
        const secEl = document.getElementById('inc-filter-sector');
        if (secEl) {
            const cur = this.state.sector;
            secEl.innerHTML = '<option value="">Todos los sectores</option>' +
                this.sectores.map((s) => `<option value="${this.esc(s.codigo)}">${this.esc(s.codigo)} — ${this.esc(s.nombre)}</option>`).join('');
            secEl.value = cur;
        }
        const grpEl = document.getElementById('inc-filter-grupo');
        if (grpEl) {
            const cur = this.state.grupo;
            grpEl.innerHTML = '<option value="">Todos los grupos</option>' +
                '<option value="SIN_GRUPO">Sin grupo asignado (nichos)</option>' +
                this.grupos.map((g) => `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre || '')}</option>`).join('');
            grpEl.value = cur;
        }
    }

    _populatePlanillas(planillas) {
        const plEl = document.getElementById('inc-filter-planilla');
        if (!plEl || !Array.isArray(planillas)) return;
        const cur = this.state.planilla;
        plEl.innerHTML = '<option value="">Todas las planillas</option>' +
            planillas.map((p) => `<option value="${this.esc(p)}">${this.esc(p)}</option>`).join('');
        plEl.value = cur;
    }

    _syncInputs() {
        const setVal = (id, v) => {
            const el = document.getElementById(id);
            if (el) el.value = v || '';
        };
        setVal('inc-search-input', this.state.term);
        setVal('inc-filter-estado', this.state.estado);
        setVal('inc-filter-tipo', this.state.tipo);
        setVal('inc-filter-modulo', this.state.modulo);
        setVal('inc-filter-planilla', this.state.planilla);
        setVal('inc-filter-sector', this.state.sector);
        setVal('inc-filter-grupo', this.state.grupo);
        const ps = document.getElementById('inc-page-size');
        if (ps) ps.value = String(this.state.pageSize);
    }

    clearFilters() {
        clearTimeout(this._searchTimer);
        this.state.estado = '';
        this.state.tipo = '';
        this.state.modulo = '';
        this.state.sector = '';
        this.state.grupo = '';
        this.state.planilla = '';
        this.state.term = '';
        this.state.page = 1;
        this._syncInputs();
        this.loadList();
    }

    applyQuickPreset(preset) {
        clearTimeout(this._searchTimer);
        this.state.estado = '';
        this.state.tipo = '';
        this.state.modulo = '';
        this.state.sector = '';
        this.state.grupo = '';
        this.state.planilla = '';
        this.state.term = '';
        this.state.page = 1;

        if (preset === 'pendiente') this.state.estado = 'pendiente';
        else if (preset === 'en_revision') this.state.estado = 'en_revision';
        else if (preset === 'resuelta') this.state.estado = 'resuelta';
        else if (preset === 'activas') this.state.estado = 'activas';
        else if (preset === 'padron') this.state.modulo = 'padron';
        else if (preset === 'historico') this.state.modulo = 'historico';
        else if (preset === 'sin_entidad') this.state.modulo = 'sin_entidad';

        this._syncInputs();
        this.loadList();
    }

    /* ======================================================================
       1. RESUMEN DINÁMICO DESDE POSTGRESQL
       ====================================================================== */
    async loadSummary(force = false) {
        if (!this.canView()) return;
        const seq = ++this._summaryReqSeq;
        const box = document.getElementById('inc-summary-grid');
        if (box && !this.summary) {
            box.innerHTML = '<div class="inicio-state-box"><i class="fa-solid fa-spinner fa-spin"></i> Consultando indicadores de inconsistencias en PostgreSQL...</div>';
        }
        try {
            const res = await window.supabaseGateway.execute(
                (c) => c.rpc('obtener_resumen_inconsistencias'),
                { dedupeKey: force ? null : 'inc:resumen', requireAuth: true }
            );
            if (seq !== this._summaryReqSeq) return;
            const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
            if (!row) throw new Error('Sin respuesta del resumen de inconsistencias.');
            this.summary = row;
            this.summaryError = null;
            this._populatePlanillas(row.planillas_disponibles || []);
            const badge = document.getElementById('badge-inconsistencias-count');
            if (badge) {
                const activas = Number(row.pendientes || 0) + Number(row.en_revision || 0);
                badge.textContent = activas.toLocaleString('es-AR');
            }
            this._renderSummary();
        } catch (err) {
            if (seq !== this._summaryReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            this.summaryError = norm.message;
            this._renderSummary();
        }
    }

    _renderSummary() {
        const box = document.getElementById('inc-summary-grid');
        if (!box) return;
        if (this.summaryError && !this.summary) {
            box.innerHTML = `<div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(this.summaryError)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="inconsistenciasManager.loadSummary(true)">Reintentar</button>
            </div>`;
            return;
        }
        const s = this.summary;
        if (!s) return;

        box.innerHTML = `
            <div class="conc-kpi-grid">
                <button type="button" class="conc-kpi-card" id="inc-kpi-total" style="--kpi-color:#0284c7;" onclick="inconsistenciasManager.applyQuickPreset('todas')">
                    <span class="conc-kpi-label">Total registros ETL</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.total_inconsistencias)}</strong>
                    <small class="conc-kpi-sub">Observaciones individuales migradas</small>
                </button>
                <button type="button" class="conc-kpi-card" id="inc-kpi-pendientes" style="--kpi-color:#f59e0b;" onclick="inconsistenciasManager.applyQuickPreset('pendiente')">
                    <span class="conc-kpi-label">Pendientes</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.pendientes)}</strong>
                    <small class="conc-kpi-sub">Sin revisión iniciada</small>
                </button>
                <button type="button" class="conc-kpi-card" id="inc-kpi-revision" style="--kpi-color:#3b82f6;" onclick="inconsistenciasManager.applyQuickPreset('en_revision')">
                    <span class="conc-kpi-label">En revisión</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.en_revision)}</strong>
                    <small class="conc-kpi-sub">En seguimiento administrativo</small>
                </button>
                <button type="button" class="conc-kpi-card" id="inc-kpi-resueltas" style="--kpi-color:#10b981;" onclick="inconsistenciasManager.applyQuickPreset('resuelta')">
                    <span class="conc-kpi-label">Resueltas</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.resueltas)}</strong>
                    <small class="conc-kpi-sub">Conservadas con historial inmutable</small>
                </button>
                <button type="button" class="conc-kpi-card" id="inc-kpi-padron" style="--kpi-color:#ea580c;" onclick="inconsistenciasManager.applyQuickPreset('padron')">
                    <span class="conc-kpi-label">Del Padrón</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.inconsistencias_padron)}</strong>
                    <small class="conc-kpi-sub">${this.fmtInt(s.unidades_afectadas_total)} unidades (${this.fmtInt(s.unidades_multiples_inconsistencias)} con múltiples) + ${this.fmtInt(s.inconsistencias_sin_entidad)} sin unidad</small>
                </button>
                <button type="button" class="conc-kpi-card" id="inc-kpi-historico" style="--kpi-color:#8b5cf6;" onclick="inconsistenciasManager.applyQuickPreset('historico')">
                    <span class="conc-kpi-label">Relevamiento Histórico</span>
                    <strong class="conc-kpi-val">${this.fmtInt(s.inconsistencias_historico)}</strong>
                    <small class="conc-kpi-sub">${this.fmtInt(s.fichas_historicas_afectadas_total)} fichas C1–C3 (1:1 con revisión)</small>
                </button>
            </div>
            <div class="inc-distinction-note">
                <i class="fa-solid fa-circle-info"></i>
                <span>
                    <strong>Diferencia entre registros y entidades:</strong> existen <strong>${this.fmtInt(s.total_inconsistencias)}</strong> inconsistencias individuales
                    (<strong>${this.fmtInt(s.inconsistencias_padron)}</strong> de planillas de padrón + <strong>${this.fmtInt(s.inconsistencias_historico)}</strong> del relevamiento histórico C1–C3).
                    En el padrón, <strong>${this.fmtInt(s.unidades_multiples_inconsistencias)}</strong> unidades acumulan más de una observación, por lo que afectan a <strong>${this.fmtInt(s.unidades_afectadas_total)}</strong> unidades distintas
                    y <strong>${this.fmtInt(s.inconsistencias_sin_entidad)}</strong> registro no tiene unidad vinculada (visible mediante filtro
                    <button type="button" class="btn-link-inline" onclick="inconsistenciasManager.applyQuickPreset('sin_entidad')">Sin entidad vinculada</button>).
                </span>
            </div>
        `;
    }

    /* ======================================================================
       2. LISTADO PAGINADO DESDE POSTGRESQL
       ====================================================================== */
    async loadList() {
        if (!this.canView()) return;
        const seq = ++this._listReqSeq;
        const tbody = document.getElementById('inc-table-body');
        if (tbody) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted" style="padding:1.75rem;"><i class="fa-solid fa-spinner fa-spin"></i> Consultando inconsistencias en PostgreSQL...</td></tr>';
        }
        this._renderActiveFilterChips();

        const offset = (this.state.page - 1) * this.state.pageSize;
        try {
            const res = await window.supabaseGateway.execute(
                (c) => c.rpc('buscar_inconsistencias_admin', {
                    p_estado: this.state.estado || null,
                    p_tipo: this.state.tipo || null,
                    p_modulo: this.state.modulo || null,
                    p_sector_codigo: this.state.sector || null,
                    p_grupo_codigo: this.state.grupo || null,
                    p_origen_planilla: this.state.planilla || null,
                    p_termino: this.state.term || null,
                    p_limit: this.state.pageSize,
                    p_offset: offset
                }),
                { requireAuth: true }
            );
            if (seq !== this._listReqSeq) return;
            const rows = Array.isArray(res?.data) ? res.data : [];
            const total = rows.length ? Number(rows[0].total_count || 0) : 0;
            this.state.rows = rows;
            this.state.total = total;
            this._renderTable();
            this._renderPagination();
        } catch (err) {
            if (seq !== this._listReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="6" style="padding:1.5rem;">
                    <div class="detail-error-box">
                        <span><i class="fa-solid fa-triangle-exclamation"></i> Error al consultar inconsistencias: ${this.esc(norm.message)}</span>
                        <button type="button" class="btn btn-outline btn-sm" onclick="inconsistenciasManager.loadList()">Reintentar</button>
                    </div>
                </td></tr>`;
            }
        }
    }

    _renderActiveFilterChips() {
        const box = document.getElementById('inc-active-filters');
        if (!box) return;
        const chips = [];
        if (this.state.term) chips.push(`Búsqueda: "${this.state.term}"`);
        if (this.state.estado) chips.push(`Estado: ${this.state.estado === 'activas' ? 'Pendientes o en revisión' : this.getEstadoLabel(this.state.estado)}`);
        if (this.state.tipo) chips.push(`Tipo: ${this.getTipoLabel(this.state.tipo)}`);
        if (this.state.modulo) chips.push(`Módulo: ${this.getModuloLabel(this.state.modulo)}`);
        if (this.state.planilla) chips.push(`Planilla: ${this.state.planilla}`);
        if (this.state.sector) chips.push(`Sector: ${this.state.sector}`);
        if (this.state.grupo) chips.push(`Grupo: ${this.state.grupo === 'SIN_GRUPO' ? 'Sin grupo asignado' : this.state.grupo}`);

        if (!chips.length) {
            box.innerHTML = '';
            return;
        }
        box.innerHTML = `
            <div class="active-filters-bar">
                <span class="text-sm text-muted"><i class="fa-solid fa-filter"></i> Filtros activos (AND):</span>
                ${chips.map((c) => `<span class="filter-chip">${this.esc(c)}</span>`).join('')}
                <button type="button" class="btn-link-inline" onclick="inconsistenciasManager.clearFilters()">Limpiar todos</button>
            </div>
        `;
    }

    _renderTable() {
        const tbody = document.getElementById('inc-table-body');
        const metaEl = document.getElementById('inc-results-meta');
        if (metaEl) {
            metaEl.textContent = `${this.fmtInt(this.state.total)} inconsistencia(s) encontrada(s)`;
        }
        if (!tbody) return;

        if (!this.state.rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted" style="padding:2rem;">
                <i class="fa-solid fa-circle-check" style="font-size:1.5rem; margin-bottom:0.5rem; display:block; color:#10b981;"></i>
                No existen inconsistencias que coincidan con los filtros seleccionados.
            </td></tr>`;
            return;
        }

        tbody.innerHTML = this.state.rows.map((r) => {
            let entityHtml = '';
            if (r.unidad_id) {
                const loc = [r.sector_codigo, r.grupo_codigo].filter(Boolean).join(' · ') || 'Sin grupo';
                entityHtml = `
                    <button type="button" class="btn-link-inline" onclick="padronManager.openUnitDetail('${this.esc(r.unidad_id)}')" title="Abrir Ficha de Unidad Funeraria">
                        <strong>Unidad ${this.esc(this.fmtNum(r.unidad_numero_original))}</strong>
                    </button>
                    <div class="text-xs text-muted">${this.esc(r.unidad_categoria || '')} · ${this.esc(loc)}</div>
                `;
            } else if (r.relevamiento_id) {
                entityHtml = `
                    <button type="button" class="btn-link-inline" onclick="historicoManager.openHistoricoDetail('${this.esc(r.relevamiento_id)}')" title="Abrir Ficha Histórica">
                        <strong>${this.esc(r.relev_sector_codigo || '')} / ${this.esc(r.relev_id_historico || '')}</strong>
                    </button>
                    <div class="text-xs text-muted">${this.esc(r.relev_denominacion || 'Ficha histórica')}</div>
                `;
            } else {
                entityHtml = `
                    <span class="tag-status gray">Sin entidad vinculada</span>
                    <div class="text-xs text-muted">Fila de origen sin registro destino</div>
                `;
            }

            const origTxt = `${r.origen_planilla || '—'}${r.origen_fila ? ` · Fila ${r.origen_fila}` : ''}`;
            const valPrev = r.valor_original
                ? `<div class="text-xs text-muted" style="margin-top:2px;">Valor origen: <code>${this.esc(String(r.valor_original).slice(0, 70))}</code></div>`
                : '';

            return `
                <tr>
                    <td>
                        ${this.getEstadoBadge(r.estado_revision)}
                        <div style="margin-top:4px;">${this.getSeveridadBadge(r.severidad)}</div>
                    </td>
                    <td>
                        <div style="font-weight:600;">${this.esc(this.getTipoLabel(r.tipo_inconsistencia))}</div>
                        <div class="text-xs text-muted"><code>${this.esc(r.tipo_inconsistencia)}</code></div>
                    </td>
                    <td>${entityHtml}</td>
                    <td>
                        <div class="text-sm">${this.esc(origTxt)}</div>
                        ${r.origen_hoja ? `<div class="text-xs text-muted">Hoja: ${this.esc(r.origen_hoja)}</div>` : ''}
                    </td>
                    <td style="max-width:340px;">
                        <div class="text-sm">${this.esc(r.descripcion || 'Sin descripción')}</div>
                        ${valPrev}
                    </td>
                    <td style="white-space:nowrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="inconsistenciasManager.openInconsistenciaDetail('${this.esc(r.inconsistencia_id)}')">
                            <i class="fa-solid fa-magnifying-glass"></i> Revisar
                        </button>
                    </td>
                </tr>
            `;
        }).join('');
    }

    _renderPagination() {
        const box = document.getElementById('inc-pagination');
        if (!box) return;
        const totalPages = Math.max(1, Math.ceil(this.state.total / this.state.pageSize));
        const p = Math.min(this.state.page, totalPages);
        const start = this.state.total === 0 ? 0 : (p - 1) * this.state.pageSize + 1;
        const end = Math.min(this.state.total, p * this.state.pageSize);

        box.innerHTML = `
            <span class="text-sm text-muted">Mostrando ${this.fmtInt(start)}–${this.fmtInt(end)} de ${this.fmtInt(this.state.total)} · Página ${p} de ${totalPages}</span>
            <div style="display:flex; gap:0.4rem;">
                <button type="button" class="btn btn-outline btn-sm" ${p <= 1 ? 'disabled' : ''} onclick="inconsistenciasManager.goToPage(${p - 1})">
                    <i class="fa-solid fa-chevron-left"></i> Anterior
                </button>
                <button type="button" class="btn btn-outline btn-sm" ${p >= totalPages ? 'disabled' : ''} onclick="inconsistenciasManager.goToPage(${p + 1})">
                    Siguiente <i class="fa-solid fa-chevron-right"></i>
                </button>
            </div>
        `;
    }

    goToPage(p) {
        const totalPages = Math.max(1, Math.ceil(this.state.total / this.state.pageSize));
        const next = Math.max(1, Math.min(totalPages, p));
        if (next === this.state.page) return;
        this.state.page = next;
        this.loadList();
    }

    /* ======================================================================
       3. FICHA INDIVIDUAL DE INCONSISTENCIA + FLUJO CONTROLADO
       ====================================================================== */
    async openInconsistenciaDetail(inconsistenciaId) {
        if (!this.canView()) {
            window.ui?.showNotification('Acceso restringido: requiere rol Operador o Administrador.', 'error');
            return;
        }
        const seq = ++this._detailReqSeq;
        const titleEl = document.getElementById('inc-detalle-title');
        const bodyEl = document.getElementById('inc-detalle-body');
        if (titleEl) titleEl.innerHTML = '<i class="fa-solid fa-list-check"></i> Ficha de Inconsistencia';
        if (bodyEl) {
            bodyEl.innerHTML = '<div class="inicio-state-box"><i class="fa-solid fa-spinner fa-spin"></i> Cargando ficha completa e historial de revisión...</div>';
        }
        window.ui?.openModal('modal-inconsistencia-detalle');

        try {
            const res = await window.supabaseGateway.execute(
                (c) => c.rpc('obtener_detalle_inconsistencia', { p_inconsistencia_id: inconsistenciaId }),
                { requireAuth: true }
            );
            if (seq !== this._detailReqSeq) return;
            const data = res?.data;
            if (!data || !data.inconsistencia) {
                throw new Error('No se encontró la inconsistencia solicitada.');
            }
            this.activeDetail = data;
            this._renderDetailModal(data);
        } catch (err) {
            if (seq !== this._detailReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (bodyEl) {
                bodyEl.innerHTML = `<div class="detail-error-box">
                    <span><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(norm.message)}</span>
                    <button type="button" class="btn btn-outline btn-sm" onclick="inconsistenciasManager.openInconsistenciaDetail('${this.esc(inconsistenciaId)}')">Reintentar</button>
                </div>`;
            }
        }
    }

    _renderDetailModal(data) {
        const inc = data.inconsistencia;
        const u = data.unidad;
        const h = data.relevamiento;
        const hist = Array.isArray(data.historial) ? data.historial : [];
        const bodyEl = document.getElementById('inc-detalle-body');
        const titleEl = document.getElementById('inc-detalle-title');
        if (!bodyEl) return;

        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-list-check"></i> ${this.esc(this.getTipoLabel(inc.tipo_inconsistencia))}`;
        }

        // Bloque entidad vinculada verificada (sin asociaciones inventadas)
        let entityBlock = '';
        if (u) {
            const titularesHtml = Array.isArray(u.titulares) && u.titulares.length
                ? u.titulares.map((t) => `<span class="filter-chip">${this.esc(t.nombre_completo)}${t.dni_cuit ? ` (DNI/CUIT: ${this.esc(t.dni_cuit)})` : ''}${t.es_vigente ? '' : ' [Hist.]'}</span>`).join(' ')
                : '<span class="text-muted">Sin titular registrado</span>';

            const fallecidosHtml = Array.isArray(u.fallecidos) && u.fallecidos.length
                ? u.fallecidos.map((f) => `
                    <button type="button" class="btn btn-outline btn-sm" style="margin:2px;" onclick="fallecidosManager.openFallecidoDetail('${this.esc(f.id)}')">
                        <i class="fa-solid fa-box-archive"></i> ${this.esc(f.nombre_completo)}${f.es_actual ? '' : ' (Hist.)'}
                    </button>
                `).join('')
                : '<span class="text-muted">Sin fallecidos vinculados</span>';

            entityBlock = `
                <div class="detail-card">
                    <div class="detail-card-head">
                        <h4><i class="fa-solid fa-monument"></i> Unidad Funeraria Relacionada (Vínculo Verificado)</h4>
                        <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
                            <button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openUnitDetail('${this.esc(u.id)}')">
                                <i class="fa-solid fa-up-right-from-square"></i> Abrir Ficha de Unidad
                            </button>
                            ${u.concesion_id ? `<button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(u.concesion_id)}')">
                                <i class="fa-solid fa-file-contract"></i> Abrir Concesión
                            </button>` : ''}
                        </div>
                    </div>
                    <div class="detail-kv-grid">
                        <div><small class="text-muted">Número</small><div><strong>${this.esc(this.fmtNum(u.numero_original))}</strong> (${this.esc(u.codigo_interno || '—')})</div></div>
                        <div><small class="text-muted">Categoría</small><div>${this.esc(u.categoria || '—')}</div></div>
                        <div><small class="text-muted">Sector / Grupo actual</small><div>${this.esc(u.sector_codigo || '—')} · ${u.grupo_codigo ? this.esc(u.grupo_codigo) : '<span class="tag-status red">Sin grupo asignado</span>'}</div></div>
                        <div><small class="text-muted">Concesión vigente</small><div>${this.esc(u.concesion_regimen || 'Sin concesión')}${u.concesion_vencimiento ? ` · Vence ${this.esc(this.fmtDateOnly(u.concesion_vencimiento))}` : ''}${u.concesion_fecha_valida === false ? ' <span class="tag-status red">Fecha inválida</span>' : ''}</div></div>
                    </div>
                    <div style="margin-top:0.65rem;">
                        <small class="text-muted" style="display:block; margin-bottom:4px;">Titulares vinculados:</small>
                        <div>${titularesHtml}</div>
                    </div>
                    <div style="margin-top:0.65rem;">
                        <small class="text-muted" style="display:block; margin-bottom:4px;">Fallecidos vinculados:</small>
                        <div>${fallecidosHtml}</div>
                    </div>
                </div>
            `;
        } else if (h) {
            entityBlock = `
                <div class="detail-card">
                    <div class="detail-card-head">
                        <h4><i class="fa-solid fa-landmark-dome"></i> Ficha Histórica Relacionada (Vínculo Verificado)</h4>
                        <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
                            <button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.openHistoricoDetail('${this.esc(h.id)}')">
                                <i class="fa-solid fa-up-right-from-square"></i> Abrir Ficha Histórica
                            </button>
                            ${h.vinculo_unidad_verificado && h.unidad_funeraria_id ? `<button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(h.unidad_funeraria_id)}')">
                                <i class="fa-solid fa-monument"></i> Unidad Vinculada
                            </button>` : ''}
                        </div>
                    </div>
                    <div class="detail-kv-grid">
                        <div><small class="text-muted">Identificación histórica</small><div><strong>${this.esc(h.sector_codigo)} / ${this.esc(h.id_historico)}</strong></div></div>
                        <div><small class="text-muted">Denominación original</small><div>${this.esc(h.denominacion_original || 'Sin información registrada')}</div></div>
                        <div><small class="text-muted">Familia / Titular histórico</small><div>${this.esc(h.familia_titular_historico || 'Sin información registrada')}</div></div>
                        <div><small class="text-muted">Fotografías activas actuales</small><div>${Number(h.fotos_activas_count || 0) > 0 ? `<span class="tag-status green">${this.fmtInt(h.fotos_activas_count)} fotografía(s)</span>` : '<span class="tag-status yellow">0 fotografías activas</span>'}</div></div>
                    </div>
                </div>
            `;
        } else {
            entityBlock = `
                <div class="detail-history-box" style="margin-bottom:0.9rem;">
                    <i class="fa-solid fa-circle-info" style="color:#38bdf8;"></i>
                    <strong>Sin entidad administrativa vinculada:</strong> esta fila de migración no corresponde a ninguna unidad funeraria ni ficha histórica creada. No se realizan asociaciones automáticas.
                </div>
            `;
        }

        // Bloque resolución actual (si está cerrada)
        const closedInfoHtml = (inc.estado_revision === 'resuelta' || inc.estado_revision === 'descartada') ? `
            <div class="detail-card" style="border-left:4px solid #10b981;">
                <h4 style="margin-top:0;"><i class="fa-solid fa-circle-check" style="color:#10b981;"></i> Resolución Registrada</h4>
                <div class="detail-kv-grid">
                    <div><small class="text-muted">Clasificación</small><div><strong>${this.esc(this.getResolucionLabel(inc.tipo_resolucion))}</strong></div></div>
                    <div><small class="text-muted">Resuelta por</small><div>${this.esc(inc.resuelto_por_nombre || 'Sin dato')}</div></div>
                    <div><small class="text-muted">Fecha y hora (AR)</small><div>${this.esc(this.fmtDateTimeAR(inc.resuelto_at))}</div></div>
                    <div><small class="text-muted">Acción realizada</small><div>${this.esc(inc.accion_realizada || '—')}</div></div>
                </div>
                ${inc.notas_resolucion ? `<div style="margin-top:0.5rem;"><small class="text-muted">Observaciones / Motivo:</small><div>${this.esc(inc.notas_resolucion)}</div></div>` : ''}
            </div>
        ` : '';

        // Advertencia de validación verificable si foto_faltante sigue sin foto
        const fotoStillMissing = inc.tipo_inconsistencia === 'foto_faltante' && (!h || Number(h.fotos_activas_count || 0) === 0);
        const fotoWarnHtml = fotoStillMissing ? `
            <div class="detail-error-box" style="margin-bottom:0.75rem; background:rgba(245,158,11,0.12); border-color:rgba(245,158,11,0.4); color:var(--text-main);">
                <span><i class="fa-solid fa-camera"></i> <strong>Verificación activa:</strong> la ficha histórica todavía no posee fotografías cargadas. PostgreSQL bloqueará marcarla como resuelta salvo que primero subas la fotografía desde Relevamiento Histórico o selecciones explícitamente <strong>Cierre excepcional justificado</strong>.</span>
            </div>
        ` : '';

        // Formularios de acción según estado y rol
        let actionsHtml = '';
        if (inc.estado_revision === 'pendiente' || inc.estado_revision === 'en_revision') {
            actionsHtml = `
                <div class="detail-card">
                    <h4 style="margin-top:0;"><i class="fa-solid fa-clipboard-check"></i> Gestión de la Inconsistencia</h4>
                    <p class="text-xs text-muted" style="margin-bottom:0.85rem;">
                        Las correcciones de datos administrativos se realizan en sus módulos correspondientes (Padrón, Alquileres o Relevamiento). Este flujo únicamente registra el estado de revisión y auditoría de la inconsistencia sin modificar datos del padrón automáticamente.
                    </p>

                    <form onsubmit="inconsistenciasManager.onMarkInReviewSubmit(event)" style="margin-bottom:1.1rem; padding-bottom:1rem; border-bottom:1px solid var(--border-color);">
                        <div class="form-group">
                            <label for="inc-rev-obs"><strong>Paso intermedio:</strong> Pasar a «En revisión» o agregar observación de seguimiento</label>
                            <textarea id="inc-rev-obs" class="form-control" rows="2" placeholder="Ej. Se solicitó verificación en campo / libro físico de actas...">${this.esc(inc.notas_resolucion || '')}</textarea>
                        </div>
                        <button type="submit" id="inc-btn-en-revision" class="btn btn-outline btn-sm">
                            <i class="fa-solid fa-magnifying-glass"></i> ${inc.estado_revision === 'pendiente' ? 'Pasar a En revisión' : 'Guardar observación en revisión'}
                        </button>
                    </form>

                    ${fotoWarnHtml}

                    <form onsubmit="inconsistenciasManager.onResolveSubmit(event)">
                        <div class="form-grid-2">
                            <div class="form-group">
                                <label for="inc-res-tipo">Clasificación de resolución *:</label>
                                <select id="inc-res-tipo" class="form-control" required>
                                    <option value="dato_corregido">Dato corregido en su módulo</option>
                                    <option value="verificado_correcto">Información verificada como correcta</option>
                                    <option value="duplicado_comprobado">Duplicado comprobado</option>
                                    <option value="no_aplicable">Inconsistencia no aplicable (justificada)</option>
                                    <option value="cierre_excepcional">Cierre excepcional justificado</option>
                                </select>
                            </div>
                            <div class="form-group">
                                <label for="inc-res-accion">Acción administrativa realizada *:</label>
                                <input type="text" id="inc-res-accion" class="form-control" required placeholder="Ej. Se corrigió fecha desde Alquileres / Se verificó libro papel">
                            </div>
                            <div class="form-group" style="grid-column:1/-1;">
                                <label for="inc-res-motivo">Motivo y justificación obligatoria * (mín. 10 caracteres; 15 para cierre excepcional):</label>
                                <textarea id="inc-res-motivo" class="form-control" rows="2" required minlength="10" placeholder="Detallá el respaldo o comprobación administrativa..."></textarea>
                            </div>
                            <div class="form-group" style="grid-column:1/-1;">
                                <label for="inc-res-obs">Observaciones complementarias (opcional):</label>
                                <input type="text" id="inc-res-obs" class="form-control" placeholder="Opcional">
                            </div>
                        </div>
                        <button type="submit" id="inc-btn-resolver" class="btn btn-primary">
                            <i class="fa-solid fa-check-double"></i> Marcar como Resuelta
                        </button>
                    </form>
                </div>
            `;
        } else if (this.isAdmin()) {
            actionsHtml = `
                <div class="detail-card" style="border-left:4px solid #f59e0b;">
                    <h4 style="margin-top:0;"><i class="fa-solid fa-rotate-left"></i> Reapertura de Inconsistencia (Solo Administrador)</h4>
                    <form onsubmit="inconsistenciasManager.onReopenSubmit(event)">
                        <div class="form-grid-2">
                            <div class="form-group">
                                <label for="inc-reopen-dest">Nuevo estado:</label>
                                <select id="inc-reopen-dest" class="form-control">
                                    <option value="en_revision">En revisión</option>
                                    <option value="pendiente">Pendiente</option>
                                </select>
                            </div>
                            <div class="form-group">
                                <label for="inc-reopen-motivo">Motivo obligatorio de reapertura * (mín. 10 caracteres):</label>
                                <input type="text" id="inc-reopen-motivo" class="form-control" required minlength="10" placeholder="Indicá por qué se reabre esta inconsistencia...">
                            </div>
                        </div>
                        <button type="submit" id="inc-btn-reabrir" class="btn btn-outline btn-sm" style="border-color:#f59e0b; color:#f59e0b;">
                            <i class="fa-solid fa-rotate-left"></i> Reabrir Inconsistencia
                        </button>
                    </form>
                </div>
            `;
        } else {
            actionsHtml = `
                <div class="detail-history-box">
                    <i class="fa-solid fa-lock"></i> Esta inconsistencia está resuelta. Únicamente un usuario con rol <strong>Administrador</strong> puede reabrirla.
                </div>
            `;
        }

        // Historial inmutable
        const histHtml = hist.length
            ? hist.map((item) => `
                <div class="inc-hist-item">
                    <div style="display:flex; justify-content:space-between; gap:0.5rem; flex-wrap:wrap; margin-bottom:4px;">
                        <span>
                            ${item.estado_anterior ? `${this.getEstadoBadge(item.estado_anterior)} → ` : ''}${this.getEstadoBadge(item.estado_nuevo)}
                            ${item.tipo_resolucion ? `<span class="tag-status blue" style="margin-left:4px;">${this.esc(this.getResolucionLabel(item.tipo_resolucion))}</span>` : ''}
                        </span>
                        <small class="text-muted">${this.esc(this.fmtDateTimeAR(item.created_at))} · <strong>${this.esc(item.usuario_nombre || 'Sistema')}</strong>${item.usuario_rol ? ` (${this.esc(item.usuario_rol)})` : ''}</small>
                    </div>
                    <div class="text-sm"><strong>Motivo:</strong> ${this.esc(item.motivo)}</div>
                    ${item.accion_realizada ? `<div class="text-xs text-muted">Acción: ${this.esc(item.accion_realizada)}</div>` : ''}
                    ${item.observaciones ? `<div class="text-xs text-muted">Obs.: ${this.esc(item.observaciones)}</div>` : ''}
                </div>
            `).join('')
            : '<div class="detail-history-box text-muted">Aún no se registraron cambios de estado sobre esta inconsistencia desde la migración inicial.</div>';

        bodyEl.innerHTML = `
            <div style="display:flex; gap:0.5rem; align-items:center; flex-wrap:wrap; margin-bottom:0.85rem;">
                ${this.getEstadoBadge(inc.estado_revision)}
                ${this.getSeveridadBadge(inc.severidad)}
                <span class="tag-status gray">Código técnico: <code>${this.esc(inc.tipo_inconsistencia)}</code></span>
            </div>

            <div class="detail-card">
                <h4 style="margin-top:0;"><i class="fa-solid fa-file-excel"></i> Trazabilidad de Migración (Inmutable)</h4>
                <div class="detail-kv-grid">
                    <div><small class="text-muted">Planilla de origen</small><div><strong>${this.esc(inc.origen_planilla || '—')}</strong></div></div>
                    <div><small class="text-muted">Hoja / Fila / Columna</small><div>${this.esc(inc.origen_hoja || '—')} · Fila ${this.esc(inc.origen_fila ?? '—')}${inc.origen_columna ? ` · Col. ${this.esc(inc.origen_columna)}` : ''}</div></div>
                    <div style="grid-column:1/-1;"><small class="text-muted">Descripción detectada</small><div>${this.esc(inc.descripcion || 'Sin descripción')}</div></div>
                    <div style="grid-column:1/-1;"><small class="text-muted">Valor original de la celda</small><div><code>${this.esc(inc.valor_original || 'Sin valor registrado')}</code></div></div>
                </div>
            </div>

            ${entityBlock}
            ${closedInfoHtml}
            ${actionsHtml}

            <div class="detail-card" style="margin-top:0.9rem;">
                <h4 style="margin-top:0;"><i class="fa-solid fa-clock-rotate-left"></i> Historial Inmutable de Revisión (${hist.length})</h4>
                ${histHtml}
            </div>
        `;
    }

    async onMarkInReviewSubmit(event) {
        event.preventDefault();
        if (this._submitting || !this.activeDetail?.inconsistencia?.id) return;
        this._submitting = true;
        const btn = document.getElementById('inc-btn-en-revision');
        if (btn) btn.disabled = true;

        try {
            const obs = (document.getElementById('inc-rev-obs')?.value || '').trim();
            await window.supabaseGateway.execute(
                (c) => c.rpc('pasar_inconsistencia_a_revision', {
                    p_inconsistencia_id: this.activeDetail.inconsistencia.id,
                    p_observaciones: obs || null
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Inconsistencia actualizada a «En revisión».', 'success');
            await Promise.all([
                this.openInconsistenciaDetail(this.activeDetail.inconsistencia.id),
                this.loadSummary(true),
                this.loadList(),
                window.inicioManager?.loadInicioSummary?.(true)
            ]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._submitting = false;
            if (btn) btn.disabled = false;
        }
    }

    async onResolveSubmit(event) {
        event.preventDefault();
        if (this._submitting || !this.activeDetail?.inconsistencia?.id) return;

        const tipo = document.getElementById('inc-res-tipo')?.value || '';
        const accion = (document.getElementById('inc-res-accion')?.value || '').trim();
        const motivo = (document.getElementById('inc-res-motivo')?.value || '').trim();
        const obs = (document.getElementById('inc-res-obs')?.value || '').trim();

        const minLen = tipo === 'cierre_excepcional' ? 15 : 10;
        if (motivo.length < minLen) {
            window.ui?.showNotification(`El motivo debe tener al menos ${minLen} caracteres.`, 'warning');
            return;
        }
        if (!accion) {
            window.ui?.showNotification('Indicá la acción administrativa realizada.', 'warning');
            return;
        }

        this._submitting = true;
        const btn = document.getElementById('inc-btn-resolver');
        if (btn) btn.disabled = true;

        try {
            await window.supabaseGateway.execute(
                (c) => c.rpc('resolver_inconsistencia', {
                    p_inconsistencia_id: this.activeDetail.inconsistencia.id,
                    p_tipo_resolucion: tipo,
                    p_motivo: motivo,
                    p_accion_realizada: accion,
                    p_observaciones: obs || null
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Inconsistencia marcada como resuelta y registrada en auditoría.', 'success');
            await Promise.all([
                this.openInconsistenciaDetail(this.activeDetail.inconsistencia.id),
                this.loadSummary(true),
                this.loadList(),
                window.inicioManager?.loadInicioSummary?.(true)
            ]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._submitting = false;
            if (btn) btn.disabled = false;
        }
    }

    async onReopenSubmit(event) {
        event.preventDefault();
        if (this._submitting || !this.isAdmin() || !this.activeDetail?.inconsistencia?.id) return;

        const dest = document.getElementById('inc-reopen-dest')?.value || 'en_revision';
        const motivo = (document.getElementById('inc-reopen-motivo')?.value || '').trim();
        if (motivo.length < 10) {
            window.ui?.showNotification('El motivo de reapertura debe tener al menos 10 caracteres.', 'warning');
            return;
        }

        this._submitting = true;
        const btn = document.getElementById('inc-btn-reabrir');
        if (btn) btn.disabled = true;

        try {
            await window.supabaseGateway.execute(
                (c) => c.rpc('reabrir_inconsistencia', {
                    p_inconsistencia_id: this.activeDetail.inconsistencia.id,
                    p_motivo: motivo,
                    p_estado_destino: dest
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Inconsistencia reabierta con registro en historial y auditoría.', 'success');
            await Promise.all([
                this.openInconsistenciaDetail(this.activeDetail.inconsistencia.id),
                this.loadSummary(true),
                this.loadList(),
                window.inicioManager?.loadInicioSummary?.(true)
            ]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._submitting = false;
            if (btn) btn.disabled = false;
        }
    }

    /* ======================================================================
       4. EXPORTACIÓN CSV SEGURA (UTF-8 BOM + ANTI-FÓRMULAS + LÍMITE)
       ====================================================================== */
    _sanitizeCsvCell(val) {
        let s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
        if (/^[=+\-@\t\r]/.test(s)) {
            s = `'${s}`;
        }
        return `"${s.replace(/"/g, '""')}"`;
    }

    async exportCsv() {
        if (!this.canView() || this._exporting) return;
        this._exporting = true;
        const btn = document.getElementById('inc-btn-export-csv');
        if (btn) btn.disabled = true;

        try {
            const allRows = [];
            let offset = 0;
            let total = null;
            const batchSize = 100;

            while (offset < this.MAX_EXPORT_ROWS) {
                const res = await window.supabaseGateway.execute(
                    (c) => c.rpc('buscar_inconsistencias_admin', {
                        p_estado: this.state.estado || null,
                        p_tipo: this.state.tipo || null,
                        p_modulo: this.state.modulo || null,
                        p_sector_codigo: this.state.sector || null,
                        p_grupo_codigo: this.state.grupo || null,
                        p_origen_planilla: this.state.planilla || null,
                        p_termino: this.state.term || null,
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
                window.ui?.showNotification('No hay inconsistencias filtradas para exportar.', 'warning');
                return;
            }

            const headers = [
                'Estado', 'Severidad', 'Tipo legible', 'Codigo tecnico', 'Modulo',
                'Unidad / Ficha', 'Sector', 'Grupo', 'Planilla origen', 'Hoja', 'Fila',
                'Valor original', 'Descripcion', 'Tipo resolucion', 'Accion realizada',
                'Resuelto por', 'Fecha resolucion AR'
            ];

            const lines = [headers.map((h) => this._sanitizeCsvCell(h)).join(';')];
            for (const r of allRows) {
                const entidad = r.unidad_id
                    ? `Unidad ${this.fmtNum(r.unidad_numero_original)} (${r.unidad_categoria || ''})`
                    : (r.relevamiento_id ? `${r.relev_sector_codigo || ''} / ${r.relev_id_historico || ''}` : 'Sin entidad vinculada');
                lines.push([
                    this.getEstadoLabel(r.estado_revision),
                    r.severidad || '',
                    this.getTipoLabel(r.tipo_inconsistencia),
                    r.tipo_inconsistencia || '',
                    this.getModuloLabel(r.modulo_afectado),
                    entidad,
                    r.sector_codigo || '',
                    r.grupo_codigo || '',
                    r.origen_planilla || '',
                    r.origen_hoja || '',
                    r.origen_fila ?? '',
                    r.valor_original || '',
                    r.descripcion || '',
                    r.tipo_resolucion ? this.getResolucionLabel(r.tipo_resolucion) : '',
                    r.accion_realizada || '',
                    r.resuelto_por_nombre || '',
                    r.resuelto_at ? this.fmtDateTimeAR(r.resuelto_at) : ''
                ].map((c) => this._sanitizeCsvCell(c)).join(';'));
            }

            const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            const stamp = new Date().toISOString().slice(0, 10);
            a.href = url;
            a.download = `inconsistencias_cementerio_${stamp}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1500);

            const truncatedNote = total && total > this.MAX_EXPORT_ROWS
                ? ` (límite máximo de ${this.MAX_EXPORT_ROWS.toLocaleString('es-AR')} filas aplicado; ajustá los filtros para exportar el resto)`
                : '';
            window.ui?.showNotification(`CSV exportado con ${allRows.length.toLocaleString('es-AR')} registro(s)${truncatedNote}.`, 'success');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(`Error al exportar CSV: ${norm.message}`, 'error');
        } finally {
            this._exporting = false;
            if (btn) btn.disabled = false;
        }
    }
}

window.inconsistenciasManager = new InconsistenciasManager();
