/* ==========================================================================
   FALLECIDOS MANAGER — ETAPA 4.3 (GESTIÓN DE RESTOS Y MOVIMIENTOS ACID)
   ==========================================================================
   - 100% conectado a PostgreSQL vía SupabaseGateway + RLS (InitPlan v4.2.1).
   - Padrón paginado de fallecidos con búsqueda sin acentos/mayúsculas y
     filtros combinados AND (sector, grupo, categoría, situación, revisión).
   - Ficha individual integral con aislamiento de errores por sección,
     inconsistencias ETL por trazabilidad de origen, historial de ocupaciones,
     movimientos inmutables y auditoría (solo administrador).
   - Alta/edición con búsqueda previa de coincidencias (sin auto-fusión) e
     inhumación inicial atómica opcional.
   - Movimientos atómicos (inhumación, ingreso externo, traslado interno,
     exhumación, traslado externo, reducción) con vista previa de origen/destino,
     control de capacidad sin inferencia automática, confirmación previa e
     idempotencia anti-doble clic + rectificación administrativa (solo admin).
   ========================================================================== */

class FallecidosManager {
    constructor() {
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.initialized = false;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            totalPages: 1,
            search: '',
            sectorCodigo: '',
            grupoCodigo: '',
            categoria: '',
            situacion: '',
            soloRevision: false,
            orderBy: 'nombre_completo',
            ascending: true
        };

        this.currentRows = [];
        this.inconsistenciasCountByFallecido = new Map();
        this.activeDetail = null;

        // Guardias anti-condición de carrera y doble envío
        this._listReqSeq = 0;
        this._detailReqSeq = 0;
        this._dupReqSeq = 0;
        this._unitPickSeq = 0;
        this._searchTimer = null;
        this._dupTimer = null;
        this._formUnitTimer = null;
        this._movUnitTimer = null;
        this._isSubmitting = false;

        // Estado de modales de alta/edición/movimiento/rectificación
        this._editingFallecidoId = null;
        this._formSelectedUnit = null;
        this._formIdempotencyKey = null;
        this._movContext = null; // { fallecido, ocupacionActiva, unidadOrigen }
        this._movSelectedDestUnit = null;
        this._movPendingConfirm = null; // { payload, idempotencyKey }
        this._rectContext = null; // { movimientoId, fallecidoId, idempotencyKey }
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

    canWrite() {
        return Boolean(window.auth && window.auth.canWrite());
    }

    isAdmin() {
        return Boolean(window.auth && window.auth.isAdmin());
    }

    _generateIdempotencyKey(prefix = 'mov') {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return `${prefix}_${crypto.randomUUID()}`;
        }
        return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }

    resetOnLogout() {
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.currentRows = [];
        this.inconsistenciasCountByFallecido.clear();
        this.activeDetail = null;
        this._listReqSeq++;
        this._detailReqSeq++;
        this._dupReqSeq++;
        this._unitPickSeq++;
        this._isSubmitting = false;
        this._editingFallecidoId = null;
        this._formSelectedUnit = null;
        this._formIdempotencyKey = null;
        this._movContext = null;
        this._movSelectedDestUnit = null;
        this._movPendingConfirm = null;
        this._rectContext = null;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            totalPages: 1,
            search: '',
            sectorCodigo: '',
            grupoCodigo: '',
            categoria: '',
            situacion: '',
            soloRevision: false,
            orderBy: 'nombre_completo',
            ascending: true
        };

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('fallecidos-search-input', '');
        setVal('fallecidos-filter-sector', '');
        setVal('fallecidos-filter-grupo', '');
        setVal('fallecidos-filter-categoria', '');
        setVal('fallecidos-filter-situacion', '');
        setVal('fallecidos-sort-select', 'nombre_completo:asc');
        setVal('fallecidos-pagesize-select', '25');
        const rev = document.getElementById('fallecidos-filter-revision');
        if (rev) rev.checked = false;

        const chips = document.getElementById('fallecidos-active-filters');
        if (chips) { chips.classList.add('hidden'); chips.innerHTML = ''; }
        const tbody = document.getElementById('fallecidos-table-body');
        if (tbody) tbody.innerHTML = '';
    }

    _syncStateFromDOM() {
        const searchEl = document.getElementById('fallecidos-search-input');
        const secEl = document.getElementById('fallecidos-filter-sector');
        const grpEl = document.getElementById('fallecidos-filter-grupo');
        const catEl = document.getElementById('fallecidos-filter-categoria');
        const sitEl = document.getElementById('fallecidos-filter-situacion');
        const revEl = document.getElementById('fallecidos-filter-revision');
        const sortEl = document.getElementById('fallecidos-sort-select');
        const sizeEl = document.getElementById('fallecidos-pagesize-select');

        if (searchEl) this.state.search = searchEl.value.trim();
        if (secEl && this.catalogsLoaded) this.state.sectorCodigo = secEl.value || '';
        if (grpEl && this.catalogsLoaded) this.state.grupoCodigo = grpEl.value || '';
        if (catEl) this.state.categoria = catEl.value || '';
        if (sitEl) this.state.situacion = sitEl.value || '';
        if (revEl) this.state.soloRevision = Boolean(revEl.checked);
        if (sortEl && sortEl.value) {
            const [col, dir] = sortEl.value.split(':');
            this.state.orderBy = col || 'nombre_completo';
            this.state.ascending = dir !== 'desc';
        }
        if (sizeEl) {
            this.state.pageSize = Math.min(Math.max(parseInt(sizeEl.value, 10) || 25, 1), 100);
        }
    }

    _getActiveFilterDescriptors() {
        const list = [];
        if (this.state.sectorCodigo) {
            const sec = this.sectores.find((s) => s.codigo === this.state.sectorCodigo);
            list.push({ key: 'sectorCodigo', label: `Sector: ${sec ? sec.nombre : this.state.sectorCodigo}` });
        }
        if (this.state.grupoCodigo) {
            const grpLabel = this.state.grupoCodigo === 'SIN_GRUPO'
                ? 'Sin grupo asignado'
                : (this.state.grupoCodigo === 'G-28' ? 'G-28 (Cooperativa)' : this.state.grupoCodigo);
            list.push({ key: 'grupoCodigo', label: `Grupo: ${grpLabel}` });
        }
        if (this.state.categoria) {
            list.push({ key: 'categoria', label: `Unidad: ${this._formatCategoriaShort(this.state.categoria)}` });
        }
        if (this.state.situacion) {
            const sitMap = {
                alojado: 'Alojados actualmente',
                historico: 'Históricos / Egresados',
                con_movimientos: 'Con movimientos registrados',
                sin_unidad: 'Sin ubicación asignada (excepcional)'
            };
            list.push({ key: 'situacion', label: `Situación: ${sitMap[this.state.situacion] || this.state.situacion}` });
        }
        if (this.state.soloRevision) {
            list.push({ key: 'soloRevision', label: 'Solo requiere revisión' });
        }
        const cleanSearch = window.supabaseGateway ? window.supabaseGateway.sanitizeFilterValue(this.state.search) : this.state.search;
        if (cleanSearch) {
            list.push({ key: 'search', label: `Búsqueda: "${cleanSearch}"` });
        }
        return list;
    }

    _renderActiveFilterChips() {
        const container = document.getElementById('fallecidos-active-filters');
        if (!container) return;
        const active = this._getActiveFilterDescriptors();
        if (!active.length) {
            container.classList.add('hidden');
            container.innerHTML = '';
            return;
        }
        container.classList.remove('hidden');
        container.innerHTML = `
            <small class="text-muted" style="font-weight:600;">Filtros activos (${active.length}, combinados con Y/AND):</small>
            ${active.map((f) => `
                <span class="filter-chip">
                    ${this.esc(f.label)}
                    <button type="button" title="Quitar este filtro" aria-label="Quitar ${this.esc(f.label)}" onclick="fallecidosManager.removeFilter('${this.esc(f.key)}')">&times;</button>
                </span>
            `).join('')}
        `;
    }

    removeFilter(key) {
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        if (key === 'sectorCodigo') { this.state.sectorCodigo = ''; setVal('fallecidos-filter-sector', ''); }
        else if (key === 'grupoCodigo') { this.state.grupoCodigo = ''; setVal('fallecidos-filter-grupo', ''); }
        else if (key === 'categoria') { this.state.categoria = ''; setVal('fallecidos-filter-categoria', ''); }
        else if (key === 'situacion') { this.state.situacion = ''; setVal('fallecidos-filter-situacion', ''); }
        else if (key === 'soloRevision') {
            this.state.soloRevision = false;
            const rev = document.getElementById('fallecidos-filter-revision');
            if (rev) rev.checked = false;
        } else if (key === 'search') {
            this.state.search = '';
            setVal('fallecidos-search-input', '');
        }
        this.state.page = 1;
        this.loadFallecidosPage();
    }

    clearFilters() {
        this.state.search = '';
        this.state.sectorCodigo = '';
        this.state.grupoCodigo = '';
        this.state.categoria = '';
        this.state.situacion = '';
        this.state.soloRevision = false;
        this.state.page = 1;

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('fallecidos-search-input', '');
        setVal('fallecidos-filter-sector', '');
        setVal('fallecidos-filter-grupo', '');
        setVal('fallecidos-filter-categoria', '');
        setVal('fallecidos-filter-situacion', '');
        const rev = document.getElementById('fallecidos-filter-revision');
        if (rev) rev.checked = false;

        this.loadFallecidosPage();
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const searchEl = document.getElementById('fallecidos-search-input');
        if (searchEl) {
            searchEl.addEventListener('input', () => {
                clearTimeout(this._searchTimer);
                this._searchTimer = setTimeout(() => {
                    this.state.search = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadFallecidosPage();
                }, 350);
            });
            searchEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.state.search = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadFallecidosPage();
                }
            });
        }

        const bindFilter = (id, prop, isBool = false) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('change', () => {
                this.state[prop] = isBool ? Boolean(el.checked) : el.value;
                this.state.page = 1;
                this.loadFallecidosPage();
            });
        };

        bindFilter('fallecidos-filter-sector', 'sectorCodigo');
        bindFilter('fallecidos-filter-grupo', 'grupoCodigo');
        bindFilter('fallecidos-filter-categoria', 'categoria');
        bindFilter('fallecidos-filter-situacion', 'situacion');
        bindFilter('fallecidos-filter-revision', 'soloRevision', true);

        const sortEl = document.getElementById('fallecidos-sort-select');
        if (sortEl) {
            sortEl.addEventListener('change', () => {
                const [col, dir] = sortEl.value.split(':');
                this.state.orderBy = col || 'nombre_completo';
                this.state.ascending = dir !== 'desc';
                this.state.page = 1;
                this.loadFallecidosPage();
            });
        }

        const sizeEl = document.getElementById('fallecidos-pagesize-select');
        if (sizeEl) {
            sizeEl.addEventListener('change', () => {
                this.state.pageSize = Math.min(Math.max(parseInt(sizeEl.value, 10) || 25, 1), 100);
                this.state.page = 1;
                this.loadFallecidosPage();
            });
        }

        // Búsqueda de posibles coincidencias al dar de alta fallecido
        const bindDupLookup = (id) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('input', () => {
                if (this._editingFallecidoId) return;
                clearTimeout(this._dupTimer);
                this._dupTimer = setTimeout(() => this.checkDuplicateCandidates(), 350);
            });
        };
        bindDupLookup('fform-nombre');
        bindDupLookup('fform-dni');

        // Selector de tipo de ingreso en modal de alta
        const tipoIngEl = document.getElementById('fform-tipo-ingreso');
        if (tipoIngEl) {
            tipoIngEl.addEventListener('change', () => this._updateCreateIngresoVisibility());
        }

        // Buscador multi-criterio de unidad para inhumación/ingreso en modal de alta
        const triggerFormUnitSearch = () => {
            clearTimeout(this._formUnitTimer);
            this._formUnitTimer = setTimeout(() => {
                const term = document.getElementById('fform-unidad-search')?.value?.trim() || '';
                this.searchUnitsForPicker(term, 'form');
            }, 260);
        };
        const fUnitSearch = document.getElementById('fform-unidad-search');
        if (fUnitSearch) {
            fUnitSearch.addEventListener('input', triggerFormUnitSearch);
            fUnitSearch.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._formUnitTimer);
                    this.searchUnitsForPicker(fUnitSearch.value.trim(), 'form');
                }
            });
        }
        ['fform-unidad-cat', 'fform-unidad-sector', 'fform-unidad-grupo'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('change', () => {
                    clearTimeout(this._formUnitTimer);
                    const term = document.getElementById('fform-unidad-search')?.value?.trim() || '';
                    this.searchUnitsForPicker(term, 'form');
                });
            }
        });

        // Buscador de unidad destino en modal de movimiento
        const mUnitSearch = document.getElementById('mov-destino-search');
        if (mUnitSearch) {
            mUnitSearch.addEventListener('input', () => {
                clearTimeout(this._movUnitTimer);
                this._movUnitTimer = setTimeout(() => {
                    this.searchUnitsForPicker(mUnitSearch.value.trim(), 'mov');
                }, 320);
            });
        }

        // Cambio de tipo de movimiento en modal de movimiento
        const movTipoEl = document.getElementById('mov-tipo-select');
        if (movTipoEl) {
            movTipoEl.addEventListener('change', () => this.onMovementTypeChanged());
        }
    }

    async onTabActivated() {
        if (!window.auth || !window.auth.isLoggedIn) return;
        this.bindEvents();
        this.applyWritePermissionsUI();

        if (!this.catalogsLoaded) {
            await this.loadCatalogs();
        }
        await this.loadFallecidosPage();
    }

    applyWritePermissionsUI() {
        const writable = this.canWrite();
        document.querySelectorAll('.fallecidos-write-only').forEach((el) => {
            el.style.display = writable ? '' : 'none';
        });
    }

    async loadCatalogs() {
        try {
            // Reutilizar catálogos ya cargados por padronManager si existen para evitar consultas redundantes
            if (window.padronManager && window.padronManager.catalogsLoaded && window.padronManager.sectores.length) {
                this.sectores = window.padronManager.sectores;
                this.grupos = window.padronManager.grupos;
                this.catalogsLoaded = true;
                this._populateCatalogSelects();
                return;
            }

            const gw = window.supabaseGateway;
            const [secRes, grpRes] = await Promise.all([
                gw.execute(
                    (client) => client.from('sectores').select('id, codigo, nombre, tipo_sector').eq('activo', true).order('codigo'),
                    { dedupeKey: 'catalog:sectores', requireAuth: true }
                ),
                gw.execute(
                    (client) => client.from('grupos_galerias').select('id, codigo, numero_grupo, nombre, planta_nivel, sector_id').eq('activo', true).order('codigo'),
                    { dedupeKey: 'catalog:grupos', requireAuth: true }
                )
            ]);

            this.sectores = secRes.data || [];
            this.grupos = grpRes.data || [];
            this.catalogsLoaded = true;
            this._populateCatalogSelects();
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(`No se pudieron cargar sectores/grupos: ${norm.message}`, 'error');
        }
    }

    _populateCatalogSelects() {
        const sectorOptsHtml = '<option value="">Todos los sectores</option>' +
            this.sectores.map((s) => {
                const suffix = s.tipo_sector === 'historico' ? ' (Solo Relevamiento Histórico)' : '';
                return `<option value="${this.esc(s.codigo)}">${this.esc(s.nombre)}${suffix}</option>`;
            }).join('');

        const secEl = document.getElementById('fallecidos-filter-sector');
        if (secEl) {
            const prev = this.state.sectorCodigo || secEl.value || '';
            secEl.innerHTML = sectorOptsHtml;
            if (prev && this.sectores.some((s) => s.codigo === prev)) secEl.value = prev;
        }

        const fSecEl = document.getElementById('fform-unidad-sector');
        if (fSecEl) {
            const prev = fSecEl.value || '';
            fSecEl.innerHTML = sectorOptsHtml;
            if (prev && this.sectores.some((s) => s.codigo === prev)) fSecEl.value = prev;
        }

        const grupoOptsHtml = '<option value="">Todos los grupos (G-01..G-30)</option>' +
            '<option value="SIN_GRUPO">Sin grupo asignado (Nichos sin grupo)</option>' +
            this.grupos.map((g) => {
                const extra = g.codigo === 'G-28' ? ' · Cooperativa' : '';
                return `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}${extra}</option>`;
            }).join('');

        const grpEl = document.getElementById('fallecidos-filter-grupo');
        if (grpEl) {
            const prev = this.state.grupoCodigo || grpEl.value || '';
            grpEl.innerHTML = grupoOptsHtml;
            if (prev === 'SIN_GRUPO' || (prev && this.grupos.some((g) => g.codigo === prev))) grpEl.value = prev;
        }

        const fGrpEl = document.getElementById('fform-unidad-grupo');
        if (fGrpEl) {
            const prev = fGrpEl.value || '';
            fGrpEl.innerHTML = '<option value="">Todos los grupos</option>' +
                '<option value="SIN_GRUPO">Sin grupo asignado (Nichos sin grupo)</option>' +
                this.grupos.map((g) => {
                    const extra = g.codigo === 'G-28' ? ' · Cooperativa' : '';
                    return `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}${extra}</option>`;
                }).join('');
            if (prev === 'SIN_GRUPO' || (prev && this.grupos.some((g) => g.codigo === prev))) fGrpEl.value = prev;
        }
    }

    /* ======================================================================
       PADRÓN PAGINADO DE FALLECIDOS (POSTGRESQL + FILTROS COMBINADOS AND)
       ====================================================================== */
    async loadFallecidosPage() {
        this._syncStateFromDOM();
        this._renderActiveFilterChips();

        const reqSeq = ++this._listReqSeq;
        const tbody = document.getElementById('fallecidos-table-body');
        const infoEl = document.getElementById('fallecidos-pagination-info');
        const statusEl = document.getElementById('fallecidos-query-status');

        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="5" class="text-center" style="padding:2rem;">
                <i class="fa-solid fa-spinner fa-spin"></i> Consultando padrón de fallecidos en PostgreSQL...
            </td></tr>`;
        }

        const cleanSearch = window.supabaseGateway.sanitizeFilterValue(this.state.search) || null;
        const size = Math.min(Math.max(parseInt(this.state.pageSize || 25, 10), 1), 100);
        const safePage = Math.max(parseInt(this.state.page || 1, 10), 1);
        const offset = (safePage - 1) * size;

        const rpcParams = {
            p_termino: cleanSearch,
            p_sector_codigo: this.state.sectorCodigo || null,
            p_grupo_codigo: this.state.grupoCodigo || null,
            p_categoria: this.state.categoria || null,
            p_situacion: this.state.situacion || null,
            p_solo_revision: Boolean(this.state.soloRevision),
            p_order_by: this.state.orderBy || 'nombre_completo',
            p_ascending: Boolean(this.state.ascending),
            p_limit: size,
            p_offset: offset
        };

        try {
            const rpcRes = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_padron_fallecidos_unaccent', rpcParams),
                {
                    dedupeKey: `fal_rpc:p${safePage}:s${size}:${rpcParams.p_sector_codigo || ''}:${rpcParams.p_grupo_codigo || ''}:${rpcParams.p_categoria || ''}:${rpcParams.p_situacion || ''}:${rpcParams.p_solo_revision}:${rpcParams.p_order_by}:${rpcParams.p_ascending}:${cleanSearch || ''}`,
                    requireAuth: true
                }
            );

            if (reqSeq !== this._listReqSeq) return;

            const rows = rpcRes.data || [];
            if (rows.length === 0 && safePage > 1) {
                this.state.page = 1;
                return await this.loadFallecidosPage();
            }

            const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
            const totalPages = Math.max(1, Math.ceil(total / size));

            this.currentRows = rows;
            this.state.total = total;
            this.state.totalPages = totalPages;
            this.state.page = Math.min(safePage, totalPages);

            await this._loadInconsistenciasCountForVisibleFallecidos(rows, reqSeq);
            if (reqSeq !== this._listReqSeq) return;

            this._renderFallecidosTable();
            this._renderPaginationControls();

            const activeCnt = this._getActiveFilterDescriptors().length;
            if (statusEl) {
                const note = activeCnt > 0
                    ? ` (${activeCnt} ${activeCnt === 1 ? 'criterio aplicado' : 'criterios combinados con Y/AND'})`
                    : '';
                statusEl.textContent = `${total.toLocaleString('es-AR')} fallecidos coincidentes en PostgreSQL${note}`;
            }
            if (infoEl) {
                if (total === 0) {
                    infoEl.textContent = 'Sin coincidencias para la combinación de filtros seleccionada (Página 1 de 1)';
                } else {
                    const start = (this.state.page - 1) * size + 1;
                    const end = Math.min(this.state.page * size, total);
                    infoEl.textContent = `Mostrando ${start.toLocaleString('es-AR')}–${end.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} fallecidos (Página ${this.state.page} de ${totalPages})`;
                }
            }
        } catch (err) {
            if (reqSeq !== this._listReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="5" class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(norm.message)}
                    <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.loadFallecidosPage()">Reintentar</button></div>
                </td></tr>`;
            }
            if (infoEl) infoEl.textContent = 'Error al consultar PostgreSQL';
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    async _loadInconsistenciasCountForVisibleFallecidos(rows, reqSeq) {
        if (reqSeq !== this._listReqSeq) return;
        this.inconsistenciasCountByFallecido.clear();
        if (!rows || !rows.length) return;
        if (!window.auth || !window.auth.canViewInconsistencies()) return;

        const gw = window.supabaseGateway;
        const ids = rows.map((r) => r.fallecido_id);
        const byOrigin = new Map();
        const planillas = new Set();
        const filas = new Set();

        rows.forEach((r) => {
            if (r.origen_planilla && r.origen_fila !== null && r.origen_fila !== undefined && r.origen_columna) {
                const key = `${r.origen_planilla}::${r.origen_fila}::${r.origen_columna}`;
                const arr = byOrigin.get(key) || [];
                arr.push(r.fallecido_id);
                byOrigin.set(key, arr);
                planillas.add(r.origen_planilla);
                filas.add(r.origen_fila);
            }
        });

        const promises = [
            gw.execute(
                (client) => client
                    .from('importaciones_inconsistencias')
                    .select('id, registro_destino_id')
                    .in('registro_destino_id', ids),
                { dedupeKey: `fal:inc_id:${ids.join(',').slice(0, 100)}`, requireAuth: true }
            )
        ];

        if (planillas.size > 0 && filas.size > 0) {
            promises.push(
                gw.execute(
                    (client) => client
                        .from('importaciones_inconsistencias')
                        .select('id, origen_planilla, origen_fila, origen_columna')
                        .in('origen_planilla', Array.from(planillas))
                        .in('origen_fila', Array.from(filas)),
                    { dedupeKey: `fal:inc_orig:${Array.from(filas).sort((a, b) => a - b).join(',').slice(0, 120)}`, requireAuth: true }
                )
            );
        }

        const results = await Promise.allSettled(promises);
        if (reqSeq !== this._listReqSeq) return;

        const seen = new Map();
        const addInc = (fid, incId) => {
            let s = seen.get(fid);
            if (!s) { s = new Set(); seen.set(fid, s); }
            s.add(incId);
        };

        if (results[0]?.status === 'fulfilled') {
            (results[0].value?.data || []).forEach((r) => {
                if (r.registro_destino_id) addInc(r.registro_destino_id, r.id);
            });
        }
        if (results[1]?.status === 'fulfilled') {
            (results[1].value?.data || []).forEach((r) => {
                if (!r.origen_columna) return;
                const key = `${r.origen_planilla}::${r.origen_fila}::${r.origen_columna}`;
                (byOrigin.get(key) || []).forEach((fid) => addInc(fid, r.id));
            });
        }

        seen.forEach((setIds, fid) => this.inconsistenciasCountByFallecido.set(fid, setIds.size));
    }

    _renderFallecidosTable() {
        const tbody = document.getElementById('fallecidos-table-body');
        if (!tbody) return;

        if (!this.currentRows.length) {
            const active = this._getActiveFilterDescriptors();
            const activeSummary = active.length
                ? `<div class="text-sm text-muted" style="margin-top:0.4rem;">Criterios activos: <strong>${this.esc(active.map((f) => f.label).join(' · '))}</strong></div>
                   <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.clearFilters()"><i class="fa-solid fa-filter-circle-xmark"></i> Limpiar filtros</button></div>`
                : '';
            tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted" style="padding:2.5rem;">
                <i class="fa-solid fa-magnifying-glass" style="font-size:1.5rem; margin-bottom:0.5rem; display:block;"></i>
                No existen fallecidos que cumplan simultáneamente todos los criterios seleccionados.
                ${activeSummary}
            </td></tr>`;
            return;
        }

        const writable = this.canWrite();
        tbody.innerHTML = this.currentRows.map((f) => {
            const revBadge = f.requiere_revision
                ? '<span class="padron-mini-flag" title="Marcado para revisión administrativa"><i class="fa-solid fa-flag"></i> Rev.</span>'
                : '';
            const incCnt = this.inconsistenciasCountByFallecido.get(f.fallecido_id) || 0;
            const incBadge = incCnt > 0
                ? `<span class="padron-inc-flag" title="${incCnt} inconsistencia(s) ETL asociada(s)"><i class="fa-solid fa-triangle-exclamation"></i> ${incCnt} inc.</span>`
                : '';

            const sitBadge = f.alojado_actualmente
                ? '<span class="tag-status green">Alojado actualmente</span>'
                : (f.ocupacion_id
                    ? '<span class="tag-status gray">Histórico / Egresado</span>'
                    : '<span class="tag-status yellow">Sin ubicación asignada</span>');

            const movBadge = f.movimientos_count > 0
                ? `<div class="padron-cell-sub"><i class="fa-solid fa-right-left"></i> ${f.movimientos_count} ${f.movimientos_count === 1 ? 'movimiento' : 'movimientos'}</div>`
                : '<div class="padron-cell-sub">Registro migrado inicial</div>';

            const ubicParts = [];
            if (f.sector_nombre) ubicParts.push(f.sector_nombre);
            if (f.grupo_codigo) ubicParts.push(f.grupo_codigo);
            if (f.calle_original) ubicParts.push(`Calle ${f.calle_original}`);
            if (f.fila_original) ubicParts.push(`Fila ${f.fila_original}`);

            const unitHtml = f.unidad_id
                ? `<div>
                        <button type="button" class="btn-link-inline" onclick="padronManager.openUnitDetail('${this.esc(f.unidad_id)}')" title="Abrir ficha de la unidad funeraria">
                            <strong>${this.esc(this._formatCategoriaShort(f.unidad_categoria))} N° ${this.esc(this.fmtNum(f.unidad_numero_original))}</strong>
                            <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:0.72rem; margin-left:4px;"></i>
                        </button>
                        ${!f.alojado_actualmente ? '<span class="text-muted text-sm"> (última unidad)</span>' : ''}
                   </div>
                   <div class="padron-cell-sub">${this.esc(ubicParts.join(' · ') || 'Sin ubicación detallada')}</div>`
                : '<span class="text-muted text-sm">Sin unidad funeraria vinculada</span>';

            const subDatos = [];
            if (f.dni) subDatos.push(`DNI ${f.dni}`);
            if (f.acta_folio) subDatos.push(`Acta ${f.acta_folio}`);
            if (f.texto_original_celda && f.texto_original_celda !== f.nombre_completo) {
                subDatos.push(`Origen: "${f.texto_original_celda}"`);
            }

            const fechasSub = [];
            if (f.fecha_defuncion) fechasSub.push(`Def.: ${this._formatDate(f.fecha_defuncion)}`);
            if (f.fecha_ingreso) fechasSub.push(`Inh.: ${this._formatDate(f.fecha_ingreso)}`);
            if (!f.alojado_actualmente && f.fecha_egreso) fechasSub.push(`Egr.: ${this._formatDate(f.fecha_egreso)}`);

            return `<tr>
                <td>
                    <div class="padron-cell-main" style="font-weight:700;">${this.esc(f.nombre_completo)} ${revBadge}${incBadge}</div>
                    <div class="padron-cell-sub">${this.esc(subDatos.join(' · ') || 'DNI s/d')}</div>
                </td>
                <td>
                    <div class="padron-cell-main">${this.esc(this._formatTipoRestos(f.tipo_restos))}</div>
                    <div class="padron-cell-sub">${this.esc(fechasSub.join(' · ') || 'Sin fechas registradas')}</div>
                </td>
                <td>
                    ${sitBadge}
                    ${movBadge}
                </td>
                <td>${unitHtml}</td>
                <td>
                    <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(f.fallecido_id)}')" title="Abrir ficha individual del fallecido">
                            <i class="fa-solid fa-eye"></i> Ficha
                        </button>
                        ${writable ? `
                            <button type="button" class="btn btn-primary btn-sm" onclick="fallecidosManager.openMovementModal('${this.esc(f.fallecido_id)}')" title="Registrar movimiento de restos">
                                <i class="fa-solid fa-right-left"></i> Mover
                            </button>
                            <button type="button" class="btn btn-secondary btn-sm" onclick="fallecidosManager.openEditFallecidoModal('${this.esc(f.fallecido_id)}')" title="Editar datos del fallecido">
                                <i class="fa-solid fa-pen"></i>
                            </button>
                        ` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    _renderPaginationControls() {
        const prevBtn = document.getElementById('fallecidos-btn-prev');
        const nextBtn = document.getElementById('fallecidos-btn-next');
        const pageLabel = document.getElementById('fallecidos-page-indicator');

        if (prevBtn) prevBtn.disabled = this.state.page <= 1;
        if (nextBtn) nextBtn.disabled = this.state.page >= this.state.totalPages;
        if (pageLabel) pageLabel.textContent = `${this.state.page} / ${this.state.totalPages}`;
    }

    goToPage(delta) {
        const next = Math.min(Math.max(1, this.state.page + delta), this.state.totalPages);
        if (next === this.state.page) return;
        this.state.page = next;
        this.loadFallecidosPage();
    }

    /* ======================================================================
       FICHA INDIVIDUAL DEL FALLECIDO (CARGA BAJO DEMANDA + ERRORES AISLADOS)
       ====================================================================== */
    scrollDetailTo(sectionId) {
        const el = document.getElementById(sectionId);
        if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    async openFallecidoDetail(fallecidoId) {
        if (!fallecidoId) return;
        const reqSeq = ++this._detailReqSeq;
        const titleEl = document.getElementById('fallecido-detalle-title');
        const actionsEl = document.getElementById('fallecido-detalle-header-actions');
        const bodyEl = document.getElementById('fallecido-detalle-body');

        if (titleEl) titleEl.innerHTML = '<i class="fa-solid fa-person-praying"></i> Cargando ficha del fallecido...';
        if (actionsEl) actionsEl.innerHTML = '';
        if (bodyEl) {
            bodyEl.innerHTML = '<div class="text-center" style="padding:2.5rem;"><i class="fa-solid fa-spinner fa-spin"></i> Consultando ficha integral en PostgreSQL...</div>';
        }
        window.ui?.openModal('modal-fallecido-detalle');

        try {
            const gw = window.supabaseGateway;
            const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
            const canAud = Boolean(window.auth && window.auth.canViewAudit());

            // 1. Cargar datos base del fallecido
            const fRes = await gw.execute(
                (client) => client.from('fallecidos').select('*').eq('id', fallecidoId).single(),
                { dedupeKey: `fdet:f:${fallecidoId}`, requireAuth: true }
            );
            if (reqSeq !== this._detailReqSeq) return;
            const f = fRes.data;
            if (!f) throw new Error('No se encontró el fallecido solicitado.');

            // 2. Cargar ocupaciones, movimientos e inconsistencias ETL con aislamiento de errores
            const [oSettled, mSettled, incIdSettled, incOrigSettled] = await Promise.allSettled([
                gw.execute(
                    (client) => client
                        .from('ocupaciones_fallecidos')
                        .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, zona_original, calle_original, fila_original, nivel_planta, capacidad_fisica, capacidad_verificada, estado_disponibilidad, sector:sectores(codigo, nombre), grupo:grupos_galerias(codigo, nombre))')
                        .eq('fallecido_id', fallecidoId)
                        .order('activa', { ascending: false })
                        .order('fecha_ingreso', { ascending: false, nullsFirst: false })
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `fdet:o:${fallecidoId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('movimientos_fallecidos')
                        .select('*, unidad_origen:unidades_funerarias!movimientos_fallecidos_unidad_origen_id_fkey(id, numero_original, categoria_normalizada), unidad_destino:unidades_funerarias!movimientos_fallecidos_unidad_destino_id_fkey(id, numero_original, categoria_normalizada), operador:usuarios_perfiles(nombre_completo, email, rol)')
                        .eq('fallecido_id', fallecidoId)
                        .order('fecha_movimiento', { ascending: false })
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `fdet:m:${fallecidoId}`, requireAuth: true }
                ),
                canInc
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_fila, origen_columna, valor_original, descripcion, estado_revision')
                            .eq('registro_destino_id', fallecidoId)
                            .limit(30),
                        { dedupeKey: `fdet:inc_id:${fallecidoId}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] }),
                canInc && f.origen_planilla && f.origen_fila !== null && f.origen_fila !== undefined && f.origen_columna
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_fila, origen_columna, valor_original, descripcion, estado_revision')
                            .eq('origen_planilla', f.origen_planilla)
                            .eq('origen_fila', f.origen_fila)
                            .eq('origen_columna', f.origen_columna)
                            .limit(30),
                        { dedupeKey: `fdet:inc_orig:${f.origen_planilla}:${f.origen_fila}:${f.origen_columna}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] })
            ]);
            if (reqSeq !== this._detailReqSeq) return;

            const errors = {
                ocupaciones: null,
                movimientos: null,
                titulares: null,
                inconsistencias: null,
                auditoria: null
            };

            const ocupaciones = oSettled.status === 'fulfilled'
                ? (oSettled.value?.data || [])
                : ((errors.ocupaciones = gw.normalizeError(oSettled.reason).message), []);

            const movimientos = mSettled.status === 'fulfilled'
                ? (mSettled.value?.data || [])
                : ((errors.movimientos = gw.normalizeError(mSettled.reason).message), []);

            const inconsistencias = [];
            if (canInc) {
                const seen = new Set();
                const errMsgs = [];
                [incIdSettled, incOrigSettled].forEach((r) => {
                    if (r.status === 'fulfilled') {
                        (r.value?.data || []).forEach((row) => {
                            if (!seen.has(row.id)) { seen.add(row.id); inconsistencias.push(row); }
                        });
                    } else {
                        errMsgs.push(gw.normalizeError(r.reason).message);
                    }
                });
                if (errMsgs.length) errors.inconsistencias = errMsgs[0];
            }

            // 3. Cargar titulares vigentes de la unidad actual (si existe) y auditoría (si es administrador)
            const ocupActiva = ocupaciones.find((o) => o.activa) || null;
            const currentUnitId = ocupActiva?.unidad_id || ocupaciones[0]?.unidad_id || null;

            const relAudIds = new Set([String(fallecidoId)]);
            ocupaciones.forEach((o) => { if (o.id) relAudIds.add(String(o.id)); });
            movimientos.forEach((m) => { if (m.id) relAudIds.add(String(m.id)); });

            const [titSettled, audSettled] = await Promise.allSettled([
                currentUnitId
                    ? gw.execute(
                        (client) => client
                            .from('unidad_titulares')
                            .select('id, rol_titularidad, es_vigente, titular:titulares(id, nombre_completo, telefono_principal, telefono_original, direccion, dni_cuit)')
                            .eq('unidad_id', currentUnitId)
                            .eq('es_vigente', true),
                        { dedupeKey: `fdet:tit:${currentUnitId}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] }),
                canAud
                    ? gw.execute(
                        (client) => client
                            .from('auditoria_operaciones')
                            .select('id, fecha_hora, usuario_email, usuario_rol, tabla_afectada, operacion, registro_id, campos_modificados', { count: 'exact' })
                            .in('tabla_afectada', ['fallecidos', 'ocupaciones_fallecidos', 'movimientos_fallecidos'])
                            .in('registro_id', Array.from(relAudIds))
                            .order('fecha_hora', { ascending: false })
                            .limit(40),
                        { dedupeKey: `fdet:aud:${fallecidoId}:${relAudIds.size}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [], count: 0 })
            ]);
            if (reqSeq !== this._detailReqSeq) return;

            const titularesUnidad = titSettled.status === 'fulfilled'
                ? (titSettled.value?.data || [])
                : ((errors.titulares = gw.normalizeError(titSettled.reason).message), []);

            let auditoria = [];
            let auditoriaTotal = 0;
            if (canAud) {
                if (audSettled.status === 'fulfilled') {
                    auditoria = audSettled.value?.data || [];
                    auditoriaTotal = typeof audSettled.value?.count === 'number' ? audSettled.value.count : auditoria.length;
                } else {
                    errors.auditoria = gw.normalizeError(audSettled.reason).message;
                }
            }

            this.activeDetail = {
                fallecido: f,
                ocupaciones,
                ocupActiva,
                currentUnitId,
                titularesUnidad,
                movimientos,
                inconsistencias,
                auditoria,
                auditoriaTotal,
                errors
            };
            this._renderFallecidoDetailModal();
        } catch (err) {
            if (reqSeq !== this._detailReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (bodyEl) {
                bodyEl.innerHTML = `<div class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Error al cargar la ficha del fallecido: ${this.esc(norm.message)}
                    <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(fallecidoId)}')">Reintentar</button></div>
                </div>`;
            }
        }
    }

    _renderFallecidoDetailModal() {
        const d = this.activeDetail;
        if (!d || !d.fallecido) return;
        const f = d.fallecido;
        const errs = d.errors || {};
        const writable = this.canWrite();
        const isAdmin = this.isAdmin();
        const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
        const canAud = Boolean(window.auth && window.auth.canViewAudit());

        const titleEl = document.getElementById('fallecido-detalle-title');
        const actionsEl = document.getElementById('fallecido-detalle-header-actions');
        const bodyEl = document.getElementById('fallecido-detalle-body');

        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-person-praying" style="color:#f59e0b;"></i> ${this.esc(f.nombre_completo)}`;
        }
        if (actionsEl) {
            actionsEl.innerHTML = writable
                ? `<button type="button" class="btn btn-primary btn-sm" onclick="fallecidosManager.openMovementModal('${this.esc(f.id)}')">
                        <i class="fa-solid fa-right-left"></i> Registrar Movimiento
                   </button>
                   <button type="button" class="btn btn-secondary btn-sm" onclick="fallecidosManager.openEditFallecidoModal('${this.esc(f.id)}')">
                        <i class="fa-solid fa-pen"></i> Editar Datos
                   </button>`
                : '<span class="tag-status gray">Solo lectura</span>';
        }

        const renderSectionError = (label, msg) => `
            <div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> <strong>Error al cargar ${this.esc(label)}:</strong> ${this.esc(msg)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(f.id)}')">Reintentar</button>
            </div>
        `;

        const ocupActiva = d.ocupActiva;
        const ocupHistoricas = d.ocupaciones.filter((o) => !o.activa);
        const firstInhumacion = d.ocupaciones.length
            ? d.ocupaciones[d.ocupaciones.length - 1]
            : null;
        const fechaInhumDisplay = ocupActiva?.fecha_ingreso
            ? this._formatDate(ocupActiva.fecha_ingreso)
            : (firstInhumacion?.fecha_ingreso ? this._formatDate(firstInhumacion.fecha_ingreso) : (ocupActiva?.fecha_ingreso_original || 'No registrada'));

        // Determinar cuál es el último movimiento efectivo elegible para rectificación (solo admin)
        const rectifiedIds = new Set(d.movimientos.filter((m) => m.movimiento_rectificado_id).map((m) => m.movimiento_rectificado_id));
        const latestRectifiable = d.movimientos.find((m) => m.tipo_movimiento !== 'rectificacion' && !rectifiedIds.has(m.id)) || null;

        // Barra superior de resumen con saltos rápidos
        const pills = [
            `<button type="button" class="detail-summary-pill ${ocupActiva ? 'ok' : 'warn'}" onclick="fallecidosManager.scrollDetailTo('fsec-ubicacion')">
                <i class="fa-solid fa-location-dot"></i> ${ocupActiva ? 'Alojado actualmente' : 'Sin ubicación activa'}
            </button>`,
            `<button type="button" class="detail-summary-pill ${errs.ocupaciones ? 'err' : ''}" onclick="fallecidosManager.scrollDetailTo('fsec-ocupaciones')">
                <i class="fa-solid fa-clock-rotate-left"></i> Ocupaciones: ${errs.ocupaciones ? 'Error' : d.ocupaciones.length}
            </button>`,
            `<button type="button" class="detail-summary-pill ${errs.movimientos ? 'err' : ''}" onclick="fallecidosManager.scrollDetailTo('fsec-movimientos')">
                <i class="fa-solid fa-right-left"></i> Movimientos: ${errs.movimientos ? 'Error' : d.movimientos.length}
            </button>`
        ];
        if (canInc) {
            const ic = d.inconsistencias.length;
            pills.push(`<button type="button" class="detail-summary-pill ${errs.inconsistencias ? 'err' : (ic > 0 ? 'warn' : 'ok')}" onclick="fallecidosManager.scrollDetailTo('fsec-inconsistencias')">
                <i class="fa-solid fa-list-check"></i> Inconsistencias ETL: ${errs.inconsistencias ? 'Error' : ic}
            </button>`);
        }
        if (canAud) {
            pills.push(`<button type="button" class="detail-summary-pill ${errs.auditoria ? 'err' : 'ok'}" onclick="fallecidosManager.scrollDetailTo('fsec-auditoria')">
                <i class="fa-solid fa-file-shield"></i> Auditoría: ${errs.auditoria ? 'Error' : `${d.auditoriaTotal} eventos`}
            </button>`);
        }

        const unitRef = ocupActiva?.unidad || d.ocupaciones[0]?.unidad || null;
        const formatUbicUnit = (u) => {
            if (!u) return 'Sin unidad';
            const parts = [];
            if (u.sector?.nombre) parts.push(u.sector.nombre);
            if (u.grupo?.codigo) parts.push(u.grupo.codigo);
            if (u.calle_original) parts.push(`Calle ${u.calle_original}`);
            if (u.fila_original) parts.push(`Fila ${u.fila_original}`);
            if (u.nivel_planta) parts.push(u.nivel_planta);
            return parts.join(' · ') || 'Sin ubicación detallada';
        };

        const ubicSectionHtml = errs.ocupaciones
            ? renderSectionError('ubicación y unidad funeraria', errs.ocupaciones)
            : (unitRef
                ? `<div class="detail-subcard">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem; flex-wrap:wrap; margin-bottom:0.65rem;">
                            <div>
                                <strong>${this.esc(this._formatCategoriaShort(unitRef.categoria_normalizada))} N° ${this.esc(this.fmtNum(unitRef.numero_original))}</strong>
                                <span class="tag-status ${ocupActiva ? 'green' : 'gray'}" style="margin-left:6px;">${ocupActiva ? 'Ubicación actual' : 'Última ubicación histórica'}</span>
                            </div>
                            <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(unitRef.id)}')">
                                <i class="fa-solid fa-monument"></i> Abrir Ficha de Unidad
                            </button>
                        </div>
                        <div class="detail-meta-grid">
                            <div><span>Código interno:</span> <code>${this.esc(unitRef.codigo_interno || '—')}</code></div>
                            <div><span>Ubicación:</span> ${this.esc(formatUbicUnit(unitRef))}</div>
                            <div><span>Disponibilidad unidad:</span> ${this.esc(unitRef.estado_disponibilidad || '—')}</div>
                            <div><span>Capacidad física:</span> ${unitRef.capacidad_fisica !== null && unitRef.capacidad_fisica !== undefined ? `${unitRef.capacidad_fisica} (${unitRef.capacidad_verificada ? 'verificada' : 'sin verificar'})` : 'Desconocida'}</div>
                        </div>
                   </div>
                   <div style="margin-top:0.75rem;">
                        <div class="text-sm" style="font-weight:600; margin-bottom:0.4rem;">Titulares / Responsables vigentes de esta unidad:</div>
                        ${errs.titulares
                            ? renderSectionError('titulares de la unidad', errs.titulares)
                            : (d.titularesUnidad.length
                                ? `<div class="detail-list">${d.titularesUnidad.map((r) => `
                                    <div class="detail-list-item">
                                        <div>
                                            <strong>${this.esc(r.titular?.nombre_completo || 'Sin nombre')}</strong>
                                            <span class="tag-status green" style="margin-left:6px;">${this.esc(r.rol_titularidad || 'titular')}</span>
                                            <div class="padron-cell-sub">
                                                ${r.titular?.telefono_principal || r.titular?.telefono_original ? `<i class="fa-solid fa-phone"></i> ${this.esc(r.titular.telefono_principal || r.titular.telefono_original)}` : 'Sin teléfono'}
                                                ${r.titular?.direccion ? ` · ${this.esc(r.titular.direccion)}` : ''}
                                            </div>
                                        </div>
                                    </div>
                                `).join('')}</div>`
                                : '<div class="detail-history-box">Sin titulares vigentes registrados para esta unidad.</div>')}
                   </div>`
                : '<div class="detail-history-box">Este fallecido no registra ninguna unidad funeraria vinculada actualmente.</div>');

        const ocupSectionHtml = errs.ocupaciones
            ? renderSectionError('historial de ocupaciones', errs.ocupaciones)
            : (d.ocupaciones.length
                ? `<div class="detail-list">${d.ocupaciones.map((o) => `
                    <div class="detail-list-item">
                        <div>
                            <span class="tag-status ${o.activa ? 'green' : 'gray'}">${o.activa ? 'Activa' : 'Histórica'}</span>
                            <strong style="margin-left:6px;">${this.esc(this._formatCategoriaShort(o.unidad?.categoria_normalizada))} N° ${this.esc(this.fmtNum(o.unidad?.numero_original))}</strong>
                            <span class="padron-cell-sub">(${this.esc(formatUbicUnit(o.unidad))})</span>
                            <div class="padron-cell-sub">
                                Ingreso: ${this.esc(o.fecha_ingreso ? this._formatDate(o.fecha_ingreso) : (o.fecha_ingreso_original || 'No registrado'))}
                                ${!o.activa ? ` · Egreso: ${this.esc(this._formatDate(o.fecha_egreso) || '—')} · Motivo: ${this.esc(o.motivo_egreso || 'Sin motivo')}` : ''}
                                ${o.observaciones ? ` · Obs.: ${this.esc(o.observaciones)}` : ''}
                            </div>
                        </div>
                        ${o.unidad_id ? `<button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(o.unidad_id)}')"><i class="fa-solid fa-eye"></i> Unidad</button>` : ''}
                    </div>
                `).join('')}</div>`
                : '<div class="detail-history-box">Consulta completada sin errores: sin ocupaciones registradas para este fallecido.</div>');

        const movSectionHtml = errs.movimientos
            ? renderSectionError('historial de movimientos', errs.movimientos)
            : (d.movimientos.length
                ? `<div class="detail-list">${d.movimientos.map((m) => {
                    const isRectified = rectifiedIds.has(m.id);
                    const canRectThis = isAdmin && latestRectifiable && latestRectifiable.id === m.id;
                    const origStr = m.unidad_origen
                        ? `${this._formatCategoriaShort(m.unidad_origen.categoria_normalizada)} N° ${this.fmtNum(m.unidad_origen.numero_original)}`
                        : (m.procedencia_externa ? `Exterior: ${m.procedencia_externa}` : '—');
                    const destStr = m.unidad_destino
                        ? `${this._formatCategoriaShort(m.unidad_destino.categoria_normalizada)} N° ${this.fmtNum(m.unidad_destino.numero_original)}`
                        : (m.destino_externo ? `Exterior: ${m.destino_externo}` : '—');
                    const opStr = m.operador ? `${m.operador.nombre_completo} (${m.operador.rol})` : 'Sistema';

                    return `<div class="detail-list-item" style="align-items:flex-start;">
                        <div style="flex:1;">
                            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:0.4rem;">
                                <span class="tag-status ${this._movementBadgeClass(m.tipo_movimiento)}">${this.esc(this._formatTipoMovimiento(m.tipo_movimiento))}</span>
                                ${isRectified ? '<span class="tag-status gray">Rectificado</span>' : ''}
                                <strong>${this.esc(origStr)} → ${this.esc(destStr)}</strong>
                            </div>
                            <div class="padron-cell-sub" style="margin-top:4px;">
                                <strong>Motivo:</strong> ${this.esc(m.motivo_observacion || '—')}
                                ${m.ordenanza_autorizacion ? ` · <strong>Expediente/Autorización:</strong> ${this.esc(m.ordenanza_autorizacion)}` : ''}
                                ${m.observaciones ? ` · <strong>Obs.:</strong> ${this.esc(m.observaciones)}` : ''}
                            </div>
                            <div class="padron-cell-sub">
                                Fecha efectiva: <strong>${this.esc(this._formatDate(m.fecha_movimiento))}</strong>
                                · Registrado: ${this.esc(this._formatDateTime(m.created_at))}
                                · Responsable: ${this.esc(opStr)}
                            </div>
                        </div>
                        ${canRectThis ? `<button type="button" class="btn btn-outline btn-sm" style="color:#f59e0b; border-color:rgba(245,158,11,0.45);" onclick="fallecidosManager.openRectifyModal('${this.esc(m.id)}')">
                            <i class="fa-solid fa-rotate-left"></i> Rectificar
                        </button>` : ''}
                    </div>`;
                }).join('')}</div>`
                : '<div class="detail-history-box"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px;"></i> <strong>Movimientos registrados (0):</strong> consulta completada sin errores; aún no se registraron movimientos administrativos para este fallecido (solo ocupación migrada inicial).</div>');

        const incSectionHtml = !canInc ? '' : `
            <div class="detail-section" id="fsec-inconsistencias">
                <div class="detail-section-header">
                    <h4><i class="fa-solid fa-list-check" style="color:#f59e0b;"></i> Inconsistencias ETL Asociadas (${errs.inconsistencias ? 'Error' : d.inconsistencias.length})</h4>
                    <span class="text-sm text-muted">Vinculadas por ID o planilla/fila/columna de origen</span>
                </div>
                ${errs.inconsistencias
                    ? renderSectionError('inconsistencias ETL', errs.inconsistencias)
                    : (d.inconsistencias.length
                        ? `<div class="detail-list">${d.inconsistencias.map((inc) => `
                            <div class="detail-list-item">
                                <div>
                                    <span class="tag-status ${inc.severidad === 'error' ? 'red' : (inc.severidad === 'advertencia' ? 'yellow' : 'blue')}">${this.esc(inc.tipo_inconsistencia || 'revisión')}</span>
                                    <strong style="margin-left:6px;">${this.esc(inc.descripcion || 'Observación de migración')}</strong>
                                    <div class="padron-cell-sub">
                                        Columna: <code>${this.esc(inc.origen_columna || '—')}</code>
                                        ${inc.valor_original ? ` · Valor original: <code>${this.esc(inc.valor_original)}</code>` : ''}
                                        ${inc.origen_planilla ? ` · Origen: ${this.esc(inc.origen_planilla)} (fila ${this.esc(inc.origen_fila ?? '—')})` : ''}
                                    </div>
                                </div>
                                <div style="display:flex; align-items:center; gap:0.45rem; flex-shrink:0;">
                                    <span class="tag-status gray">${this.esc(inc.estado_revision || 'pendiente')}</span>
                                    ${inc.id ? `<button type="button" class="btn btn-outline btn-sm" onclick="inconsistenciasManager.openInconsistenciaDetail('${this.esc(inc.id)}')" title="Abrir ficha de inconsistencia">
                                        <i class="fa-solid fa-magnifying-glass"></i> Revisar
                                    </button>` : ''}
                                </div>
                            </div>
                        `).join('')}</div>`
                        : '<div class="detail-history-box"><i class="fa-solid fa-circle-check" style="color:#10b981; margin-right:5px;"></i> Consulta completada sin errores: este fallecido no registra inconsistencias ETL en <code>importaciones_inconsistencias</code>.</div>')}
            </div>
        `;

        const audSectionHtml = !canAud ? '' : `
            <div class="detail-section" id="fsec-auditoria">
                <div class="detail-section-header">
                    <h4><i class="fa-solid fa-file-shield" style="color:#10b981;"></i> Historial de Modificaciones y Auditoría (${errs.auditoria ? 'Error' : d.auditoriaTotal})</h4>
                    <span class="text-sm text-muted">Fallecido, ocupaciones y movimientos · Solo Admin (RLS inmutable)</span>
                </div>
                ${errs.auditoria
                    ? renderSectionError('auditoría de modificaciones', errs.auditoria)
                    : (d.auditoria.length
                        ? `<div class="detail-list">${d.auditoria.map((ev) => {
                            const campos = Array.isArray(ev.campos_modificados) && ev.campos_modificados.length
                                ? ` · Campos: ${ev.campos_modificados.join(', ')}`
                                : '';
                            const entidad = this._formatTablaAuditoria(ev.tabla_afectada);
                            return `<div class="detail-list-item">
                                <div>
                                    <span class="tag-status ${ev.operacion === 'INSERT' ? 'green' : (ev.operacion === 'UPDATE' ? 'blue' : 'red')}">${this.esc(ev.operacion)}</span>
                                    <span class="tag-status gray" style="margin-left:4px;">${this.esc(entidad)}</span>
                                    <strong style="margin-left:6px;">${this.esc(ev.usuario_email || 'Migración ETL / Sistema')}</strong>
                                    <span class="padron-cell-sub">(${this.esc(ev.usuario_rol || 'sistema')})${this.esc(campos)}</span>
                                </div>
                                <span class="padron-cell-sub">${this.esc(this._formatDateTime(ev.fecha_hora))}</span>
                            </div>`;
                        }).join('')}</div>`
                        : '<div class="detail-history-box">Consulta completada sin errores: sin eventos registrados en auditoría para este fallecido.</div>')}
            </div>
        `;

        if (bodyEl) {
            bodyEl.innerHTML = `
                <div class="detail-summary-bar" id="fallecido-summary-bar">${pills.join('')}</div>

                <!-- 1. DATOS DEL FALLECIDO Y TRAZABILIDAD -->
                <div class="detail-section" id="fsec-datos">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-id-card" style="color:#0284c7;"></i> Datos Personales y Trazabilidad</h4>
                        ${f.requiere_revision ? '<span class="tag-status yellow"><i class="fa-solid fa-flag"></i> Requiere revisión</span>' : ''}
                    </div>
                    <div class="detail-meta-grid">
                        <div><span>Nombre y apellido:</span> <strong>${this.esc(f.nombre_completo)}</strong></div>
                        <div><span>DNI:</span> ${this.esc(f.dni || 'No registrado')}</div>
                        <div><span>Fecha de nacimiento:</span> ${this.esc(f.fecha_nacimiento ? this._formatDate(f.fecha_nacimiento) : 'No registrada')}</div>
                        <div><span>Fecha de fallecimiento:</span> ${this.esc(f.fecha_defuncion ? this._formatDate(f.fecha_defuncion) : (f.fecha_defuncion_original || 'No registrada'))}</div>
                        <div><span>Fecha de inhumación:</span> ${this.esc(fechaInhumDisplay)}</div>
                        <div><span>Acta / Folio:</span> ${this.esc(f.acta_folio || 'No registrado')}</div>
                        <div><span>Tipo de restos:</span> <strong>${this.esc(this._formatTipoRestos(f.tipo_restos))}</strong></div>
                        <div><span>Situación actual:</span> ${ocupActiva ? '<span class="tag-status green">Alojado actualmente</span>' : (ocupHistoricas.length > 0 ? '<span class="tag-status gray">Histórico / Egresado</span>' : '<span class="tag-status yellow">Sin ubicación asignada (excepcional)</span>')}</div>
                        ${f.texto_original_celda ? `<div style="grid-column:1/-1;"><span>Texto original en planilla:</span> <code>${this.esc(f.texto_original_celda)}</code></div>` : ''}
                        ${f.observaciones ? `<div style="grid-column:1/-1;"><span>Observaciones:</span> ${this.esc(f.observaciones)}</div>` : ''}
                        <div style="grid-column:1/-1; font-size:0.78rem; color:var(--text-muted);">
                            <span>Trazabilidad de origen:</span> ${this.esc(f.origen_planilla ? `${f.origen_planilla} · Hoja ${f.origen_hoja || '—'} · Fila ${f.origen_fila ?? '—'} · Columna ${f.origen_columna || '—'}` : 'Alta directa en Supabase')}
                        </div>
                    </div>
                </div>

                <!-- 2. UBICACIÓN ACTUAL Y TITULARES -->
                <div class="detail-section" id="fsec-ubicacion">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-monument" style="color:#10b981;"></i> Ubicación, Unidad Funeraria y Titulares</h4>
                    </div>
                    ${ubicSectionHtml}
                </div>

                <!-- 3. HISTORIAL DE OCUPACIONES -->
                <div class="detail-section" id="fsec-ocupaciones">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-clock-rotate-left" style="color:#8b5cf6;"></i> Historial de Ocupaciones (${errs.ocupaciones ? 'Error' : `${ocupActiva ? 1 : 0} activa · ${ocupHistoricas.length} anteriores`})</h4>
                    </div>
                    ${ocupSectionHtml}
                </div>

                <!-- 4. HISTORIAL DE MOVIMIENTOS -->
                <div class="detail-section" id="fsec-movimientos">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-right-left" style="color:#f59e0b;"></i> Historial de Movimientos de Restos (${errs.movimientos ? 'Error' : d.movimientos.length})</h4>
                        ${writable ? `<button type="button" class="btn btn-secondary btn-sm" onclick="fallecidosManager.openMovementModal('${this.esc(f.id)}')"><i class="fa-solid fa-plus"></i> Nuevo Movimiento</button>` : ''}
                    </div>
                    ${movSectionHtml}
                </div>

                ${incSectionHtml}
                ${audSectionHtml}
            `;
        }
    }

    /* ======================================================================
       ALTA Y EDICIÓN DE FALLECIDOS (3 BLOQUES, COINCIDENCIAS Y UNIDAD DESTINO)
       ====================================================================== */
    openCreateFallecidoModal(preselectedUnitId = null) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés dar de alta fallecidos.', 'error');
            return;
        }
        this.bindEvents();
        this._editingFallecidoId = null;
        this._formSelectedUnit = null;
        this._formIdempotencyKey = this._generateIdempotencyKey('alta');

        if (!this.catalogsLoaded) {
            this.loadCatalogs();
        } else {
            this._populateCatalogSelects();
        }

        const title = document.getElementById('fallecido-form-title');
        if (title) {
            title.innerHTML = preselectedUnitId
                ? '<i class="fa-solid fa-user-plus"></i> Inhumar / Ingresar Fallecido en Unidad'
                : '<i class="fa-solid fa-user-plus"></i> Nuevo Fallecido';
        }

        const form = document.getElementById('form-fallecido');
        if (form) form.reset();

        // Garantizar que el tipo de ingreso por defecto sea siempre 'ingreso_inicial' (nunca 'sin_ubicacion')
        const tipoIngEl = document.getElementById('fform-tipo-ingreso');
        if (tipoIngEl) tipoIngEl.value = 'ingreso_inicial';

        const dupBox = document.getElementById('fform-coincidencias-box');
        if (dupBox) { dupBox.classList.add('hidden'); dupBox.innerHTML = ''; }

        const stepsNav = document.getElementById('fform-steps-nav');
        if (stepsNav) stepsNav.style.display = '';
        const blockIng = document.getElementById('fform-block-ingreso');
        if (blockIng) blockIng.style.display = '';
        const blockUnit = document.getElementById('fform-block-unidad');
        if (blockUnit) {
            blockUnit.style.display = '';
            blockUnit.classList.remove('fform-block-highlight');
        }

        const unitBox = document.getElementById('fform-selected-unit-box');
        if (unitBox) unitBox.innerHTML = '';
        const unitList = document.getElementById('fform-unit-results');
        if (unitList) unitList.innerHTML = '';
        const pickerCtrl = document.getElementById('fform-unit-picker-controls');
        if (pickerCtrl) pickerCtrl.style.display = '';

        ['fform-unidad-search', 'fform-unidad-cat', 'fform-unidad-sector', 'fform-unidad-grupo'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });

        const hint = document.getElementById('fform-unit-search-hint');
        if (hint) hint.textContent = 'Escribí un número o seleccioná categoría/sector/grupo para listar unidades.';

        const fechaInh = document.getElementById('fform-fecha-inhumacion');
        if (fechaInh) fechaInh.value = new Date().toISOString().slice(0, 10);

        this._updateCreateIngresoVisibility();
        this._updateCreateUnitStatusUI();
        window.ui?.openModal('modal-fallecido-form');

        const scrollBody = document.getElementById('fform-scroll-body');
        if (scrollBody) scrollBody.scrollTop = 0;

        if (preselectedUnitId) {
            this.selectUnitForPicker(preselectedUnitId, 'form', true);
        }
    }

    async openEditFallecidoModal(fallecidoId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés editar fallecidos.', 'error');
            return;
        }
        this.bindEvents();
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.from('fallecidos').select('*').eq('id', fallecidoId).single(),
                { requireAuth: true }
            );
            const f = res.data;
            if (!f) return;

            this._editingFallecidoId = f.id;
            this._formSelectedUnit = null;

            const title = document.getElementById('fallecido-form-title');
            if (title) title.innerHTML = `<i class="fa-solid fa-pen"></i> Editar Fallecido: ${this.esc(f.nombre_completo)}`;

            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            setVal('fform-nombre', f.nombre_completo);
            setVal('fform-dni', f.dni);
            setVal('fform-fecha-nac', f.fecha_nacimiento ? String(f.fecha_nacimiento).slice(0, 10) : '');
            setVal('fform-fecha-def', f.fecha_defuncion ? String(f.fecha_defuncion).slice(0, 10) : '');
            setVal('fform-acta', f.acta_folio);
            setVal('fform-tipo-restos', f.tipo_restos || 'desconocido');
            setVal('fform-observaciones', f.observaciones);
            const rev = document.getElementById('fform-requiere-revision');
            if (rev) rev.checked = Boolean(f.requiere_revision);

            const dupBox = document.getElementById('fform-coincidencias-box');
            if (dupBox) { dupBox.classList.add('hidden'); dupBox.innerHTML = ''; }

            // En edición de datos personales no se muestran los bloques de alta/ingreso inicial
            const stepsNav = document.getElementById('fform-steps-nav');
            if (stepsNav) stepsNav.style.display = 'none';
            const blockIng = document.getElementById('fform-block-ingreso');
            if (blockIng) blockIng.style.display = 'none';
            const blockUnit = document.getElementById('fform-block-unidad');
            if (blockUnit) blockUnit.style.display = 'none';

            const submitBtn = document.getElementById('fform-submit-btn');
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Guardar Cambios';
            }

            window.ui?.openModal('modal-fallecido-form');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    _updateCreateIngresoVisibility() {
        if (this._editingFallecidoId) return;
        const tipo = document.getElementById('fform-tipo-ingreso')?.value || 'ingreso_inicial';
        const isExceptional = tipo === 'sin_ubicacion';
        const isExternal = tipo === 'ingreso_externo';

        const procWrap = document.getElementById('fform-procedencia-wrap');
        if (procWrap) procWrap.style.display = isExternal ? '' : 'none';
        const procInput = document.getElementById('fform-procedencia-externa');
        if (procInput) procInput.required = isExternal;

        const fechaWrap = document.getElementById('fform-fecha-inh-wrap');
        if (fechaWrap) fechaWrap.style.display = isExceptional ? 'none' : '';
        const fechaInput = document.getElementById('fform-fecha-inhumacion');
        if (fechaInput) fechaInput.required = !isExceptional;

        const excAlert = document.getElementById('fform-sin-ubicacion-alert');
        if (excAlert) excAlert.classList.toggle('hidden', !isExceptional);

        const motivoLabel = document.getElementById('fform-motivo-label');
        const motivoInput = document.getElementById('fform-motivo-ingreso');
        if (motivoLabel) {
            motivoLabel.textContent = isExceptional
                ? 'Motivo administrativo excepcional (obligatorio) *:'
                : 'Motivo / Referencia del ingreso (opcional):';
        }
        if (motivoInput) {
            motivoInput.required = isExceptional;
            motivoInput.placeholder = isExceptional
                ? 'Indicá el motivo excepcional por el cual aún no se asigna unidad funeraria...'
                : (isExternal ? 'Por defecto: Ingreso de restos desde otro cementerio' : 'Por defecto: Inhumación inicial');
        }

        const blockUnit = document.getElementById('fform-block-unidad');
        if (blockUnit) {
            blockUnit.style.display = isExceptional ? 'none' : '';
            if (isExceptional) blockUnit.classList.remove('fform-block-highlight');
        }

        this._updateCreateUnitStatusUI();
    }

    _updateCreateUnitStatusUI() {
        if (this._editingFallecidoId) return;
        const tipo = document.getElementById('fform-tipo-ingreso')?.value || 'ingreso_inicial';
        const isExceptional = tipo === 'sin_ubicacion';
        const unit = this._formSelectedUnit;

        const badgeBlock = document.getElementById('fform-unit-status-badge');
        const badgeStep = document.getElementById('fform-step-unit-badge');
        const submitBtn = document.getElementById('fform-submit-btn');

        const setBadges = (text, cls) => {
            if (badgeBlock) { badgeBlock.className = `tag-status ${cls}`; badgeBlock.textContent = text; }
            if (badgeStep) { badgeStep.className = `tag-status ${cls}`; badgeStep.textContent = text; }
        };

        if (isExceptional) {
            setBadges('Omitida (excepcional)', 'yellow');
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Guardar Registro Excepcional sin Ubicación';
            }
            return;
        }

        if (!unit) {
            setBadges('Obligatoria', 'red');
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = tipo === 'ingreso_externo'
                    ? '<i class="fa-solid fa-floppy-disk"></i> Guardar Fallecido e Ingresar'
                    : '<i class="fa-solid fa-floppy-disk"></i> Guardar Fallecido e Inhumar';
            }
        } else if (unit.bloqueada_por_capacidad) {
            setBadges('Capacidad completa', 'red');
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = '<i class="fa-solid fa-ban"></i> Unidad con capacidad completa';
            }
        } else {
            const label = unit._preselected ? 'Preseleccionada' : 'Seleccionada';
            setBadges(label, unit.advertencia_capacidad ? 'yellow' : 'green');
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = tipo === 'ingreso_externo'
                    ? '<i class="fa-solid fa-floppy-disk"></i> Guardar Fallecido e Ingresar'
                    : '<i class="fa-solid fa-floppy-disk"></i> Guardar Fallecido e Inhumar';
            }
        }
    }

    async checkDuplicateCandidates() {
        const box = document.getElementById('fform-coincidencias-box');
        if (!box || this._editingFallecidoId) return;

        const nombre = (document.getElementById('fform-nombre')?.value || '').trim();
        const dni = (document.getElementById('fform-dni')?.value || '').trim();
        if (nombre.length < 3 && dni.length < 4) {
            box.classList.add('hidden');
            box.innerHTML = '';
            return;
        }

        const seq = ++this._dupReqSeq;
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_posibles_coincidencias_fallecido', {
                    p_nombre: nombre.length >= 3 ? nombre : null,
                    p_dni: dni.length >= 4 ? dni : null,
                    p_limit: 6
                }),
                { dedupeKey: `fdup:${nombre}:${dni}`, requireAuth: true }
            );
            if (seq !== this._dupReqSeq) return;
            const rows = res.data || [];
            if (!rows.length) {
                box.classList.add('hidden');
                box.innerHTML = '';
                return;
            }
            box.classList.remove('hidden');
            box.innerHTML = `
                <div style="font-weight:600; color:var(--warning); margin-bottom:0.45rem;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Posibles coincidencias ya existentes (${rows.length}) — verificá antes de crear un registro nuevo (no se fusiona automáticamente):
                </div>
                <div class="detail-list">${rows.map((r) => `
                    <div class="detail-list-item" style="padding:0.45rem 0.65rem;">
                        <div>
                            <strong>${this.esc(r.nombre_completo)}</strong>
                            <span class="tag-status ${r.motivo_coincidencia === 'DNI idéntico' ? 'red' : 'yellow'}" style="margin-left:6px;">${this.esc(r.motivo_coincidencia)}</span>
                            <div class="padron-cell-sub">
                                ${r.dni ? `DNI ${this.esc(r.dni)} · ` : ''}
                                ${r.alojado_actualmente ? `${this.esc(this._formatCategoriaShort(r.unidad_categoria))} N° ${this.esc(this.fmtNum(r.unidad_numero_original))}` : 'Sin ocupación activa'}
                            </div>
                        </div>
                        <button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(r.fallecido_id)}')">
                            <i class="fa-solid fa-eye"></i> Ver ficha
                        </button>
                    </div>
                `).join('')}</div>
            `;
        } catch (_) {
            // No bloquear el formulario si falla la sugerencia de duplicados
        }
    }

    async onFallecidoFormSubmit(event) {
        if (event) event.preventDefault();
        if (!this.canWrite() || this._isSubmitting) return;

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const nombre = getVal('fform-nombre');
        if (!nombre) {
            window.ui?.showNotification('El nombre y apellido del fallecido es obligatorio.', 'error');
            document.getElementById('fform-nombre')?.focus();
            return;
        }
        const fechaNac = getVal('fform-fecha-nac') || null;
        const fechaDef = getVal('fform-fecha-def') || null;
        if (fechaNac && fechaDef && fechaDef < fechaNac) {
            window.ui?.showNotification('La fecha de fallecimiento no puede ser anterior a la fecha de nacimiento.', 'error');
            return;
        }

        // Validaciones previas del modo Alta (antes de bloquear el botón)
        let tipoIngreso = null;
        let destUnit = null;
        let procedencia = null;
        let fechaInh = null;
        let motivo = null;

        if (!this._editingFallecidoId) {
            tipoIngreso = getVal('fform-tipo-ingreso') || 'ingreso_inicial';
            motivo = getVal('fform-motivo-ingreso') || null;

            if (tipoIngreso === 'sin_ubicacion') {
                if (!motivo) {
                    window.ui?.showNotification('Indicá obligatoriamente el motivo administrativo para el registro excepcional sin ubicación asignada.', 'error');
                    document.getElementById('fform-motivo-ingreso')?.focus();
                    return;
                }
            } else {
                destUnit = this._formSelectedUnit;
                if (!destUnit || !destUnit.unidad_id) {
                    const blockUnit = document.getElementById('fform-block-unidad');
                    if (blockUnit) {
                        blockUnit.classList.add('fform-block-highlight');
                        blockUnit.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    }
                    document.getElementById('fform-unidad-search')?.focus();
                    window.ui?.showNotification('Debés seleccionar una unidad funeraria de destino en el Bloque 3 para registrar la inhumación o el ingreso.', 'error');
                    return;
                }
                if (destUnit.bloqueada_por_capacidad) {
                    window.ui?.showNotification(destUnit.advertencia_capacidad || 'La unidad seleccionada excede su capacidad física verificada.', 'error');
                    return;
                }
                fechaInh = getVal('fform-fecha-inhumacion') || null;
                if (!fechaInh) {
                    window.ui?.showNotification('Indicá la fecha de inhumación o ingreso.', 'error');
                    document.getElementById('fform-fecha-inhumacion')?.focus();
                    return;
                }
                if (fechaDef && fechaInh < fechaDef) {
                    window.ui?.showNotification('La fecha de inhumación/ingreso no puede ser anterior a la fecha de fallecimiento.', 'error');
                    return;
                }
                procedencia = getVal('fform-procedencia-externa') || null;
                if (tipoIngreso === 'ingreso_externo' && !procedencia) {
                    window.ui?.showNotification('Indicá la procedencia externa (cementerio de origen) para el ingreso desde otro cementerio.', 'error');
                    document.getElementById('fform-procedencia-externa')?.focus();
                    return;
                }
            }
        }

        const submitBtn = document.getElementById('fform-submit-btn');
        this._isSubmitting = true;
        if (submitBtn) submitBtn.disabled = true;

        try {
            let savedFallecidoId = this._editingFallecidoId;
            let affectedUnitId = null;

            if (this._editingFallecidoId) {
                const payload = {
                    nombre_completo: nombre,
                    dni: getVal('fform-dni') || null,
                    fecha_nacimiento: fechaNac,
                    fecha_defuncion: fechaDef,
                    acta_folio: getVal('fform-acta') || null,
                    tipo_restos: getVal('fform-tipo-restos') || 'desconocido',
                    observaciones: getVal('fform-observaciones') || null,
                    requiere_revision: Boolean(document.getElementById('fform-requiere-revision')?.checked)
                };
                await window.supabaseGateway.execute(
                    (client) => client.from('fallecidos').update(payload).eq('id', this._editingFallecidoId).select('id').single(),
                    { requireAuth: true }
                );
                window.ui?.showNotification('Datos del fallecido actualizados correctamente (operación auditada).', 'success');
            } else {
                const isExceptional = tipoIngreso === 'sin_ubicacion';
                const idemKey = this._formIdempotencyKey || this._generateIdempotencyKey('alta');

                const rpcRes = await window.supabaseGateway.execute(
                    (client) => client.rpc('crear_fallecido_con_inhumacion', {
                        p_nombre_completo: nombre,
                        p_dni: getVal('fform-dni') || null,
                        p_fecha_nacimiento: fechaNac,
                        p_fecha_defuncion: fechaDef,
                        p_acta_folio: getVal('fform-acta') || null,
                        p_tipo_restos: getVal('fform-tipo-restos') || 'desconocido',
                        p_observaciones: getVal('fform-observaciones') || null,
                        p_unidad_destino_id: isExceptional ? null : destUnit.unidad_id,
                        p_tipo_ingreso: isExceptional ? null : tipoIngreso,
                        p_fecha_inhumacion: isExceptional ? null : fechaInh,
                        p_procedencia_externa: isExceptional ? null : procedencia,
                        p_ordenanza_autorizacion: getVal('fform-ordenanza') || null,
                        p_motivo_ingreso: motivo,
                        p_idempotency_key: idemKey
                    }),
                    { requireAuth: true }
                );
                const info = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
                savedFallecidoId = info?.fallecido_id || null;
                affectedUnitId = isExceptional ? null : (destUnit?.unidad_id || null);

                const msg = isExceptional
                    ? 'Registro excepcional de fallecido guardado sin ubicación asignada (pendiente de asignación).'
                    : (tipoIngreso === 'ingreso_externo'
                        ? 'Fallecido e ingreso desde otro cementerio registrados atómicamente en PostgreSQL.'
                        : 'Fallecido e inhumación inicial registrados atómicamente en PostgreSQL.');
                if (info?.advertencia_capacidad) {
                    window.ui?.showNotification(`Aviso de capacidad: ${info.advertencia_capacidad}`, 'warning');
                }
                window.ui?.showNotification(msg, 'success');
            }

            window.ui?.closeModal('modal-fallecido-form');
            await this._refreshAfterMutation(savedFallecidoId, [affectedUnitId]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._isSubmitting = false;
            if (submitBtn) {
                if (!this._editingFallecidoId) {
                    this._updateCreateUnitStatusUI();
                } else {
                    submitBtn.disabled = false;
                }
            }
        }
    }

    /* ======================================================================
       SELECTOR DE UNIDAD FUNERARIA MULTI-CRITERIO CON TITULARES Y CAPACIDAD
       ====================================================================== */
    _formatUnitLocationDetail(u) {
        if (!u) return 'Sin ubicación detallada';
        const parts = [];
        if (u.sector_nombre || u.sector?.nombre) parts.push(u.sector_nombre || u.sector.nombre);
        if (u.grupo_codigo || u.grupo?.codigo) parts.push(u.grupo_codigo || u.grupo.codigo);
        if (u.zona_original) parts.push(`Zona ${u.zona_original}`);
        if (u.calle_original) parts.push(`Calle ${u.calle_original}`);
        if (u.fila_original) parts.push(`Fila ${u.fila_original}`);
        if (u.nivel_planta) parts.push(u.nivel_planta);
        return parts.join(' · ') || 'Sin ubicación detallada';
    }

    async searchUnitsForPicker(term, target) {
        const listEl = document.getElementById(target === 'form' ? 'fform-unit-results' : 'mov-destino-results');
        const hintEl = target === 'form' ? document.getElementById('fform-unit-search-hint') : null;
        if (!listEl) return;

        const clean = window.supabaseGateway.sanitizeFilterValue(term);
        const cat = target === 'form' ? (document.getElementById('fform-unidad-cat')?.value || '') : '';
        const sec = target === 'form' ? (document.getElementById('fform-unidad-sector')?.value || '') : '';
        const grp = target === 'form' ? (document.getElementById('fform-unidad-grupo')?.value || '') : '';

        if (!clean && !cat && !sec && !grp) {
            listEl.innerHTML = '';
            if (hintEl) hintEl.textContent = 'Escribí un número o seleccioná categoría/sector/grupo para listar unidades.';
            return;
        }

        const pickSeq = ++this._unitPickSeq || (this._unitPickSeq = 1);
        listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem;"><i class="fa-solid fa-spinner fa-spin"></i> Buscando unidades en PostgreSQL...</div>';

        try {
            const limit = target === 'form' ? 12 : 8;
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_unidades_unaccent', {
                    p_termino: clean || null,
                    p_categoria: cat || null,
                    p_sector_codigo: sec || null,
                    p_grupo_codigo: grp || null,
                    p_estado_vencimiento: null,
                    p_solo_revision: false,
                    p_order_by: 'numero_original',
                    p_ascending: true,
                    p_limit: limit,
                    p_offset: 0
                }),
                { dedupeKey: `upick:${target}:${clean}:${cat}:${sec}:${grp}`, requireAuth: true }
            );
            if (pickSeq !== this._unitPickSeq) return;
            const rows = res.data || [];
            const totalFound = rows.length ? Number(rows[0].total_count || rows.length) : 0;

            if (hintEl) {
                hintEl.textContent = totalFound > rows.length
                    ? `Mostrando las primeras ${rows.length} de ${totalFound.toLocaleString('es-AR')} unidades coincidentes. Refiná por categoría, sector o grupo para precisar.`
                    : `${totalFound.toLocaleString('es-AR')} ${totalFound === 1 ? 'unidad coincidente' : 'unidades coincidentes'}.`;
            }

            if (!rows.length) {
                listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem;">No se encontraron unidades con los criterios indicados.</div>';
                return;
            }

            // Cargar titulares vigentes en 1 consulta por lote para evitar confusiones entre números repetidos
            const unitIds = rows.map((u) => u.unidad_id).filter(Boolean);
            const titularesByUnit = new Map();
            if (unitIds.length) {
                try {
                    const titRes = await window.supabaseGateway.execute(
                        (client) => client
                            .from('unidad_titulares')
                            .select('unidad_id, rol_titularidad, titular:titulares(nombre_completo)')
                            .in('unidad_id', unitIds)
                            .eq('es_vigente', true),
                        { dedupeKey: `upick_tit:${unitIds.join(',')}`, requireAuth: true }
                    );
                    (titRes.data || []).forEach((r) => {
                        const nom = r.titular?.nombre_completo;
                        if (!nom) return;
                        if (!titularesByUnit.has(r.unidad_id)) titularesByUnit.set(r.unidad_id, []);
                        titularesByUnit.get(r.unidad_id).push(nom);
                    });
                } catch (_) {
                    // Continuar aunque no se puedan cargar los titulares
                }
            }
            if (pickSeq !== this._unitPickSeq) return;

            const excludeId = target === 'mov' && this._movContext?.unidadOrigen?.id
                ? this._movContext.unidadOrigen.id
                : null;
            const movTipo = target === 'mov' ? (document.getElementById('mov-tipo-select')?.value || '') : '';

            listEl.innerHTML = rows.map((u) => {
                const isSameOrigin = excludeId && u.unidad_id === excludeId && movTipo === 'traslado_interno';
                const activos = u.fallecidos_activos ?? 0;
                const cap = u.capacidad_fisica;
                const verif = Boolean(u.capacidad_verificada);
                const isFullVerified = cap !== null && cap !== undefined && verif && activos >= cap;
                const disabled = isSameOrigin || isFullVerified;

                const ubicStr = this._formatUnitLocationDetail(u);
                const tits = titularesByUnit.get(u.unidad_id) || [];
                const titStr = tits.length ? tits.join(', ') : 'Sin titular vigente registrado';

                let capBadge = '';
                if (isFullVerified) {
                    capBadge = `<span class="tag-status red" style="font-size:0.7rem;">Completa (${activos}/${cap} verificada)</span>`;
                } else if (cap !== null && cap !== undefined) {
                    capBadge = `<span class="tag-status ${verif ? 'green' : 'yellow'}" style="font-size:0.7rem;">${activos}/${cap} ${verif ? '(verificada)' : '(sin verificar)'}</span>`;
                } else {
                    capBadge = `<span class="tag-status yellow" style="font-size:0.7rem;">${activos} alojados · Cap. desconocida</span>`;
                }

                return `<button type="button" class="unit-pick-item" ${disabled ? 'disabled' : ''} onclick="fallecidosManager.selectUnitForPicker('${this.esc(u.unidad_id)}', '${this.esc(target)}', false)">
                    <div style="display:flex; justify-content:space-between; align-items:center; width:100%; gap:0.5rem; flex-wrap:wrap;">
                        <span>
                            <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong>
                            ${u.codigo_interno ? `<code style="margin-left:5px; font-size:0.76rem;">${this.esc(u.codigo_interno)}</code>` : ''}
                            ${isSameOrigin ? '<span class="tag-status gray" style="margin-left:4px;">Unidad origen actual</span>' : ''}
                        </span>
                        ${capBadge}
                    </div>
                    <div class="padron-cell-sub"><i class="fa-solid fa-location-dot"></i> ${this.esc(ubicStr)}</div>
                    <div class="padron-cell-sub"><i class="fa-solid fa-user-tie"></i> Titular(es): ${this.esc(titStr)}</div>
                </button>`;
            }).join('');
        } catch (err) {
            if (pickSeq !== this._unitPickSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            listEl.innerHTML = `<div class="text-sm" style="color:#f87171; padding:0.45rem;">Error al buscar unidades: ${this.esc(norm.message)}</div>`;
        }
    }

    async selectUnitForPicker(unidadId, target, isPreselected = false) {
        const listEl = document.getElementById(target === 'form' ? 'fform-unit-results' : 'mov-destino-results');
        const boxEl = document.getElementById(target === 'form' ? 'fform-selected-unit-box' : 'mov-selected-dest-box');
        if (listEl) listEl.innerHTML = '';
        if (boxEl) {
            boxEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem 0;"><i class="fa-solid fa-spinner fa-spin"></i> Verificando ubicación, titulares vigentes y capacidad de la unidad...</div>';
        }
        try {
            const gw = window.supabaseGateway;
            const [prevRes, detSettled, titSettled] = await Promise.allSettled([
                gw.execute(
                    (client) => client.rpc('obtener_capacidad_unidad_preview', { p_unidad_id: unidadId }),
                    { dedupeKey: `uprev:${unidadId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('unidades_funerarias')
                        .select('id, zona_original, calle_original, fila_original, nivel_planta')
                        .eq('id', unidadId)
                        .single(),
                    { dedupeKey: `upick_det:${unidadId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('unidad_titulares')
                        .select('id, rol_titularidad, titular:titulares(nombre_completo, telefono_principal, telefono_original)')
                        .eq('unidad_id', unidadId)
                        .eq('es_vigente', true),
                    { dedupeKey: `upick_tit_one:${unidadId}`, requireAuth: true }
                )
            ]);

            if (prevRes.status !== 'fulfilled') {
                throw prevRes.reason;
            }
            const info = Array.isArray(prevRes.value?.data) ? prevRes.value.data[0] : prevRes.value?.data;
            if (!info) return;

            const det = detSettled.status === 'fulfilled' ? (detSettled.value?.data || {}) : {};
            const titulares = titSettled.status === 'fulfilled' ? (titSettled.value?.data || []) : [];

            const enriched = {
                ...info,
                zona_original: det.zona_original || null,
                calle_original: det.calle_original || null,
                fila_original: det.fila_original || null,
                nivel_planta: det.nivel_planta || null,
                titulares,
                _preselected: Boolean(isPreselected)
            };

            if (target === 'form') {
                this._formSelectedUnit = enriched;
                const blockUnit = document.getElementById('fform-block-unidad');
                if (blockUnit) blockUnit.classList.remove('fform-block-highlight');
                const pickerCtrl = document.getElementById('fform-unit-picker-controls');
                if (pickerCtrl) pickerCtrl.style.display = 'none';
                this._updateCreateUnitStatusUI();
            } else {
                this._movSelectedDestUnit = enriched;
                this._resetMovementConfirm();
                this._renderMovementPreview();
            }

            const ubicStr = this._formatUnitLocationDetail(enriched);
            const titStr = titulares.length
                ? titulares.map((t) => {
                    const nom = t.titular?.nombre_completo || 'Sin nombre';
                    const tel = t.titular?.telefono_principal || t.titular?.telefono_original;
                    return tel ? `${nom} (${tel})` : nom;
                }).join(' · ')
                : 'Sin titular vigente registrado';

            if (boxEl) {
                const statusStyle = enriched.bloqueada_por_capacidad
                    ? 'background:rgba(239,68,68,0.12); border:1px solid #ef4444;'
                    : (enriched.advertencia_capacidad ? 'background:rgba(245,158,11,0.12); border:1px solid #f59e0b;' : 'background:rgba(16,185,129,0.12); border:1px solid #10b981;');
                const capText = enriched.capacidad_fisica !== null && enriched.capacidad_fisica !== undefined
                    ? `${enriched.capacidad_fisica} (${enriched.capacidad_verificada ? 'verificada' : 'sin verificar'})`
                    : 'Desconocida';

                boxEl.innerHTML = `<div style="padding:0.75rem 0.9rem; ${statusStyle} border-radius:8px; margin-bottom:0.45rem;">
                    <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:0.5rem; flex-wrap:wrap;">
                        <div>
                            <div class="text-sm" style="font-weight:700;">
                                <i class="fa-solid fa-monument"></i>
                                ${this.esc(this._formatCategoriaShort(enriched.categoria_normalizada))} N° ${this.esc(this.fmtNum(enriched.numero_original))}
                                ${enriched.codigo_interno ? `<code style="margin-left:5px;">${this.esc(enriched.codigo_interno)}</code>` : ''}
                                ${isPreselected && target === 'form' ? '<span class="tag-status blue" style="margin-left:6px;">Preseleccionada desde ficha</span>' : ''}
                            </div>
                            <div class="padron-cell-sub" style="margin-top:4px;">
                                <i class="fa-solid fa-location-dot"></i> <strong>Ubicación:</strong> ${this.esc(ubicStr)}
                            </div>
                            <div class="padron-cell-sub" style="margin-top:2px;">
                                <i class="fa-solid fa-user-tie"></i> <strong>Titular(es) vigente(s):</strong> ${this.esc(titStr)}
                            </div>
                            <div class="padron-cell-sub" style="margin-top:2px;">
                                <i class="fa-solid fa-users"></i> <strong>Ocupación actual:</strong> ${enriched.fallecidos_activos} alojados · <strong>Capacidad física:</strong> ${this.esc(capText)}
                            </div>
                        </div>
                        <button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.clearPickedUnit('${this.esc(target)}')">
                            <i class="fa-solid fa-arrows-rotate"></i> ${target === 'form' ? 'Cambiar unidad' : 'Quitar'}
                        </button>
                    </div>
                    ${enriched.advertencia_capacidad ? `<div class="text-sm" style="margin-top:6px; font-weight:600; color:${enriched.bloqueada_por_capacidad ? '#f87171' : 'var(--warning)'};"><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(enriched.advertencia_capacidad)}</div>` : ''}
                </div>`;
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            if (boxEl) boxEl.innerHTML = `<div class="text-sm" style="color:#f87171;">${this.esc(norm.message)}</div>`;
        }
    }

    clearPickedUnit(target) {
        if (target === 'form') {
            this._formSelectedUnit = null;
            const box = document.getElementById('fform-selected-unit-box');
            if (box) box.innerHTML = '';
            const pickerCtrl = document.getElementById('fform-unit-picker-controls');
            if (pickerCtrl) pickerCtrl.style.display = '';
            this._updateCreateUnitStatusUI();
            document.getElementById('fform-unidad-search')?.focus();
        } else {
            this._movSelectedDestUnit = null;
            const box = document.getElementById('mov-selected-dest-box');
            if (box) box.innerHTML = '';
            this._resetMovementConfirm();
            this._renderMovementPreview();
        }
    }

    /* ======================================================================
       REGISTRO DE MOVIMIENTOS DE RESTOS (CON PREVIEW Y CONFIRMACIÓN PREVIA)
       ====================================================================== */
    async openMovementModal(fallecidoId, presetType = null) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés registrar movimientos de restos.', 'error');
            return;
        }
        this.bindEvents();
        this._movSelectedDestUnit = null;
        this._movPendingConfirm = null;

        try {
            const gw = window.supabaseGateway;
            const [fRes, oRes] = await Promise.all([
                gw.execute((c) => c.from('fallecidos').select('*').eq('id', fallecidoId).single(), { requireAuth: true }),
                gw.execute(
                    (c) => c
                        .from('ocupaciones_fallecidos')
                        .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, capacidad_fisica, capacidad_verificada, sector:sectores(nombre), grupo:grupos_galerias(codigo))')
                        .eq('fallecido_id', fallecidoId)
                        .eq('activa', true)
                        .maybeSingle(),
                    { requireAuth: true }
                )
            ]);

            const f = fRes.data;
            if (!f) {
                window.ui?.showNotification('Fallecido no encontrado.', 'error');
                return;
            }
            const ocupAct = oRes.data || null;
            this._movContext = {
                fallecido: f,
                ocupacionActiva: ocupAct,
                unidadOrigen: ocupAct?.unidad || null
            };

            const form = document.getElementById('form-movimiento-restos');
            if (form) form.reset();

            const titleEl = document.getElementById('mov-modal-title');
            if (titleEl) titleEl.innerHTML = `<i class="fa-solid fa-right-left" style="color:#0284c7;"></i> Movimiento de Restos — ${this.esc(f.nombre_completo)}`;

            const fechaEl = document.getElementById('mov-fecha');
            if (fechaEl) fechaEl.value = new Date().toISOString().slice(0, 10);

            // Configurar opciones habilitadas según situación real actual del fallecido
            const tipoSel = document.getElementById('mov-tipo-select');
            if (tipoSel) {
                const hasActive = Boolean(ocupAct);
                const opts = hasActive
                    ? [
                        ['traslado_interno', 'Traslado interno entre unidades'],
                        ['exhumacion', 'Exhumación'],
                        ['traslado_externo', 'Traslado hacia otro cementerio'],
                        ['reduccion', 'Reducción de restos (misma unidad o reubicación)']
                    ]
                    : [
                        ['ingreso_inicial', 'Inhumación inicial'],
                        ['ingreso_externo', 'Ingreso desde otro cementerio']
                    ];
                tipoSel.innerHTML = opts.map(([val, lbl]) => `<option value="${val}">${lbl}</option>`).join('');
                if (presetType && opts.some(([val]) => val === presetType)) {
                    tipoSel.value = presetType;
                }
            }

            const destBox = document.getElementById('mov-selected-dest-box');
            if (destBox) destBox.innerHTML = '';
            const destList = document.getElementById('mov-destino-results');
            if (destList) destList.innerHTML = '';

            this.onMovementTypeChanged();
            window.ui?.openModal('modal-movimiento-restos');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    onMovementTypeChanged() {
        const tipo = document.getElementById('mov-tipo-select')?.value || '';
        const needsDestUnit = ['ingreso_inicial', 'ingreso_externo', 'traslado_interno', 'reduccion'].includes(tipo);
        const destOptional = tipo === 'reduccion';
        const needsDestExt = tipo === 'traslado_externo';
        const needsProcExt = tipo === 'ingreso_externo';

        const destWrap = document.getElementById('mov-destino-unit-wrap');
        const destLabel = document.getElementById('mov-destino-unit-label');
        const destExtWrap = document.getElementById('mov-destino-externo-wrap');
        const procExtWrap = document.getElementById('mov-procedencia-externa-wrap');

        if (destWrap) destWrap.style.display = needsDestUnit ? '' : 'none';
        if (destLabel) {
            destLabel.textContent = destOptional
                ? 'Unidad funeraria de destino (opcional — dejar vacía para mantener en la misma unidad):'
                : 'Buscar y seleccionar unidad funeraria de destino *:';
        }
        if (destExtWrap) destExtWrap.style.display = needsDestExt ? '' : 'none';
        if (procExtWrap) procExtWrap.style.display = needsProcExt ? '' : 'none';

        if (!needsDestUnit) {
            this._movSelectedDestUnit = null;
            const destBox = document.getElementById('mov-selected-dest-box');
            if (destBox) destBox.innerHTML = '';
        }

        this._resetMovementConfirm();
        this._renderMovementPreview();
    }

    _resetMovementConfirm() {
        this._movPendingConfirm = null;
        const confirmBox = document.getElementById('mov-confirm-box');
        const reviewBtn = document.getElementById('mov-btn-review');
        const execBtn = document.getElementById('mov-btn-confirm-exec');
        if (confirmBox) { confirmBox.classList.add('hidden'); confirmBox.innerHTML = ''; }
        if (reviewBtn) reviewBtn.style.display = '';
        if (execBtn) execBtn.style.display = 'none';
    }

    _renderMovementPreview() {
        const box = document.getElementById('mov-preview-box');
        if (!box || !this._movContext) return;

        const tipo = document.getElementById('mov-tipo-select')?.value || '';
        const origU = this._movContext.unidadOrigen;
        const destU = this._movSelectedDestUnit;

        const origHtml = origU
            ? `<strong>${this.esc(this._formatCategoriaShort(origU.categoria_normalizada))} N° ${this.esc(this.fmtNum(origU.numero_original))}</strong>
               <div class="padron-cell-sub">${this.esc(origU.sector?.nombre || 'Sin sector')}${origU.grupo?.codigo ? ` · ${this.esc(origU.grupo.codigo)}` : ''}</div>`
            : (tipo === 'ingreso_externo'
                ? '<strong>Cementerio / Procedencia externa</strong><div class="padron-cell-sub">Sin ocupación interna previa</div>'
                : '<strong>Sin ocupación activa previa</strong><div class="padron-cell-sub">Ingreso inicial al padrón</div>');

        let destHtml = '<span class="text-muted">Pendiente de selección</span>';
        if (tipo === 'exhumacion') {
            destHtml = '<strong>Egreso por exhumación</strong><div class="padron-cell-sub">Cierra ocupación actual conservando historial</div>';
        } else if (tipo === 'traslado_externo') {
            destHtml = '<strong>Otro cementerio (destino externo)</strong><div class="padron-cell-sub">Cierra ocupación actual conservando historial</div>';
        } else if (tipo === 'reduccion' && !destU && origU) {
            destHtml = `<strong>Misma unidad (${this.esc(this._formatCategoriaShort(origU.categoria_normalizada))} N° ${this.esc(this.fmtNum(origU.numero_original))})</strong><div class="padron-cell-sub">Actualiza tipo de restos a Reducido</div>`;
        } else if (destU) {
            destHtml = `<strong>${this.esc(this._formatCategoriaShort(destU.categoria_normalizada))} N° ${this.esc(this.fmtNum(destU.numero_original))}</strong>
                <div class="padron-cell-sub">${this.esc(destU.sector_nombre || 'Sin sector')}${destU.grupo_codigo ? ` · ${this.esc(destU.grupo_codigo)}` : ''} · ${destU.fallecidos_activos} alojados</div>`;
        }

        box.innerHTML = `
            <div class="mov-preview-grid">
                <div class="mov-preview-card">
                    <div class="mov-preview-label"><i class="fa-solid fa-arrow-right-from-bracket"></i> ORIGEN</div>
                    <div>${origHtml}</div>
                </div>
                <div class="mov-preview-arrow"><i class="fa-solid fa-arrow-right"></i></div>
                <div class="mov-preview-card">
                    <div class="mov-preview-label"><i class="fa-solid fa-arrow-right-to-bracket"></i> DESTINO</div>
                    <div>${destHtml}</div>
                </div>
            </div>
        `;
    }

    prepareMovementConfirmation(event) {
        if (event) event.preventDefault();
        if (!this.canWrite() || !this._movContext) return;

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const tipo = getVal('mov-tipo-select');
        const fecha = getVal('mov-fecha');
        const motivo = getVal('mov-motivo');
        const ordenanza = getVal('mov-ordenanza') || null;
        const destinoExt = getVal('mov-destino-externo') || null;
        const procExt = getVal('mov-procedencia-externa') || null;
        const obs = getVal('mov-observaciones') || null;

        if (!motivo) {
            window.ui?.showNotification('El motivo del movimiento es obligatorio.', 'error');
            return;
        }
        if (!fecha) {
            window.ui?.showNotification('La fecha efectiva del movimiento es obligatoria.', 'error');
            return;
        }

        const origU = this._movContext.unidadOrigen;
        const destU = this._movSelectedDestUnit;

        if (['ingreso_inicial', 'ingreso_externo', 'traslado_interno'].includes(tipo) && !destU) {
            window.ui?.showNotification('Seleccioná una unidad funeraria de destino antes de continuar.', 'error');
            return;
        }
        if (tipo === 'traslado_interno' && origU && destU && origU.id === destU.unidad_id) {
            window.ui?.showNotification('La unidad de destino no puede ser la misma que la unidad de origen.', 'error');
            return;
        }
        if (tipo === 'traslado_externo' && !destinoExt) {
            window.ui?.showNotification('Indicá el destino externo (cementerio o localidad) para el traslado externo.', 'error');
            return;
        }
        if (tipo === 'ingreso_externo' && !procExt) {
            window.ui?.showNotification('Indicá la procedencia externa para el ingreso desde otro cementerio.', 'error');
            return;
        }
        if (destU && destU.bloqueada_por_capacidad) {
            window.ui?.showNotification(destU.advertencia_capacidad || 'La unidad destino tiene capacidad verificada completa.', 'error');
            return;
        }

        const payload = {
            p_fallecido_id: this._movContext.fallecido.id,
            p_tipo_movimiento: tipo,
            p_unidad_origen_id: origU ? origU.id : null,
            p_unidad_destino_id: destU ? destU.unidad_id : (tipo === 'reduccion' && origU ? origU.id : null),
            p_motivo: motivo,
            p_destino_externo: destinoExt,
            p_procedencia_externa: procExt,
            p_ordenanza_autorizacion: ordenanza,
            p_observaciones: obs,
            p_fecha_movimiento: `${fecha}T12:00:00-03:00`,
            p_idempotency_key: this._generateIdempotencyKey('mov')
        };

        this._movPendingConfirm = { payload };

        const confirmBox = document.getElementById('mov-confirm-box');
        if (confirmBox) {
            confirmBox.classList.remove('hidden');
            confirmBox.innerHTML = `
                <div style="font-weight:700; margin-bottom:0.45rem; color:#38bdf8;">
                    <i class="fa-solid fa-shield-halved"></i> Confirmación previa al registro atómico
                </div>
                <div class="text-sm" style="line-height:1.5;">
                    <div><strong>Fallecido:</strong> ${this.esc(this._movContext.fallecido.nombre_completo)}</div>
                    <div><strong>Operación:</strong> ${this.esc(this._formatTipoMovimiento(tipo))} · <strong>Fecha:</strong> ${this.esc(this._formatDate(fecha))}</div>
                    <div><strong>Motivo:</strong> ${this.esc(motivo)}${ordenanza ? ` · <strong>Expediente:</strong> ${this.esc(ordenanza)}` : ''}</div>
                    ${destU?.advertencia_capacidad ? `<div style="color:var(--warning); margin-top:4px;"><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(destU.advertencia_capacidad)}</div>` : ''}
                    <div class="padron-cell-sub" style="margin-top:4px;">Esta operación se ejecutará en una transacción ACID auditable e inmutable (con historial conservado).</div>
                </div>
            `;
        }

        const reviewBtn = document.getElementById('mov-btn-review');
        const execBtn = document.getElementById('mov-btn-confirm-exec');
        if (reviewBtn) reviewBtn.style.display = 'none';
        if (execBtn) execBtn.style.display = '';
    }

    async executeConfirmedMovement() {
        if (!this.canWrite() || !this._movPendingConfirm || this._isSubmitting) return;

        const execBtn = document.getElementById('mov-btn-confirm-exec');
        this._isSubmitting = true;
        if (execBtn) {
            execBtn.disabled = true;
            execBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Registrando...';
        }

        try {
            const { payload } = this._movPendingConfirm;
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('registrar_movimiento_fallecido_v2', payload),
                { requireAuth: true }
            );
            const info = Array.isArray(res.data) ? res.data[0] : res.data;

            if (info?.advertencia_capacidad) {
                window.ui?.showNotification(`Aviso de capacidad: ${info.advertencia_capacidad}`, 'warning');
            }
            window.ui?.showNotification(
                info?.ya_registrado
                    ? 'El movimiento ya había sido registrado (protección anti-duplicado).'
                    : 'Movimiento de restos registrado atómicamente y auditado en PostgreSQL.',
                'success'
            );

            const fid = payload.p_fallecido_id;
            const affectedUnits = [payload.p_unidad_origen_id, payload.p_unidad_destino_id].filter(Boolean);
            window.ui?.closeModal('modal-movimiento-restos');
            this._resetMovementConfirm();
            await this._refreshAfterMutation(fid, affectedUnits);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
            this._resetMovementConfirm();
        } finally {
            this._isSubmitting = false;
            if (execBtn) {
                execBtn.disabled = false;
                execBtn.innerHTML = '<i class="fa-solid fa-check-double"></i> Confirmar y Registrar Movimiento';
            }
        }
    }

    /* ======================================================================
       RECTIFICACIÓN AUTORIZADA Y AUDITABLE DE MOVIMIENTO (SOLO ADMINISTRADOR)
       ====================================================================== */
    openRectifyModal(movimientoId) {
        if (!this.isAdmin()) {
            window.ui?.showNotification('Acceso denegado: solo el rol Administrador puede rectificar movimientos.', 'error');
            return;
        }
        const mov = this.activeDetail?.movimientos?.find((m) => m.id === movimientoId);
        if (!mov) return;

        this._rectContext = {
            movimientoId: mov.id,
            fallecidoId: mov.fallecido_id,
            affectedUnits: [mov.unidad_origen_id, mov.unidad_destino_id].filter(Boolean),
            idempotencyKey: this._generateIdempotencyKey('rect')
        };

        const infoEl = document.getElementById('rect-mov-summary');
        if (infoEl) {
            infoEl.innerHTML = `
                <strong>${this.esc(this._formatTipoMovimiento(mov.tipo_movimiento))}</strong> del ${this.esc(this._formatDate(mov.fecha_movimiento))}
                <div class="padron-cell-sub">Motivo original: ${this.esc(mov.motivo_observacion || '—')}</div>
            `;
        }
        const form = document.getElementById('form-rectificar-movimiento');
        if (form) form.reset();

        window.ui?.openModal('modal-rectificar-movimiento');
    }

    async onRectifySubmit(event) {
        if (event) event.preventDefault();
        if (!this.isAdmin() || !this._rectContext || this._isSubmitting) return;

        const motivo = (document.getElementById('rect-motivo')?.value || '').trim();
        const ordenanza = (document.getElementById('rect-ordenanza')?.value || '').trim() || null;
        const obs = (document.getElementById('rect-observaciones')?.value || '').trim() || null;
        if (!motivo) {
            window.ui?.showNotification('Ingresá el motivo de la rectificación administrativa.', 'error');
            return;
        }

        const btn = document.getElementById('rect-submit-btn');
        this._isSubmitting = true;
        if (btn) btn.disabled = true;

        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('rectificar_movimiento_fallecido', {
                    p_movimiento_id: this._rectContext.movimientoId,
                    p_motivo_rectificacion: motivo,
                    p_ordenanza_autorizacion: ordenanza,
                    p_observaciones: obs,
                    p_idempotency_key: this._rectContext.idempotencyKey
                }),
                { requireAuth: true }
            );
            const info = Array.isArray(res.data) ? res.data[0] : res.data;
            if (info?.advertencia_capacidad) {
                window.ui?.showNotification(`Aviso: ${info.advertencia_capacidad}`, 'warning');
            }
            window.ui?.showNotification('Rectificación administrativa registrada atómicamente (historial original conservado).', 'success');

            const fid = this._rectContext.fallecidoId;
            const units = this._rectContext.affectedUnits;
            window.ui?.closeModal('modal-rectificar-movimiento');
            this._rectContext = null;
            await this._refreshAfterMutation(fid, units);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._isSubmitting = false;
            if (btn) btn.disabled = false;
        }
    }

    /* ======================================================================
       ACTUALIZACIÓN AUTOMÁTICA DE FICHAS Y LISTADOS AFECTADOS (INTEGRACIÓN 4.2)
       ====================================================================== */
    async _refreshAfterMutation(fallecidoId, affectedUnitIds = []) {
        const tasks = [];
        // Refrescar KPIs livianos
        if (window.ui && typeof window.ui.loadAuthenticatedSummary === 'function') {
            tasks.push(window.ui.loadAuthenticatedSummary(true));
        }
        // Refrescar listado de fallecidos si la pestaña está activa o ya cargó
        if (this.initialized) {
            tasks.push(this.loadFallecidosPage());
        }
        // Refrescar Padrón de Unidades si está inicializado (para actualizar conteos de fallecidos activos)
        if (window.padronManager && window.padronManager.initialized) {
            tasks.push(window.padronManager.refreshView());
        }
        await Promise.allSettled(tasks);

        // Si el modal de detalle del fallecido está abierto, recargarlo
        const fModal = document.getElementById('modal-fallecido-detalle');
        if (fallecidoId && fModal && !fModal.classList.contains('hidden')) {
            await this.openFallecidoDetail(fallecidoId);
        }
        // Si el modal de detalle de alguna unidad afectada está abierto, recargarlo automáticamente
        const uModal = document.getElementById('modal-unidad-detalle');
        const openUnitId = window.padronManager?.activeDetail?.unidad?.id;
        if (openUnitId && uModal && !uModal.classList.contains('hidden')) {
            if (!affectedUnitIds.length || affectedUnitIds.includes(openUnitId)) {
                await window.padronManager.openUnitDetail(openUnitId);
            }
        }
    }

    /* ======================================================================
       HELPERS DE FORMATO VISUAL
       ====================================================================== */
    _formatCategoriaShort(cat) {
        const map = {
            panteon: 'Panteón',
            nicho: 'Nicho',
            nichera: 'Nichera',
            tumulo: 'Túmulo',
            parcela: 'Parcela',
            otra: 'Otra',
            sin_especificar: 'Sin especificar'
        };
        return map[cat] || cat || 'Unidad';
    }

    _formatTipoRestos(tipo) {
        const map = {
            ataud: 'Ataúd / Cuerpo completo',
            urna_cenizas: 'Urna de cenizas',
            restos_oseos: 'Restos óseos',
            reducido: 'Restos reducidos',
            desconocido: 'Sin especificar'
        };
        return map[tipo] || tipo || 'Sin especificar';
    }

    _formatTipoMovimiento(tipo) {
        const map = {
            ingreso_inicial: 'Inhumación inicial',
            ingreso_externo: 'Ingreso desde otro cementerio',
            traslado_interno: 'Traslado interno',
            exhumacion: 'Exhumación',
            traslado_externo: 'Traslado a otro cementerio',
            reduccion: 'Reducción de restos',
            rectificacion: 'Rectificación administrativa'
        };
        return map[tipo] || tipo || 'Movimiento';
    }

    _movementBadgeClass(tipo) {
        const map = {
            ingreso_inicial: 'green',
            ingreso_externo: 'green',
            traslado_interno: 'blue',
            exhumacion: 'yellow',
            traslado_externo: 'red',
            reduccion: 'purple',
            rectificacion: 'gray'
        };
        return map[tipo] || 'gray';
    }

    _formatTablaAuditoria(tabla) {
        const map = {
            fallecidos: 'Fallecido',
            ocupaciones_fallecidos: 'Ocupación',
            movimientos_fallecidos: 'Movimiento'
        };
        return map[tabla] || tabla || 'Registro';
    }

    _formatDate(iso) {
        if (!iso) return '';
        const s = String(iso).slice(0, 10);
        const parts = s.split('-');
        if (parts.length === 3) return `${parts[2]}/${parts[1]}/${parts[0]}`;
        return s;
    }

    _formatDateTime(iso) {
        if (!iso) return '—';
        try {
            const d = new Date(iso);
            if (Number.isNaN(d.getTime())) return String(iso);
            return d.toLocaleString('es-AR', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
            });
        } catch (_) {
            return String(iso);
        }
    }
}

window.fallecidosManager = new FallecidosManager();
