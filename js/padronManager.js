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

    canWrite() {
        return Boolean(window.auth && window.auth.canWrite());
    }

    resetOnLogout() {
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.currentRows = [];
        this.titularesByUnidad.clear();
        this.inconsistenciasCountByUnidad.clear();
        this.activeDetail = null;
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
            list.push({ key: 'grupoCodigo', label: `Grupo: ${this.state.grupoCodigo}` });
        }
        if (this.state.estadoVencimiento) {
            const estLabels = {
                perpetuo: 'Perpetuo',
                vigente: 'Vigente',
                proximo_vencer: 'Próximo a vencer',
                vencido: 'Vencido',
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
                this.grupos.map((g) => `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}${g.planta_nivel && g.planta_nivel !== 'unica' ? ` (${this.esc(g.planta_nivel)})` : ''}</option>`).join('');
            if (prevGrp && this.grupos.some((g) => g.codigo === prevGrp)) {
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
            const ubicHtml = ubicParts.length
                ? `<div class="padron-cell-main">${this.esc(ubicParts.slice(0, 2).join(' · '))}</div>
                   ${ubicParts.length > 2 ? `<div class="padron-cell-sub">${this.esc(ubicParts.slice(2).join(' · '))}</div>` : ''}`
                : '<span class="text-muted text-sm">Sin ubicación asignada</span>';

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

            return `<tr>
                <td>
                    <div class="padron-cell-main" style="font-weight:700;">${this.esc(u.numero_original || 'S/N')} ${revBadge}${incBadge}</div>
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
                st.unidades.rows.map((u) => `
                    <div class="search-result-row">
                        <div>
                            <strong>${this.esc(u.numero_original || 'S/N')}</strong>
                            ${this._formatCategoriaBadge(u.categoria_normalizada)}
                            ${this._formatVencimientoBadge(u.estado_vencimiento_calculado)}
                            <div class="padron-cell-sub">
                                <code>${this.esc(u.codigo_interno || '')}</code>
                                ${u.sector_nombre ? ` · ${this.esc(u.sector_nombre)}` : ''}
                                ${u.grupo_codigo ? ` · ${this.esc(u.grupo_codigo)}` : ''}
                                ${u.calle_original ? ` · Calle ${this.esc(u.calle_original)}` : ''}
                                · ${u.fallecidos_activos ?? 0} alojados
                            </div>
                        </div>
                        <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(u.unidad_id)}')">
                            <i class="fa-solid fa-eye"></i> Ver Ficha
                        </button>
                    </div>
                `).join('')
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
                            <i class="fa-solid fa-arrow-up-right-from-square"></i> ${this.esc(this._formatCategoriaShort(rel.categoria_normalizada))} ${this.esc(rel.numero_original || 'S/N')}${rel.es_vigente ? '' : ' (Hist.)'}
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
                            <i class="fa-solid fa-location-crosshairs"></i> ${this.esc(this._formatCategoriaShort(o.categoria_normalizada))} ${this.esc(o.numero_original || 'S/N')}${o.activa ? '' : ' (Hist.)'}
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
            const [tSettled, oSettled, cSettled, incIdSettled, incOrigSettled, normSettled] = await Promise.allSettled([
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
                )
            ]);

            if (reqSeq !== this._detailReqSeq) return;

            const errors = {
                titulares: null,
                ocupaciones: null,
                concesiones: null,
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

            // 3. Cargar historial completo de auditoría (unidad + titularidades + titulares + ocupaciones + fallecidos + concesiones)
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

                const idArray = Array.from(relatedIds);
                const audTables = [
                    'unidades_funerarias',
                    'unidad_titulares',
                    'titulares',
                    'ocupaciones_fallecidos',
                    'fallecidos',
                    'concesiones_alquileres'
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
                inconsistencias,
                auditoria,
                auditoriaTotal,
                errors
            };
            this._renderUnitDetailModal();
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
            titleEl.innerHTML = `<i class="fa-solid fa-monument" style="color:#0284c7;"></i> ${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(u.numero_original || 'S/N')}`;
        }
        if (actionsEl) {
            actionsEl.innerHTML = writable
                ? `<button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openEditUnitModal('${this.esc(u.id)}')">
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
                        <span class="tag-status gray">${this.esc(inc.estado_revision || 'pendiente')}</span>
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
                <div class="detail-section" id="detail-section-identificacion">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-location-dot" style="color:#0284c7;"></i> Identificación, Ubicación y Capacidad</h4>
                        ${u.requiere_revision ? '<span class="tag-status yellow"><i class="fa-solid fa-flag"></i> Requiere revisión</span>' : ''}
                    </div>
                    <div class="detail-meta-grid">
                        <div><span>Número original:</span> <strong>${this.esc(u.numero_original || 'S/N')}</strong></div>
                        <div><span>Código interno:</span> <code>${this.esc(u.codigo_interno || '—')}</code></div>
                        <div><span>Categoría normalizada:</span> ${this._formatCategoriaBadge(u.categoria_normalizada)}</div>
                        <div><span>Categoría original:</span> ${this.esc(u.categoria_original || '—')}</div>
                        <div><span>Sector:</span> ${this.esc(u.sector?.nombre || 'Sin asignar')}</div>
                        <div><span>Grupo / Galería:</span> ${this.esc(u.grupo ? `${u.grupo.codigo} (${u.grupo.nombre})` : (u.grupo_original || '—'))}</div>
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
                </div>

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
                        normBannerHtml = `<div class="norm-banner warn" style="margin-bottom:0.75rem;">
                            <i class="fa-solid fa-triangle-exclamation" style="color:#dc2626;"></i>
                            <div>
                                <strong>Sin configuración normativa activa:</strong> ${this.esc(norm.mensaje_normativo || 'El administrador debe asignar grupo/configuración antes de otorgar o renovar concesiones ordinarias.')}
                            </div>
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

                ${renderInconsistenciasSection()}
                ${renderAuditoriaSection()}
            `;
        }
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

        window.ui?.openModal('modal-unidad-form');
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
            if (title) title.innerHTML = `<i class="fa-solid fa-pen"></i> Editar Unidad N° ${this.esc(u.numero_original || 'S/N')}`;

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
            grupo_id: getVal('uform-grupo-id') || null,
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
}

window.padronManager = new PadronManager();
