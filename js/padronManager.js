/* ==========================================================================
   PADRON MANAGER — ETAPA 4.2 (PANTEONES, NICHOS, TITULARES Y BUSCADOR UNIFICADO)
   ==========================================================================
   - 100% conectado a PostgreSQL vía SupabaseGateway + RLS.
   - Consultas paginadas y filtros ejecutados en PostgreSQL (sin descargas masivas).
   - Buscador unificado sobre Unidades, Titulares y Fallecidos (acelerado con índices GIN pg_trgm).
   - Ficha integral bajo demanda: unidad, ubicación, titulares vigentes/históricos,
     fallecidos alojados/históricos, concesiones y trazabilidad de origen.
   - Altas y ediciones habilitadas solo para roles 'operador' y 'administrador'
     (reforzadas por RLS y auditadas automáticamente por triggers en PostgreSQL).
   ========================================================================== */

class PadronManager {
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
            searchScope: 'todo', // todo | unidad | titular | fallecido
            categoria: '',
            sectorCodigo: '',
            grupoCodigo: '',
            estadoVencimiento: '',
            soloRevision: false,
            orderBy: 'numero_original',
            ascending: true,
            isLoading: false
        };

        this.currentRows = [];
        this.titularesByUnidad = new Map();
        this.inconsistenciasCountByUnidad = new Map();
        this.activeDetail = null; // { unidad, titulares, ocupaciones, concesiones, inconsistencias, auditoria, errors }
        this._searchTimer = null;
        this._titularPickerTimer = null;
        this._padronReqSeq = 0;
        this._unifiedReqSeq = 0;
        this._detailReqSeq = 0;
        this._editingUnidadId = null;
        this._editingTitularId = null;
        this._closingTitularidadId = null;
        this._selectedExistingTitular = null;
        this._assignGroupContext = null;
        this._assignGroupCatalog = [];
        this._assignGroupPendingConfirm = null;
        this._assignGroupSubmitting = false;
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
        return val ? String(val) : 'S/N';
    }

    canWrite() {
        return Boolean(window.auth && window.auth.canWrite());
    }

    isAdmin() {
        return Boolean(window.auth && window.auth.isAdmin());
    }

    resetOnLogout() {
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.currentRows = [];
        this.titularesByUnidad.clear();
        this.inconsistenciasCountByUnidad.clear();
        this.activeDetail = null;
        this._assignGroupContext = null;
        this._assignGroupCatalog = [];
        this._assignGroupPendingConfirm = null;
        this._assignGroupSubmitting = false;
        this._padronReqSeq++;
        this._unifiedReqSeq++;
        this._detailReqSeq++;
        this.state.page = 1;
        this.state.search = '';
        this.state.searchScope = 'todo';
        this.state.categoria = '';
        this.state.sectorCodigo = '';
        this.state.grupoCodigo = '';
        this.state.estadoVencimiento = '';
        this.state.soloRevision = false;
        this.state.orderBy = 'numero_original';
        this.state.ascending = true;
        this.state.pageSize = 25;

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('padron-search-input', '');
        setVal('padron-search-scope', 'todo');
        setVal('padron-filter-categoria', '');
        setVal('padron-filter-sector', '');
        setVal('padron-filter-grupo', '');
        setVal('padron-filter-estado', '');
        setVal('padron-sort-select', 'numero_original:asc');
        setVal('padron-pagesize-select', '25');
        const rev = document.getElementById('padron-filter-revision');
        if (rev) rev.checked = false;

        const chips = document.getElementById('padron-active-filters');
        if (chips) {
            chips.classList.add('hidden');
            chips.innerHTML = '';
        }
        const tbody = document.getElementById('padron-table-body');
        if (tbody) tbody.innerHTML = '';
        const unified = document.getElementById('padron-unified-results');
        if (unified) {
            unified.classList.add('hidden');
            unified.innerHTML = '';
        }
    }

    _syncStateFromDOM() {
        const searchInput = document.getElementById('padron-search-input');
        const scopeSelect = document.getElementById('padron-search-scope');
        const catSelect = document.getElementById('padron-filter-categoria');
        const sectorSelect = document.getElementById('padron-filter-sector');
        const grupoSelect = document.getElementById('padron-filter-grupo');
        const estadoSelect = document.getElementById('padron-filter-estado');
        const revCheck = document.getElementById('padron-filter-revision');
        const orderSelect = document.getElementById('padron-sort-select');
        const sizeSelect = document.getElementById('padron-pagesize-select');

        if (searchInput) this.state.search = searchInput.value.trim();
        if (scopeSelect) this.state.searchScope = scopeSelect.value || 'todo';
        if (catSelect) this.state.categoria = catSelect.value || '';
        if (sectorSelect && this.catalogsLoaded) this.state.sectorCodigo = sectorSelect.value || '';
        if (grupoSelect && this.catalogsLoaded) this.state.grupoCodigo = grupoSelect.value || '';
        if (estadoSelect) this.state.estadoVencimiento = estadoSelect.value || '';
        if (revCheck) this.state.soloRevision = Boolean(revCheck.checked);
        if (orderSelect && orderSelect.value) {
            const [col, dir] = orderSelect.value.split(':');
            this.state.orderBy = col || 'numero_original';
            this.state.ascending = dir !== 'desc';
        }
        if (sizeSelect) {
            this.state.pageSize = Math.min(Math.max(parseInt(sizeSelect.value, 10) || 25, 1), 100);
        }
    }

    _getActiveFilterDescriptors() {
        const list = [];
        if (this.state.categoria) {
            list.push({ key: 'categoria', label: `Categoría: ${this._formatCategoriaShort(this.state.categoria)}` });
        }
        if (this.state.sectorCodigo) {
            const sec = this.sectores.find((s) => s.codigo === this.state.sectorCodigo);
            list.push({ key: 'sectorCodigo', label: `Sector: ${sec ? sec.nombre : this.state.sectorCodigo}` });
        }
        if (this.state.grupoCodigo) {
            const grpLabel = this.state.grupoCodigo === 'SIN_GRUPO'
                ? 'Sin grupo asignado'
                : this.state.grupoCodigo;
            list.push({ key: 'grupoCodigo', label: `Grupo: ${grpLabel}` });
        }
        if (this.state.estadoVencimiento) {
            const estLabels = {
                perpetuo: 'Perpetuo',
                vigente: 'Vigente',
                proximo_vencer: 'Próximo a vencer',
                vencido: 'Vencido',
                cooperativa_no_municipal: 'Cooperativa (G-28)',
                sin_fecha_definida: 'Sin fecha definida',
                dato_invalido: 'Dato inválido'
            };
            list.push({ key: 'estadoVencimiento', label: `Concesión: ${estLabels[this.state.estadoVencimiento] || this.state.estadoVencimiento}` });
        }
        if (this.state.soloRevision) {
            list.push({ key: 'soloRevision', label: 'Solo requiere revisión' });
        }
        const cleanSearch = window.supabaseGateway ? window.supabaseGateway.sanitizeFilterValue(this.state.search) : this.state.search;
        if (cleanSearch) {
            const scopeNames = { todo: 'Todo', unidad: 'Unidad', titular: 'Titulares', fallecido: 'Fallecidos' };
            list.push({ key: 'search', label: `Búsqueda (${scopeNames[this.state.searchScope] || 'Todo'}): "${cleanSearch}"` });
        }
        return list;
    }

    _renderActiveFilterChips() {
        const container = document.getElementById('padron-active-filters');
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
                    <button type="button" title="Quitar este filtro" aria-label="Quitar ${this.esc(f.label)}" onclick="padronManager.removeFilter('${this.esc(f.key)}')">&times;</button>
                </span>
            `).join('')}
        `;
    }

    removeFilter(key) {
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        if (key === 'categoria') {
            this.state.categoria = '';
            setVal('padron-filter-categoria', '');
        } else if (key === 'sectorCodigo') {
            this.state.sectorCodigo = '';
            setVal('padron-filter-sector', '');
        } else if (key === 'grupoCodigo') {
            this.state.grupoCodigo = '';
            setVal('padron-filter-grupo', '');
        } else if (key === 'estadoVencimiento') {
            this.state.estadoVencimiento = '';
            setVal('padron-filter-estado', '');
        } else if (key === 'soloRevision') {
            this.state.soloRevision = false;
            const rev = document.getElementById('padron-filter-revision');
            if (rev) rev.checked = false;
        } else if (key === 'search') {
            this.state.search = '';
            setVal('padron-search-input', '');
        }
        this.state.page = 1;
        this.refreshView();
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const searchInput = document.getElementById('padron-search-input');
        const scopeSelect = document.getElementById('padron-search-scope');
        const catSelect = document.getElementById('padron-filter-categoria');
        const sectorSelect = document.getElementById('padron-filter-sector');
        const grupoSelect = document.getElementById('padron-filter-grupo');
        const estadoSelect = document.getElementById('padron-filter-estado');
        const revCheck = document.getElementById('padron-filter-revision');
        const orderSelect = document.getElementById('padron-sort-select');
        const sizeSelect = document.getElementById('padron-pagesize-select');

        if (searchInput) {
            searchInput.addEventListener('input', () => {
                clearTimeout(this._searchTimer);
                this._searchTimer = setTimeout(() => {
                    this.state.search = searchInput.value.trim();
                    this.state.page = 1;
                    this.refreshView();
                }, 350);
            });
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.state.search = searchInput.value.trim();
                    this.state.page = 1;
                    this.refreshView();
                }
            });
        }

        if (scopeSelect) {
            scopeSelect.addEventListener('change', () => {
                this.state.searchScope = scopeSelect.value;
                this.state.page = 1;
                this.refreshView();
            });
        }

        const bindFilter = (el, prop, isBool = false) => {
            if (!el) return;
            el.addEventListener('change', () => {
                this.state[prop] = isBool ? Boolean(el.checked) : el.value;
                this.state.page = 1;
                this.refreshView();
            });
        };

        bindFilter(catSelect, 'categoria');
        bindFilter(sectorSelect, 'sectorCodigo');
        bindFilter(grupoSelect, 'grupoCodigo');
        bindFilter(estadoSelect, 'estadoVencimiento');
        bindFilter(revCheck, 'soloRevision', true);

        if (orderSelect) {
            orderSelect.addEventListener('change', () => {
                const [col, dir] = orderSelect.value.split(':');
                this.state.orderBy = col || 'numero_original';
                this.state.ascending = dir !== 'desc';
                this.state.page = 1;
                this.refreshView();
            });
        }

        if (sizeSelect) {
            sizeSelect.addEventListener('change', () => {
                this.state.pageSize = parseInt(sizeSelect.value, 10) || 25;
                this.state.page = 1;
                this.refreshView();
            });
        }

        const titularLookup = document.getElementById('vincular-titular-search');
        if (titularLookup) {
            titularLookup.addEventListener('input', () => {
                clearTimeout(this._titularPickerTimer);
                this._titularPickerTimer = setTimeout(() => {
                    this.searchExistingTitularesForLink(titularLookup.value.trim());
                }, 320);
            });
        }
    }

    async onTabActivated() {
        if (!window.auth || !window.auth.isLoggedIn) return;
        this.bindEvents();
        this.applyWritePermissionsUI();

        if (!this.catalogsLoaded) {
            await this.loadCatalogs();
        }
        await this.refreshView();
    }

    applyWritePermissionsUI() {
        const writable = this.canWrite();
        document.querySelectorAll('.padron-write-only').forEach((el) => {
            el.style.display = writable ? '' : 'none';
        });
    }

    async loadCatalogs() {
        try {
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
        // Filtros del listado (preservando selección actual si existe)
        const secFilter = document.getElementById('padron-filter-sector');
        if (secFilter) {
            const prevSec = this.state.sectorCodigo || secFilter.value || '';
            secFilter.innerHTML = '<option value="">Todos los sectores</option>' +
                this.sectores.map((s) => {
                    const suffix = s.tipo_sector === 'historico' ? ' (Solo Relevamiento Histórico)' : '';
                    return `<option value="${this.esc(s.codigo)}">${this.esc(s.nombre)}${suffix}</option>`;
                }).join('');
            if (prevSec && this.sectores.some((s) => s.codigo === prevSec)) {
                secFilter.value = prevSec;
            }
        }

        const grpFilter = document.getElementById('padron-filter-grupo');
        if (grpFilter) {
            const prevGrp = this.state.grupoCodigo || grpFilter.value || '';
            grpFilter.innerHTML = '<option value="">Todos los grupos (G-01..G-30)</option>' +
                '<option value="SIN_GRUPO">Sin grupo asignado (Nichos sin grupo)</option>' +
                this.grupos.map((g) => `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}${g.codigo === 'G-28' ? ' · Cooperativa' : ''}${g.planta_nivel && g.planta_nivel !== 'unica' ? ` (${this.esc(g.planta_nivel)})` : ''}</option>`).join('');
            if (prevGrp === 'SIN_GRUPO' || (prevGrp && this.grupos.some((g) => g.codigo === prevGrp))) {
                grpFilter.value = prevGrp;
            }
        }

        // Formulario de alta/edición de unidad (usa UUIDs reales)
        const secForm = document.getElementById('uform-sector-id');
        if (secForm) {
            secForm.innerHTML = '<option value="">Sin especificar</option>' +
                this.sectores.map((s) => `<option value="${this.esc(s.id)}">${this.esc(s.nombre)} (${this.esc(s.codigo)})</option>`).join('');
        }

        const grpForm = document.getElementById('uform-grupo-id');
        if (grpForm) {
            grpForm.innerHTML = '<option value="">Sin grupo / galería</option>' +
                this.grupos.map((g) => `<option value="${this.esc(g.id)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}</option>`).join('');
        }
    }

    clearFilters() {
        this.state.search = '';
        this.state.searchScope = 'todo';
        this.state.categoria = '';
        this.state.sectorCodigo = '';
        this.state.grupoCodigo = '';
        this.state.estadoVencimiento = '';
        this.state.soloRevision = false;
        this.state.page = 1;

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        setVal('padron-search-input', '');
        setVal('padron-search-scope', 'todo');
        setVal('padron-filter-categoria', '');
        setVal('padron-filter-sector', '');
        setVal('padron-filter-grupo', '');
        setVal('padron-filter-estado', '');
        const rev = document.getElementById('padron-filter-revision');
        if (rev) rev.checked = false;

        this.refreshView();
    }

    async refreshView() {
        clearTimeout(this._searchTimer);
        this._syncStateFromDOM();
        this._renderActiveFilterChips();

        const q = window.supabaseGateway.sanitizeFilterValue(this.state.search);
        const unifiedPanel = document.getElementById('padron-unified-results');
        const padronCard = document.getElementById('padron-table-card');

        if (q && this.state.searchScope !== 'unidad') {
            this._padronReqSeq++; // invalidar cualquier carga de tabla en vuelo
            if (unifiedPanel) unifiedPanel.classList.remove('hidden');
            if (padronCard) padronCard.classList.add('hidden');
            await this.runUnifiedSearch(q, this.state.searchScope);
        } else {
            this._unifiedReqSeq++; // invalidar cualquier búsqueda unificada en vuelo
            if (unifiedPanel) {
                unifiedPanel.classList.add('hidden');
                unifiedPanel.innerHTML = '';
            }
            if (padronCard) padronCard.classList.remove('hidden');
            await this.loadPadronPage();
        }
    }

    /* ======================================================================
       LISTADO PAGINADO DEL PADRÓN (v_unidades_resumen_ocupacion)
       ====================================================================== */
    async loadPadronPage() {
        this._syncStateFromDOM();
        this._renderActiveFilterChips();

        const reqSeq = ++this._padronReqSeq;
        const tbody = document.getElementById('padron-table-body');
        const infoEl = document.getElementById('padron-pagination-info');
        const statusEl = document.getElementById('padron-query-status');

        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="7" class="text-center" style="padding:2rem;">
                <i class="fa-solid fa-spinner fa-spin"></i> Consultando padrón en PostgreSQL...
            </td></tr>`;
        }

        const cleanSearch = window.supabaseGateway.sanitizeFilterValue(this.state.search);
        const searchTerm = (cleanSearch && this.state.searchScope === 'unidad') ? cleanSearch : null;
        const size = Math.min(Math.max(parseInt(this.state.pageSize || 25, 10), 1), 100);
        const safePage = Math.max(parseInt(this.state.page || 1, 10), 1);
        const offset = (safePage - 1) * size;

        const rpcParams = {
            p_termino: searchTerm,
            p_categoria: this.state.categoria || null,
            p_sector_codigo: this.state.sectorCodigo || null,
            p_grupo_codigo: this.state.grupoCodigo || null,
            p_estado_vencimiento: this.state.estadoVencimiento || null,
            p_solo_revision: Boolean(this.state.soloRevision),
            p_order_by: this.state.orderBy || 'numero_original',
            p_ascending: Boolean(this.state.ascending),
            p_limit: size,
            p_offset: offset
        };

        try {
            const rpcRes = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_unidades_unaccent', rpcParams),
                {
                    dedupeKey: `padron_rpc:p${safePage}:s${size}:${rpcParams.p_categoria || ''}:${rpcParams.p_sector_codigo || ''}:${rpcParams.p_grupo_codigo || ''}:${rpcParams.p_estado_vencimiento || ''}:${rpcParams.p_solo_revision}:${rpcParams.p_order_by}:${rpcParams.p_ascending}:${searchTerm || ''}`,
                    requireAuth: true
                }
            );

            // Descartar respuesta tardía si el usuario ya cambió otro filtro
            if (reqSeq !== this._padronReqSeq) return;

            const rows = rpcRes.data || [];

            // Si estábamos en una página > 1 y el offset quedó fuera de rango, reintentar desde página 1
            if (rows.length === 0 && safePage > 1) {
                this.state.page = 1;
                return await this.loadPadronPage();
            }

            const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;
            const totalPages = Math.max(1, Math.ceil(total / size));

            this.currentRows = rows;
            this.state.total = total;
            this.state.totalPages = totalPages;
            this.state.page = Math.min(safePage, totalPages);

            // Enriquecer titulares vigentes y (para operador/admin) conteo de inconsistencias ETL solo para las <= pageSize filas visibles
            const visibleIds = this.currentRows.map((r) => r.unidad_id);
            await Promise.allSettled([
                this._loadTitularesForVisibleUnits(visibleIds, reqSeq),
                this._loadInconsistenciasCountForVisibleUnits(visibleIds, reqSeq)
            ]);

            if (reqSeq !== this._padronReqSeq) return;

            this._renderPadronTable();
            this._renderPaginationControls();

            const activeFiltersCount = this._getActiveFilterDescriptors().length;
            if (statusEl) {
                const filterNote = activeFiltersCount > 0
                    ? ` (${activeFiltersCount} ${activeFiltersCount === 1 ? 'criterio aplicado' : 'criterios combinados con Y/AND'})`
                    : '';
                statusEl.textContent = `${total.toLocaleString('es-AR')} unidades coincidentes en PostgreSQL${filterNote}`;
            }
            if (infoEl) {
                if (total === 0) {
                    infoEl.textContent = 'Sin coincidencias para la combinación de filtros seleccionada (Página 1 de 1)';
                } else {
                    const start = (this.state.page - 1) * size + 1;
                    const end = Math.min(this.state.page * size, total);
                    infoEl.textContent = `Mostrando ${start.toLocaleString('es-AR')}–${end.toLocaleString('es-AR')} de ${total.toLocaleString('es-AR')} unidades (Página ${this.state.page} de ${totalPages})`;
                }
            }
        } catch (err) {
            if (reqSeq !== this._padronReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="7" class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(norm.message)}
                    <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="padronManager.loadPadronPage()">Reintentar</button></div>
                </td></tr>`;
            }
            if (infoEl) infoEl.textContent = 'Error al consultar PostgreSQL';
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    async _loadTitularesForVisibleUnits(unidadIds, reqSeq) {
        if (reqSeq !== this._padronReqSeq) return;
        this.titularesByUnidad.clear();
        if (!unidadIds || !unidadIds.length) return;

        const res = await window.supabaseGateway.execute(
            (client) => client
                .from('unidad_titulares')
                .select('unidad_id, rol_titularidad, titular:titulares(id, nombre_completo, telefono_principal, telefono_original)')
                .in('unidad_id', unidadIds)
                .eq('es_vigente', true),
            { dedupeKey: `padron:titulares:${unidadIds.join(',').slice(0, 120)}`, requireAuth: true }
        );

        if (reqSeq !== this._padronReqSeq) return;
        (res.data || []).forEach((row) => {
            if (!row.titular) return;
            const list = this.titularesByUnidad.get(row.unidad_id) || [];
            list.push(row);
            this.titularesByUnidad.set(row.unidad_id, list);
        });
    }

    async _loadInconsistenciasCountForVisibleUnits(unidadIds, reqSeq) {
        if (reqSeq !== this._padronReqSeq) return;
        this.inconsistenciasCountByUnidad.clear();
        if (!unidadIds || !unidadIds.length) return;
        if (!window.auth || !window.auth.canViewInconsistencies()) return;

        const gw = window.supabaseGateway;
        // Consultar origen_planilla y origen_fila únicamente para las <= pageSize filas visibles
        const uMetaRes = await gw.execute(
            (client) => client
                .from('unidades_funerarias')
                .select('id, origen_planilla, origen_fila')
                .in('id', unidadIds),
            { dedupeKey: `padron:umeta:${unidadIds.join(',').slice(0, 120)}`, requireAuth: true }
        );
        if (reqSeq !== this._padronReqSeq) return;

        const units = uMetaRes.data || [];
        const byOriginKey = new Map();
        const planillasSet = new Set();
        const filasSet = new Set();
        units.forEach((u) => {
            if (u.origen_planilla && u.origen_fila !== null && u.origen_fila !== undefined) {
                const key = `${u.origen_planilla}::${u.origen_fila}`;
                const arr = byOriginKey.get(key) || [];
                arr.push(u.id);
                byOriginKey.set(key, arr);
                planillasSet.add(u.origen_planilla);
                filasSet.add(u.origen_fila);
            }
        });

        const promises = [
            gw.execute(
                (client) => client
                    .from('importaciones_inconsistencias')
                    .select('id, registro_destino_id')
                    .in('registro_destino_id', unidadIds),
                { dedupeKey: `padron:inc_id:${unidadIds.join(',').slice(0, 100)}`, requireAuth: true }
            )
        ];

        if (planillasSet.size > 0 && filasSet.size > 0) {
            promises.push(
                gw.execute(
                    (client) => client
                        .from('importaciones_inconsistencias')
                        .select('id, origen_planilla, origen_fila')
                        .in('origen_planilla', Array.from(planillasSet))
                        .in('origen_fila', Array.from(filasSet)),
                    { dedupeKey: `padron:inc_orig:${Array.from(filasSet).sort((a, b) => a - b).join(',').slice(0, 120)}`, requireAuth: true }
                )
            );
        }

        const results = await Promise.allSettled(promises);
        if (reqSeq !== this._padronReqSeq) return;

        const seenPerUnit = new Map();
        const addInc = (uid, incId) => {
            let s = seenPerUnit.get(uid);
            if (!s) { s = new Set(); seenPerUnit.set(uid, s); }
            s.add(incId);
        };

        if (results[0]?.status === 'fulfilled') {
            (results[0].value?.data || []).forEach((row) => {
                if (row.registro_destino_id) addInc(row.registro_destino_id, row.id);
            });
        }
        if (results[1]?.status === 'fulfilled') {
            (results[1].value?.data || []).forEach((row) => {
                const key = `${row.origen_planilla}::${row.origen_fila}`;
                const matchedUnits = byOriginKey.get(key) || [];
                matchedUnits.forEach((uid) => addInc(uid, row.id));
            });
        }

        seenPerUnit.forEach((setIds, uid) => {
            this.inconsistenciasCountByUnidad.set(uid, setIds.size);
        });
    }

    _renderPadronTable() {
        const tbody = document.getElementById('padron-table-body');
        if (!tbody) return;

        if (!this.currentRows.length) {
            const active = this._getActiveFilterDescriptors();
            const activeSummary = active.length
                ? `<div class="text-sm text-muted" style="margin-top:0.4rem;">Criterios activos: <strong>${this.esc(active.map((f) => f.label).join(' · '))}</strong></div>
                   <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="padronManager.clearFilters()"><i class="fa-solid fa-filter-circle-xmark"></i> Limpiar filtros</button></div>`
                : '';
            tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted" style="padding:2.5rem;">
                <i class="fa-solid fa-magnifying-glass" style="font-size:1.5rem; margin-bottom:0.5rem; display:block;"></i>
                No existen unidades funerarias que cumplan simultáneamente todos los criterios seleccionados.
                ${activeSummary}
            </td></tr>`;
            return;
        }

        const writable = this.canWrite();
        tbody.innerHTML = this.currentRows.map((u) => {
            const tits = this.titularesByUnidad.get(u.unidad_id) || [];
            const primaryTit = tits.find((t) => t.rol_titularidad === 'titular_principal') || tits[0];
            const titHtml = primaryTit && primaryTit.titular
                ? `<div class="padron-cell-main">${this.esc(primaryTit.titular.nombre_completo)}</div>
                   <div class="padron-cell-sub">${
                       primaryTit.titular.telefono_principal || primaryTit.titular.telefono_original
                           ? `<i class="fa-solid fa-phone" style="font-size:0.72rem;"></i> ${this.esc(primaryTit.titular.telefono_principal || primaryTit.titular.telefono_original)}`
                           : 'Sin teléfono'
                   }${tits.length > 1 ? ` · +${tits.length - 1} más` : ''}</div>`
                : '<span class="text-muted text-sm">Sin titular vigente</span>';

            const ubicParts = [];
            if (u.sector_nombre) ubicParts.push(u.sector_nombre);
            if (u.grupo_codigo) ubicParts.push(u.grupo_codigo);
            if (u.zona_original && (!u.sector_nombre || !u.sector_nombre.toLowerCase().includes(u.zona_original.toLowerCase()))) {
                ubicParts.push(`Zona ${u.zona_original}`);
            }
            if (u.calle_original) ubicParts.push(`Calle ${u.calle_original}`);
            if (u.fila_original) ubicParts.push(`Fila ${u.fila_original}`);
            if (u.nivel_planta) ubicParts.push(u.nivel_planta);
            const sinGrupoNicho = u.categoria_normalizada === 'nicho' && !u.grupo_codigo;
            const sinGrupoBadge = sinGrupoNicho
                ? '<div class="padron-cell-sub"><span style="color:#dc2626; font-weight:600;"><i class="fa-solid fa-triangle-exclamation"></i> Sin grupo asignado</span></div>'
                : '';
            const ubicHtml = ubicParts.length
                ? `<div class="padron-cell-main">${this.esc(ubicParts.slice(0, 2).join(' · '))}</div>
                   ${sinGrupoBadge}
                   ${ubicParts.length > 2 ? `<div class="padron-cell-sub">${this.esc(ubicParts.slice(2).join(' · '))}</div>` : ''}`
                : `<span class="text-muted text-sm">Sin ubicación asignada</span>${sinGrupoBadge}`;

            const capText = u.capacidad_fisica !== null && u.capacidad_fisica !== undefined
                ? ` / Cap. ${u.capacidad_fisica}${u.capacidad_verificada ? '' : ' (sin verificar)'}`
                : ' · Cap. s/d';

            const vencBadge = this._formatVencimientoBadge(u.estado_vencimiento_calculado);
            const fechaSub = u.estado_vencimiento_calculado === 'perpetuo'
                ? 'A perpetuidad'
                : (u.fecha_vencimiento ? this._formatDate(u.fecha_vencimiento) : (u.fecha_vencimiento_original || 'Sin fecha'));

            const revBadge = u.requiere_revision
                ? '<span class="padron-mini-flag" title="Marcado para revisión administrativa"><i class="fa-solid fa-flag"></i> Rev.</span>'
                : '';
            const incCount = this.inconsistenciasCountByUnidad.get(u.unidad_id) || 0;
            const incBadge = incCount > 0
                ? `<span class="padron-inc-flag" title="${incCount} inconsistencia(s) ETL asociada(s) — abrir Ficha para ver detalle"><i class="fa-solid fa-triangle-exclamation"></i> ${incCount} inc.</span>`
                : '';
            const isAdmin = this.isAdmin();

            return `<tr>
                <td>
                    <div class="padron-cell-main" style="font-weight:700;">${this.esc(this.fmtNum(u.numero_original))} ${revBadge}${incBadge}</div>
                    <div class="padron-cell-sub"><code>${this.esc(u.codigo_interno || '')}</code></div>
                </td>
                <td>
                    ${this._formatCategoriaBadge(u.categoria_normalizada)}
                    ${u.categoria_original ? `<div class="padron-cell-sub">${this.esc(u.categoria_original)}</div>` : ''}
                </td>
                <td>${ubicHtml}</td>
                <td>${titHtml}</td>
                <td>
                    <div class="padron-cell-main"><strong>${u.fallecidos_activos ?? 0}</strong> alojados</div>
                    <div class="padron-cell-sub">${this.esc(this._formatDisponibilidadLabel(u.estado_disponibilidad))}${this.esc(capText)}</div>
                </td>
                <td>
                    ${vencBadge}
                    <div class="padron-cell-sub">${this.esc(fechaSub)}</div>
                </td>
                <td>
                    <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(u.unidad_id)}')" title="Abrir ficha completa">
                            <i class="fa-solid fa-eye"></i> Ficha
                        </button>
                        ${sinGrupoNicho && isAdmin ? `<button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.unidad_id)}')" title="Asignar grupo físico a este nicho">
                            <i class="fa-solid fa-layer-group"></i> Asignar grupo
                        </button>` : ''}
                        ${writable ? `<button type="button" class="btn btn-secondary btn-sm" onclick="padronManager.openEditUnitModal('${this.esc(u.unidad_id)}')" title="Editar unidad">
                            <i class="fa-solid fa-pen"></i>
                        </button>` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    _renderPaginationControls() {
        const prevBtn = document.getElementById('padron-btn-prev');
        const nextBtn = document.getElementById('padron-btn-next');
        const pageLabel = document.getElementById('padron-page-indicator');

        if (prevBtn) prevBtn.disabled = this.state.page <= 1;
        if (nextBtn) nextBtn.disabled = this.state.page >= this.state.totalPages;
        if (pageLabel) pageLabel.textContent = `${this.state.page} / ${this.state.totalPages}`;
    }

    goToPage(delta) {
        const next = Math.min(Math.max(1, this.state.page + delta), this.state.totalPages);
        if (next === this.state.page) return;
        this.state.page = next;
        this.loadPadronPage();
    }

    /* ======================================================================
       BUSCADOR UNIFICADO DEL LADO DE POSTGRESQL (UNIDADES, TITULARES, FALLECIDOS)
       ====================================================================== */
    async runUnifiedSearch(cleanTerm, scope) {
        const reqSeq = ++this._unifiedReqSeq;
        const container = document.getElementById('padron-unified-results');
        const statusEl = document.getElementById('padron-query-status');
        if (!container) return;

        container.innerHTML = `<div class="card text-center" style="padding:2rem;">
            <i class="fa-solid fa-spinner fa-spin"></i> Buscando "${this.esc(cleanTerm)}" en PostgreSQL (insensible a mayúsculas y acentos, aplicando filtros activos)...
        </div>`;

        const pageSize = scope === 'todo' ? 15 : Math.min(Math.max(parseInt(this.state.pageSize || 25, 10), 15), 100);
        const filterSnap = {
            categoria: this.state.categoria || null,
            sectorCodigo: this.state.sectorCodigo || null,
            grupoCodigo: this.state.grupoCodigo || null,
            estadoVencimiento: this.state.estadoVencimiento || null,
            soloRevision: Boolean(this.state.soloRevision),
            orderBy: this.state.orderBy || 'numero_original',
            ascending: Boolean(this.state.ascending)
        };
        this._unifiedState = {
            reqSeq,
            term: cleanTerm,
            scope,
            pageSize,
            filters: filterSnap,
            unidades: { rows: [], total: 0 },
            titulares: { rows: [], total: 0 },
            fallecidos: { rows: [], total: 0 }
        };

        try {
            const tasks = [];
            if (scope === 'todo' || scope === 'unidad') {
                tasks.push(this._fetchUnifiedGroup('unidades', cleanTerm, pageSize, 0, reqSeq));
            }
            if (scope === 'todo' || scope === 'titular') {
                tasks.push(this._fetchUnifiedGroup('titulares', cleanTerm, pageSize, 0, reqSeq));
            }
            if (scope === 'todo' || scope === 'fallecido') {
                tasks.push(this._fetchUnifiedGroup('fallecidos', cleanTerm, pageSize, 0, reqSeq));
            }
            await Promise.all(tasks);

            if (reqSeq !== this._unifiedReqSeq) return;

            const st = this._unifiedState;
            const totalHits = st.unidades.total + st.titulares.total + st.fallecidos.total;
            const unitFilterDescriptors = this._getActiveFilterDescriptors().filter((f) => f.key !== 'search');
            const filterSuffix = unitFilterDescriptors.length
                ? ` · filtradas por ${unitFilterDescriptors.length} ${unitFilterDescriptors.length === 1 ? 'criterio' : 'criterios'} AND`
                : '';

            if (statusEl) {
                statusEl.textContent = `Búsqueda "${cleanTerm}": ${totalHits.toLocaleString('es-AR')} coincidencias en PostgreSQL (sin acentos ni mayúsculas${filterSuffix})`;
            }

            if (totalHits === 0) {
                const activeSummary = unitFilterDescriptors.length
                    ? `<p class="text-sm text-muted mt-3">Filtros activos: <strong>${this.esc(unitFilterDescriptors.map((f) => f.label).join(' · '))}</strong></p>
                       <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="padronManager.clearFilters()"><i class="fa-solid fa-filter-circle-xmark"></i> Limpiar búsqueda y filtros</button></div>`
                    : `<p class="text-sm text-muted mt-3">Probá con otro apellido, número alfanumérico, teléfono o ampliá el alcance de búsqueda.</p>`;
                container.innerHTML = `<div class="card text-center" style="padding:2.5rem;">
                    <i class="fa-solid fa-magnifying-glass text-muted" style="font-size:2rem; margin-bottom:0.75rem;"></i>
                    <h4>Sin coincidencias para "${this.esc(cleanTerm)}"</h4>
                    ${activeSummary}
                </div>`;
                return;
            }

            this._renderUnifiedResults();
        } catch (err) {
            if (reqSeq !== this._unifiedReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            container.innerHTML = `<div class="card text-center" style="padding:2rem; color:#f87171;">
                <i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(norm.message)}
                <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="padronManager.refreshView()">Reintentar</button></div>
            </div>`;
        }
    }

    async _fetchUnifiedGroup(groupKey, term, limit, offset, reqSeq) {
        const gw = window.supabaseGateway;
        const f = this._unifiedState?.filters || {
            categoria: this.state.categoria || null,
            sectorCodigo: this.state.sectorCodigo || null,
            grupoCodigo: this.state.grupoCodigo || null,
            estadoVencimiento: this.state.estadoVencimiento || null,
            soloRevision: Boolean(this.state.soloRevision),
            orderBy: this.state.orderBy || 'numero_original',
            ascending: Boolean(this.state.ascending)
        };
        const filterKey = `${f.categoria || ''}:${f.sectorCodigo || ''}:${f.grupoCodigo || ''}:${f.estadoVencimiento || ''}:${f.soloRevision}:${f.orderBy}:${f.ascending}`;

        let res;
        if (groupKey === 'unidades') {
            res = await gw.execute(
                (client) => client.rpc('buscar_unidades_unaccent', {
                    p_termino: term,
                    p_categoria: f.categoria,
                    p_sector_codigo: f.sectorCodigo,
                    p_grupo_codigo: f.grupoCodigo,
                    p_estado_vencimiento: f.estadoVencimiento,
                    p_solo_revision: f.soloRevision,
                    p_order_by: f.orderBy,
                    p_ascending: f.ascending,
                    p_limit: limit,
                    p_offset: offset
                }),
                { dedupeKey: `uni:u:${term}:${filterKey}:${limit}:${offset}`, requireAuth: true }
            );
        } else if (groupKey === 'titulares') {
            res = await gw.execute(
                (client) => client.rpc('buscar_titulares_filtrados_unaccent', {
                    p_termino: term,
                    p_categoria: f.categoria,
                    p_sector_codigo: f.sectorCodigo,
                    p_grupo_codigo: f.grupoCodigo,
                    p_estado_vencimiento: f.estadoVencimiento,
                    p_solo_revision: f.soloRevision,
                    p_limit: limit,
                    p_offset: offset
                }),
                { dedupeKey: `uni:t:${term}:${filterKey}:${limit}:${offset}`, requireAuth: true }
            );
        } else {
            res = await gw.execute(
                (client) => client.rpc('buscar_fallecidos_filtrados_unaccent', {
                    p_termino: term,
                    p_categoria: f.categoria,
                    p_sector_codigo: f.sectorCodigo,
                    p_grupo_codigo: f.grupoCodigo,
                    p_estado_vencimiento: f.estadoVencimiento,
                    p_solo_revision: f.soloRevision,
                    p_limit: limit,
                    p_offset: offset
                }),
                { dedupeKey: `uni:f:${term}:${filterKey}:${limit}:${offset}`, requireAuth: true }
            );
        }

        if (reqSeq !== this._unifiedReqSeq) return;

        const rows = res.data || [];
        const bucket = this._unifiedState[groupKey];
        if (offset === 0) {
            bucket.rows = rows;
        } else {
            bucket.rows = bucket.rows.concat(rows);
        }
        if (rows.length > 0) {
            bucket.total = Number(rows[0].total_count || bucket.rows.length);
        } else if (offset === 0) {
            bucket.total = 0;
        }
    }

    async loadMoreUnifiedGroup(groupKey) {
        if (!this._unifiedState) return;
        const st = this._unifiedState;
        const reqSeq = st.reqSeq;
        const bucket = st[groupKey];
        if (!bucket || bucket.rows.length >= bucket.total) return;

        const btn = document.getElementById(`btn-more-${groupKey}`);
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Cargando más...';
        }
        try {
            await this._fetchUnifiedGroup(groupKey, st.term, st.pageSize, bucket.rows.length, reqSeq);
            if (reqSeq !== this._unifiedReqSeq) return;
            this._renderUnifiedResults();
        } catch (err) {
            if (reqSeq !== this._unifiedReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
            if (btn) btn.disabled = false;
        }
    }

    _renderUnifiedResults() {
        const container = document.getElementById('padron-unified-results');
        const st = this._unifiedState;
        if (!container || !st) return;

        let html = '';

        if (st.scope === 'todo' || st.scope === 'unidad') {
            html += this._renderSearchGroup(
                'unidades',
                'Unidades Funerarias coincidentes',
                'fa-monument',
                st.unidades.rows.length,
                st.unidades.total,
                st.unidades.rows.map((u) => {
                    const isNichoSinGrupo = u.categoria_normalizada === 'nicho' && !u.grupo_codigo;
                    const isCoop = u.grupo_codigo === 'G-28';
                    return `
                    <div class="search-result-row">
                        <div>
                            <strong>N° ${this.esc(this.fmtNum(u.numero_original))}</strong>
                            ${this._formatCategoriaBadge(u.categoria_normalizada)}
                            ${this._formatVencimientoBadge(u.estado_vencimiento_calculado)}
                            ${isNichoSinGrupo ? '<span class="tag-status red" style="margin-left:4px;"><i class="fa-solid fa-triangle-exclamation"></i> Sin grupo asignado</span>' : ''}
                            <div class="padron-cell-sub">
                                <code>${this.esc(u.codigo_interno || '')}</code>
                                ${u.sector_nombre ? ` · ${this.esc(u.sector_nombre)}` : ''}
                                ${u.grupo_codigo ? ` · ${this.esc(u.grupo_codigo)}${isCoop ? ' (Cooperativa)' : ''}` : ''}
                                ${u.calle_original ? ` · Calle ${this.esc(u.calle_original)}` : ''}
                                · ${u.fallecidos_activos ?? 0} alojados
                            </div>
                        </div>
                        <div style="display:flex; gap:0.35rem; flex-wrap:wrap; justify-content:flex-end;">
                            ${isNichoSinGrupo && this.isAdmin() ? `<button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.unidad_id)}')">
                                <i class="fa-solid fa-layer-group"></i> Asignar grupo
                            </button>` : ''}
                            <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(u.unidad_id)}')">
                                <i class="fa-solid fa-eye"></i> Ver Ficha
                            </button>
                        </div>
                    </div>
                `;
                }).join('')
            );
        }

        if (st.scope === 'todo' || st.scope === 'titular') {
            html += this._renderSearchGroup(
                'titulares',
                'Titulares y Responsables coincidentes',
                'fa-user-tie',
                st.titulares.rows.length,
                st.titulares.total,
                st.titulares.rows.map((t) => {
                    const rels = Array.isArray(t.unidades_json) ? t.unidades_json : [];
                    const unitButtons = rels.map((rel) => `
                        <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(rel.unidad_id)}')">
                            <i class="fa-solid fa-arrow-up-right-from-square"></i> ${this.esc(this._formatCategoriaShort(rel.categoria_normalizada))} ${this.esc(this.fmtNum(rel.numero_original))}${rel.es_vigente ? '' : ' (Hist.)'}
                        </button>
                    `).join('');

                    return `<div class="search-result-row">
                        <div>
                            <strong>${this.esc(t.nombre_completo)}</strong>
                            <div class="padron-cell-sub">
                                ${t.telefono_principal || t.telefono_original ? `<i class="fa-solid fa-phone"></i> ${this.esc(t.telefono_principal || t.telefono_original)} · ` : ''}
                                ${t.direccion ? `<i class="fa-solid fa-location-dot"></i> ${this.esc(t.direccion)}` : 'Sin dirección'}
                                ${t.dni_cuit ? ` · DNI/CUIT: ${this.esc(t.dni_cuit)}` : ''}
                            </div>
                        </div>
                        <div style="display:flex; gap:0.4rem; flex-wrap:wrap; justify-content:flex-end;">
                            ${unitButtons || '<span class="text-muted text-sm">Sin unidad vinculada</span>'}
                        </div>
                    </div>`;
                }).join('')
            );
        }

        if (st.scope === 'todo' || st.scope === 'fallecido') {
            html += this._renderSearchGroup(
                'fallecidos',
                'Fallecidos coincidentes',
                'fa-person-praying',
                st.fallecidos.rows.length,
                st.fallecidos.total,
                st.fallecidos.rows.map((f) => {
                    const ocus = Array.isArray(f.ocupaciones_json) ? f.ocupaciones_json : [];
                    const unitButtons = ocus.map((o) => `
                        <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(o.unidad_id)}')">
                            <i class="fa-solid fa-location-crosshairs"></i> ${this.esc(this._formatCategoriaShort(o.categoria_normalizada))} ${this.esc(this.fmtNum(o.numero_original))}${o.activa ? '' : ' (Hist.)'}
                        </button>
                    `).join('');

                    return `<div class="search-result-row">
                        <div>
                            <strong>${this.esc(f.nombre_completo)}</strong>
                            <div class="padron-cell-sub">
                                ${f.texto_original_celda && f.texto_original_celda !== f.nombre_completo ? `Texto origen: "${this.esc(f.texto_original_celda)}" · ` : ''}
                                ${f.dni ? `DNI: ${this.esc(f.dni)} · ` : ''}
                                ${ocus.some((o) => o.activa) ? 'Ubicación activa registrada' : 'Sin ocupación activa'}
                            </div>
                        </div>
                        <div style="display:flex; gap:0.4rem; flex-wrap:wrap; justify-content:flex-end;">
                            <button type="button" class="btn btn-secondary btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(f.id)}')" title="Abrir ficha individual del fallecido">
                                <i class="fa-solid fa-person-praying"></i> Ficha Fallecido
                            </button>
                            ${unitButtons || '<span class="text-muted text-sm">Sin unidad asociada</span>'}
                        </div>
                    </div>`;
                }).join('')
            );
        }

        container.innerHTML = html;
    }

    _renderSearchGroup(groupKey, title, icon, shownCount, totalCount, rowsHtml) {
        const remaining = Math.max(0, totalCount - shownCount);
        const footerHtml = remaining > 0
            ? `<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-top:0.75rem; padding-top:0.65rem; border-top:1px solid var(--border-color);">
                    <small class="text-muted">Mostrando <strong>${shownCount.toLocaleString('es-AR')}</strong> de <strong>${totalCount.toLocaleString('es-AR')}</strong> coincidencias (${remaining.toLocaleString('es-AR')} más disponibles en PostgreSQL).</small>
                    <button type="button" id="btn-more-${this.esc(groupKey)}" class="btn btn-secondary btn-sm" onclick="padronManager.loadMoreUnifiedGroup('${this.esc(groupKey)}')">
                        <i class="fa-solid fa-angles-down"></i> Cargar más resultados
                    </button>
               </div>`
            : '';

        return `<div class="card" style="margin-bottom:1rem;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:0.85rem; gap:0.5rem; flex-wrap:wrap;">
                <h3 style="margin:0; font-size:1.02rem;"><i class="fa-solid ${icon}" style="color:#0284c7; margin-right:6px;"></i> ${this.esc(title)}</h3>
                <span class="tag-status blue">${totalCount > shownCount ? `${shownCount.toLocaleString('es-AR')} / ${totalCount.toLocaleString('es-AR')}` : `${totalCount.toLocaleString('es-AR')} encontradas`}</span>
            </div>
            ${rowsHtml || '<p class="text-sm text-muted">Sin coincidencias en esta categoría con los criterios activos.</p>'}
            ${footerHtml}
        </div>`;
    }

    /* ======================================================================
       FICHA INTEGRAL DE UNIDAD FUNERARIA (CARGA BAJO DEMANDA + AUDITORÍA E INCONSISTENCIAS)
       ====================================================================== */
    scrollDetailTo(sectionId) {
        const el = document.getElementById(sectionId);
        if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
    }

    _formatTablaAuditoria(tabla) {
        const map = {
            unidades_funerarias: 'Unidad funeraria',
            unidad_titulares: 'Titularidad',
            titulares: 'Titular',
            ocupaciones_fallecidos: 'Ocupación',
            fallecidos: 'Fallecido',
            concesiones_alquileres: 'Concesión',
            concesiones_renovaciones: 'Renovación',
            movimientos_fallecidos: 'Movimiento'
        };
        return map[tabla] || tabla || 'Registro';
    }

    async openUnitDetail(unidadId) {
        if (!unidadId) return;
        const reqSeq = ++this._detailReqSeq;
        const bodyEl = document.getElementById('unidad-detalle-body');
        const titleEl = document.getElementById('unidad-detalle-title');
        const actionsEl = document.getElementById('unidad-detalle-header-actions');

        if (titleEl) titleEl.innerHTML = '<i class="fa-solid fa-monument"></i> Cargando ficha...';
        if (actionsEl) actionsEl.innerHTML = '';
        if (bodyEl) {
            bodyEl.innerHTML = '<div class="text-center" style="padding:2.5rem;"><i class="fa-solid fa-spinner fa-spin"></i> Consultando ficha completa en PostgreSQL...</div>';
        }
        window.ui?.openModal('modal-unidad-detalle');

        try {
            const gw = window.supabaseGateway;
            const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
            const canAud = Boolean(window.auth && window.auth.canViewAudit());

            // 1. Cargar la unidad principal (si falla, no es posible renderizar la ficha)
            const uRes = await gw.execute(
                (client) => client
                    .from('unidades_funerarias')
                    .select('*, sector:sectores(id, codigo, nombre), grupo:grupos_galerias(id, codigo, numero_grupo, nombre, planta_nivel)')
                    .eq('id', unidadId)
                    .single(),
                { dedupeKey: `detail:u:${unidadId}`, requireAuth: true }
            );
            if (reqSeq !== this._detailReqSeq) return;
            const u = uRes.data;
            if (!u) {
                throw new Error('No se encontró la unidad funeraria solicitada.');
            }

            // 2. Cargar secciones relacionadas con aislamiento de errores por sección (Promise.allSettled)
            const [tSettled, oSettled, cSettled, incIdSettled, incOrigSettled, normSettled, relHistSettled, fotosDirSettled] = await Promise.allSettled([
                gw.execute(
                    (client) => client
                        .from('unidad_titulares')
                        .select('*, titular:titulares(*)')
                        .eq('unidad_id', unidadId)
                        .order('es_vigente', { ascending: false })
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `detail:t:${unidadId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('ocupaciones_fallecidos')
                        .select('*, fallecido:fallecidos(*)')
                        .eq('unidad_id', unidadId)
                        .order('activa', { ascending: false })
                        .order('posicion_orden', { ascending: true }),
                    { dedupeKey: `detail:o:${unidadId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('concesiones_alquileres')
                        .select('*')
                        .eq('unidad_id', unidadId)
                        .order('es_vigente', { ascending: false })
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `detail:c:${unidadId}`, requireAuth: true }
                ),
                canInc
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_fila, origen_columna, valor_original, descripcion, estado_revision, created_at')
                            .eq('registro_destino_id', unidadId)
                            .limit(50),
                        { dedupeKey: `detail:inc_id:${unidadId}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] }),
                canInc && u.origen_planilla && u.origen_fila !== null && u.origen_fila !== undefined
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_fila, origen_columna, valor_original, descripcion, estado_revision, created_at')
                            .eq('origen_planilla', u.origen_planilla)
                            .eq('origen_fila', u.origen_fila)
                            .limit(50),
                        { dedupeKey: `detail:inc_row:${u.origen_planilla}:${u.origen_fila}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] }),
                gw.execute(
                    (client) => client.rpc('obtener_normativa_unidad', { p_unidad_id: unidadId }),
                    { dedupeKey: `detail:norm:${unidadId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('relevamiento_historico')
                        .select('id, sector_codigo, id_historico, denominacion_original, familia_titular_historico, estado_conservacion_normalizado, observaciones, requiere_revision, vinculo_unidad_verificado')
                        .eq('unidad_funeraria_id', unidadId)
                        .eq('vinculo_unidad_verificado', true)
                        .order('sector_codigo', { ascending: true })
                        .order('id_historico', { ascending: true }),
                    { dedupeKey: `detail:relhist:${unidadId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('fotografias')
                        .select('*')
                        .eq('unidad_funeraria_id', unidadId)
                        .in('estado_archivo', ['disponible', 'duplicado_contenido_en_revision'])
                        .order('es_principal', { ascending: false })
                        .order('orden', { ascending: true }),
                    { dedupeKey: `detail:fotosdir:${unidadId}`, requireAuth: true }
                )
            ]);

            if (reqSeq !== this._detailReqSeq) return;

            const errors = {
                titulares: null,
                ocupaciones: null,
                concesiones: null,
                fotosHistorico: null,
                inconsistencias: null,
                auditoria: null
            };

            const titulares = tSettled.status === 'fulfilled'
                ? (tSettled.value?.data || [])
                : ((errors.titulares = gw.normalizeError(tSettled.reason).message), []);

            const ocupaciones = oSettled.status === 'fulfilled'
                ? (oSettled.value?.data || [])
                : ((errors.ocupaciones = gw.normalizeError(oSettled.reason).message), []);

            const concesiones = cSettled.status === 'fulfilled'
                ? (cSettled.value?.data || [])
                : ((errors.concesiones = gw.normalizeError(cSettled.reason).message), []);

            const normRows = normSettled.status === 'fulfilled' ? (normSettled.value?.data || []) : [];
            const normativa = Array.isArray(normRows) ? (normRows[0] || null) : normRows;

            const relevamientos = relHistSettled.status === 'fulfilled'
                ? (relHistSettled.value?.data || [])
                : ((errors.fotosHistorico = gw.normalizeError(relHistSettled.reason).message), []);

            const fotosDirectas = fotosDirSettled.status === 'fulfilled'
                ? (fotosDirSettled.value?.data || [])
                : ((errors.fotosHistorico = errors.fotosHistorico || gw.normalizeError(fotosDirSettled.reason).message), []);

            // Si existen fichas históricas verificadas vinculadas, traer también sus fotografías activas
            let fotosHistoricas = [];
            if (relevamientos.length) {
                const rIds = relevamientos.map((r) => r.id);
                try {
                    const fhRes = await gw.execute(
                        (client) => client
                            .from('fotografias')
                            .select('*')
                            .in('relevamiento_historico_id', rIds)
                            .in('estado_archivo', ['disponible', 'duplicado_contenido_en_revision'])
                            .order('es_principal', { ascending: false })
                            .order('orden', { ascending: true }),
                        { dedupeKey: `detail:fotoshist:${unidadId}:${rIds.length}`, requireAuth: true }
                    );
                    if (reqSeq !== this._detailReqSeq) return;
                    fotosHistoricas = fhRes.data || [];
                } catch (fhErr) {
                    if (reqSeq !== this._detailReqSeq) return;
                    errors.fotosHistorico = errors.fotosHistorico || gw.normalizeError(fhErr).message;
                }
            }

            const relevById = new Map(relevamientos.map((r) => [r.id, r]));
            const seenFotoIds = new Set();
            const fotografias = [];
            [...fotosDirectas, ...fotosHistoricas].forEach((f) => {
                if (!f || !f.id || seenFotoIds.has(f.id)) return;
                seenFotoIds.add(f.id);
                const rRef = f.relevamiento_historico_id ? relevById.get(f.relevamiento_historico_id) : null;
                fotografias.push({
                    ...f,
                    _origenLabel: rRef ? `Histórico ${rRef.sector_codigo} / ${rRef.id_historico}` : 'Fotografía directa de la unidad'
                });
            });

            // Combinar inconsistencias ETL por registro_destino_id y por (origen_planilla, origen_fila) sin duplicados
            const inconsistencias = [];
            if (canInc) {
                const incErrMsgs = [];
                const seenInc = new Set();
                [incIdSettled, incOrigSettled].forEach((res) => {
                    if (res.status === 'fulfilled') {
                        (res.value?.data || []).forEach((row) => {
                            if (!seenInc.has(row.id)) {
                                seenInc.add(row.id);
                                inconsistencias.push(row);
                            }
                        });
                    } else {
                        incErrMsgs.push(gw.normalizeError(res.reason).message);
                    }
                });
                if (incErrMsgs.length) {
                    errors.inconsistencias = incErrMsgs[0];
                }
            }

            // 3. Cargar historial completo de auditoría (unidad + titularidades + titulares + ocupaciones + fallecidos + concesiones + histórico/fotos)
            let auditoria = [];
            let auditoriaTotal = 0;
            if (canAud) {
                const relatedIds = new Set([String(unidadId)]);
                titulares.forEach((rel) => {
                    if (rel.id) relatedIds.add(String(rel.id));
                    if (rel.titular_id) relatedIds.add(String(rel.titular_id));
                });
                ocupaciones.forEach((o) => {
                    if (o.id) relatedIds.add(String(o.id));
                    if (o.fallecido_id) relatedIds.add(String(o.fallecido_id));
                });
                concesiones.forEach((c) => {
                    if (c.id) relatedIds.add(String(c.id));
                });
                relevamientos.forEach((r) => {
                    if (r.id) relatedIds.add(String(r.id));
                });
                fotografias.forEach((f) => {
                    if (f.id) relatedIds.add(String(f.id));
                });

                const idArray = Array.from(relatedIds);
                const audTables = [
                    'unidades_funerarias',
                    'unidad_titulares',
                    'titulares',
                    'ocupaciones_fallecidos',
                    'fallecidos',
                    'concesiones_alquileres',
                    'relevamiento_historico',
                    'fotografias'
                ];

                try {
                    const audRes = await gw.execute(
                        (client) => client
                            .from('auditoria_operaciones')
                            .select('id, fecha_hora, usuario_email, usuario_rol, tabla_afectada, operacion, registro_id, campos_modificados', { count: 'exact' })
                            .in('tabla_afectada', audTables)
                            .in('registro_id', idArray)
                            .order('fecha_hora', { ascending: false })
                            .limit(40),
                        { dedupeKey: `detail:aud_rel:${unidadId}:${idArray.length}`, requireAuth: true }
                    );
                    if (reqSeq !== this._detailReqSeq) return;
                    auditoria = audRes.data || [];
                    auditoriaTotal = typeof audRes.count === 'number' ? audRes.count : auditoria.length;
                } catch (audErr) {
                    if (reqSeq !== this._detailReqSeq) return;
                    errors.auditoria = gw.normalizeError(audErr).message;
                }
            }

            this.activeDetail = {
                unidad: u,
                titulares,
                ocupaciones,
                concesiones,
                normativa,
                relevamientos,
                fotografias,
                inconsistencias,
                auditoria,
                auditoriaTotal,
                errors
            };
            this._renderUnitDetailModal();

            // Hidratar miniaturas WebP de la ficha de unidad si existen fotografías asociadas
            if (fotografias.length && bodyEl && window.historicoManager) {
                await window.historicoManager.hydrateThumbnails(
                    bodyEl,
                    fotografias.map((f) => f.storage_path_miniatura || f.storage_path_original).filter(Boolean)
                );
            }
        } catch (err) {
            if (reqSeq !== this._detailReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (bodyEl) {
                bodyEl.innerHTML = `<div class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Error al cargar la ficha: ${this.esc(norm.message)}
                    <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(unidadId)}')">Reintentar</button></div>
                </div>`;
            }
        }
    }

    _renderUnitDetailModal() {
        const d = this.activeDetail;
        if (!d || !d.unidad) return;
        const u = d.unidad;
        const errs = d.errors || {};
        const writable = this.canWrite();
        const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
        const canAud = Boolean(window.auth && window.auth.canViewAudit());

        const titleEl = document.getElementById('unidad-detalle-title');
        const actionsEl = document.getElementById('unidad-detalle-header-actions');
        const bodyEl = document.getElementById('unidad-detalle-body');

        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-monument" style="color:#0284c7;"></i> ${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}`;
        }
        if (actionsEl) {
            const isAdmin = this.isAdmin();
            const isNicho = u.categoria_normalizada === 'nicho';
            const hasGrupo = Boolean(u.grupo && u.grupo.id);
            const groupBtnHtml = (isAdmin && isNicho)
                ? `<button type="button" id="btn-unit-header-assign-group" class="btn ${hasGrupo ? 'btn-outline' : 'btn-primary'} btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.id)}')" title="${hasGrupo ? 'Editar el grupo físico asignado a este nicho (no altera concesiones perpetuas históricas)' : 'Asignar el grupo físico real de este nicho'}">
                        <i class="fa-solid ${hasGrupo ? 'fa-pen-to-square' : 'fa-layer-group'}"></i> ${hasGrupo ? 'Editar grupo' : 'Asignar grupo'}
                   </button>`
                : '';
            actionsEl.innerHTML = writable
                ? `${groupBtnHtml}
                   <button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openEditUnitModal('${this.esc(u.id)}')">
                        <i class="fa-solid fa-pen"></i> Editar Unidad
                   </button>`
                : '<span class="tag-status gray">Solo lectura</span>';
        }

        const vigentesTit = d.titulares.filter((x) => x.es_vigente);
        const historicosTit = d.titulares.filter((x) => !x.es_vigente);
        const activosFal = d.ocupaciones.filter((x) => x.activa);
        const historicosFal = d.ocupaciones.filter((x) => !x.activa);
        const concesionVig = d.concesiones.find((x) => x.es_vigente) || d.concesiones[0];
        const historicasConc = d.concesiones.filter((x) => concesionVig ? x.id !== concesionVig.id : true);

        const renderSectionError = (sectionLabel, errMsg) => `
            <div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> <strong>Error al cargar ${this.esc(sectionLabel)}:</strong> ${this.esc(errMsg)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(u.id)}')">Reintentar</button>
            </div>
        `;

        const renderTitularCard = (rel, isCurrent) => {
            const t = rel.titular || {};
            return `<div class="detail-subcard">
                <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:0.5rem; flex-wrap:wrap;">
                    <div>
                        <strong>${this.esc(t.nombre_completo || 'Sin nombre')}</strong>
                        <span class="tag-status ${isCurrent ? 'green' : 'gray'}" style="margin-left:6px;">${this.esc(this._formatRolTitularidad(rel.rol_titularidad))}</span>
                    </div>
                    ${writable ? `<div style="display:flex; gap:0.4rem;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openEditTitularModal('${this.esc(t.id)}')">
                            <i class="fa-solid fa-user-pen"></i> Editar datos
                        </button>
                        ${isCurrent ? `<button type="button" class="btn btn-outline btn-sm" style="color:#f59e0b; border-color:rgba(245,158,11,0.4);" onclick="padronManager.openCloseTitularidadModal('${this.esc(rel.id)}', '${this.esc(t.nombre_completo || '')}')">
                            <i class="fa-solid fa-clock-rotate-left"></i> Cerrar vigencia
                        </button>` : ''}
                    </div>` : ''}
                </div>
                <div class="detail-meta-grid">
                    <div><span>Teléfono:</span> ${this.esc(t.telefono_principal || t.telefono_original || '—')}${t.telefono_secundario ? ` / ${this.esc(t.telefono_secundario)}` : ''}</div>
                    <div><span>Dirección:</span> ${this.esc(t.direccion || '—')}${t.codigo_postal ? ` (CP ${this.esc(t.codigo_postal)})` : ''}</div>
                    <div><span>DNI / CUIT:</span> ${this.esc(t.dni_cuit || '—')}</div>
                    <div><span>Email:</span> ${this.esc(t.email || '—')}</div>
                    ${rel.fecha_inicio ? `<div><span>Inicio vigencia:</span> ${this.esc(this._formatDate(rel.fecha_inicio))}</div>` : ''}
                    ${!isCurrent ? `<div><span>Fin vigencia:</span> ${this.esc(this._formatDate(rel.fecha_fin) || '—')} (${this.esc(rel.motivo_cambio || 'Sin motivo')})</div>` : ''}
                    ${t.observaciones ? `<div style="grid-column:1/-1;"><span>Observaciones:</span> ${this.esc(t.observaciones)}</div>` : ''}
                </div>
            </div>`;
        };

        const renderSummaryBar = () => {
            const incCount = (d.inconsistencias || []).length;
            const audCount = d.auditoriaTotal || (d.auditoria || []).length;
            const pills = [
                `<button type="button" class="detail-summary-pill ${errs.titulares ? 'err' : ''}" onclick="padronManager.scrollDetailTo('detail-section-titulares')">
                    <i class="fa-solid fa-users"></i> Titulares: ${errs.titulares ? 'Error' : `${vigentesTit.length} vig. · ${historicosTit.length} hist.`}
                </button>`,
                `<button type="button" class="detail-summary-pill ${errs.ocupaciones ? 'err' : ''}" onclick="padronManager.scrollDetailTo('detail-section-fallecidos')">
                    <i class="fa-solid fa-box-archive"></i> Fallecidos: ${errs.ocupaciones ? 'Error' : `${activosFal.length} act. · ${historicosFal.length} hist.`}
                </button>`,
                `<button type="button" class="detail-summary-pill ${errs.concesiones ? 'err' : ''}" onclick="padronManager.scrollDetailTo('detail-section-concesiones')">
                    <i class="fa-solid fa-file-contract"></i> Concesión: ${errs.concesiones ? 'Error' : `${d.concesiones.length} reg.`}
                </button>`,
                `<button type="button" class="detail-summary-pill ${errs.fotosHistorico ? 'err' : ((d.fotografias || []).length || (d.relevamientos || []).length ? 'ok' : '')}" onclick="padronManager.scrollDetailTo('detail-section-fotos-historico')">
                    <i class="fa-regular fa-images"></i> Fotos/Histórico: ${errs.fotosHistorico ? 'Error' : `${(d.fotografias || []).length} fotos · ${(d.relevamientos || []).length} fichas`}
                </button>`
            ];
            if (canInc) {
                const incCls = errs.inconsistencias ? 'err' : (incCount > 0 ? 'warn' : 'ok');
                pills.push(`<button type="button" class="detail-summary-pill ${incCls}" onclick="padronManager.scrollDetailTo('detail-section-inconsistencias')">
                    <i class="fa-solid fa-list-check"></i> Inconsistencias ETL: ${errs.inconsistencias ? 'Error' : incCount}
                </button>`);
            }
            if (canAud) {
                const audCls = errs.auditoria ? 'err' : (audCount > 0 ? 'ok' : '');
                pills.push(`<button type="button" class="detail-summary-pill ${audCls}" onclick="padronManager.scrollDetailTo('detail-section-auditoria')">
                    <i class="fa-solid fa-file-shield"></i> Auditoría: ${errs.auditoria ? 'Error' : `${audCount} eventos`}
                </button>`);
            }
            return `<div class="detail-summary-bar" id="detail-summary-bar">${pills.join('')}</div>`;
        };

        const renderInconsistenciasSection = () => {
            if (!canInc) return '';
            const items = d.inconsistencias || [];
            const headerCount = errs.inconsistencias ? 'Error' : items.length;
            let contentHtml = '';
            if (errs.inconsistencias) {
                contentHtml = renderSectionError('inconsistencias ETL', errs.inconsistencias);
            } else if (items.length) {
                contentHtml = `<div class="detail-list">${items.map((inc) => `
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
                `).join('')}</div>`;
            } else {
                contentHtml = '<div class="detail-history-box"><i class="fa-solid fa-circle-check" style="color:#10b981; margin-right:5px;"></i> Consulta completada sin errores: esta unidad no tiene inconsistencias ETL registradas en <code>importaciones_inconsistencias</code>.</div>';
            }

            return `
                <!-- 5. INCONSISTENCIAS ETL ASOCIADAS (OPERADOR / ADMINISTRADOR) -->
                <div class="detail-section" id="detail-section-inconsistencias">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-list-check" style="color:#f59e0b;"></i> Inconsistencias ETL Asociadas (${headerCount})</h4>
                        <span class="text-sm text-muted">Vinculadas por ID o planilla/fila origen · Gestión integral en Etapa 4.7</span>
                    </div>
                    ${contentHtml}
                </div>
            `;
        };

        const renderAuditoriaSection = () => {
            if (!canAud) return '';
            const items = d.auditoria || [];
            const totalAud = d.auditoriaTotal || items.length;
            const headerCount = errs.auditoria ? 'Error' : totalAud;
            let contentHtml = '';
            if (errs.auditoria) {
                contentHtml = renderSectionError('auditoría de modificaciones', errs.auditoria);
            } else if (items.length) {
                const truncatedNote = totalAud > items.length
                    ? `<p class="text-sm text-muted" style="margin-bottom:0.6rem;">Mostrando los ${items.length} eventos más recientes de ${totalAud.toLocaleString('es-AR')} registrados para esta unidad y sus registros relacionados.</p>`
                    : '';
                contentHtml = `${truncatedNote}<div class="detail-list">${items.map((ev) => {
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
                }).join('')}</div>`;
            } else {
                contentHtml = '<div class="detail-history-box">Consulta completada sin errores: no existen eventos registrados en <code>auditoria_operaciones</code> para esta unidad ni sus registros vinculados.</div>';
            }

            return `
                <!-- 6. HISTORIAL DE MODIFICACIONES Y AUDITORÍA (SOLO ADMINISTRADOR) -->
                <div class="detail-section" id="detail-section-auditoria">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-file-shield" style="color:#10b981;"></i> Historial de Modificaciones y Auditoría (${headerCount})</h4>
                        <span class="text-sm text-muted">Unidad, titulares, ocupaciones y concesiones · Solo Admin (RLS inmutable)</span>
                    </div>
                    ${contentHtml}
                </div>
            `;
        };

        if (bodyEl) {
            bodyEl.innerHTML = `
                ${renderSummaryBar()}

                <!-- 1. IDENTIFICACIÓN Y UBICACIÓN -->
                ${(() => {
                    const isAdmin = this.isAdmin();
                    const isNicho = u.categoria_normalizada === 'nicho';
                    const hasGrupo = Boolean(u.grupo && u.grupo.id);
                    const esCoopGrp = Boolean(u.grupo && u.grupo.codigo === 'G-28');
                    let grupoHighlightHtml = '';

                    if (!isNicho) {
                        grupoHighlightHtml = `
                            <div class="grupo-field-highlight na" id="detail-grupo-box">
                                <div>
                                    <span class="text-sm text-muted">Grupo / Galería:</span>
                                    <strong style="margin-left:6px;">No corresponde</strong>
                                    <span class="tag-status green" style="margin-left:6px;">Categoría perpetua</span>
                                    <div class="padron-cell-sub" style="margin-top:2px;">La categoría <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))}</strong> no pertenece a galerías de nichos con grupo asignado.</div>
                                </div>
                            </div>
                        `;
                    } else if (!hasGrupo) {
                        grupoHighlightHtml = `
                            <div class="grupo-field-highlight missing" id="detail-grupo-box">
                                <div style="flex:1; min-width:240px;">
                                    <div>
                                        <span class="text-sm text-muted">Grupo / Galería:</span>
                                        <strong style="margin-left:6px; color:#dc2626;"><i class="fa-solid fa-triangle-exclamation"></i> Sin grupo asignado</strong>
                                        ${u.grupo_original ? `<span class="text-sm text-muted" style="margin-left:6px;">(dato original planilla: <code>${this.esc(u.grupo_original)}</code>)</span>` : ''}
                                    </div>
                                    <div class="text-sm" style="margin-top:4px; color:var(--text-main);">
                                        <strong>Advertencia:</strong> debe asignarse el grupo físico correspondiente a este nicho para determinar su encuadre normativo (Ord. N.º 2699/25 Art. 41) y habilitar las operaciones ordinarias de alquiler municipal.
                                    </div>
                                </div>
                                <div>
                                    ${isAdmin
                                        ? `<button type="button" id="btn-unit-assign-group" class="btn btn-primary btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.id)}')" title="Asignar grupo físico desde el catálogo oficial de Supabase">
                                                <i class="fa-solid fa-layer-group"></i> Asignar grupo
                                           </button>`
                                        : '<span class="tag-status gray" title="Solo el Administrador puede asignar o corregir grupos">Asignación reservada a Administrador</span>'}
                                </div>
                            </div>
                        `;
                    } else {
                        grupoHighlightHtml = `
                            <div class="grupo-field-highlight ${esCoopGrp ? 'coop' : ''}" id="detail-grupo-box">
                                <div style="flex:1; min-width:240px;">
                                    <span class="text-sm text-muted">Grupo / Galería:</span>
                                    <strong style="margin-left:6px;">${this.esc(u.grupo.codigo)} (${this.esc(u.grupo.nombre)})</strong>
                                    ${esCoopGrp ? '<span class="tag-status teal" style="margin-left:6px;">Cooperativa — No sujeto a alquiler municipal</span>' : ''}
                                </div>
                                <div>
                                    ${isAdmin
                                        ? `<button type="button" id="btn-unit-assign-group" class="btn btn-outline btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.id)}')" title="Corregir el grupo físico asignado a este nicho (operación auditada)">
                                                <i class="fa-solid fa-pen-to-square"></i> Editar grupo
                                           </button>`
                                        : '<span class="text-sm text-muted">Solo lectura</span>'}
                                </div>
                            </div>
                        `;
                    }

                    return `<div class="detail-section" id="detail-section-identificacion">
                        <div class="detail-section-header">
                            <h4><i class="fa-solid fa-location-dot" style="color:#0284c7;"></i> Identificación, Ubicación y Capacidad</h4>
                            <div style="display:flex; align-items:center; gap:0.45rem; flex-wrap:wrap;">
                                ${u.requiere_revision ? '<span class="tag-status yellow"><i class="fa-solid fa-flag"></i> Requiere revisión</span>' : ''}
                            </div>
                        </div>
                        <div class="detail-meta-grid">
                            <div><span>Categoría de unidad:</span> ${this._formatCategoriaBadge(u.categoria_normalizada)}</div>
                            <div><span>Número de unidad:</span> <strong>${this.esc(this.fmtNum(u.numero_original))}</strong></div>
                            <div><span>Código identificador:</span> <code>${this.esc(u.codigo_interno || '—')}</code></div>
                            <div><span>Sector:</span> <strong>${this.esc(u.sector?.nombre || 'Sin asignar')}</strong></div>
                            ${grupoHighlightHtml}
                            <div><span>Categoría original:</span> ${this.esc(u.categoria_original || '—')}</div>
                            <div><span>Zona original:</span> ${this.esc(u.zona_original || '—')}</div>
                            <div><span>Calle / Fila / Planta:</span> ${this.esc([u.calle_original && `Calle ${u.calle_original}`, u.fila_original && `Fila ${u.fila_original}`, u.nivel_planta].filter(Boolean).join(' · ') || '—')}</div>
                            <div><span>Estado disponibilidad:</span> <strong>${this.esc(this._formatDisponibilidadLabel(u.estado_disponibilidad))}</strong></div>
                            <div><span>Capacidad física:</span> ${u.capacidad_fisica !== null && u.capacidad_fisica !== undefined ? `${u.capacidad_fisica} (${u.capacidad_verificada ? 'verificada' : 'sin verificar'})` : 'No definida'} · <strong>${activosFal.length}</strong> fallecidos alojados</div>
                            ${u.dato_col_extra_original ? `<div style="grid-column:1/-1;"><span>Columna Concesiones (original):</span> ${this.esc(u.dato_col_extra_original)}</div>` : ''}
                            ${u.observaciones ? `<div style="grid-column:1/-1;"><span>Observaciones:</span> ${this.esc(u.observaciones)}</div>` : ''}
                            <div style="grid-column:1/-1; font-size:0.78rem; color:var(--text-muted);">
                                <span>Trazabilidad de origen:</span> ${this.esc(u.origen_planilla ? `${u.origen_planilla} · Hoja ${u.origen_hoja || '—'} · Fila ${u.origen_fila || '—'}` : 'Alta directa en Supabase')}
                            </div>
                        </div>
                    </div>`;
                })()}

                <!-- 2. TITULARES Y RESPONSABLES -->
                <div class="detail-section" id="detail-section-titulares">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-users" style="color:#10b981;"></i> Titulares y Responsables (${errs.titulares ? 'Error' : `${vigentesTit.length} vigentes · ${historicosTit.length} históricos`})</h4>
                        ${writable ? `<button type="button" class="btn btn-secondary btn-sm" onclick="padronManager.openLinkTitularModal('${this.esc(u.id)}')">
                            <i class="fa-solid fa-user-plus"></i> Vincular / Nuevo Titular
                        </button>` : ''}
                    </div>
                    ${errs.titulares
                        ? renderSectionError('titulares', errs.titulares)
                        : `${vigentesTit.length
                            ? vigentesTit.map((r) => renderTitularCard(r, true)).join('')
                            : '<p class="text-sm text-muted">No hay titulares vigentes asociados a esta unidad.</p>'}
                        ${historicosTit.length
                            ? `<details class="mt-3" open>
                                    <summary class="text-sm" style="cursor:pointer; font-weight:600;">Historial de titularidad anterior (${historicosTit.length})</summary>
                                    <div style="margin-top:0.65rem;">${historicosTit.map((r) => renderTitularCard(r, false)).join('')}</div>
                               </details>`
                            : '<div class="detail-history-box"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px;"></i> <strong>Historial de titularidad anterior (0):</strong> sin cambios ni cierres previos registrados; solo consta la titularidad vigente actual.</div>'}`}
                </div>

                <!-- 3. FALLECIDOS ALOJADOS (INTEGRACIÓN ETAPA 4.3) -->
                <div class="detail-section" id="detail-section-fallecidos">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-box-archive" style="color:#f59e0b;"></i> Fallecidos Alojados (${errs.ocupaciones ? 'Error' : `${activosFal.length} actuales · ${historicosFal.length} históricos`})</h4>
                        ${writable ? `<button type="button" class="btn btn-secondary btn-sm" onclick="fallecidosManager.openCreateFallecidoModal('${this.esc(u.id)}')">
                            <i class="fa-solid fa-user-plus"></i> Inhumar / Ingresar Fallecido
                        </button>` : '<span class="text-sm text-muted">Solo lectura</span>'}
                    </div>
                    ${errs.ocupaciones
                        ? renderSectionError('fallecidos y ocupaciones', errs.ocupaciones)
                        : `${activosFal.length
                            ? `<div class="detail-list">${activosFal.map((o, idx) => {
                                const f = o.fallecido || {};
                                const fid = f.id || o.fallecido_id;
                                return `<div class="detail-list-item">
                                    <div>
                                        <strong>${idx + 1}. ${this.esc(f.nombre_completo || 'Sin nombre')}</strong>
                                        ${f.texto_original_celda && f.texto_original_celda !== f.nombre_completo ? `<div class="padron-cell-sub">Texto original celda: "${this.esc(f.texto_original_celda)}"</div>` : ''}
                                        <div class="padron-cell-sub">
                                            ${f.dni ? `DNI ${this.esc(f.dni)} · ` : ''}
                                            ${o.fecha_ingreso ? `Ingreso: ${this.esc(this._formatDate(o.fecha_ingreso))}` : (o.fecha_ingreso_original || 'Fecha ingreso s/d')}
                                        </div>
                                    </div>
                                    <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
                                        ${fid ? `<button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(fid)}')" title="Abrir ficha individual del fallecido">
                                            <i class="fa-solid fa-eye"></i> Ficha
                                        </button>` : ''}
                                        ${writable && fid ? `<button type="button" class="btn btn-primary btn-sm" onclick="fallecidosManager.openMovementModal('${this.esc(fid)}')" title="Registrar traslado, exhumación o reducción">
                                            <i class="fa-solid fa-right-left"></i> Mover
                                        </button>` : ''}
                                    </div>
                                </div>`;
                            }).join('')}</div>`
                            : '<p class="text-sm text-muted">Sin fallecidos registrados actualmente en esta unidad.</p>'}
                        ${historicosFal.length
                            ? `<details class="mt-3" open>
                                    <summary class="text-sm" style="cursor:pointer; font-weight:600;">Ocupaciones históricas anteriores (${historicosFal.length})</summary>
                                    <div class="detail-list" style="margin-top:0.5rem;">${historicosFal.map((o) => {
                                        const fid = o.fallecido?.id || o.fallecido_id;
                                        return `<div class="detail-list-item">
                                            <div>
                                                <strong>${this.esc(o.fallecido?.nombre_completo || 'Sin nombre')}</strong>
                                                <div class="padron-cell-sub">Egreso: ${this.esc(this._formatDate(o.fecha_egreso) || '—')} (${this.esc(o.motivo_egreso || 'Sin motivo')})</div>
                                            </div>
                                            ${fid ? `<button type="button" class="btn btn-outline btn-sm" onclick="fallecidosManager.openFallecidoDetail('${this.esc(fid)}')">
                                                <i class="fa-solid fa-eye"></i> Ficha
                                            </button>` : ''}
                                        </div>`;
                                    }).join('')}</div>
                               </details>`
                            : '<div class="detail-history-box"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px;"></i> <strong>Ocupaciones históricas anteriores (0):</strong> sin egresos, traslados ni exhumaciones anteriores registradas.</div>'}`}
                </div>

                <!-- 4. CONCESIÓN / ALQUILER VIGENTE (INTEGRACIÓN ETAPA 4.4 / 4.4.1 NORMATIVA) -->
                ${(() => {
                    const norm = d.normativa || null;
                    const esCoop = Boolean(norm && norm.es_cooperativa);
                    const esPerpNorm = Boolean(norm && norm.es_perpetua_normativa);
                    const sinConfig = Boolean(norm && !norm.configurada);
                    const periodosTxt = norm && Array.isArray(norm.periodos_autorizados_anios) && norm.periodos_autorizados_anios.length
                        ? norm.periodos_autorizados_anios.map((p) => `${p} años`).join(' o ')
                        : null;
                    const canRenewHere = Boolean(
                        writable
                        && concesionVig
                        && concesionVig.regimen_normalizado !== 'perpetuo'
                        && norm
                        && norm.configurada
                        && norm.permite_renovacion_muni
                        && !esCoop
                    );
                    const canCreateHere = Boolean(
                        writable
                        && !concesionVig
                        && (!norm || (norm.configurada && norm.permite_alta_municipal && !esCoop))
                    );

                    let normBannerHtml = '';
                    if (esCoop) {
                        normBannerHtml = `<div class="norm-banner coop" style="margin-bottom:0.75rem;">
                            <i class="fa-solid fa-handshake" style="color:#0d9488;"></i>
                            <div>
                                <strong>Cooperativa — No sujeto a alquiler municipal (${this.esc(u.grupo?.codigo || 'G-28')})</strong><br>
                                La Municipalidad no administra ni cobra el alquiler de este grupo. Sus registros históricos se conservan solo con fines de trazabilidad; el padrón de titulares, fallecidos, ocupaciones, movimientos y fotografías permanece plenamente activo.
                            </div>
                        </div>`;
                    } else if (sinConfig) {
                        const esNichoSinGrupo = u.categoria_normalizada === 'nicho' && !u.grupo_id;
                        const tituloSinConfig = esNichoSinGrupo ? 'Sin grupo asignado:' : 'Sin normativa configurada:';
                        const detalleSinConfig = esNichoSinGrupo
                            ? 'Este nicho no tiene registrado su grupo físico. El administrador debe asignarle el grupo correspondiente antes de otorgar o renovar concesiones temporarias municipales.'
                            : (norm.mensaje_normativo || 'El grupo asignado no cuenta actualmente con una regla normativa activa en Configuración Normativa.');
                        normBannerHtml = `<div class="norm-banner warn" style="margin-bottom:0.75rem; justify-content:space-between; align-items:center; flex-wrap:wrap;">
                            <div style="display:flex; align-items:flex-start; gap:0.6rem; flex:1; min-width:240px;">
                                <i class="fa-solid fa-triangle-exclamation" style="color:#dc2626;"></i>
                                <div>
                                    <strong>${tituloSinConfig}</strong> ${this.esc(detalleSinConfig)}
                                </div>
                            </div>
                            ${esNichoSinGrupo && this.isAdmin() ? `<button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.id)}')">
                                <i class="fa-solid fa-layer-group"></i> Asignar grupo ahora
                            </button>` : ''}
                        </div>`;
                    } else if (esPerpNorm) {
                        normBannerHtml = `<div class="norm-banner perp" style="margin-bottom:0.75rem;">
                            <i class="fa-solid fa-infinity" style="color:#10b981;"></i>
                            <div>
                                <strong>Concesión perpetua (categoría ${this.esc(this._formatCategoriaShort(u.categoria_normalizada))})</strong> — Sin períodos de alquiler, sin vencimiento ni renovaciones periódicas.
                            </div>
                        </div>`;
                    } else if (norm && norm.configurada && periodosTxt) {
                        const isHistPerpNicho = Boolean(concesionVig && concesionVig.regimen_normalizado === 'perpetuo');
                        normBannerHtml = `<div class="norm-banner ${isHistPerpNicho ? 'perp' : 'temp'}" style="margin-bottom:0.75rem;">
                            <i class="fa-solid ${isHistPerpNicho ? 'fa-infinity' : 'fa-scale-balanced'}" style="color:${isHistPerpNicho ? '#10b981' : '#0284c7'};"></i>
                            <div>
                                <strong>Encuadre normativo (${this.esc(norm.ordenanza_referencia || 'Ord. N.º 2699/25')} · ${this.esc(norm.articulo_referencia || 'Art. 41')}):</strong>
                                Períodos autorizados para ${this.esc(norm.grupo_nombre || norm.grupo_codigo || 'este grupo')}: <strong>${this.esc(periodosTxt)}</strong>.
                                ${isHistPerpNicho ? '<br><em>Esta unidad conserva una concesión perpetua histórica vigente; no se convierte automáticamente en temporaria ni admite renovaciones periódicas.</em>' : ''}
                            </div>
                        </div>`;
                    }

                    return `<div class="detail-section" id="detail-section-concesiones">
                        <div class="detail-section-header">
                            <h4><i class="fa-solid fa-file-contract" style="color:#f97316;"></i> Concesión y Vencimiento</h4>
                            <div style="display:flex; gap:0.4rem; flex-wrap:wrap; align-items:center;">
                                ${concesionVig
                                    ? `<button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(concesionVig.id)}')" title="Abrir ficha completa de concesión e historial de renovaciones">
                                            <i class="fa-solid fa-file-contract"></i> Ficha Concesión
                                       </button>
                                       ${canRenewHere ? `<button type="button" class="btn btn-primary btn-sm" onclick="concesionesManager.openRenewModal('${this.esc(concesionVig.id)}')" title="Registrar renovación normativa según grupo">
                                            <i class="fa-solid fa-rotate"></i> Renovar
                                       </button>` : ''}`
                                    : (canCreateHere ? `<button type="button" class="btn btn-primary btn-sm" onclick="concesionesManager.openCreateConcesionModal('${this.esc(u.id)}')" title="Registrar concesión administrativa para esta unidad">
                                            <i class="fa-solid fa-file-circle-plus"></i> Registrar Concesión
                                       </button>` : (!writable ? '<span class="text-sm text-muted">Solo lectura</span>' : ''))}
                            </div>
                        </div>
                        ${normBannerHtml}
                        ${errs.concesiones
                            ? renderSectionError('concesiones y vencimientos', errs.concesiones)
                            : `${concesionVig ? `<div class="detail-meta-grid">
                                <div><span>Régimen registrado:</span> <strong>${esCoop ? 'Cooperativa — No sujeto a alquiler municipal' : this.esc(window.concesionesManager ? window.concesionesManager._formatRegimen(concesionVig.regimen_normalizado) : (concesionVig.regimen_normalizado || 'desconocido'))}</strong></div>
                                <div><span>Régimen original (planilla):</span> ${this.esc(concesionVig.regimen_original || '—')}</div>
                                <div><span>Fecha inicio:</span> ${this.esc(this._formatDate(concesionVig.fecha_inicio) || '—')}</div>
                                <div><span>Fecha vencimiento:</span> ${esCoop ? 'No aplica alquiler municipal (dato histórico: ' + this.esc(this._formatDate(concesionVig.fecha_vencimiento) || '—') + ')' : (concesionVig.regimen_normalizado === 'perpetuo' ? 'Sin vencimiento (Perpetua)' : this.esc(this._formatDate(concesionVig.fecha_vencimiento) || 'No informada'))}${!esCoop && concesionVig.fecha_vencimiento_valida === false ? ' <span class="tag-status red">Dato inválido</span>' : ''}</div>
                                ${concesionVig.periodo_anios ? `<div><span>Período otorgado:</span> <strong>${concesionVig.periodo_anios} años</strong></div>` : ''}
                                ${concesionVig.plazo_descripcion ? `<div><span>Plazo registrado:</span> ${this.esc(concesionVig.plazo_descripcion)}</div>` : ''}
                                ${concesionVig.ordenanza_referencia ? `<div><span>Normativa aplicada:</span> ${this.esc(concesionVig.ordenanza_referencia)} (${this.esc(concesionVig.articulo_referencia || 'Art. 41')})</div>` : ''}
                                ${concesionVig.numero_expediente ? `<div><span>Expediente / Resolución:</span> ${this.esc(concesionVig.numero_expediente)}</div>` : ''}
                                ${concesionVig.fecha_vencimiento_original ? `<div><span>Valor original vencimiento:</span> <code>${this.esc(concesionVig.fecha_vencimiento_original)}</code></div>` : ''}
                                <div><span>Estado administrativo:</span> ${esCoop ? '<span class="tag-status teal">Cooperativa — No sujeto a alquiler municipal</span>' : this.esc(concesionVig.estado_administrativo || '—')}</div>
                                ${concesionVig.observaciones ? `<div style="grid-column:1/-1;"><span>Observaciones concesión:</span> ${this.esc(concesionVig.observaciones)}</div>` : ''}
                            </div>` : '<p class="text-sm text-muted">Sin concesión vigente registrada.</p>'}
                            ${historicasConc.length
                                ? `<details class="mt-3">
                                        <summary class="text-sm" style="cursor:pointer; font-weight:600;">Historial de concesiones anteriores (${historicasConc.length})</summary>
                                        <div class="detail-list" style="margin-top:0.5rem;">${historicasConc.map((c) => `
                                            <div class="detail-list-item">
                                                <div>
                                                    <strong>${this.esc(c.regimen_normalizado || 'desconocido')}</strong> (${this.esc(c.estado_administrativo || '—')})
                                                    <div class="padron-cell-sub">Venc.: ${this.esc(this._formatDate(c.fecha_vencimiento) || c.fecha_vencimiento_original || '—')}${c.fecha_finalizacion ? ` · Fin: ${this.esc(this._formatDate(c.fecha_finalizacion))}` : ''}</div>
                                                </div>
                                                <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(c.id)}')">Ver</button>
                                            </div>
                                        `).join('')}</div>
                                   </details>`
                                : '<div class="detail-history-box"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px;"></i> <strong>Historial de concesiones anteriores (0):</strong> sin concesiones previas cerradas.</div>'}`}
                    </div>`;
                })()}

                <!-- 5. FOTOGRAFÍAS Y RELEVAMIENTO HISTÓRICO (INTEGRACIÓN ETAPA 4.5) -->
                ${(() => {
                    const fotos = d.fotografias || [];
                    const rels = d.relevamientos || [];
                    const isAdmin = this.isAdmin();
                    const uLabel = `${this._formatCategoriaShort(u.categoria_normalizada)} N° ${this.fmtNum(u.numero_original)}`;

                    let fotosBlockHtml = '';
                    if (errs.fotosHistorico) {
                        fotosBlockHtml = renderSectionError('fotografías y relevamiento histórico', errs.fotosHistorico);
                    } else if (fotos.length) {
                        fotosBlockHtml = `<div class="photo-gallery-grid">
                            ${fotos.map((f, idx) => {
                                const tPath = f.storage_path_miniatura || f.storage_path_original;
                                return `<div class="photo-card">
                                    <div class="hist-thumb-slot photo-card-thumb" data-thumb-path="${this.esc(tPath)}" onclick="padronManager.openUnitPhotoViewer(${idx})" title="Abrir fotografía original ampliada">
                                        <div class="hist-thumb-loading"><i class="fa-solid fa-spinner fa-spin"></i></div>
                                        ${f.es_principal ? '<span class="photo-principal-badge"><i class="fa-solid fa-star"></i> Principal</span>' : ''}
                                    </div>
                                    <div class="photo-card-meta">
                                        <div class="padron-cell-sub"><strong>${this.esc(f._origenLabel || 'Fotografía')}</strong></div>
                                        <div class="padron-cell-sub">Captura: ${f.fecha_captura ? this.esc(this._formatDate(f.fecha_captura)) : 'Sin fecha informada'}</div>
                                        ${f.observaciones ? `<div class="padron-cell-sub">${this.esc(f.observaciones)}</div>` : ''}
                                        <div class="photo-card-actions">
                                            <button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openUnitPhotoViewer(${idx})">
                                                <i class="fa-solid fa-magnifying-glass-plus"></i> Ver original
                                            </button>
                                            ${writable ? `<button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openEditPhotoModal('${this.esc(f.id)}')" title="Editar metadatos"><i class="fa-solid fa-pen"></i></button>` : ''}
                                            ${isAdmin ? `<button type="button" class="btn btn-outline btn-sm" style="color:#ef4444; border-color:rgba(239,68,68,0.45);" onclick="historicoManager.openArchivePhotoModal('${this.esc(f.id)}')" title="Archivar (baja lógica)"><i class="fa-solid fa-box-archive"></i></button>` : ''}
                                        </div>
                                    </div>
                                </div>`;
                            }).join('')}
                        </div>`;
                    } else {
                        fotosBlockHtml = `<div class="detail-history-box">
                            <i class="fa-regular fa-image" style="margin-right:6px;"></i>
                            <strong>Unidad sin fotografías vinculadas:</strong> no existen fotografías asociadas directamente ni provenientes de fichas históricas verificadas para esta unidad.
                        </div>`;
                    }

                    const relsBlockHtml = !errs.fotosHistorico
                        ? (rels.length
                            ? `<div style="margin-top:0.85rem;">
                                    <div class="text-sm" style="font-weight:600; margin-bottom:0.45rem;">Fichas históricas vinculadas y verificadas (${rels.length}):</div>
                                    <div class="detail-list">
                                        ${rels.map((r) => {
                                            const fCount = fotos.filter((f) => f.relevamiento_historico_id === r.id).length;
                                            return `<div class="detail-list-item">
                                                <div>
                                                    <span class="tag-status purple">${this.esc(r.sector_codigo)}</span>
                                                    <strong style="margin-left:6px;">${this.esc(r.id_historico)}</strong>
                                                    <span class="padron-cell-sub"> · Designación orig.: ${this.esc(r.denominacion_original || '—')}</span>
                                                    <div class="padron-cell-sub">
                                                        ${r.familia_titular_historico ? `Familia hist.: ${this.esc(r.familia_titular_historico)} · ` : ''}
                                                        ${fCount > 0 ? `${fCount} ${fCount === 1 ? 'fotografía' : 'fotografías'}` : '<span style="color:#d97706;">Ficha histórica sin fotografía</span>'}
                                                        ${r.observaciones ? ` · Obs.: ${this.esc(r.observaciones)}` : ''}
                                                    </div>
                                                </div>
                                                <button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openHistoricoDetail('${this.esc(r.id)}')">
                                                    <i class="fa-solid fa-landmark-dome"></i> Abrir Ficha Histórica
                                                </button>
                                            </div>`;
                                        }).join('')}
                                    </div>
                               </div>`
                            : '<div class="detail-history-box mt-2"><i class="fa-solid fa-landmark-dome" style="margin-right:5px;"></i> <strong>Fichas históricas vinculadas (0):</strong> sin vinculaciones verificadas con el relevamiento C1/C2/C3 (las asociaciones se realizan manualmente desde Relevamiento Histórico).</div>')
                        : '';

                    return `<div class="detail-section" id="detail-section-fotos-historico">
                        <div class="detail-section-header">
                            <h4><i class="fa-regular fa-images" style="color:#8b5cf6;"></i> Fotografías y Relevamiento Histórico (${errs.fotosHistorico ? 'Error' : `${fotos.length} fotos · ${rels.length} fichas`})</h4>
                            ${writable ? `<button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.openUploadPhotoModal({ unidadId: '${this.esc(u.id)}', contextLabel: '${this.esc(uLabel)}' })">
                                <i class="fa-solid fa-camera"></i> Incorporar Fotografía
                            </button>` : '<span class="text-sm text-muted">Solo lectura</span>'}
                        </div>
                        ${fotosBlockHtml}
                        ${relsBlockHtml}
                    </div>`;
                })()}

                ${renderInconsistenciasSection()}
                ${renderAuditoriaSection()}
            `;
        }
    }

    openUnitPhotoViewer(startIndex = 0) {
        const d = this.activeDetail;
        if (!d || !d.fotografias?.length || !window.historicoManager) return;
        const u = d.unidad || {};
        const label = `${this._formatCategoriaShort(u.categoria_normalizada)} N° ${this.fmtNum(u.numero_original)}`;
        window.historicoManager.openPhotoViewer(d.fotografias, startIndex, label);
    }

    /* ======================================================================
       ALTA Y EDICIÓN DE UNIDAD FUNERARIA (SOLO OPERADOR / ADMINISTRADOR)
       ====================================================================== */
    openCreateUnitModal() {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés dar de alta unidades.', 'error');
            return;
        }
        this._editingUnidadId = null;
        const title = document.getElementById('unidad-form-title');
        if (title) title.innerHTML = '<i class="fa-solid fa-plus"></i> Nueva Unidad Funeraria';

        const form = document.getElementById('form-unidad-padron');
        if (form) form.reset();
        const disp = document.getElementById('uform-disponibilidad');
        if (disp) disp.value = 'pendiente_relevamiento';
        const grpSel = document.getElementById('uform-grupo-id');
        if (grpSel) grpSel.disabled = false;
        const grpNote = document.getElementById('uform-grupo-readonly-note');
        if (grpNote) grpNote.classList.add('hidden');
        const grpBtn = document.getElementById('uform-btn-open-assign-group');
        if (grpBtn) grpBtn.classList.add('hidden');

        window.ui?.openModal('modal-unidad-form');
    }

    openAssignGroupFromEditForm() {
        const uid = this._editingUnidadId;
        if (!uid) return;
        window.ui?.closeModal('modal-unidad-form');
        this.openAssignGroupModal(uid);
    }

    async openEditUnitModal(unidadId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés modificar unidades.', 'error');
            return;
        }
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.from('unidades_funerarias').select('*').eq('id', unidadId).single(),
                { requireAuth: true }
            );
            const u = res.data;
            if (!u) return;

            this._editingUnidadId = u.id;
            const title = document.getElementById('unidad-form-title');
            if (title) title.innerHTML = `<i class="fa-solid fa-pen"></i> Editar ${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}`;

            const setVal = (id, val) => { const el = document.getElementById(id); if (el) el.value = val ?? ''; };
            setVal('uform-numero-original', u.numero_original);
            setVal('uform-categoria', u.categoria_normalizada || 'sin_especificar');
            setVal('uform-categoria-original', u.categoria_original);
            setVal('uform-sector-id', u.sector_id);
            setVal('uform-grupo-id', u.grupo_id);
            setVal('uform-zona-original', u.zona_original);
            setVal('uform-calle-original', u.calle_original);
            setVal('uform-fila-original', u.fila_original);
            setVal('uform-nivel-planta', u.nivel_planta);
            setVal('uform-capacidad', u.capacidad_fisica !== null && u.capacidad_fisica !== undefined ? String(u.capacidad_fisica) : '');
            setVal('uform-disponibilidad', u.estado_disponibilidad || 'pendiente_relevamiento');
            setVal('uform-observaciones', u.observaciones);
            const capVer = document.getElementById('uform-capacidad-verificada');
            if (capVer) capVer.checked = Boolean(u.capacidad_verificada);
            const reqRev = document.getElementById('uform-requiere-revision');
            if (reqRev) reqRev.checked = Boolean(u.requiere_revision);

            // El grupo físico de unidades existentes se modifica solo vía Asignar/Editar grupo (Admin + auditoría)
            const grpSel = document.getElementById('uform-grupo-id');
            if (grpSel) grpSel.disabled = true;
            const grpNote = document.getElementById('uform-grupo-readonly-note');
            if (grpNote) grpNote.classList.remove('hidden');
            const grpBtn = document.getElementById('uform-btn-open-assign-group');
            if (grpBtn) {
                if (this.isAdmin() && u.categoria_normalizada === 'nicho') {
                    grpBtn.classList.remove('hidden');
                    grpBtn.innerHTML = u.grupo_id
                        ? '<i class="fa-solid fa-pen-to-square"></i> Abrir Editar grupo'
                        : '<i class="fa-solid fa-layer-group"></i> Abrir Asignar grupo';
                } else {
                    grpBtn.classList.add('hidden');
                }
            }

            window.ui?.openModal('modal-unidad-form');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    async onUnitFormSubmit(event) {
        if (event) event.preventDefault();
        if (!this.canWrite()) {
            window.ui?.showNotification('Operación denegada: requiere rol Operador o Administrador.', 'error');
            return;
        }

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const numeroOriginal = getVal('uform-numero-original');
        if (!numeroOriginal) {
            window.ui?.showNotification('El número original de la unidad es obligatorio (admite valores alfanuméricos).', 'error');
            return;
        }

        const capStr = getVal('uform-capacidad');
        let capacidadFisica = null;
        if (capStr !== '') {
            const parsed = parseInt(capStr, 10);
            if (Number.isNaN(parsed) || parsed < 0 || parsed > 100) {
                window.ui?.showNotification('La capacidad física debe ser un entero entre 0 y 100, o quedar vacía si se desconoce.', 'error');
                return;
            }
            capacidadFisica = parsed;
        }

        const payload = {
            numero_original: numeroOriginal,
            categoria_normalizada: getVal('uform-categoria') || 'sin_especificar',
            categoria_original: getVal('uform-categoria-original') || null,
            sector_id: getVal('uform-sector-id') || null,
            zona_original: getVal('uform-zona-original') || null,
            calle_original: getVal('uform-calle-original') || null,
            fila_original: getVal('uform-fila-original') || null,
            nivel_planta: getVal('uform-nivel-planta') || null,
            capacidad_fisica: capacidadFisica,
            capacidad_verificada: Boolean(document.getElementById('uform-capacidad-verificada')?.checked),
            estado_disponibilidad: getVal('uform-disponibilidad') || 'pendiente_relevamiento',
            observaciones: getVal('uform-observaciones') || null,
            requiere_revision: Boolean(document.getElementById('uform-requiere-revision')?.checked)
        };
        if (!this._editingUnidadId) {
            payload.grupo_id = getVal('uform-grupo-id') || null;
        }

        const submitBtn = document.getElementById('uform-submit-btn');
        if (submitBtn) submitBtn.disabled = true;

        try {
            let savedId = this._editingUnidadId;
            if (this._editingUnidadId) {
                await window.supabaseGateway.execute(
                    (client) => client.from('unidades_funerarias').update(payload).eq('id', this._editingUnidadId).select('id').single(),
                    { requireAuth: true }
                );
                window.ui?.showNotification('Unidad funeraria actualizada correctamente (operación auditada).', 'success');
            } else {
                const res = await window.supabaseGateway.execute(
                    (client) => client.from('unidades_funerarias').insert(payload).select('id').single(),
                    { requireAuth: true }
                );
                savedId = res.data?.id || null;
                window.ui?.showNotification('Nueva unidad funeraria creada correctamente en PostgreSQL.', 'success');
            }

            window.ui?.closeModals();
            await this.refreshView();
            window.ui?.loadAuthenticatedSummary(true);
            if (savedId) {
                await this.openUnitDetail(savedId);
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    /* ======================================================================
       GESTIÓN DE TITULARES Y CAMBIOS DE TITULARIDAD (CON HISTORIAL)
       ====================================================================== */
    async openEditTitularModal(titularId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés editar titulares.', 'error');
            return;
        }
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.from('titulares').select('*').eq('id', titularId).single(),
                { requireAuth: true }
            );
            const t = res.data;
            if (!t) return;

            this._editingTitularId = t.id;
            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            setVal('tform-nombre', t.nombre_completo);
            setVal('tform-tipo', t.tipo_persona || 'fisica');
            setVal('tform-dni', t.dni_cuit);
            setVal('tform-tel-principal', t.telefono_principal);
            setVal('tform-tel-secundario', t.telefono_secundario);
            setVal('tform-email', t.email);
            setVal('tform-direccion', t.direccion);
            setVal('tform-cpostal', t.codigo_postal);
            setVal('tform-observaciones', t.observaciones);

            window.ui?.openModal('modal-titular-form');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    async onTitularFormSubmit(event) {
        if (event) event.preventDefault();
        if (!this.canWrite() || !this._editingTitularId) return;

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const nombre = getVal('tform-nombre');
        if (!nombre) {
            window.ui?.showNotification('El nombre completo del titular es obligatorio.', 'error');
            return;
        }

        const payload = {
            nombre_completo: nombre,
            tipo_persona: getVal('tform-tipo') || 'fisica',
            dni_cuit: getVal('tform-dni') || null,
            telefono_principal: getVal('tform-tel-principal') || null,
            telefono_secundario: getVal('tform-tel-secundario') || null,
            email: getVal('tform-email') || null,
            direccion: getVal('tform-direccion') || null,
            codigo_postal: getVal('tform-cpostal') || null,
            observaciones: getVal('tform-observaciones') || null
        };

        try {
            await window.supabaseGateway.execute(
                (client) => client.from('titulares').update(payload).eq('id', this._editingTitularId).select('id').single(),
                { requireAuth: true }
            );
            window.ui?.showNotification('Datos del titular actualizados correctamente.', 'success');
            const openUnitId = this.activeDetail?.unidad?.id;
            window.ui?.closeModals();
            await this.refreshView();
            if (openUnitId) await this.openUnitDetail(openUnitId);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    openLinkTitularModal(unidadId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés vincular titulares.', 'error');
            return;
        }
        this._selectedExistingTitular = null;
        const unitField = document.getElementById('vincular-unidad-id');
        if (unitField) unitField.value = unidadId;

        const form = document.getElementById('form-vincular-titular');
        if (form) form.reset();
        if (unitField) unitField.value = unidadId;

        const picked = document.getElementById('vincular-selected-box');
        if (picked) picked.innerHTML = '';
        const list = document.getElementById('vincular-search-results');
        if (list) list.innerHTML = '';

        window.ui?.openModal('modal-vincular-titular');
    }

    async searchExistingTitularesForLink(term) {
        const list = document.getElementById('vincular-search-results');
        if (!list) return;
        const clean = window.supabaseGateway.sanitizeFilterValue(term);
        if (clean.length < 2) {
            list.innerHTML = '';
            return;
        }
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_titulares_unaccent', {
                    p_termino: clean,
                    p_limit: 8,
                    p_offset: 0
                }),
                { dedupeKey: `link_tit:${clean}`, requireAuth: true }
            );
            const rows = res.data || [];
            if (!rows.length) {
                list.innerHTML = '<div class="text-sm text-muted" style="padding:0.4rem;">Sin coincidencias (insensible a acentos). Podés crear un nuevo titular abajo.</div>';
                return;
            }
            list.innerHTML = rows.map((t) => `
                <button type="button" class="titular-pick-item" onclick='padronManager.selectExistingTitular(${JSON.stringify({ id: t.id, nombre: t.nombre_completo, tel: t.telefono_principal || '' }).replace(/'/g, "&#39;")})'>
                    <strong>${this.esc(t.nombre_completo)}</strong>
                    <span class="padron-cell-sub">${this.esc(t.telefono_principal || t.telefono_original || 'Sin tel.')} · ${this.esc(t.direccion || 'Sin dir.')}${t.dni_cuit ? ` · DNI/CUIT: ${this.esc(t.dni_cuit)}` : ''}</span>
                </button>
            `).join('');
        } catch (_) {
            list.innerHTML = '';
        }
    }

    selectExistingTitular(obj) {
        this._selectedExistingTitular = obj;
        const box = document.getElementById('vincular-selected-box');
        const list = document.getElementById('vincular-search-results');
        if (list) list.innerHTML = '';
        if (box) {
            box.innerHTML = `<div style="display:flex; justify-content:space-between; align-items:center; padding:0.5rem 0.75rem; background:rgba(16,185,129,0.12); border:1px solid #10b981; border-radius:8px; margin-bottom:0.75rem;">
                <span class="text-sm"><i class="fa-solid fa-check"></i> Titular existente seleccionado: <strong>${this.esc(obj.nombre)}</strong></span>
                <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.clearSelectedTitular()">Quitar</button>
            </div>`;
        }
    }

    clearSelectedTitular() {
        this._selectedExistingTitular = null;
        const box = document.getElementById('vincular-selected-box');
        if (box) box.innerHTML = '';
    }

    async onLinkTitularSubmit(event) {
        if (event) event.preventDefault();
        if (!this.canWrite()) return;

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const unidadId = getVal('vincular-unidad-id');
        const rol = getVal('vincular-rol') || 'titular_principal';
        const motivo = getVal('vincular-motivo') || null;
        const cerrarVigenteMismoRol = Boolean(document.getElementById('vincular-reemplazar-vigente')?.checked);
        if (!unidadId) return;

        const existingTitularId = this._selectedExistingTitular?.id || null;
        const nombreNuevo = getVal('vincular-nuevo-nombre');
        if (!existingTitularId && !nombreNuevo) {
            window.ui?.showNotification('Seleccioná un titular existente o ingresá el nombre del nuevo titular.', 'error');
            return;
        }

        try {
            const rpcRes = await window.supabaseGateway.execute(
                (client) => client.rpc('vincular_o_crear_titular_unidad', {
                    p_unidad_id: unidadId,
                    p_titular_id: existingTitularId,
                    p_nombre_completo: existingTitularId ? null : nombreNuevo,
                    p_tipo_persona: 'fisica',
                    p_dni_cuit: existingTitularId ? null : (getVal('vincular-nuevo-dni') || null),
                    p_telefono_principal: existingTitularId ? null : (getVal('vincular-nuevo-tel') || null),
                    p_direccion: existingTitularId ? null : (getVal('vincular-nuevo-dir') || null),
                    p_rol_titularidad: rol,
                    p_fecha_inicio: new Date().toISOString().slice(0, 10),
                    p_motivo_cambio: motivo,
                    p_cerrar_vigente_mismo_rol: cerrarVigenteMismoRol
                }),
                { requireAuth: true }
            );

            const info = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
            const msg = info && info.vinculos_cerrados > 0
                ? 'Cambio de titularidad registrado atómicamente (historial anterior conservado).'
                : 'Titular vinculado correctamente a la unidad (transacción auditada).';
            window.ui?.showNotification(msg, 'success');
            window.ui?.closeModals();
            await this.refreshView();
            await this.openUnitDetail(unidadId);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    openCloseTitularidadModal(relId, nombreTitular) {
        if (!this.canWrite()) return;
        this._closingTitularidadId = relId;
        const nameEl = document.getElementById('cerrar-titularidad-nombre');
        if (nameEl) nameEl.textContent = nombreTitular || 'Titular';
        const motivoEl = document.getElementById('cerrar-titularidad-motivo');
        if (motivoEl) motivoEl.value = '';
        window.ui?.openModal('modal-cerrar-titularidad');
    }

    async onCloseTitularidadSubmit(event) {
        if (event) event.preventDefault();
        if (!this.canWrite() || !this._closingTitularidadId) return;

        const motivo = (document.getElementById('cerrar-titularidad-motivo')?.value || '').trim();
        if (!motivo) {
            window.ui?.showNotification('Ingresá el motivo del cambio o cierre de titularidad para conservar el historial.', 'error');
            return;
        }

        try {
            await window.supabaseGateway.execute(
                (client) => client
                    .from('unidad_titulares')
                    .update({
                        es_vigente: false,
                        fecha_fin: new Date().toISOString().slice(0, 10),
                        motivo_cambio: motivo
                    })
                    .eq('id', this._closingTitularidadId)
                    .select('id')
                    .single(),
                { requireAuth: true }
            );
            window.ui?.showNotification('Titularidad cerrada y conservada en el historial.', 'success');
            const openUnitId = this.activeDetail?.unidad?.id;
            window.ui?.closeModals();
            await this.refreshView();
            if (openUnitId) await this.openUnitDetail(openUnitId);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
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

    _formatCategoriaBadge(cat) {
        const label = this._formatCategoriaShort(cat);
        const clsMap = {
            panteon: 'blue',
            nicho: 'purple',
            nichera: 'green',
            tumulo: 'yellow',
            parcela: 'blue',
            otra: 'gray',
            sin_especificar: 'gray'
        };
        const cls = clsMap[cat] || 'gray';
        return `<span class="tag-status ${cls}">${this.esc(label)}</span>`;
    }

    _formatVencimientoBadge(estado) {
        const map = {
            perpetuo: ['green', 'Perpetuo'],
            cooperativa_no_municipal: ['teal', 'Cooperativa (G-28)'],
            vigente: ['blue', 'Vigente'],
            proximo_vencer: ['yellow', 'Próximo a vencer'],
            vencido: ['red', 'Vencido'],
            sin_fecha_definida: ['gray', 'Sin fecha'],
            dato_invalido: ['red', 'Dato inválido']
        };
        const [cls, label] = map[estado] || ['gray', estado || 'Sin dato'];
        return `<span class="tag-status ${cls}" ${estado === 'cooperativa_no_municipal' ? 'title="Cooperativa — No sujeto a alquiler municipal"' : ''}>${this.esc(label)}</span>`;
    }

    _formatDisponibilidadLabel(disp) {
        const map = {
            disponible: 'Disponible',
            ocupada_parcial: 'Ocupada parcial',
            ocupada_completa: 'Ocupada completa',
            reservada: 'Reservada',
            en_mantenimiento: 'En mantenimiento',
            clausurada: 'Clausurada',
            pendiente_relevamiento: 'Pendiente relevamiento',
            desconocido: 'Desconocido'
        };
        return map[disp] || disp || 'Sin definir';
    }

    _formatRolTitularidad(rol) {
        const map = {
            titular_principal: 'Titular Principal',
            cotitular: 'Cotitular',
            responsable_contacto: 'Responsable Contacto',
            heredero: 'Herederos / Sucesión',
            historico: 'Histórico'
        };
        return map[rol] || rol || 'Titular';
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
    /* ======================================================================
       ASIGNACIÓN / CORRECCIÓN DE GRUPO DE NICHO (ETAPA 4.4.2 — SOLO ADMIN)
       ====================================================================== */
    _formatRegimenHistLabel(reg) {
        const map = {
            perpetuo: 'Perpetuo',
            alquilado: 'Alquilado',
            prestado: 'Prestado',
            concesion_temporal: 'Concesión temporal',
            otro: 'Otro',
            desconocido: 'Desconocido'
        };
        return map[reg] || reg || 'Sin concesión registrada';
    }

    _formatPeriodosTxt(arr) {
        if (!Array.isArray(arr) || !arr.length) return 'No corresponde';
        return arr.map((p) => `${p} años`).join(' o ');
    }

    _normStr(val) {
        return String(val ?? '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .trim();
    }

    async openAssignGroupModal(unidadId) {
        if (!this.isAdmin()) {
            window.ui?.showNotification('Operación restringida exclusivamente al rol Administrador.', 'error');
            return;
        }
        if (!unidadId) return;

        try {
            const [uRes, normRes, concRes, grpRes] = await Promise.all([
                window.supabaseGateway.execute(
                    (client) => client
                        .from('unidades_funerarias')
                        .select('id, codigo_interno, numero_original, categoria_normalizada, sector_id, grupo_id, grupo_original, sector:sectores(id, codigo, nombre), grupo:grupos_galerias(id, codigo, nombre)')
                        .eq('id', unidadId)
                        .single(),
                    { requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (client) => client.rpc('obtener_normativa_unidad', { p_unidad_id: unidadId }),
                    { requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (client) => client
                        .from('concesiones_alquileres')
                        .select('id, regimen_normalizado, fecha_inicio, fecha_vencimiento, fecha_vencimiento_valida, estado_administrativo, requiere_revision')
                        .eq('unidad_id', unidadId)
                        .eq('es_vigente', true)
                        .order('created_at', { ascending: false })
                        .limit(1),
                    { requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (client) => client.rpc('listar_grupos_con_normativa'),
                    { requireAuth: true }
                )
            ]);

            const u = uRes.data;
            if (!u) return;
            if (u.categoria_normalizada !== 'nicho') {
                window.ui?.showNotification(`No corresponde asignar grupo a una unidad de categoría ${this._formatCategoriaShort(u.categoria_normalizada)} (solo aplica a nichos).`, 'warning');
                return;
            }

            const normActual = Array.isArray(normRes.data) ? (normRes.data[0] || null) : (normRes.data || null);
            const concActual = Array.isArray(concRes.data) ? (concRes.data[0] || null) : (concRes.data || null);
            const grupos = Array.isArray(grpRes.data) ? grpRes.data : [];

            this._assignGroupCatalog = grupos;
            this._assignGroupContext = { unidad: u, normativaActual: normActual, concesionActual: concActual };
            this._assignGroupPendingConfirm = null;

            const titleEl = document.getElementById('agrup-modal-title');
            if (titleEl) {
                const actionTxt = u.grupo ? 'Editar Grupo de' : 'Asignar Grupo a';
                titleEl.innerHTML = `<i class="fa-solid fa-layer-group" style="color:#0284c7;"></i> ${actionTxt} Nicho N° ${this.esc(this.fmtNum(u.numero_original))}`;
            }

            const summaryEl = document.getElementById('agrup-unit-summary');
            if (summaryEl) {
                const grpActualTxt = u.grupo
                    ? `<strong>${this.esc(u.grupo.codigo)} (${this.esc(u.grupo.nombre)})</strong>`
                    : `<strong style="color:#dc2626;">Sin grupo asignado</strong>${u.grupo_original ? ` <small class="text-muted">(planilla: ${this.esc(u.grupo_original)})</small>` : ''}`;
                const encActualTxt = normActual && normActual.configurada
                    ? `${this.esc(normActual.etiqueta_publica || normActual.regimen_normativo)} (${this.esc(this._formatPeriodosTxt(normActual.periodos_autorizados_anios))})`
                    : (u.grupo ? '<span style="color:#dc2626;">Sin normativa configurada</span>' : '<span style="color:#dc2626;">Sin grupo asignado</span>');
                const concHistTxt = concActual
                    ? `${this.esc(this._formatRegimenHistLabel(concActual.regimen_normalizado))}${concActual.fecha_vencimiento ? ` · Vence ${this.esc(this._formatDate(concActual.fecha_vencimiento))}` : ''}`
                    : 'Sin concesión registrada';
                summaryEl.innerHTML = `
                    <div class="detail-meta-grid">
                        <div><span>Unidad funeraria:</span> <strong>Nicho N° ${this.esc(this.fmtNum(u.numero_original))}</strong> <code>${this.esc(u.codigo_interno || '—')}</code></div>
                        <div><span>Sector:</span> <strong>${this.esc(u.sector?.nombre || 'Galerías de Nicheras')}</strong></div>
                        <div><span>Grupo actual:</span> ${grpActualTxt}</div>
                        <div><span>Encuadre normativo actual:</span> ${encActualTxt}</div>
                        <div style="grid-column:1/-1;"><span>Concesión histórica registrada (no será alterada):</span> <strong>${concHistTxt}</strong></div>
                    </div>
                `;
            }

            const searchEl = document.getElementById('agrup-search');
            if (searchEl) searchEl.value = '';
            const motEl = document.getElementById('agrup-motivo');
            if (motEl) motEl.value = '';

            this.filterAssignGroupOptions(u.grupo_id || '');
            this.resetAssignGroupConfirm();
            this.onAssignGroupSelectionChange();

            window.ui?.openModal('modal-asignar-grupo');
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    filterAssignGroupOptions(forceSelectedId = null) {
        const sel = document.getElementById('agrup-select');
        if (!sel) return;
        const term = this._normStr(document.getElementById('agrup-search')?.value || '');
        const ctx = this._assignGroupContext;
        const unitSectorId = ctx?.unidad?.sector_id || null;
        const prevVal = forceSelectedId !== null ? forceSelectedId : sel.value;

        const filtered = (this._assignGroupCatalog || []).filter((g) => {
            // Filtrar por compatibilidad de sector si ambos están informados
            if (unitSectorId && g.sector_id && g.sector_id !== unitSectorId) return false;
            if (!term) return true;
            const hay = this._normStr([
                g.codigo,
                g.numero_grupo,
                g.nombre,
                g.es_cooperativa ? 'cooperativa no municipal' : '',
                g.etiqueta_publica,
                this._formatPeriodosTxt(g.periodos_autorizados_anios)
            ].filter(Boolean).join(' '));
            return hay.includes(term);
        });

        sel.innerHTML = '<option value="">— Seleccioná el grupo físico real —</option>' +
            filtered.map((g) => {
                const tag = g.es_cooperativa
                    ? 'Cooperativa — No sujeto a alquiler municipal'
                    : (g.configurada
                        ? `${this._formatPeriodosTxt(g.periodos_autorizados_anios)}`
                        : 'Sin regla normativa activa');
                const currentMark = ctx?.unidad?.grupo_id === g.grupo_id ? ' [Actual]' : '';
                return `<option value="${this.esc(g.grupo_id)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)} (${this.esc(tag)})${currentMark}</option>`;
            }).join('');

        if (prevVal && filtered.some((g) => g.grupo_id === prevVal)) {
            sel.value = prevVal;
        }
        this.onAssignGroupSelectionChange();
    }

    onAssignGroupSelectionChange() {
        this.resetAssignGroupConfirm();
        const selVal = document.getElementById('agrup-select')?.value || '';
        const previewEl = document.getElementById('agrup-normativa-preview');
        const warnEl = document.getElementById('agrup-warnings-box');
        if (!previewEl || !warnEl) return;

        if (!selVal) {
            previewEl.classList.add('hidden');
            previewEl.innerHTML = '';
            warnEl.classList.add('hidden');
            warnEl.innerHTML = '';
            return;
        }

        const grp = (this._assignGroupCatalog || []).find((g) => g.grupo_id === selVal);
        if (!grp) return;

        const ctx = this._assignGroupContext || {};
        const conc = ctx.concesionActual || null;
        const periodosTxt = this._formatPeriodosTxt(grp.periodos_autorizados_anios);

        // 1. Vista previa automática del encuadre normativo del grupo seleccionado
        let bannerCls = 'temp';
        let iconHtml = '<i class="fa-solid fa-scale-balanced" style="color:#0284c7;"></i>';
        let detailHtml = '';

        if (!grp.configurada) {
            bannerCls = 'warn';
            iconHtml = '<i class="fa-solid fa-triangle-exclamation" style="color:#dc2626;"></i>';
            detailHtml = `
                <strong>${this.esc(grp.codigo)} (${this.esc(grp.nombre)}) — Sin regla normativa activa</strong><br>
                Este grupo aún no posee una configuración activa en <em>Configuración Normativa</em>. Las operaciones ordinarias de alquiler seguirán bloqueadas hasta que se configure su regla.
            `;
        } else if (grp.es_cooperativa) {
            bannerCls = 'coop';
            iconHtml = '<i class="fa-solid fa-handshake" style="color:#0d9488;"></i>';
            detailHtml = `
                <strong>${this.esc(grp.codigo)} (${this.esc(grp.nombre)}) — Cooperativa — No sujeto a alquiler municipal</strong><br>
                • Régimen del grupo: <strong>Cooperativa (sin períodos de alquiler municipal)</strong>.<br>
                • Referencia: ${this.esc(grp.ordenanza_referencia || 'Ordenanza N.º 2699/25')} · ${this.esc(grp.articulo_referencia || 'Art. 41')} · Tarifaria ${this.esc(grp.anio_vigencia || 2026)}.<br>
                • La unidad continuará visible en el padrón con sus titulares, fallecidos, ocupaciones, movimientos y fotografías, pero quedará excluida de vencimientos y renovaciones municipales.
            `;
        } else {
            bannerCls = grp.es_perpetua_normativa ? 'perp' : 'temp';
            iconHtml = grp.es_perpetua_normativa
                ? '<i class="fa-solid fa-infinity" style="color:#10b981;"></i>'
                : '<i class="fa-solid fa-scale-balanced" style="color:#0284c7;"></i>';
            detailHtml = `
                <strong>Encuadre normativo automático para ${this.esc(grp.codigo)} (${this.esc(grp.nombre)}):</strong><br>
                • Régimen normativo del grupo: <strong>${this.esc(grp.etiqueta_publica || 'Temporario municipal')}</strong>.<br>
                • Períodos autorizados: <strong>${this.esc(periodosTxt)}</strong>.<br>
                • Normativa: <strong>${this.esc(grp.ordenanza_referencia || 'Ordenanza N.º 2699/25')}</strong> · ${this.esc(grp.articulo_referencia || 'Art. 41 — Concesiones en Nichos')} · Tarifaria ${this.esc(grp.anio_vigencia || 2026)}.<br>
                <small class="text-muted">Nota: este encuadre corresponde al grupo físico y es independiente del régimen administrativo histórico que tenga la concesión actual.</small>
            `;
        }

        previewEl.className = `norm-banner ${bannerCls}`;
        previewEl.innerHTML = `${iconHtml}<div>${detailHtml}</div>`;

        // 2. Advertencias sobre posibles incompatibilidades administrativas (sin regularizar automáticamente)
        const warnings = [];
        if (ctx.unidad && ctx.unidad.grupo_id === grp.grupo_id) {
            warnings.push('Este grupo ya es el actualmente asignado a la unidad. Seleccioná un grupo distinto si deseás corregirlo.');
        }
        if (conc) {
            if (conc.regimen_normalizado === 'perpetuo' && grp.regimen_normativo === 'temporario_municipal') {
                warnings.push('Concesión perpetua histórica vigente: asignar este grupo NO convertirá automáticamente la concesión perpetua en temporaria; el régimen histórico se conservará intacto.');
            }
            if (grp.es_cooperativa && (conc.regimen_normalizado === 'alquilado' || conc.fecha_vencimiento)) {
                warnings.push('Posible incompatibilidad administrativa: el Grupo 28 pertenece a la Cooperativa (no sujeto a alquiler municipal), pero la unidad conserva un registro histórico de alquiler/vencimiento. Se preservará sin modificaciones y requerirá revisión administrativa.');
            }
            if (['desconocido', 'otro', 'prestado'].includes(conc.regimen_normalizado) || conc.fecha_vencimiento_valida === false) {
                warnings.push('La concesión histórica presenta régimen desconocido/ambiguo o fecha inválida en origen. La asignación de grupo resolverá la ubicación física, pero esas observaciones administrativas seguirán requiriendo revisión.');
            }
        }
        if (!grp.configurada) {
            warnings.push('El grupo seleccionado no cuenta con configuración normativa activa.');
        }

        if (warnings.length) {
            warnEl.className = 'dup-warning-box';
            warnEl.innerHTML = `
                <div style="font-weight:600; margin-bottom:0.35rem;"><i class="fa-solid fa-triangle-exclamation" style="color:#d97706;"></i> Advertencias administrativas (sin regularización automática):</div>
                <ul style="margin:0; padding-left:1.2rem; font-size:0.84rem;">
                    ${warnings.map((w) => `<li>${this.esc(w)}</li>`).join('')}
                </ul>
            `;
        } else {
            warnEl.classList.add('hidden');
            warnEl.innerHTML = '';
        }
    }

    resetAssignGroupConfirm() {
        this._assignGroupPendingConfirm = null;
        const box = document.getElementById('agrup-confirm-box');
        if (box) {
            box.classList.add('hidden');
            box.innerHTML = '';
        }
        const execBtn = document.getElementById('agrup-execute-btn');
        if (execBtn) execBtn.classList.add('hidden');
        const prevBtn = document.getElementById('agrup-preview-btn');
        if (prevBtn) prevBtn.classList.remove('hidden');
    }

    onAssignGroupSubmit(event) {
        if (event) event.preventDefault();
        if (!this.isAdmin() || !this._assignGroupContext) return;

        const grpId = document.getElementById('agrup-select')?.value || '';
        const motivo = (document.getElementById('agrup-motivo')?.value || '').trim();
        const ctx = this._assignGroupContext;
        const u = ctx.unidad;

        if (!grpId) {
            window.ui?.showNotification('Debés seleccionar un grupo del catálogo de Supabase.', 'error');
            return;
        }
        if (u.grupo_id === grpId) {
            window.ui?.showNotification('El grupo seleccionado coincide con el actual. Elegí un grupo diferente.', 'warning');
            return;
        }
        if (motivo.length < 5) {
            window.ui?.showNotification('Ingresá un motivo claro de modificación (mínimo 5 caracteres) para el registro de auditoría.', 'error');
            return;
        }

        const newGrp = (this._assignGroupCatalog || []).find((g) => g.grupo_id === grpId);
        if (!newGrp) {
            window.ui?.showNotification('El grupo seleccionado no es válido.', 'error');
            return;
        }

        this._assignGroupPendingConfirm = { unidadId: u.id, nuevoGrupoId: newGrp.grupo_id, motivo, newGrp };

        const normAnt = ctx.normativaActual;
        const encAntTxt = normAnt && normAnt.configurada
            ? `${normAnt.etiqueta_publica || normAnt.regimen_normativo} (${this._formatPeriodosTxt(normAnt.periodos_autorizados_anios)})`
            : 'Sin configuración normativa activa';
        const encNuevoTxt = newGrp.es_cooperativa
            ? 'Cooperativa — No sujeto a alquiler municipal (sin períodos)'
            : (newGrp.configurada
                ? `${newGrp.etiqueta_publica || 'Temporario municipal'} (${this._formatPeriodosTxt(newGrp.periodos_autorizados_anios)} · ${newGrp.ordenanza_referencia || 'Ord. 2699/25'} Art. 41)`
                : 'Sin configuración normativa activa');

        const confirmBox = document.getElementById('agrup-confirm-box');
        if (confirmBox) {
            confirmBox.className = 'agrup-confirm-card';
            confirmBox.innerHTML = `
                <div style="font-weight:700; color:var(--primary);"><i class="fa-solid fa-clipboard-check"></i> Confirmación explícita requerida antes de guardar</div>
                <div class="agrup-confirm-grid">
                    <div><span class="text-muted">Unidad funeraria:</span> <strong>Nicho N° ${this.esc(this.fmtNum(u.numero_original))}</strong> <code>${this.esc(u.codigo_interno || '')}</code></div>
                    <div><span class="text-muted">Sector:</span> <strong>${this.esc(u.sector?.nombre || newGrp.sector_nombre || 'Galerías de Nicheras')}</strong></div>
                    <div><span class="text-muted">Grupo anterior:</span> <strong>${this.esc(u.grupo ? `${u.grupo.codigo} (${u.grupo.nombre})` : 'Sin grupo asignado')}</strong></div>
                    <div><span class="text-muted">Nuevo grupo:</span> <strong>${this.esc(newGrp.codigo)} (${this.esc(newGrp.nombre)})</strong></div>
                    <div><span class="text-muted">Encuadre anterior:</span> ${this.esc(encAntTxt)}</div>
                    <div><span class="text-muted">Nuevo encuadre:</span> <strong>${this.esc(encNuevoTxt)}</strong></div>
                    <div style="grid-column:1/-1;"><span class="text-muted">Motivo (auditoría):</span> ${this.esc(motivo)}</div>
                </div>
            `;
            confirmBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }

        const prevBtn = document.getElementById('agrup-preview-btn');
        if (prevBtn) prevBtn.classList.add('hidden');
        const execBtn = document.getElementById('agrup-execute-btn');
        if (execBtn) execBtn.classList.remove('hidden');
    }

    async executeAssignGroup() {
        if (!this.isAdmin() || !this._assignGroupPendingConfirm || this._assignGroupSubmitting) return;
        const { unidadId, nuevoGrupoId, motivo } = this._assignGroupPendingConfirm;
        const execBtn = document.getElementById('agrup-execute-btn');

        this._assignGroupSubmitting = true;
        if (execBtn) execBtn.disabled = true;

        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('asignar_grupo_unidad', {
                    p_unidad_id: unidadId,
                    p_nuevo_grupo_id: nuevoGrupoId,
                    p_motivo: motivo
                }),
                { requireAuth: true }
            );
            const info = res.data || {};
            const warns = Array.isArray(info.advertencias) ? info.advertencias : [];
            window.ui?.showNotification(
                `Grupo ${info.grupo_nuevo_codigo || ''} asignado correctamente a la unidad N° ${this.fmtNum(info.numero_original)} (operación auditada).`,
                warns.length ? 'warning' : 'success'
            );
            window.ui?.closeModal('modal-asignar-grupo');

            // Refrescar ficha de unidad, padrón e indicadores de concesiones
            await this.openUnitDetail(unidadId);
            await this.refreshView();
            if (window.concesionesManager && typeof window.concesionesManager._refreshAfterMutation === 'function') {
                await window.concesionesManager._refreshAfterMutation();
            }
            window.ui?.loadAuthenticatedSummary?.(true);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._assignGroupSubmitting = false;
            if (execBtn) execBtn.disabled = false;
        }
    }
}

window.padronManager = new PadronManager();
