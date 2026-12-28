/* ==========================================================================
   HISTORICO MANAGER — ETAPA 4.5 (RELEVAMIENTO C1/C2/C3 Y FOTOGRAFÍAS)
   ==========================================================================
   - 100 % conectado a PostgreSQL + Supabase Storage privado ('cementerio-fotos').
   - Carga diferida de miniaturas WebP por página (batch signed URLs); los
     originales solo se descargan bajo demanda al abrir el visor ampliado.
   - Visor ampliado con zoom, desplazamiento (pan), navegación multi-foto,
     indicador de carga, manejo de errores y renovación de URLs firmadas.
   - Vinculación manual verificada y rectificación auditada (Solo Admin) con
     cardinalidad N:1 (sin fusiones ni creación automática de titulares/restos).
   - Flujo consistente en dos fases para carga de nuevas fotografías
     (pendiente_carga -> subida original + miniatura WebP con upsert:false ->
     confirmar_carga_fotografia verificando objetos físicos en Storage).
   ========================================================================== */

class HistoricoManager {
    constructor() {
        this.initialized = false;
        this.summary = null;
        this.storageState = null;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            totalPages: 1,
            search: '',
            sectorCodigo: '',
            conFoto: '',
            vinculacion: '',
            soloRevision: false,
            orderBy: 'codigo_historico',
            ascending: true
        };

        this.currentRows = [];
        this.activeDetail = null;

        // Guardias anti-condición de carrera
        this._listReqSeq = 0;
        this._summaryReqSeq = 0;
        this._detailReqSeq = 0;
        this._viewerReqSeq = 0;
        this._unitPickSeq = 0;
        this._searchTimer = null;
        this._unitPickTimer = null;
        this._isSubmitting = false;

        // Estado del Visor Ampliado
        this._viewerPhotos = [];
        this._viewerIndex = 0;
        this._viewerZoom = 1;
        this._viewerPanX = 0;
        this._viewerPanY = 0;
        this._viewerDragging = false;
        this._viewerDragStartX = 0;
        this._viewerDragStartY = 0;
        this._viewerLastImgUrl = null;
        this._viewerKeyHandler = null;

        // Estado de Vinculación Manual (Solo Admin)
        this._linkContext = null; // { relev, selectedUnit, pendingPayload, idempotencyKey }

        // Estado de Carga de Nueva Fotografía (Admin / Operador)
        this._uploadContext = null; // { relevamientoId, unidadId, contextLabel, file, validated, thumb, idempotencyKey, pendingFotoId, uploadedPaths }

        // Estado de Edición / Archivo de Fotografía
        this._editPhotoContext = null;
        this._archivePhotoContext = null;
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

    _genKey(prefix = 'hist') {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return `${prefix}_${crypto.randomUUID()}`;
        }
        return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    }

    _valOrEmpty(val) {
        const s = String(val ?? '').trim();
        return s ? this.esc(s) : '<span class="text-muted">Sin información registrada</span>';
    }

    _formatBytes(bytes) {
        const n = Number(bytes || 0);
        if (!Number.isFinite(n) || n <= 0) return '—';
        if (n < 1024) return `${n} B`;
        if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / 1048576).toFixed(2)} MB`;
    }

    _formatDate(iso) {
        if (!iso) return 'Sin información registrada';
        const s = String(iso).slice(0, 10);
        const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) return `${m[3]}/${m[2]}/${m[1]}`;
        return s;
    }

    _formatDateTime(ts) {
        if (!ts) return '—';
        try {
            return new Date(ts).toLocaleString('es-AR', {
                timeZone: 'America/Argentina/Cordoba',
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit'
            });
        } catch (_) {
            return String(ts);
        }
    }

    _formatEstadoConservacion(est) {
        const map = {
            muy_bueno: 'Muy bueno',
            bueno: 'Bueno',
            regular: 'Regular',
            malo: 'Malo',
            muy_malo: 'Muy malo',
            deteriorado_herrumbrado: 'Deteriorado / Herrumbrado',
            destruido_ruinoso: 'Destruido / Ruinoso',
            renovado: 'Renovado',
            sin_especificar: 'Sin especificar'
        };
        return map[est] || est || 'Sin especificar';
    }

    _conservacionBadgeClass(est) {
        if (est === 'muy_bueno' || est === 'bueno' || est === 'renovado') return 'green';
        if (est === 'regular') return 'yellow';
        if (est === 'malo' || est === 'muy_malo' || est === 'deteriorado_herrumbrado' || est === 'destruido_ruinoso') return 'red';
        return 'gray';
    }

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

    _formatFotoEstadoBadge(estado) {
        if (estado === 'disponible') return '<span class="tag-status green">Disponible</span>';
        if (estado === 'duplicado_contenido_en_revision') return '<span class="tag-status yellow" title="Imagen con huella SHA-256 repetida en otra ficha histórica (conservada sin borrar)">Duplicado en revisión</span>';
        if (estado === 'archivada') return '<span class="tag-status gray">Archivada (baja lógica)</span>';
        if (estado === 'pendiente_carga') return '<span class="tag-status blue">Pendiente carga</span>';
        if (estado === 'enlace_roto') return '<span class="tag-status red">Archivo faltante</span>';
        return `<span class="tag-status gray">${this.esc(estado || '—')}</span>`;
    }

    resetOnLogout() {
        this.summary = null;
        this.storageState = null;
        this.currentRows = [];
        this.activeDetail = null;
        this._listReqSeq++;
        this._summaryReqSeq++;
        this._detailReqSeq++;
        this._viewerReqSeq++;
        this._unitPickSeq++;
        this._isSubmitting = false;
        this._viewerPhotos = [];
        this._linkContext = null;
        this._uploadContext = null;
        this._editPhotoContext = null;
        this._archivePhotoContext = null;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            totalPages: 1,
            search: '',
            sectorCodigo: '',
            conFoto: '',
            vinculacion: '',
            soloRevision: false,
            orderBy: 'codigo_historico',
            ascending: true
        };

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        ['historico-search-input', 'historico-filter-sector', 'historico-filter-foto', 'historico-filter-vinculacion'].forEach((id) => setVal(id, ''));
        setVal('historico-sort-select', 'codigo_historico:asc');
        setVal('historico-pagesize-select', '25');
        const revEl = document.getElementById('historico-filter-revision');
        if (revEl) revEl.checked = false;

        const panel = document.getElementById('historico-summary-panel');
        if (panel) panel.innerHTML = '';
        const tbody = document.getElementById('historico-table-body');
        if (tbody) tbody.innerHTML = '';
        const chips = document.getElementById('historico-active-filters');
        if (chips) { chips.classList.add('hidden'); chips.innerHTML = ''; }
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const searchEl = document.getElementById('historico-search-input');
        if (searchEl) {
            searchEl.addEventListener('input', () => {
                clearTimeout(this._searchTimer);
                this._searchTimer = setTimeout(() => {
                    this.state.search = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadHistoricoPage();
                }, 320);
            });
            searchEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.state.search = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadHistoricoPage();
                }
            });
        }

        const bindChange = (id, prop, isBool = false) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('change', () => {
                this.state[prop] = isBool ? Boolean(el.checked) : el.value;
                this.state.page = 1;
                this.loadHistoricoPage();
            });
        };

        bindChange('historico-filter-sector', 'sectorCodigo');
        bindChange('historico-filter-foto', 'conFoto');
        bindChange('historico-filter-vinculacion', 'vinculacion');
        bindChange('historico-filter-revision', 'soloRevision', true);

        const sortEl = document.getElementById('historico-sort-select');
        if (sortEl) {
            sortEl.addEventListener('change', () => {
                const [col, dir] = sortEl.value.split(':');
                this.state.orderBy = col || 'codigo_historico';
                this.state.ascending = dir !== 'desc';
                this.state.page = 1;
                this.loadHistoricoPage();
            });
        }

        const sizeEl = document.getElementById('historico-pagesize-select');
        if (sizeEl) {
            sizeEl.addEventListener('change', () => {
                this.state.pageSize = Math.min(Math.max(parseInt(sizeEl.value, 10) || 25, 1), 100);
                this.state.page = 1;
                this.loadHistoricoPage();
            });
        }

        // Buscador de unidad funeraria dentro del modal de Vinculación Manual
        const linkUnitSearch = document.getElementById('hlink-unit-search');
        if (linkUnitSearch) {
            linkUnitSearch.addEventListener('input', () => {
                clearTimeout(this._unitPickTimer);
                this._unitPickTimer = setTimeout(() => this.searchUnitsForLink(), 280);
            });
            linkUnitSearch.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._unitPickTimer);
                    this.searchUnitsForLink();
                }
            });
        }
        const linkCatEl = document.getElementById('hlink-unit-categoria');
        if (linkCatEl) {
            linkCatEl.addEventListener('change', () => this.searchUnitsForLink());
        }

        // Entradas de archivo y cámara para carga de fotografías
        const fileInp = document.getElementById('fsub-file-input');
        if (fileInp) {
            fileInp.addEventListener('change', (e) => {
                const file = e.target?.files?.[0];
                if (file) this.handleFileSelected(file);
            });
        }
        const camInp = document.getElementById('fsub-camera-input');
        if (camInp) {
            camInp.addEventListener('change', (e) => {
                const file = e.target?.files?.[0];
                if (file) this.handleFileSelected(file);
            });
        }

        // Eventos del visor ampliado (pan/drag + rueda del mouse)
        this._bindViewerStageEvents();
    }

    async onTabActivated() {
        if (!window.auth || !window.auth.isLoggedIn) return;
        this.bindEvents();
        await Promise.all([
            this.loadSummary(),
            this.loadHistoricoPage()
        ]);
    }

    /* ======================================================================
       PANEL DE RESUMEN + ESTADO DE ALMACENAMIENTO PRIVADO (STORAGE)
       ====================================================================== */
    async loadSummary() {
        const seq = ++this._summaryReqSeq;
        const panel = document.getElementById('historico-summary-panel');
        if (panel && !this.summary) {
            panel.innerHTML = '<div class="text-sm text-muted" style="padding:0.75rem;"><i class="fa-solid fa-spinner fa-spin"></i> Consultando resumen del relevamiento histórico y Storage privado...</div>';
        }
        try {
            const gw = window.supabaseGateway;
            const [resS, storS] = await Promise.allSettled([
                gw.execute((c) => c.rpc('obtener_resumen_relevamiento_historico'), { dedupeKey: 'hist:resumen', requireAuth: true }),
                gw.execute((c) => c.rpc('obtener_estado_almacenamiento_fotos'), { dedupeKey: 'hist:storage', requireAuth: true })
            ]);
            if (seq !== this._summaryReqSeq) return;

            if (resS.status === 'fulfilled') {
                const row = Array.isArray(resS.value?.data) ? resS.value.data[0] : resS.value?.data;
                if (row) this.summary = row;
            }
            if (storS.status === 'fulfilled') {
                const srow = Array.isArray(storS.value?.data) ? storS.value.data[0] : storS.value?.data;
                if (srow) this.storageState = srow;
            }
            if (!this.summary && resS.status === 'rejected') {
                throw resS.reason;
            }

            this._renderSummaryPanel();

            const badge = document.getElementById('badge-historico-count');
            if (badge && this.summary) {
                badge.textContent = Number(this.summary.total_fichas || 0).toLocaleString('es-AR');
            }
            const kpiHist = document.getElementById('kpi-historico');
            if (kpiHist && this.summary) kpiHist.textContent = Number(this.summary.total_fichas || 0).toLocaleString('es-AR');
            const kpiFotos = document.getElementById('kpi-fotos');
            if (kpiFotos && this.summary) kpiFotos.textContent = Number(this.summary.total_fotos_activas || 0).toLocaleString('es-AR');
        } catch (err) {
            if (seq !== this._summaryReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (panel) {
                panel.innerHTML = `<div class="detail-error-box">
                    <span><i class="fa-solid fa-triangle-exclamation"></i> Error al cargar el resumen histórico: ${this.esc(norm.message)}</span>
                    <button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.loadSummary()">Reintentar</button>
                </div>`;
            }
        }
    }

    _renderSummaryPanel() {
        const panel = document.getElementById('historico-summary-panel');
        const s = this.summary;
        if (!panel || !s) return;

        const fmt = (n) => Number(n || 0).toLocaleString('es-AR');
        const st = this.state;
        const card = (key, title, val, sub, accent, active, actionJs) => `
            <button type="button" class="conc-kpi-card ${active ? 'active' : ''}" data-hkpi="${this.esc(key)}" style="--kpi-accent:${accent};" onclick="${actionJs}">
                <span class="conc-kpi-title">${this.esc(title)}</span>
                <span class="conc-kpi-val">${fmt(val)}</span>
                <span class="conc-kpi-sub">${this.esc(sub)}</span>
            </button>
        `;

        const stor = this.storageState;
        const storBarHtml = stor ? (() => {
            const pct = Math.min(100, Number(stor.porcentaje_cuota_usado || 0));
            const barColor = pct >= 85 ? '#ef4444' : (pct >= 65 ? '#f59e0b' : '#10b981');
            const consOk = Number(stor.metadatos_sin_archivo || 0) === 0 && Number(stor.archivos_huerfanos || 0) === 0;
            return `
                <div class="hist-storage-bar" id="hist-storage-status-bar">
                    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem;">
                        <div class="text-sm">
                            <i class="fa-solid fa-lock" style="color:#10b981;"></i>
                            <strong>Bucket privado <code>${this.esc(stor.bucket_id)}</code>:</strong>
                            ${fmt(stor.total_objetos_storage)} objetos (${fmt(stor.objetos_originales)} originales + ${fmt(stor.objetos_miniaturas)} miniaturas WebP) ·
                            <strong>${Number(stor.mb_totales || 0).toLocaleString('es-AR')} MB</strong> / ${Number(stor.plan_cuota_storage_mb || 1024).toLocaleString('es-AR')} MB
                            (<strong>${Number(stor.porcentaje_cuota_usado || 0).toLocaleString('es-AR')} %</strong> usado · ${Number(stor.mb_disponibles || 0).toLocaleString('es-AR')} MB libres en plan Free)
                        </div>
                        <div style="display:flex; gap:0.4rem; flex-wrap:wrap; align-items:center;">
                            <span class="tag-status ${consOk ? 'green' : 'red'}" title="Verificación directa entre public.fotografias y storage.objects">
                                ${consOk ? '<i class="fa-solid fa-circle-check"></i> Consistencia 100 % (0 rotos · 0 huérfanos)' : `<i class="fa-solid fa-triangle-exclamation"></i> Rotos: ${stor.metadatos_sin_archivo} · Huérfanos: ${stor.archivos_huerfanos}`}
                            </span>
                            ${Number(stor.grupos_sha256_duplicados || 0) > 0 ? `<span class="tag-status yellow" title="Fotografías históricas con contenido SHA-256 repetido conservadas para revisión administrativa">${stor.grupos_sha256_duplicados} pares SHA-256 en revisión (${stor.registros_duplicados_rev} fotos)</span>` : ''}
                        </div>
                    </div>
                    <div class="hist-quota-track" title="Consumo actual del bucket privado (${pct} %)">
                        <div class="hist-quota-fill" style="width:${pct}%; background:${barColor};"></div>
                    </div>
                </div>
            `;
        })() : '';

        panel.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.65rem;">
                <div class="text-sm">
                    <strong>Relevamiento Patrimonial Histórico — Sectores C1, C2 y C3</strong>
                    <span class="tag-status purple" style="margin-left:6px;"><i class="fa-solid fa-shield-halved"></i> Datos originales preservados</span>
                </div>
                <small class="text-muted">Pulsá cualquier indicador para filtrar. Sectores (C1+C2+C3 = ${fmt(s.total_fichas)}), Fotografía (Con+Sin = ${fmt(s.total_fichas)}) y Vinculación (Vinculadas+Pendientes = ${fmt(s.total_fichas)}) son particiones excluyentes independientes.</small>
            </div>

            <div class="conc-kpi-grid">
                ${card('total', 'Total Fichas', s.total_fichas, 'Relevamiento completo', '#8b5cf6', !st.sectorCodigo && !st.conFoto && !st.vinculacion && !st.soloRevision, "historicoManager.applyQuickPreset('total')")}
                ${card('C1', 'Sector C1', s.total_c1, 'Fichas históricas C1', '#0284c7', st.sectorCodigo === 'C1', "historicoManager.applyQuickPreset('C1')")}
                ${card('C2', 'Sector C2', s.total_c2, 'Fichas históricas C2', '#0ea5e9', st.sectorCodigo === 'C2', "historicoManager.applyQuickPreset('C2')")}
                ${card('C3', 'Sector C3', s.total_c3, 'Fichas históricas C3', '#6366f1', st.sectorCodigo === 'C3', "historicoManager.applyQuickPreset('C3')")}
                ${card('con_foto', 'Con Fotografía', s.fichas_con_foto, `${fmt(s.total_fotos_activas)} fotos activas`, '#10b981', st.conFoto === 'con_foto', "historicoManager.applyQuickPreset('con_foto')")}
                ${card('sin_foto', 'Sin Fotografía', s.fichas_sin_foto, 'Pendientes de registro visual', '#f59e0b', st.conFoto === 'sin_foto', "historicoManager.applyQuickPreset('sin_foto')")}
                ${card('vinculada', 'Vinculadas', s.fichas_vinculadas, 'Vínculo verificado con padrón', '#0d9488', st.vinculacion === 'vinculada', "historicoManager.applyQuickPreset('vinculada')")}
                ${card('sin_vincular', 'Pend. Vinculación', s.fichas_pendientes_vinculacion, 'Sin unidad asignada aún', '#64748b', st.vinculacion === 'sin_vincular', "historicoManager.applyQuickPreset('sin_vincular')")}
            </div>

            <div class="conc-transversal-bar">
                <span class="text-sm text-muted" style="font-weight:600;">
                    <i class="fa-solid fa-flag"></i> Indicador transversal <small>(puede superponerse con los anteriores)</small>:
                </span>
                <button type="button" id="hist-pill-revision" class="conc-pill-btn ${st.soloRevision ? 'active' : ''}" onclick="historicoManager.applyQuickPreset('revision')">
                    Requieren revisión: <strong>${fmt(s.fichas_requiere_revision)}</strong>
                </button>
                <span class="text-sm text-muted" style="margin-left:auto;">
                    <i class="fa-solid fa-bolt"></i> Solo se cargan miniaturas WebP de la página visible; los originales se descargan al abrir el visor.
                </span>
            </div>
            ${storBarHtml}
        `;
    }

    applyQuickPreset(preset) {
        clearTimeout(this._searchTimer);
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        this.state.search = '';
        this.state.sectorCodigo = '';
        this.state.conFoto = '';
        this.state.vinculacion = '';
        this.state.soloRevision = false;
        this.state.page = 1;

        ['historico-search-input', 'historico-filter-sector', 'historico-filter-foto', 'historico-filter-vinculacion']
            .forEach((id) => setVal(id, ''));
        const revEl = document.getElementById('historico-filter-revision');
        if (revEl) revEl.checked = false;

        if (['C1', 'C2', 'C3'].includes(preset)) {
            this.state.sectorCodigo = preset;
            setVal('historico-filter-sector', preset);
        } else if (preset === 'con_foto' || preset === 'sin_foto') {
            this.state.conFoto = preset;
            setVal('historico-filter-foto', preset);
        } else if (preset === 'vinculada' || preset === 'sin_vincular') {
            this.state.vinculacion = preset;
            setVal('historico-filter-vinculacion', preset);
        } else if (preset === 'revision') {
            this.state.soloRevision = true;
            if (revEl) revEl.checked = true;
        }

        this._renderSummaryPanel();
        this.loadHistoricoPage();
    }

    /* ======================================================================
       FILTROS, CHIPS ACTIVOS Y LISTADO PAGINADO CON MINIATURAS DIFERIDAS
       ====================================================================== */
    _syncStateFromDOM() {
        const getVal = (id) => document.getElementById(id)?.value ?? '';
        const sEl = document.getElementById('historico-search-input');
        if (sEl) this.state.search = sEl.value.trim();
        this.state.sectorCodigo = getVal('historico-filter-sector');
        this.state.conFoto = getVal('historico-filter-foto');
        this.state.vinculacion = getVal('historico-filter-vinculacion');
        const revEl = document.getElementById('historico-filter-revision');
        if (revEl) this.state.soloRevision = Boolean(revEl.checked);
        const sortEl = document.getElementById('historico-sort-select');
        if (sortEl && sortEl.value) {
            const [col, dir] = sortEl.value.split(':');
            this.state.orderBy = col || 'codigo_historico';
            this.state.ascending = dir !== 'desc';
        }
        const sizeEl = document.getElementById('historico-pagesize-select');
        if (sizeEl) {
            this.state.pageSize = Math.min(Math.max(parseInt(sizeEl.value, 10) || 25, 1), 100);
        }
    }

    _getActiveFilterDescriptors() {
        const list = [];
        const s = this.state;
        if (s.sectorCodigo) list.push({ key: 'sectorCodigo', label: `Sector: ${s.sectorCodigo}` });
        if (s.conFoto) list.push({ key: 'conFoto', label: s.conFoto === 'con_foto' ? 'Con fotografía' : 'Sin fotografía' });
        if (s.vinculacion) list.push({ key: 'vinculacion', label: s.vinculacion === 'vinculada' ? 'Vinculadas a unidad' : 'Pendientes de vinculación' });
        if (s.soloRevision) list.push({ key: 'soloRevision', label: 'Solo requiere revisión' });
        const cleanSearch = window.supabaseGateway ? window.supabaseGateway.sanitizeFilterValue(s.search) : s.search;
        if (cleanSearch) list.push({ key: 'search', label: `Búsqueda: "${cleanSearch}"` });
        return list;
    }

    _renderActiveFilterChips() {
        const container = document.getElementById('historico-active-filters');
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
                    <button type="button" title="Quitar filtro" onclick="historicoManager.removeFilter('${this.esc(f.key)}')">&times;</button>
                </span>
            `).join('')}
        `;
    }

    removeFilter(key) {
        const map = {
            search: 'historico-search-input',
            sectorCodigo: 'historico-filter-sector',
            conFoto: 'historico-filter-foto',
            vinculacion: 'historico-filter-vinculacion'
        };
        if (key === 'soloRevision') {
            this.state.soloRevision = false;
            const el = document.getElementById('historico-filter-revision');
            if (el) el.checked = false;
        } else if (map[key]) {
            this.state[key] = '';
            const el = document.getElementById(map[key]);
            if (el) el.value = '';
        }
        this.state.page = 1;
        this._renderSummaryPanel();
        this.loadHistoricoPage();
    }

    clearFilters() {
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        this.state.search = '';
        this.state.sectorCodigo = '';
        this.state.conFoto = '';
        this.state.vinculacion = '';
        this.state.soloRevision = false;
        this.state.page = 1;
        ['historico-search-input', 'historico-filter-sector', 'historico-filter-foto', 'historico-filter-vinculacion'].forEach((id) => setVal(id, ''));
        const revEl = document.getElementById('historico-filter-revision');
        if (revEl) revEl.checked = false;
        this._renderSummaryPanel();
        this.loadHistoricoPage();
    }

    async loadHistoricoPage() {
        this._syncStateFromDOM();
        this._renderActiveFilterChips();
        this._renderSummaryPanel();

        const reqSeq = ++this._listReqSeq;
        const tbody = document.getElementById('historico-table-body');
        const infoEl = document.getElementById('historico-pagination-info');
        const statusEl = document.getElementById('historico-query-status');

        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center" style="padding:2rem;">
                <i class="fa-solid fa-spinner fa-spin"></i> Consultando fichas históricas en PostgreSQL...
            </td></tr>`;
        }

        const cleanSearch = window.supabaseGateway.sanitizeFilterValue(this.state.search) || null;
        const offset = (this.state.page - 1) * this.state.pageSize;
        const params = {
            p_termino: cleanSearch,
            p_sector_codigo: this.state.sectorCodigo || null,
            p_con_foto: this.state.conFoto || null,
            p_vinculacion: this.state.vinculacion || null,
            p_solo_revision: Boolean(this.state.soloRevision),
            p_order_by: this.state.orderBy || 'codigo_historico',
            p_ascending: Boolean(this.state.ascending),
            p_limit: this.state.pageSize,
            p_offset: offset
        };

        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_relevamiento_historico_unaccent', params),
                { dedupeKey: `hist:list:${JSON.stringify(params)}`, requireAuth: true }
            );
            if (reqSeq !== this._listReqSeq) return;

            const rows = res.data || [];
            const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;

            if (total === 0 && this.state.page > 1) {
                this.state.page = 1;
                return this.loadHistoricoPage();
            }

            this.currentRows = rows;
            this.state.total = total;
            this.state.totalPages = Math.max(1, Math.ceil(total / this.state.pageSize));
            if (this.state.page > this.state.totalPages) {
                this.state.page = this.state.totalPages;
                return this.loadHistoricoPage();
            }

            this._renderTable();
            this._updatePaginationUI();

            const activeCnt = this._getActiveFilterDescriptors().length;
            if (statusEl) {
                statusEl.textContent = activeCnt > 0
                    ? `${total.toLocaleString('es-AR')} fichas históricas coincidentes en PostgreSQL (${activeCnt} ${activeCnt === 1 ? 'criterio activo' : 'criterios combinados con Y/AND'})`
                    : `${total.toLocaleString('es-AR')} fichas históricas en PostgreSQL (paginación real, miniaturas diferidas)`;
            }

            // Cargar miniaturas WebP firmadas EN LOTE solo para la página visible
            const thumbPaths = rows
                .filter((r) => r.tiene_foto && (r.foto_path_miniatura || r.foto_path_original))
                .map((r) => r.foto_path_miniatura || r.foto_path_original);
            if (thumbPaths.length) {
                await this.hydrateThumbnails(document.getElementById('historico-table-body'), thumbPaths, reqSeq);
            }
        } catch (err) {
            if (reqSeq !== this._listReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="6" class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Error al consultar relevamiento histórico: ${this.esc(norm.message)}
                    <div class="mt-2"><button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.loadHistoricoPage()">Reintentar</button></div>
                </td></tr>`;
            }
            if (infoEl) infoEl.textContent = 'Error al cargar';
            if (statusEl) statusEl.textContent = `Error de consulta: ${norm.message}`;
        }
    }

    _renderTable() {
        const tbody = document.getElementById('historico-table-body');
        if (!tbody) return;

        if (!this.currentRows.length) {
            const active = this._getActiveFilterDescriptors();
            tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted" style="padding:2.2rem;">
                <i class="fa-solid fa-landmark-dome" style="font-size:1.5rem; margin-bottom:0.5rem; display:block;"></i>
                No existen fichas históricas que coincidan con ${active.length ? 'la combinación de filtros aplicada' : 'los criterios seleccionados'}.
                ${active.length ? '<div class="mt-2"><button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.clearFilters()">Limpiar filtros</button></div>' : ''}
            </td></tr>`;
            return;
        }

        const isAdmin = this.isAdmin();

        tbody.innerHTML = this.currentRows.map((r) => {
            const thumbPath = r.foto_path_miniatura || r.foto_path_original || '';
            const thumbCell = r.tiene_foto && thumbPath
                ? `<div class="hist-thumb-slot" data-thumb-path="${this.esc(thumbPath)}" onclick="historicoManager.openRowQuickViewer('${this.esc(r.relevamiento_id)}')" title="Clic para abrir fotografía original ampliada">
                        <div class="hist-thumb-loading"><i class="fa-solid fa-spinner fa-spin"></i></div>
                        ${r.fotos_count > 1 ? `<span class="hist-thumb-count">${r.fotos_count}</span>` : ''}
                   </div>`
                : `<div class="hist-thumb-empty" title="Ficha histórica sin fotografía registrada">
                        <i class="fa-regular fa-image"></i>
                        <span>Sin foto</span>
                   </div>`;

            const vincHtml = r.unidad_funeraria_id && r.vinculo_unidad_verificado
                ? `<div>
                        <button type="button" class="btn-link-inline" onclick="padronManager.openUnitDetail('${this.esc(r.unidad_funeraria_id)}')" title="Abrir Ficha Integral de la Unidad Funeraria vinculada">
                            <strong>${this.esc(this._formatCategoriaShort(r.unidad_categoria))} N° ${this.esc(this.fmtNum(r.unidad_numero_original))}</strong>
                            <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:0.72rem; margin-left:4px;"></i>
                        </button>
                   </div>
                   <div class="padron-cell-sub"><code>${this.esc(r.unidad_codigo_interno || '')}</code>${r.unidad_grupo_codigo ? ` · ${this.esc(r.unidad_grupo_codigo)}` : ''}</div>`
                : `<span class="tag-status gray">Pendiente vinculación</span>`;

            const ubicParts = [];
            if (r.fila_original) ubicParts.push(`Fila/Pasaje: ${r.fila_original}`);
            if (r.calle_original) ubicParts.push(r.calle_original);

            return `<tr>
                <td style="width:92px;">${thumbCell}</td>
                <td>
                    <div class="padron-cell-main">
                        <span class="tag-status purple" style="margin-right:4px;">${this.esc(r.sector_codigo)}</span>
                        <strong>${this.esc(r.id_historico)}</strong>
                    </div>
                    <div class="padron-cell-sub">
                        Designación orig.: <strong>${this.esc(r.denominacion_original || '—')}</strong>
                    </div>
                    <div class="padron-cell-sub">${this.esc(ubicParts.join(' · ') || 'Sin ubicación histórica')}</div>
                </td>
                <td>
                    <div class="padron-cell-main">${r.familia_titular_historico ? this.esc(r.familia_titular_historico) : '<span class="text-muted">Sin información registrada</span>'}</div>
                    <div class="padron-cell-sub">
                        ${r.tipo_estructura_estilo ? this.esc(r.tipo_estructura_estilo) : 'Tipo/estilo s/d'}
                        ${r.fechas_registradas ? ` · Fechas: ${this.esc(r.fechas_registradas)}` : ''}
                    </div>
                    ${r.observaciones ? `<div class="padron-cell-sub" style="color:var(--primary);"><i class="fa-regular fa-note-sticky"></i> ${this.esc(r.observaciones.slice(0, 90))}${r.observaciones.length > 90 ? '…' : ''}</div>` : ''}
                </td>
                <td>
                    <span class="tag-status ${this._conservacionBadgeClass(r.estado_conservacion_normalizado)}">${this.esc(this._formatEstadoConservacion(r.estado_conservacion_normalizado))}</span>
                    ${r.foto_estado === 'duplicado_contenido_en_revision' ? '<div class="padron-cell-sub"><span class="tag-status yellow" style="margin-top:3px;">Foto SHA-256 repetida</span></div>' : ''}
                    ${r.requiere_revision ? '<div class="padron-cell-sub"><span class="padron-inc-flag"><i class="fa-solid fa-triangle-exclamation"></i> Revisar</span></div>' : ''}
                </td>
                <td>${vincHtml}</td>
                <td>
                    <div style="display:flex; gap:0.35rem; flex-wrap:wrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openHistoricoDetail('${this.esc(r.relevamiento_id)}')" title="Abrir Ficha Histórica Integral">
                            <i class="fa-solid fa-eye"></i> Ficha
                        </button>
                        ${isAdmin && !(r.unidad_funeraria_id && r.vinculo_unidad_verificado) ? `<button type="button" class="btn btn-secondary btn-sm" onclick="historicoManager.openLinkUnitModal('${this.esc(r.relevamiento_id)}')" title="Vincular manualmente con una unidad funeraria">
                            <i class="fa-solid fa-link"></i> Vincular
                        </button>` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    /**
     * Hidrata los contenedores [data-thumb-path] dentro de containerEl usando URLs
     * firmadas en batch desde Supabase Storage privado (con carga lazy y reintento).
     */
    async hydrateThumbnails(containerEl, explicitPaths = null, guardSeq = null) {
        if (!containerEl || !window.storageService) return;
        const slots = Array.from(containerEl.querySelectorAll('[data-thumb-path]'));
        if (!slots.length) return;

        const paths = explicitPaths || slots.map((el) => el.getAttribute('data-thumb-path')).filter(Boolean);
        const ttl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.signedUrlTtlThumbnailSec) || 180;
        const map = await window.storageService.createSignedUrlsBatch(paths, ttl, false);

        if (guardSeq !== null && guardSeq !== this._listReqSeq) return;

        slots.forEach((slot) => {
            const path = slot.getAttribute('data-thumb-path');
            if (!path) return;
            const entry = map.get(path);
            this._mountThumbImage(slot, path, entry?.signedUrl || null, entry?.error || null);
        });
    }

    _mountThumbImage(slot, path, signedUrl, errMsg) {
        const countBadge = slot.querySelector('.hist-thumb-count');
        const countHtml = countBadge ? countBadge.outerHTML : '';

        if (!signedUrl) {
            slot.innerHTML = `<div class="hist-thumb-error" title="${this.esc(errMsg || 'Error al cargar miniatura')}">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <button type="button" class="hist-thumb-retry" onclick="event.stopPropagation(); historicoManager.retrySingleThumb(this, '${this.esc(path)}')">Reintentar</button>
            </div>${countHtml}`;
            return;
        }

        const img = document.createElement('img');
        img.src = signedUrl;
        img.alt = 'Miniatura fotográfica';
        img.loading = 'lazy';
        img.className = 'hist-thumb-img';
        img.onerror = () => {
            // Intentar 1 renovación automática de URL firmada si pudo haber expirado
            if (!slot.dataset.retriedOnce) {
                slot.dataset.retriedOnce = '1';
                this.retrySingleThumb(slot, path, true);
                return;
            }
            slot.innerHTML = `<div class="hist-thumb-error" title="No se pudo cargar la imagen desde Storage privado">
                <i class="fa-solid fa-image-slash"></i>
                <button type="button" class="hist-thumb-retry" onclick="event.stopPropagation(); historicoManager.retrySingleThumb(this, '${this.esc(path)}')">Reintentar</button>
            </div>${countHtml}`;
        };

        slot.innerHTML = countHtml;
        slot.prepend(img);
    }

    async retrySingleThumb(btnOrSlot, path, silent = false) {
        const slot = btnOrSlot?.classList?.contains('hist-thumb-slot')
            ? btnOrSlot
            : btnOrSlot?.closest?.('[data-thumb-path]');
        if (!slot || !path || !window.storageService) return;

        const countBadge = slot.querySelector('.hist-thumb-count');
        const countHtml = countBadge ? countBadge.outerHTML : '';
        if (!silent) {
            slot.innerHTML = `<div class="hist-thumb-loading"><i class="fa-solid fa-spinner fa-spin"></i></div>${countHtml}`;
        }
        try {
            const ttl = (window.SUPABASE_CONFIG && window.SUPABASE_CONFIG.signedUrlTtlThumbnailSec) || 180;
            const url = await window.storageService.createSignedUrl(path, ttl, true);
            this._mountThumbImage(slot, path, url, url ? null : 'Archivo no encontrado en Storage');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            this._mountThumbImage(slot, path, null, norm.message);
        }
    }

    async openRowQuickViewer(relevId) {
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client
                    .from('fotografias')
                    .select('*')
                    .eq('relevamiento_historico_id', relevId)
                    .in('estado_archivo', ['disponible', 'duplicado_contenido_en_revision'])
                    .order('es_principal', { ascending: false })
                    .order('orden', { ascending: true }),
                { requireAuth: true }
            );
            const fotos = res.data || [];
            if (!fotos.length) {
                window.ui?.showNotification('Esta ficha histórica no posee fotografías activas registradas.', 'info');
                return;
            }
            const row = this.currentRows.find((r) => r.relevamiento_id === relevId);
            const label = row ? `${row.sector_codigo} / ${row.id_historico}` : 'Relevamiento Histórico';
            this.openPhotoViewer(fotos, 0, label);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    _updatePaginationUI() {
        const infoEl = document.getElementById('historico-pagination-info');
        const indEl = document.getElementById('historico-page-indicator');
        const prevBtn = document.getElementById('historico-btn-prev');
        const nextBtn = document.getElementById('historico-btn-next');

        const start = this.state.total === 0 ? 0 : (this.state.page - 1) * this.state.pageSize + 1;
        const end = Math.min(this.state.page * this.state.pageSize, this.state.total);

        if (infoEl) {
            infoEl.textContent = this.state.total === 0
                ? 'Mostrando 0 de 0 fichas históricas (Página 1 de 1)'
                : `Mostrando ${start.toLocaleString('es-AR')}–${end.toLocaleString('es-AR')} de ${this.state.total.toLocaleString('es-AR')} fichas históricas (Página ${this.state.page} de ${this.state.totalPages})`;
        }
        if (indEl) indEl.textContent = `${this.state.page} / ${this.state.totalPages}`;
        if (prevBtn) prevBtn.disabled = this.state.page <= 1;
        if (nextBtn) nextBtn.disabled = this.state.page >= this.state.totalPages;
    }

    goToPage(delta) {
        const target = this.state.page + delta;
        if (target < 1 || target > this.state.totalPages) return;
        this.state.page = target;
        this.loadHistoricoPage();
    }

    /* ======================================================================
       FICHA HISTÓRICA INTEGRAL (AISLAMIENTO DE ERRORES + FOTOS + VÍNCULO)
       ====================================================================== */
    scrollDetailTo(sectionId) {
        const el = document.getElementById(sectionId);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    async openHistoricoDetail(relevId) {
        if (!relevId) return;
        this.bindEvents();
        const reqSeq = ++this._detailReqSeq;

        const titleEl = document.getElementById('historico-detalle-title');
        const actionsEl = document.getElementById('historico-detalle-header-actions');
        const bodyEl = document.getElementById('historico-detalle-body');

        if (titleEl) titleEl.innerHTML = '<i class="fa-solid fa-landmark-dome" style="color:#8b5cf6;"></i> Cargando ficha histórica...';
        if (actionsEl) actionsEl.innerHTML = '';
        if (bodyEl) {
            bodyEl.innerHTML = '<div class="text-center" style="padding:2.5rem;"><i class="fa-solid fa-spinner fa-spin fa-2x"></i><p class="mt-2 text-muted">Consultando relevamiento histórico, fotografías, vinculaciones y auditoría...</p></div>';
        }
        window.ui?.openModal('modal-historico-detalle');

        try {
            const gw = window.supabaseGateway;
            const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
            const canAud = Boolean(window.auth && window.auth.canViewAudit());

            const rRes = await gw.execute(
                (client) => client
                    .from('relevamiento_historico')
                    .select('*, sector:sectores(codigo, nombre), unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(codigo, nombre))')
                    .eq('id', relevId)
                    .single(),
                { dedupeKey: `hdet:r:${relevId}`, requireAuth: true }
            );
            if (reqSeq !== this._detailReqSeq) return;
            const relev = rRes.data;
            if (!relev) throw new Error('No se encontró la ficha histórica solicitada.');

            const [fotosS, vincHistS, incIdS, incOrigS] = await Promise.allSettled([
                gw.execute(
                    (client) => client
                        .from('fotografias')
                        .select('*, subidor:usuarios_perfiles!fotografias_subida_por_fkey(nombre_completo, email, rol)')
                        .eq('relevamiento_historico_id', relevId)
                        .neq('estado_archivo', 'pendiente_carga')
                        .order('es_principal', { ascending: false })
                        .order('orden', { ascending: true })
                        .order('created_at', { ascending: true }),
                    { dedupeKey: `hdet:f:${relevId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('relevamiento_vinculaciones_historial')
                        .select('*, usuario:usuarios_perfiles(nombre_completo, email, rol), unidad_ant:unidades_funerarias!relevamiento_vinculaciones_historial_unidad_anterior_id_fkey(id, numero_original, categoria_normalizada, codigo_interno), unidad_nva:unidades_funerarias!relevamiento_vinculaciones_historial_unidad_nueva_id_fkey(id, numero_original, categoria_normalizada, codigo_interno)')
                        .eq('relevamiento_historico_id', relevId)
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `hdet:vh:${relevId}`, requireAuth: true }
                ),
                canInc
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_hoja, origen_fila, origen_columna, valor_original, descripcion, estado_revision')
                            .eq('registro_destino_id', relevId)
                            .limit(30),
                        { dedupeKey: `hdet:inc_id:${relevId}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] }),
                canInc && relev.origen_planilla && relev.origen_fila !== null && relev.origen_fila !== undefined
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_hoja, origen_fila, origen_columna, valor_original, descripcion, estado_revision')
                            .eq('origen_planilla', relev.origen_planilla)
                            .eq('origen_fila', relev.origen_fila)
                            .limit(30),
                        { dedupeKey: `hdet:inc_row:${relev.origen_planilla}:${relev.origen_fila}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] })
            ]);
            if (reqSeq !== this._detailReqSeq) return;

            const errors = {
                fotos: null,
                vinculaciones: null,
                inconsistencias: null,
                auditoria: null
            };

            const allFotos = fotosS.status === 'fulfilled'
                ? (fotosS.value?.data || [])
                : ((errors.fotos = gw.normalizeError(fotosS.reason).message), []);
            const fotosActivas = allFotos.filter((f) => f.estado_archivo !== 'archivada');
            const fotosArchivadas = allFotos.filter((f) => f.estado_archivo === 'archivada');

            const vincHistorial = vincHistS.status === 'fulfilled'
                ? (vincHistS.value?.data || [])
                : ((errors.vinculaciones = gw.normalizeError(vincHistS.reason).message), []);

            const inconsistencias = [];
            if (canInc) {
                const seen = new Set();
                const errsInc = [];
                [incIdS, incOrigS].forEach((r) => {
                    if (r.status === 'fulfilled') {
                        (r.value?.data || []).forEach((row) => {
                            if (!seen.has(row.id)) { seen.add(row.id); inconsistencias.push(row); }
                        });
                    } else {
                        errsInc.push(gw.normalizeError(r.reason).message);
                    }
                });
                if (errsInc.length) errors.inconsistencias = errsInc[0];
            }

            // Auditoría (Solo Administrador)
            let auditoria = [];
            let auditoriaTotal = 0;
            if (canAud) {
                const audIds = new Set([String(relevId)]);
                allFotos.forEach((f) => { if (f.id) audIds.add(String(f.id)); });
                vincHistorial.forEach((v) => { if (v.id) audIds.add(String(v.id)); });
                try {
                    const audRes = await gw.execute(
                        (client) => client
                            .from('auditoria_operaciones')
                            .select('id, fecha_hora, usuario_email, usuario_rol, tabla_afectada, operacion, registro_id, campos_modificados', { count: 'exact' })
                            .in('tabla_afectada', ['relevamiento_historico', 'fotografias', 'relevamiento_vinculaciones_historial'])
                            .in('registro_id', Array.from(audIds))
                            .order('fecha_hora', { ascending: false })
                            .limit(40),
                        { dedupeKey: `hdet:aud:${relevId}:${audIds.size}`, requireAuth: true }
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
                relev,
                fotosActivas,
                fotosArchivadas,
                vincHistorial,
                inconsistencias,
                auditoria,
                auditoriaTotal,
                errors
            };

            this._renderDetailModal();

            // Hidratar miniaturas WebP de la ficha
            if (fotosActivas.length && bodyEl) {
                await this.hydrateThumbnails(bodyEl, fotosActivas.map((f) => f.storage_path_miniatura || f.storage_path_original).filter(Boolean));
            }
        } catch (err) {
            if (reqSeq !== this._detailReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (bodyEl) {
                bodyEl.innerHTML = `<div class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Error al cargar la ficha histórica: ${this.esc(norm.message)}
                    <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openHistoricoDetail('${this.esc(relevId)}')">Reintentar</button></div>
                </div>`;
            }
        }
    }

    _renderDetailModal() {
        const d = this.activeDetail;
        if (!d || !d.relev) return;
        const r = d.relev;
        const errs = d.errors || {};
        const writable = this.canWrite();
        const isAdmin = this.isAdmin();
        const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
        const canAud = Boolean(window.auth && window.auth.canViewAudit());

        const titleEl = document.getElementById('historico-detalle-title');
        const actionsEl = document.getElementById('historico-detalle-header-actions');
        const bodyEl = document.getElementById('historico-detalle-body');

        const label = `${r.sector_codigo} / ${r.id_historico}`;
        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-landmark-dome" style="color:#8b5cf6;"></i> Ficha Histórica — ${this.esc(label)}`;
        }
        if (actionsEl) {
            const vincAct = Boolean(r.unidad_funeraria_id && r.vinculo_unidad_verificado);
            actionsEl.innerHTML = `
                ${writable ? `<button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.openUploadPhotoModal({ relevamientoId: '${this.esc(r.id)}', contextLabel: '${this.esc(label)}' })">
                    <i class="fa-solid fa-camera"></i> Incorporar Fotografía
                </button>` : ''}
                ${isAdmin ? `<button type="button" id="btn-hdet-link-unit" class="btn btn-secondary btn-sm" onclick="historicoManager.openLinkUnitModal('${this.esc(r.id)}')">
                    <i class="fa-solid fa-link"></i> ${vincAct ? 'Rectificar vinculación' : 'Vincular Unidad'}
                </button>` : ''}
                ${!writable ? '<span class="tag-status gray">Solo lectura</span>' : ''}
            `;
        }

        const renderSectionError = (secLabel, msg) => `
            <div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> <strong>Error al cargar ${this.esc(secLabel)}:</strong> ${this.esc(msg)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openHistoricoDetail('${this.esc(r.id)}')">Reintentar</button>
            </div>
        `;

        const vincAct = Boolean(r.unidad && r.unidad_funeraria_id && r.vinculo_unidad_verificado);

        const pills = [
            `<button type="button" class="detail-summary-pill ${errs.fotos ? 'err' : (d.fotosActivas.length ? 'ok' : 'warn')}" onclick="historicoManager.scrollDetailTo('hsec-fotos')">
                <i class="fa-regular fa-images"></i> Fotografías: ${errs.fotos ? 'Error' : d.fotosActivas.length}
            </button>`,
            `<button type="button" class="detail-summary-pill ${vincAct ? 'ok' : ''}" onclick="historicoManager.scrollDetailTo('hsec-vinculacion')">
                <i class="fa-solid fa-link"></i> ${vincAct ? `Vinculada (${this._formatCategoriaShort(r.unidad.categoria_normalizada)} N° ${this.fmtNum(r.unidad.numero_original)})` : 'Pendiente de vinculación'}
            </button>`
        ];
        if (canInc) {
            pills.push(`<button type="button" class="detail-summary-pill ${errs.inconsistencias ? 'err' : (d.inconsistencias.length ? 'warn' : 'ok')}" onclick="historicoManager.scrollDetailTo('hsec-inconsistencias')">
                <i class="fa-solid fa-list-check"></i> Inconsistencias ETL: ${errs.inconsistencias ? 'Error' : d.inconsistencias.length}
            </button>`);
        }
        if (canAud) {
            pills.push(`<button type="button" class="detail-summary-pill ${errs.auditoria ? 'err' : 'ok'}" onclick="historicoManager.scrollDetailTo('hsec-auditoria')">
                <i class="fa-solid fa-file-shield"></i> Auditoría: ${errs.auditoria ? 'Error' : `${d.auditoriaTotal} eventos`}
            </button>`);
        }

        // Galería de fotos activas
        const fotosHtml = errs.fotos
            ? renderSectionError('fotografías', errs.fotos)
            : (d.fotosActivas.length
                ? `<div class="photo-gallery-grid">
                    ${d.fotosActivas.map((f, idx) => {
                        const tPath = f.storage_path_miniatura || f.storage_path_original;
                        return `<div class="photo-card">
                            <div class="hist-thumb-slot photo-card-thumb" data-thumb-path="${this.esc(tPath)}" onclick="historicoManager.openDetailPhotoViewer(${idx})" title="Clic para abrir original ampliado">
                                <div class="hist-thumb-loading"><i class="fa-solid fa-spinner fa-spin"></i></div>
                                ${f.es_principal ? '<span class="photo-principal-badge"><i class="fa-solid fa-star"></i> Principal</span>' : ''}
                            </div>
                            <div class="photo-card-meta">
                                <div style="display:flex; justify-content:space-between; align-items:center; gap:0.35rem; flex-wrap:wrap;">
                                    ${this._formatFotoEstadoBadge(f.estado_archivo)}
                                    <small class="text-muted">${this.esc(this._formatBytes(f.tamano_bytes))}${f.ancho_px && f.alto_px ? ` · ${f.ancho_px}×${f.alto_px}px` : ''}</small>
                                </div>
                                <div class="padron-cell-sub" style="margin-top:4px;">
                                    Fecha captura: ${f.fecha_captura ? `<strong>${this.esc(this._formatDate(f.fecha_captura))}</strong>` : '<span class="text-muted">Sin información registrada</span>'}
                                </div>
                                ${f.observaciones ? `<div class="padron-cell-sub">${this.esc(f.observaciones)}</div>` : ''}
                                <div class="photo-card-actions">
                                    <button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.openDetailPhotoViewer(${idx})">
                                        <i class="fa-solid fa-magnifying-glass-plus"></i> Ver original
                                    </button>
                                    ${writable ? `<button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openEditPhotoModal('${this.esc(f.id)}')" title="Editar observaciones o fecha de captura">
                                        <i class="fa-solid fa-pen"></i>
                                    </button>` : ''}
                                    ${isAdmin ? `<button type="button" class="btn btn-outline btn-sm" style="color:#ef4444; border-color:rgba(239,68,68,0.45);" onclick="historicoManager.openArchivePhotoModal('${this.esc(f.id)}')" title="Archivar fotografía (baja lógica auditada — Solo Admin)">
                                        <i class="fa-solid fa-box-archive"></i>
                                    </button>` : ''}
                                </div>
                            </div>
                        </div>`;
                    }).join('')}
                   </div>`
                : `<div class="detail-history-box">
                        <i class="fa-regular fa-image" style="margin-right:6px; color:#f59e0b;"></i>
                        <strong>Ficha histórica sin fotografía:</strong> este registro migrado no tiene fotografías activas asociadas todavía.
                   </div>`);

        const archivedHtml = (isAdmin && d.fotosArchivadas.length)
            ? `<details class="mt-3">
                    <summary class="text-sm text-muted" style="cursor:pointer; font-weight:600;">Fotografías archivadas / baja lógica (${d.fotosArchivadas.length} — Solo Admin)</summary>
                    <div class="detail-list" style="margin-top:0.5rem;">
                        ${d.fotosArchivadas.map((fa) => `<div class="detail-list-item">
                            <div>
                                ${this._formatFotoEstadoBadge(fa.estado_archivo)}
                                <strong style="margin-left:6px;">${this.esc(fa.nombre_archivo_original)}</strong>
                                <div class="padron-cell-sub">Motivo baja: ${this.esc(fa.motivo_baja || '—')} · ${this.esc(this._formatDateTime(fa.archivada_at))}</div>
                            </div>
                            <code style="font-size:0.75rem;">${this.esc(fa.sha256 ? fa.sha256.slice(0, 12) + '…' : '')}</code>
                        </div>`).join('')}
                    </div>
               </details>`
            : '';

        // Sección Vinculación con unidad funeraria
        const vincSectionBody = vincAct
            ? `<div class="detail-subcard" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.75rem;">
                    <div>
                        <span class="tag-status green"><i class="fa-solid fa-circle-check"></i> Vinculación verificada</span>
                        <div style="margin-top:0.4rem;">
                            <strong>${this.esc(this._formatCategoriaShort(r.unidad.categoria_normalizada))} N° ${this.esc(this.fmtNum(r.unidad.numero_original))}</strong>
                            <code style="margin-left:6px;">${this.esc(r.unidad.codigo_interno || '')}</code>
                        </div>
                        <div class="padron-cell-sub">
                            ${this.esc(r.unidad.sector?.nombre || 'Sin sector')}${r.unidad.grupo?.codigo ? ` · ${this.esc(r.unidad.grupo.codigo)} (${this.esc(r.unidad.grupo.nombre || '')})` : ''}
                        </div>
                    </div>
                    <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
                        <button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openUnitDetail('${this.esc(r.unidad.id)}')">
                            <i class="fa-solid fa-monument"></i> Abrir Ficha de Unidad
                        </button>
                        ${isAdmin ? `
                            <button type="button" class="btn btn-outline btn-sm" onclick="historicoManager.openLinkUnitModal('${this.esc(r.id)}')">
                                <i class="fa-solid fa-shuffle"></i> Rectificar
                            </button>
                            <button type="button" class="btn btn-outline btn-sm" style="color:#ef4444; border-color:rgba(239,68,68,0.45);" onclick="historicoManager.promptUnlinkUnit('${this.esc(r.id)}')">
                                <i class="fa-solid fa-link-slash"></i> Desvincular
                            </button>
                        ` : ''}
                    </div>
               </div>`
            : `<div class="detail-history-box" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.75rem;">
                    <div>
                        <i class="fa-solid fa-link-slash" style="margin-right:6px; color:#64748b;"></i>
                        <strong>Ficha histórica pendiente de vinculación:</strong> aún no posee una unidad funeraria verificada en el padrón actual. No se realizan asociaciones automáticas por nombre ni numeración.
                    </div>
                    ${isAdmin ? `<button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.openLinkUnitModal('${this.esc(r.id)}')">
                        <i class="fa-solid fa-link"></i> Vincular manualmente
                    </button>` : ''}
               </div>`;

        const vincHistHtml = errs.vinculaciones
            ? renderSectionError('historial de vinculaciones', errs.vinculaciones)
            : (d.vincHistorial.length
                ? `<div class="detail-list mt-3">${d.vincHistorial.map((vh) => {
                    const ant = vh.unidad_ant ? `${this._formatCategoriaShort(vh.unidad_ant.categoria_normalizada)} N° ${this.fmtNum(vh.unidad_ant.numero_original)}` : 'Sin vincular';
                    const nva = vh.unidad_nva ? `${this._formatCategoriaShort(vh.unidad_nva.categoria_normalizada)} N° ${this.fmtNum(vh.unidad_nva.numero_original)}` : 'Sin vincular';
                    const op = vh.usuario ? `${vh.usuario.nombre_completo} (${vh.usuario.rol})` : 'Sistema';
                    return `<div class="detail-list-item">
                        <div>
                            <span class="tag-status ${vh.accion === 'vinculacion' ? 'green' : (vh.accion === 'rectificacion' ? 'yellow' : 'red')}">${this.esc(vh.accion)}</span>
                            <strong style="margin-left:6px;">${this.esc(ant)} → ${this.esc(nva)}</strong>
                            <div class="padron-cell-sub">Motivo: ${this.esc(vh.motivo)}${vh.observaciones ? ` · Obs.: ${this.esc(vh.observaciones)}` : ''}</div>
                            <div class="padron-cell-sub">Responsable: ${this.esc(op)}</div>
                        </div>
                        <span class="padron-cell-sub">${this.esc(this._formatDateTime(vh.created_at))}</span>
                    </div>`;
                }).join('')}</div>`
                : '<div class="detail-history-box mt-2"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px;"></i> <strong>Historial de vinculaciones (0):</strong> sin vinculaciones ni rectificaciones previas registradas.</div>');

        const incSection = canInc ? `
            <div class="detail-section" id="hsec-inconsistencias">
                <div class="detail-section-header">
                    <h4><i class="fa-solid fa-list-check" style="color:#f59e0b;"></i> Inconsistencias ETL Asociadas (${errs.inconsistencias ? 'Error' : d.inconsistencias.length})</h4>
                    <span class="text-sm text-muted">Conservadas íntegras desde la migración (vincular una foto no las cierra automáticamente)</span>
                </div>
                ${errs.inconsistencias
                    ? renderSectionError('inconsistencias ETL', errs.inconsistencias)
                    : (d.inconsistencias.length
                        ? `<div class="detail-list">${d.inconsistencias.map((inc) => `
                            <div class="detail-list-item">
                                <div>
                                    <span class="tag-status ${inc.severidad === 'error' ? 'red' : (inc.severidad === 'advertencia' ? 'yellow' : 'blue')}">${this.esc(inc.tipo_inconsistencia)}</span>
                                    <strong style="margin-left:6px;">${this.esc(inc.descripcion || 'Observación de migración')}</strong>
                                    <div class="padron-cell-sub">
                                        Columna: <code>${this.esc(inc.origen_columna || '—')}</code>
                                        ${inc.valor_original ? ` · Valor orig.: <code>${this.esc(inc.valor_original)}</code>` : ''}
                                        ${inc.origen_planilla ? ` · ${this.esc(inc.origen_planilla)} (fila ${this.esc(inc.origen_fila ?? '—')})` : ''}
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
                        : '<div class="detail-history-box"><i class="fa-solid fa-circle-check" style="color:#10b981; margin-right:5px;"></i> Consulta completada sin errores: esta ficha histórica no tiene inconsistencias ETL registradas.</div>')}
            </div>
        ` : '';

        const audSection = canAud ? `
            <div class="detail-section" id="hsec-auditoria">
                <div class="detail-section-header">
                    <h4><i class="fa-solid fa-file-shield" style="color:#10b981;"></i> Auditoría de Modificaciones (${errs.auditoria ? 'Error' : d.auditoriaTotal})</h4>
                    <span class="text-sm text-muted">Solo Administrador (RLS inmutable)</span>
                </div>
                ${errs.auditoria
                    ? renderSectionError('auditoría', errs.auditoria)
                    : (d.auditoria.length
                        ? `<div class="detail-list">${d.auditoria.map((ev) => {
                            const campos = Array.isArray(ev.campos_modificados) && ev.campos_modificados.length
                                ? ` · Campos: ${ev.campos_modificados.join(', ')}`
                                : '';
                            return `<div class="detail-list-item">
                                <div>
                                    <span class="tag-status ${ev.operacion === 'INSERT' ? 'green' : (ev.operacion === 'UPDATE' ? 'blue' : 'red')}">${this.esc(ev.operacion)}</span>
                                    <span class="tag-status gray" style="margin-left:4px;">${this.esc(ev.tabla_afectada)}</span>
                                    <strong style="margin-left:6px;">${this.esc(ev.usuario_email || 'Migración ETL / Sistema')}</strong>
                                    <span class="padron-cell-sub">(${this.esc(ev.usuario_rol || 'sistema')})${this.esc(campos)}</span>
                                </div>
                                <span class="padron-cell-sub">${this.esc(this._formatDateTime(ev.fecha_hora))}</span>
                            </div>`;
                        }).join('')}</div>`
                        : '<div class="detail-history-box">Consulta completada sin errores: sin eventos adicionales en auditoría.</div>')}
            </div>
        ` : '';

        const obsEditForm = writable ? `
            <form id="form-hdet-edit-obs" class="mt-3" onsubmit="historicoManager.saveOperativeMetadata(event)" style="border-top:1px dashed var(--border-color); padding-top:0.85rem;">
                <div class="form-row-2">
                    <div class="form-group">
                        <label for="hdet-estado-cons">Estado de conservación (normalizado)</label>
                        <select id="hdet-estado-cons" class="form-control">
                            ${['sin_especificar', 'muy_bueno', 'bueno', 'regular', 'malo', 'muy_malo', 'deteriorado_herrumbrado', 'destruido_ruinoso', 'renovado'].map((k) =>
                                `<option value="${k}" ${r.estado_conservacion_normalizado === k ? 'selected' : ''}>${this.esc(this._formatEstadoConservacion(k))}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="form-group" style="display:flex; align-items:flex-end; padding-bottom:0.4rem;">
                        <label class="padron-checkbox-label" style="margin:0;">
                            <input type="checkbox" id="hdet-req-rev" ${r.requiere_revision ? 'checked' : ''} />
                            <span>Marcar ficha para revisión administrativa</span>
                        </label>
                    </div>
                </div>
                <div class="form-group">
                    <label for="hdet-observaciones">Observaciones operativas (no altera datos originales del relevamiento)</label>
                    <textarea id="hdet-observaciones" class="form-control" rows="2" placeholder="Observaciones administrativas o de relevamiento...">${this.esc(r.observaciones || '')}</textarea>
                </div>
                <div style="display:flex; justify-content:flex-end;">
                    <button type="submit" id="hdet-save-obs-btn" class="btn btn-primary btn-sm">
                        <i class="fa-solid fa-floppy-disk"></i> Guardar observaciones / estado
                    </button>
                </div>
            </form>
        ` : '';

        if (bodyEl) {
            bodyEl.innerHTML = `
                <div class="detail-summary-bar">${pills.join('')}</div>

                <!-- 1. DATOS ORIGINALES DEL RELEVAMIENTO (INMUTABLES) -->
                <div class="detail-section" id="hsec-datos-originales">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-scroll" style="color:#8b5cf6;"></i> Datos Originales del Relevamiento (Inmutables)</h4>
                        <span class="tag-status purple">${this.esc(r.sector?.nombre || `Sector ${r.sector_codigo}`)}</span>
                    </div>
                    <div class="detail-meta-grid">
                        <div><span>Código histórico:</span> <strong>${this.esc(r.sector_codigo)} / ${this.esc(r.id_historico)}</strong></div>
                        <div><span>Designación / N.º original:</span> <strong>${this._valOrEmpty(r.denominacion_original)}</strong></div>
                        <div><span>Fila / Pasaje original:</span> ${this._valOrEmpty(r.fila_original)}</div>
                        <div><span>Calle / Orientación original:</span> ${this._valOrEmpty(r.calle_original)}</div>
                        <div><span>Familia / Titular histórico:</span> <strong>${this._valOrEmpty(r.familia_titular_historico)}</strong></div>
                        <div><span>Tipo / Estilo estructura:</span> ${this._valOrEmpty(r.tipo_estructura_estilo)}</div>
                        <div><span>Fechas registradas (origen):</span> ${this._valOrEmpty(r.fechas_registradas)}</div>
                        <div><span>Estado conservación (origen):</span> ${this._valOrEmpty(r.estado_conservacion_original)}</div>
                        <div style="grid-column:1/-1;"><span>Transcripción de placas:</span> ${this._valOrEmpty(r.placas_transcripcion)}</div>
                        <div><span>Referencia foto original:</span> ${r.foto_referencia_original ? `<code>${this.esc(r.foto_referencia_original)}</code>` : '<span class="text-muted">Sin información registrada</span>'}</div>
                        <div><span>Trazabilidad de origen:</span> ${r.origen_planilla ? `${this.esc(r.origen_planilla)} · Hoja ${this.esc(r.origen_hoja || '—')} · Fila ${this.esc(r.origen_fila ?? '—')}` : '<span class="text-muted">Sin información registrada</span>'}</div>
                    </div>
                </div>

                <!-- 2. DATOS NORMALIZADOS Y OBSERVACIONES OPERATIVAS -->
                <div class="detail-section" id="hsec-datos-operativos">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-sliders" style="color:#0284c7;"></i> Datos Normalizados y Observaciones Operativas</h4>
                        <span class="tag-status ${this._conservacionBadgeClass(r.estado_conservacion_normalizado)}">${this.esc(this._formatEstadoConservacion(r.estado_conservacion_normalizado))}</span>
                    </div>
                    <div class="detail-meta-grid">
                        <div><span>Estado normalizado:</span> <strong>${this.esc(this._formatEstadoConservacion(r.estado_conservacion_normalizado))}</strong></div>
                        <div><span>Requiere revisión:</span> ${r.requiere_revision ? '<span class="tag-status yellow">Sí</span>' : '<span class="tag-status green">No</span>'}</div>
                        <div style="grid-column:1/-1;"><span>Observaciones actuales:</span> ${this._valOrEmpty(r.observaciones)}</div>
                    </div>
                    ${obsEditForm}
                </div>

                <!-- 3. FOTOGRAFÍAS PRIVADAS ASOCIADAS -->
                <div class="detail-section" id="hsec-fotos">
                    <div class="detail-section-header">
                        <h4><i class="fa-regular fa-images" style="color:#10b981;"></i> Fotografías Privadas (${errs.fotos ? 'Error' : d.fotosActivas.length})</h4>
                        ${writable ? `<button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.openUploadPhotoModal({ relevamientoId: '${this.esc(r.id)}', contextLabel: '${this.esc(label)}' })">
                            <i class="fa-solid fa-cloud-arrow-up"></i> Incorporar Fotografía
                        </button>` : '<span class="text-sm text-muted">Solo lectura</span>'}
                    </div>
                    ${fotosHtml}
                    ${archivedHtml}
                </div>

                <!-- 4. VINCULACIÓN CON UNIDAD FUNERARIA DEL PADRÓN ACTUAL -->
                <div class="detail-section" id="hsec-vinculacion">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-link" style="color:#0d9488;"></i> Vinculación con Unidad Funeraria del Padrón Actual</h4>
                        <span class="text-sm text-muted">Asociación manual verificada (solo Administrador · cardinalidad N:1)</span>
                    </div>
                    ${vincSectionBody}
                    ${vincHistHtml}
                </div>

                ${incSection}
                ${audSection}
            `;
        }
    }

    async saveOperativeMetadata(event) {
        if (event) event.preventDefault();
        if (!this.canWrite() || !this.activeDetail?.relev || this._isSubmitting) return;

        const r = this.activeDetail.relev;
        const obs = (document.getElementById('hdet-observaciones')?.value || '').trim();
        const est = document.getElementById('hdet-estado-cons')?.value || null;
        const reqRev = Boolean(document.getElementById('hdet-req-rev')?.checked);
        const btn = document.getElementById('hdet-save-obs-btn');

        this._isSubmitting = true;
        if (btn) btn.disabled = true;
        try {
            await window.supabaseGateway.execute(
                (client) => client.rpc('actualizar_observaciones_relevamiento', {
                    p_relevamiento_id: r.id,
                    p_observaciones: obs || null,
                    p_estado_conservacion: est,
                    p_requiere_revision: reqRev
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Observaciones y estado normalizado actualizados (datos originales preservados).', 'success');
            await Promise.all([
                this.openHistoricoDetail(r.id),
                this.loadSummary(),
                this.loadHistoricoPage()
            ]);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._isSubmitting = false;
            if (btn) btn.disabled = false;
        }
    }

    /* ======================================================================
       VISOR AMPLIADO DE FOTOGRAFÍA ORIGINAL (ZOOM + PAN + NAVEGACIÓN + RETRY)
       ====================================================================== */
    openDetailPhotoViewer(startIndex = 0) {
        const d = this.activeDetail;
        if (!d || !d.fotosActivas?.length) return;
        const label = `${d.relev.sector_codigo} / ${d.relev.id_historico}`;
        this.openPhotoViewer(d.fotosActivas, startIndex, label);
    }

    openPhotoViewer(photos, startIndex = 0, contextLabel = '') {
        if (!Array.isArray(photos) || !photos.length) return;
        this.bindEvents();
        this._viewerPhotos = photos;
        this._viewerIndex = Math.min(Math.max(parseInt(startIndex, 10) || 0, 0), photos.length - 1);
        this._viewerContextLabel = contextLabel || 'Fotografía';
        this._resetViewerTransform();

        const modal = document.getElementById('modal-foto-visor');
        if (modal) modal.classList.remove('hidden');
        this._attachViewerKeyListeners();
        this._loadCurrentViewerPhoto(false);
    }

    closePhotoViewer() {
        const modal = document.getElementById('modal-foto-visor');
        if (modal) modal.classList.add('hidden');
        this._viewerReqSeq++;
        this._detachViewerKeyListeners();
    }

    _attachViewerKeyListeners() {
        this._detachViewerKeyListeners();
        this._viewerKeyHandler = (e) => {
            const modal = document.getElementById('modal-foto-visor');
            if (!modal || modal.classList.contains('hidden')) return;
            if (e.key === 'Escape') { e.stopPropagation(); this.closePhotoViewer(); }
            else if (e.key === 'ArrowLeft') { e.preventDefault(); this.viewerStep(-1); }
            else if (e.key === 'ArrowRight') { e.preventDefault(); this.viewerStep(1); }
            else if (e.key === '+' || e.key === '=') { e.preventDefault(); this.viewerZoomBy(0.25); }
            else if (e.key === '-') { e.preventDefault(); this.viewerZoomBy(-0.25); }
            else if (e.key === '0') { e.preventDefault(); this.viewerResetZoom(); }
        };
        document.addEventListener('keydown', this._viewerKeyHandler, true);
    }

    _detachViewerKeyListeners() {
        if (this._viewerKeyHandler) {
            document.removeEventListener('keydown', this._viewerKeyHandler, true);
            this._viewerKeyHandler = null;
        }
    }

    _bindViewerStageEvents() {
        const stage = document.getElementById('visor-stage');
        if (!stage) return;

        stage.addEventListener('wheel', (e) => {
            const modal = document.getElementById('modal-foto-visor');
            if (!modal || modal.classList.contains('hidden')) return;
            e.preventDefault();
            this.viewerZoomBy(e.deltaY < 0 ? 0.2 : -0.2);
        }, { passive: false });

        stage.addEventListener('pointerdown', (e) => {
            if (this._viewerZoom <= 1) return;
            this._viewerDragging = true;
            this._viewerDragStartX = e.clientX - this._viewerPanX;
            this._viewerDragStartY = e.clientY - this._viewerPanY;
            stage.setPointerCapture?.(e.pointerId);
            stage.classList.add('dragging');
        });
        stage.addEventListener('pointermove', (e) => {
            if (!this._viewerDragging) return;
            this._viewerPanX = e.clientX - this._viewerDragStartX;
            this._viewerPanY = e.clientY - this._viewerDragStartY;
            this._applyViewerTransform();
        });
        const endDrag = () => {
            this._viewerDragging = false;
            stage.classList.remove('dragging');
        };
        stage.addEventListener('pointerup', endDrag);
        stage.addEventListener('pointercancel', endDrag);
    }

    _resetViewerTransform() {
        this._viewerZoom = 1;
        this._viewerPanX = 0;
        this._viewerPanY = 0;
        this._applyViewerTransform();
    }

    viewerZoomBy(delta) {
        const next = Math.min(Math.max(Number((this._viewerZoom + delta).toFixed(2)), 0.5), 4);
        this._viewerZoom = next;
        if (next <= 1) {
            this._viewerPanX = 0;
            this._viewerPanY = 0;
        }
        this._applyViewerTransform();
    }

    viewerResetZoom() {
        this._resetViewerTransform();
    }

    _applyViewerTransform() {
        const img = document.getElementById('visor-img');
        const zoomLbl = document.getElementById('visor-zoom-label');
        const stage = document.getElementById('visor-stage');
        if (img) {
            img.style.transform = `translate(${this._viewerPanX}px, ${this._viewerPanY}px) scale(${this._viewerZoom})`;
        }
        if (zoomLbl) zoomLbl.textContent = `${Math.round(this._viewerZoom * 100)} %`;
        if (stage) stage.style.cursor = this._viewerZoom > 1 ? 'grab' : 'default';
    }

    viewerStep(delta) {
        if (this._viewerPhotos.length <= 1) return;
        this._viewerIndex = (this._viewerIndex + delta + this._viewerPhotos.length) % this._viewerPhotos.length;
        this._resetViewerTransform();
        this._loadCurrentViewerPhoto(false);
    }

    retryCurrentViewerPhoto() {
        this._loadCurrentViewerPhoto(true);
    }

    async _loadCurrentViewerPhoto(forceRefresh = false) {
        const foto = this._viewerPhotos[this._viewerIndex];
        if (!foto) return;
        const seq = ++this._viewerReqSeq;

        const titleEl = document.getElementById('visor-title');
        const counterEl = document.getElementById('visor-counter');
        const prevBtn = document.getElementById('visor-btn-prev');
        const nextBtn = document.getElementById('visor-btn-next');
        const loadingEl = document.getElementById('visor-loading');
        const errEl = document.getElementById('visor-error');
        const imgEl = document.getElementById('visor-img');
        const metaEl = document.getElementById('visor-meta');

        if (titleEl) titleEl.textContent = `${this._viewerContextLabel} — Fotografía original`;
        if (counterEl) counterEl.textContent = `${this._viewerIndex + 1} / ${this._viewerPhotos.length}`;
        if (prevBtn) prevBtn.disabled = this._viewerPhotos.length <= 1;
        if (nextBtn) nextBtn.disabled = this._viewerPhotos.length <= 1;

        if (loadingEl) loadingEl.classList.remove('hidden');
        if (errEl) { errEl.classList.add('hidden'); errEl.innerHTML = ''; }
        if (imgEl) { imgEl.classList.add('hidden'); imgEl.removeAttribute('src'); }

        if (metaEl) {
            const parts = [
                `Formato: ${foto.mime_type || 'image/jpeg'}`,
                `Tamaño original: ${this._formatBytes(foto.tamano_bytes)}`,
                foto.ancho_px && foto.alto_px ? `Dimensiones: ${foto.ancho_px}×${foto.alto_px} px` : null,
                foto.fecha_captura ? `Captura: ${this._formatDate(foto.fecha_captura)}` : null,
                foto.observaciones ? `Obs.: ${foto.observaciones}` : null
            ].filter(Boolean);
            metaEl.innerHTML = `
                <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem;">
                    <span>${this.esc(parts.join(' · '))}</span>
                    <span>${this._formatFotoEstadoBadge(foto.estado_archivo)}</span>
                </div>
            `;
        }

        try {
            const signedUrl = await window.storageService.getOriginalUrl(foto, forceRefresh);
            if (seq !== this._viewerReqSeq) return;
            if (!signedUrl) {
                throw new Error('El archivo original no se encontró en el bucket privado de Supabase Storage.');
            }
            this._viewerLastImgUrl = signedUrl;

            await new Promise((resolve, reject) => {
                const probe = new Image();
                probe.onload = () => resolve();
                probe.onerror = () => reject(new Error('No se pudo descargar la imagen original (posible enlace firmado expirado o archivo inexistente).'));
                probe.src = signedUrl;
            });
            if (seq !== this._viewerReqSeq) return;

            if (imgEl) {
                imgEl.src = signedUrl;
                imgEl.classList.remove('hidden');
            }
            if (loadingEl) loadingEl.classList.add('hidden');
        } catch (err) {
            if (seq !== this._viewerReqSeq) return;
            // Si falló sin forceRefresh, reintentar automáticamente 1 vez renovando la URL firmada
            if (!forceRefresh) {
                return this._loadCurrentViewerPhoto(true);
            }
            const norm = window.supabaseGateway ? window.supabaseGateway.normalizeError(err) : { message: String(err?.message || err) };
            if (loadingEl) loadingEl.classList.add('hidden');
            if (errEl) {
                errEl.classList.remove('hidden');
                errEl.innerHTML = `
                    <i class="fa-solid fa-triangle-exclamation fa-2x" style="color:#f87171; margin-bottom:0.5rem;"></i>
                    <p style="max-width:460px; margin:0 auto 0.85rem;">${this.esc(norm.message)}</p>
                    <button type="button" class="btn btn-primary btn-sm" onclick="historicoManager.retryCurrentViewerPhoto()">
                        <i class="fa-solid fa-rotate"></i> Reintentar (renovar URL firmada)
                    </button>
                `;
            }
        }
    }

    /* ======================================================================
       VINCULACIÓN MANUAL CONTROLADA Y RECTIFICACIÓN (SOLO ADMINISTRADOR)
       ====================================================================== */
    async openLinkUnitModal(relevId) {
        if (!this.isAdmin()) {
            window.ui?.showNotification('Operación restringida exclusivamente al rol Administrador.', 'error');
            return;
        }
        this.bindEvents();
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client
                    .from('relevamiento_historico')
                    .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(codigo))')
                    .eq('id', relevId)
                    .single(),
                { requireAuth: true }
            );
            const relev = res.data;
            if (!relev) return;

            this._linkContext = {
                relev,
                selectedUnit: null,
                pendingPayload: null,
                idempotencyKey: this._genKey('hlink')
            };

            const titleEl = document.getElementById('hlink-modal-title');
            if (titleEl) {
                const modeTxt = relev.unidad_funeraria_id ? 'Rectificar Vinculación de' : 'Vincular Ficha Histórica';
                titleEl.innerHTML = `<i class="fa-solid fa-link" style="color:#0d9488;"></i> ${modeTxt} ${this.esc(relev.sector_codigo)} / ${this.esc(relev.id_historico)}`;
            }

            const sInp = document.getElementById('hlink-unit-search');
            if (sInp) sInp.value = '';
            const cSel = document.getElementById('hlink-unit-categoria');
            if (cSel) cSel.value = '';
            const mInp = document.getElementById('hlink-motivo');
            if (mInp) mInp.value = '';
            const oInp = document.getElementById('hlink-observaciones');
            if (oInp) oInp.value = '';
            const resEl = document.getElementById('hlink-unit-results');
            if (resEl) resEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem;">Escribí el número exacto (ej. 0001, 0010), código interno, grupo o apellido para buscar unidades del padrón.</div>';

            this._resetLinkConfirm();
            this._renderLinkComparison();
            window.ui?.openModal('modal-historico-vincular');
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    async searchUnitsForLink() {
        const listEl = document.getElementById('hlink-unit-results');
        if (!listEl) return;
        const term = (document.getElementById('hlink-unit-search')?.value || '').trim();
        const cat = document.getElementById('hlink-unit-categoria')?.value || '';
        const seq = ++this._unitPickSeq;

        if (!term && !cat) {
            listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem;">Ingresá un número, código, grupo o nombre para buscar unidades funerarias.</div>';
            return;
        }
        listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem;"><i class="fa-solid fa-spinner fa-spin"></i> Buscando unidades en PostgreSQL...</div>';

        try {
            const cleanTerm = window.supabaseGateway.sanitizeFilterValue(term) || null;
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_unidades_unaccent', {
                    p_termino: cleanTerm,
                    p_categoria: cat || null,
                    p_sector_codigo: null,
                    p_grupo_codigo: null,
                    p_estado_vencimiento: null,
                    p_solo_revision: false,
                    p_order_by: 'numero_original',
                    p_ascending: true,
                    p_limit: 12,
                    p_offset: 0
                }),
                { requireAuth: true }
            );
            if (seq !== this._unitPickSeq) return;
            const rows = res.data || [];
            if (!rows.length) {
                listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.45rem;">No se encontraron unidades funerarias coincidentes.</div>';
                return;
            }
            const curLinkedId = this._linkContext?.relev?.unidad_funeraria_id;
            listEl.innerHTML = rows.map((u) => {
                const isSame = curLinkedId && curLinkedId === u.unidad_id;
                return `<button type="button" class="unit-pick-item" ${isSame ? 'disabled' : ''} onclick="historicoManager.selectUnitForLink('${this.esc(u.unidad_id)}')">
                    <div style="display:flex; justify-content:space-between; width:100%; gap:0.5rem; flex-wrap:wrap;">
                        <span><strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong> <code>${this.esc(u.codigo_interno || '')}</code></span>
                        ${isSame ? '<span class="tag-status gray">Vínculo actual</span>' : '<span class="tag-status blue">Seleccionar</span>'}
                    </div>
                    <div class="padron-cell-sub">
                        ${this.esc(u.sector_nombre || 'Sin sector')}${u.grupo_codigo ? ` · ${this.esc(u.grupo_codigo)}` : ''}
                        ${u.calle_original ? ` · Calle ${this.esc(u.calle_original)}` : ''} · ${u.fallecidos_activos ?? 0} alojados
                    </div>
                </button>`;
            }).join('');
        } catch (err) {
            if (seq !== this._unitPickSeq) return;
            listEl.innerHTML = `<div class="text-sm" style="color:#f87171;">${this.esc(window.supabaseGateway.normalizeError(err).message)}</div>`;
        }
    }

    async selectUnitForLink(unidadId) {
        if (!this._linkContext) return;
        try {
            const [uRes, tRes] = await Promise.all([
                window.supabaseGateway.execute(
                    (client) => client
                        .from('unidades_funerarias')
                        .select('id, numero_original, codigo_interno, categoria_normalizada, calle_original, fila_original, sector:sectores(nombre), grupo:grupos_galerias(codigo, nombre)')
                        .eq('id', unidadId)
                        .single(),
                    { requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (client) => client
                        .from('unidad_titulares')
                        .select('titular:titulares(nombre_completo)')
                        .eq('unidad_id', unidadId)
                        .eq('es_vigente', true),
                    { requireAuth: true }
                )
            ]);
            const u = uRes.data;
            if (!u) return;
            u._titulares = (tRes.data || []).map((x) => x.titular?.nombre_completo).filter(Boolean);
            this._linkContext.selectedUnit = u;
            this._resetLinkConfirm();
            this._renderLinkComparison();
            const listEl = document.getElementById('hlink-unit-results');
            if (listEl) listEl.innerHTML = '';
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    _renderLinkComparison() {
        const box = document.getElementById('hlink-comparison-box');
        if (!box || !this._linkContext) return;
        const r = this._linkContext.relev;
        const u = this._linkContext.selectedUnit;

        const rightHtml = u
            ? `<strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong> <code>${this.esc(u.codigo_interno || '')}</code>
               <div class="padron-cell-sub">${this.esc(u.sector?.nombre || 'Sin sector')}${u.grupo?.codigo ? ` · ${this.esc(u.grupo.codigo)}` : ''}${u.calle_original ? ` · Calle ${this.esc(u.calle_original)}` : ''}</div>
               <div class="padron-cell-sub"><strong>Titular(es) vigentes:</strong> ${this.esc(u._titulares?.length ? u._titulares.join(' · ') : 'Sin titular vigente')}</div>`
            : '<span class="text-muted">Buscá y seleccioná la unidad funeraria correspondiente.</span>';

        box.innerHTML = `
            <div class="mov-preview-grid">
                <div class="mov-preview-card">
                    <div class="mov-preview-label">FICHA HISTÓRICA (${this.esc(r.sector_codigo)})</div>
                    <strong>${this.esc(r.id_historico)}</strong> · Designación orig.: <strong>${this.esc(r.denominacion_original || '—')}</strong>
                    <div class="padron-cell-sub"><strong>Familia/Titular hist.:</strong> ${this.esc(r.familia_titular_historico || 'Sin dato')}</div>
                    <div class="padron-cell-sub">${this.esc([r.fila_original && `Fila ${r.fila_original}`, r.calle_original].filter(Boolean).join(' · ') || 'Sin ubicación')}</div>
                    ${r.unidad ? `<div class="padron-cell-sub" style="color:#d97706;">Vínculo anterior: ${this.esc(this._formatCategoriaShort(r.unidad.categoria_normalizada))} N° ${this.esc(this.fmtNum(r.unidad.numero_original))}</div>` : ''}
                </div>
                <div class="mov-preview-arrow"><i class="fa-solid fa-link"></i></div>
                <div class="mov-preview-card">
                    <div class="mov-preview-label">UNIDAD FUNERARIA SELECCIONADA</div>
                    ${rightHtml}
                </div>
            </div>
        `;
    }

    _resetLinkConfirm() {
        if (this._linkContext) this._linkContext.pendingPayload = null;
        const cBox = document.getElementById('hlink-confirm-box');
        if (cBox) { cBox.classList.add('hidden'); cBox.innerHTML = ''; }
        const pBtn = document.getElementById('hlink-btn-preview');
        const eBtn = document.getElementById('hlink-btn-execute');
        if (pBtn) pBtn.classList.remove('hidden');
        if (eBtn) eBtn.classList.add('hidden');
    }

    prepareLinkConfirm(event) {
        if (event) event.preventDefault();
        if (!this.isAdmin() || !this._linkContext) return;
        const u = this._linkContext.selectedUnit;
        const r = this._linkContext.relev;
        const motivo = (document.getElementById('hlink-motivo')?.value || '').trim();
        const obs = (document.getElementById('hlink-observaciones')?.value || '').trim();

        if (!u) {
            window.ui?.showNotification('Seleccioná primero una unidad funeraria del padrón.', 'error');
            return;
        }
        if (motivo.length < 5) {
            window.ui?.showNotification('Ingresá un motivo claro de vinculación (mínimo 5 caracteres).', 'error');
            return;
        }

        this._linkContext.pendingPayload = {
            p_relevamiento_id: r.id,
            p_unidad_id: u.id,
            p_motivo: motivo,
            p_observaciones: obs || null,
            p_idempotency_key: this._linkContext.idempotencyKey
        };

        const cBox = document.getElementById('hlink-confirm-box');
        if (cBox) {
            cBox.className = 'agrup-confirm-card';
            cBox.innerHTML = `
                <div style="font-weight:700; color:var(--primary);"><i class="fa-solid fa-clipboard-check"></i> Confirmación explícita requerida</div>
                <div class="text-sm" style="margin-top:0.35rem;">
                    Se ${r.unidad_funeraria_id ? 'rectificará la vinculación de' : 'vinculará'} <strong>${this.esc(r.sector_codigo)} / ${this.esc(r.id_historico)}</strong>
                    con <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong>.<br>
                    <strong>Motivo (auditoría):</strong> ${this.esc(motivo)}<br>
                    <small class="text-muted">Esta acción NO creará titulares, fallecidos, ocupaciones ni concesiones, y conservará las inconsistencias ETL originales.</small>
                </div>
            `;
        }
        document.getElementById('hlink-btn-preview')?.classList.add('hidden');
        document.getElementById('hlink-btn-execute')?.classList.remove('hidden');
    }

    async executeLinkUnit() {
        if (!this.isAdmin() || !this._linkContext?.pendingPayload || this._isSubmitting) return;
        const payload = this._linkContext.pendingPayload;
        const eBtn = document.getElementById('hlink-btn-execute');
        this._isSubmitting = true;
        if (eBtn) eBtn.disabled = true;

        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('vincular_relevamiento_a_unidad', payload),
                { requireAuth: true }
            );
            const info = res.data || {};
            window.ui?.showNotification(
                info.ya_registrado
                    ? 'La vinculación ya había sido registrada (protección idempotente).'
                    : `Vinculación verificada guardada con ${this._formatCategoriaShort(info.unidad_categoria)} N° ${this.fmtNum(info.unidad_numero_original)} (auditada).`,
                'success'
            );
            window.ui?.closeModal('modal-historico-vincular');
            await Promise.all([
                this.loadSummary(),
                this.loadHistoricoPage(),
                this.activeDetail?.relev?.id === payload.p_relevamiento_id ? this.openHistoricoDetail(payload.p_relevamiento_id) : Promise.resolve()
            ]);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._isSubmitting = false;
            if (eBtn) eBtn.disabled = false;
        }
    }

    async promptUnlinkUnit(relevId) {
        if (!this.isAdmin() || !relevId) return;
        const motivo = window.prompt('Motivo de desvinculación / rectificación (mínimo 5 caracteres, quedará registrado en historial y auditoría):');
        if (motivo === null) return;
        if (motivo.trim().length < 5) {
            window.ui?.showNotification('El motivo debe tener al menos 5 caracteres.', 'error');
            return;
        }
        try {
            await window.supabaseGateway.execute(
                (client) => client.rpc('desvincular_relevamiento_unidad', {
                    p_relevamiento_id: relevId,
                    p_motivo: motivo.trim(),
                    p_observaciones: null,
                    p_idempotency_key: this._genKey('hunlink')
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Vinculación retirada correctamente (conservada en historial y auditoría).', 'success');
            await Promise.all([
                this.openHistoricoDetail(relevId),
                this.loadSummary(),
                this.loadHistoricoPage()
            ]);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    /* ======================================================================
       CARGA DE NUEVAS FOTOGRAFÍAS (FLUJO CONSISTENTE EN DOS FASES)
       ====================================================================== */
    openUploadPhotoModal({ relevamientoId = null, unidadId = null, contextLabel = '' } = {}) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés incorporar fotografías.', 'error');
            return;
        }
        if (!relevamientoId && !unidadId) return;
        this.bindEvents();

        this._uploadContext = {
            relevamientoId,
            unidadId,
            contextLabel: contextLabel || (relevamientoId ? 'Ficha Histórica' : 'Unidad Funeraria'),
            file: null,
            validated: null,
            thumb: null,
            previewUrl: null,
            idempotencyKey: this._genKey('foto'),
            pendingFotoId: null,
            uploadedPaths: []
        };

        const titleEl = document.getElementById('fsub-modal-title');
        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-cloud-arrow-up" style="color:#0284c7;"></i> Incorporar Fotografía — ${this.esc(this._uploadContext.contextLabel)}`;
        }
        const form = document.getElementById('form-foto-subir');
        if (form) form.reset();
        const prevBox = document.getElementById('fsub-preview-box');
        if (prevBox) { prevBox.classList.add('hidden'); prevBox.innerHTML = ''; }
        const progBox = document.getElementById('fsub-progress-box');
        if (progBox) { progBox.classList.add('hidden'); progBox.innerHTML = ''; }
        const submitBtn = document.getElementById('fsub-submit-btn');
        if (submitBtn) { submitBtn.disabled = true; submitBtn.innerHTML = '<i class="fa-solid fa-cloud-arrow-up"></i> Confirmar y Subir Fotografía'; }

        window.ui?.openModal('modal-foto-subir');
    }

    async _cleanupPendingUploadContext(ctx, notifyOnError = true) {
        if (!ctx || !ctx.pendingFotoId) return true;

        // Paso 1: Eliminar primero los archivos temporales en Storage MIENTRAS la fila
        // sigue en estado `pendiente_carga` (condición exigida por pol_storage_fotos_delete).
        const candidatePaths = Array.from(new Set([
            ...(ctx.uploadedPaths || []),
            ctx.paths?.originalPath || null,
            ctx.paths?.thumbnailPath || null
        ].filter(Boolean)));

        if (candidatePaths.length && window.storageService) {
            const cleanRes = await window.storageService.removeObjects(candidatePaths);
            if (!cleanRes || cleanRes.ok === false) {
                if (notifyOnError) {
                    window.ui?.showNotification(
                        `No se pudieron eliminar los archivos temporales en Storage (${cleanRes?.error || 'error de red'}). Se conserva la referencia pendiente para reintentar la limpieza sin dejar archivos huérfanos.`,
                        'warning'
                    );
                }
                return false;
            }
            ctx.uploadedPaths = [];
        }

        // Paso 2: Solo tras confirmar Storage limpio, retirar la fila `pendiente_carga` en PostgreSQL
        try {
            await window.supabaseGateway.execute(
                (client) => client.rpc('cancelar_carga_fotografia_pendiente', { p_fotografia_id: ctx.pendingFotoId }),
                { requireAuth: true }
            );
            ctx.pendingFotoId = null;
            ctx.paths = null;
            return true;
        } catch (err) {
            if (notifyOnError) {
                const norm = window.supabaseGateway.normalizeError(err);
                window.ui?.showNotification(`No se pudo completar la cancelación pendiente: ${norm.message}`, 'warning');
            }
            return false;
        }
    }

    async cancelUploadModal() {
        const ctx = this._uploadContext;
        if (ctx?.pendingFotoId) {
            await this._cleanupPendingUploadContext(ctx, true);
        }
        if (ctx?.previewUrl) URL.revokeObjectURL(ctx.previewUrl);
        this._uploadContext = null;
        window.ui?.closeModal('modal-foto-subir');
    }

    async handleFileSelected(file) {
        const ctx = this._uploadContext;
        if (!ctx || !file) return;

        // Si había una carga pendiente abortada anteriormente en el mismo modal, limpiarla primero en orden seguro
        if (ctx.pendingFotoId) {
            await this._cleanupPendingUploadContext(ctx, false);
        }

        const prevBox = document.getElementById('fsub-preview-box');
        const submitBtn = document.getElementById('fsub-submit-btn');
        if (ctx.previewUrl) { URL.revokeObjectURL(ctx.previewUrl); ctx.previewUrl = null; }
        ctx.file = null;
        ctx.validated = null;
        ctx.thumb = null;
        if (submitBtn) submitBtn.disabled = true;

        if (prevBox) {
            prevBox.classList.remove('hidden');
            prevBox.innerHTML = '<div class="text-sm text-muted"><i class="fa-solid fa-spinner fa-spin"></i> Validando contenido real (magic bytes), calculando SHA-256 y generando miniatura WebP...</div>';
        }

        try {
            const validated = await window.storageService.validateImageFile(file);
            const thumb = await window.storageService.generateWebpThumbnail(file, 480, 0.78);
            const previewUrl = URL.createObjectURL(file);

            ctx.file = file;
            ctx.validated = validated;
            ctx.thumb = thumb;
            ctx.previewUrl = previewUrl;
            // Nueva selección => nueva idempotencyKey limpia
            ctx.idempotencyKey = this._genKey('foto');
            ctx.pendingFotoId = null;
            ctx.paths = null;
            ctx.uploadedPaths = [];

            if (prevBox) {
                prevBox.innerHTML = `
                    <div style="display:flex; gap:0.9rem; align-items:flex-start; flex-wrap:wrap;">
                        <img src="${this.esc(previewUrl)}" alt="Vista previa" style="width:150px; height:112px; object-fit:cover; border-radius:8px; border:1px solid var(--border-color);" />
                        <div style="flex:1; min-width:220px;" class="text-sm">
                            <div style="font-weight:700; color:#10b981;"><i class="fa-solid fa-circle-check"></i> Imagen validada y lista para subir</div>
                            <div class="padron-cell-sub"><strong>Formato real:</strong> ${this.esc(validated.mimeType)} · <strong>Dimensiones:</strong> ${validated.width}×${validated.height} px</div>
                            <div class="padron-cell-sub"><strong>Original conservado:</strong> ${this.esc(this._formatBytes(validated.sizeBytes))} · <strong>Miniatura WebP:</strong> ${this.esc(this._formatBytes(thumb.sizeBytes))} (${thumb.width}×${thumb.height} px)</div>
                            <div class="padron-cell-sub"><strong>SHA-256:</strong> <code>${this.esc(validated.sha256.slice(0, 20))}…</code></div>
                            <div class="padron-cell-sub">Ruta en Storage: identificador UUID seguro (sin datos personales).</div>
                        </div>
                    </div>
                `;
            }
            if (submitBtn) submitBtn.disabled = false;
        } catch (err) {
            if (prevBox) {
                prevBox.innerHTML = `<div class="detail-error-box"><span><i class="fa-solid fa-triangle-exclamation"></i> ${this.esc(err?.message || 'Archivo de imagen inválido')}</span></div>`;
            }
        }
    }

    _setUploadProgress(pct, label, isError = false) {
        const box = document.getElementById('fsub-progress-box');
        if (!box) return;
        box.classList.remove('hidden');
        box.innerHTML = `
            <div class="text-sm" style="margin-bottom:0.35rem; color:${isError ? '#ef4444' : 'var(--text-main)'}; font-weight:600;">
                ${isError ? '<i class="fa-solid fa-triangle-exclamation"></i> ' : '<i class="fa-solid fa-spinner fa-spin"></i> '}
                ${this.esc(label)} (${pct} %)
            </div>
            <div class="hist-quota-track">
                <div class="hist-quota-fill" style="width:${pct}%; background:${isError ? '#ef4444' : '#0284c7'};"></div>
            </div>
        `;
    }

    async submitUploadPhoto(event) {
        if (event) event.preventDefault();
        const ctx = this._uploadContext;
        if (!this.canWrite() || !ctx || !ctx.file || !ctx.validated || !ctx.thumb || this._isSubmitting) return;

        const fechaCaptura = (document.getElementById('fsub-fecha-captura')?.value || '').trim() || null;
        const obs = (document.getElementById('fsub-observaciones')?.value || '').trim() || null;
        const esPrincipal = Boolean(document.getElementById('fsub-es-principal')?.checked);
        const submitBtn = document.getElementById('fsub-submit-btn');

        this._isSubmitting = true;
        if (submitBtn) submitBtn.disabled = true;

        try {
            const scope = ctx.relevamientoId ? 'historico' : 'unidades';
            const paths = ctx.paths || window.storageService.buildSafeStoragePaths(scope, ctx.validated.extension);
            ctx.paths = paths;

            // FASE 1: Registrar estado pendiente_carga en PostgreSQL (valida permisos, idempotencia y duplicado SHA-256)
            this._setUploadProgress(20, 'Fase 1/4: Registrando metadatos pendientes en PostgreSQL');
            const initRes = await window.supabaseGateway.execute(
                (client) => client.rpc('iniciar_carga_fotografia', {
                    p_relevamiento_id: ctx.relevamientoId || null,
                    p_unidad_id: ctx.unidadId || null,
                    p_storage_path_original: paths.originalPath,
                    p_storage_path_miniatura: paths.thumbnailPath,
                    p_nombre_archivo_original: ctx.file.name || `imagen.${ctx.validated.extension}`,
                    p_mime_type: ctx.validated.mimeType,
                    p_tamano_bytes: ctx.validated.sizeBytes,
                    p_sha256: ctx.validated.sha256,
                    p_ancho_px: ctx.validated.width,
                    p_alto_px: ctx.validated.height,
                    p_fecha_captura: fechaCaptura,
                    p_observaciones: obs,
                    p_es_principal: esPrincipal,
                    p_idempotency_key: ctx.idempotencyKey,
                    p_permitir_duplicado: false
                }),
                { requireAuth: true }
            );
            const initInfo = initRes.data || {};
            const fotoId = initInfo.fotografia_id;
            const targetOrigPath = initInfo.storage_path_original || paths.originalPath;
            const targetMiniPath = initInfo.storage_path_miniatura || paths.thumbnailPath;
            ctx.pendingFotoId = fotoId;

            if (initInfo.ya_registrada) {
                window.ui?.showNotification('La fotografía ya había sido confirmada anteriormente (protección idempotente).', 'info');
            } else {
                // FASE 2: Subir archivo original al bucket privado (upsert: false)
                if (!ctx.uploadedPaths.includes(targetOrigPath)) {
                    this._setUploadProgress(50, 'Fase 2/4: Subiendo fotografía original al bucket privado Storage');
                    await window.storageService.uploadFile(targetOrigPath, ctx.file, ctx.validated.mimeType);
                    ctx.uploadedPaths.push(targetOrigPath);
                }

                // FASE 3: Subir miniatura WebP optimizada al bucket privado (upsert: false)
                if (!ctx.uploadedPaths.includes(targetMiniPath)) {
                    this._setUploadProgress(75, 'Fase 3/4: Subiendo miniatura WebP optimizada');
                    await window.storageService.uploadFile(targetMiniPath, ctx.thumb.blob, 'image/webp');
                    ctx.uploadedPaths.push(targetMiniPath);
                }

                // FASE 4: Confirmar en PostgreSQL verificando existencia física de ambos objetos en Storage
                this._setUploadProgress(92, 'Fase 4/4: Verificando archivos físicos en Storage y confirmando');
                await window.supabaseGateway.execute(
                    (client) => client.rpc('confirmar_carga_fotografia', {
                        p_fotografia_id: fotoId,
                        p_tamano_miniatura_bytes: ctx.thumb.sizeBytes
                    }),
                    { requireAuth: true }
                );
                this._setUploadProgress(100, 'Fotografía confirmada y disponible');
                window.ui?.showNotification(
                    initInfo.existe_en_otro_registro
                        ? 'Fotografía cargada y verificada (aviso: existe una imagen con el mismo SHA-256 en otro registro).'
                        : 'Fotografía original y miniatura WebP cargadas y confirmadas correctamente.',
                    initInfo.existe_en_otro_registro ? 'warning' : 'success'
                );
            }

            // Operación exitosa => limpiar puntero de compensación antes de cerrar
            const doneRelevId = ctx.relevamientoId;
            const doneUnitId = ctx.unidadId;
            if (ctx.previewUrl) URL.revokeObjectURL(ctx.previewUrl);
            this._uploadContext = null;
            window.ui?.closeModal('modal-foto-subir');

            // Refrescar vistas abiertas
            await Promise.all([
                doneRelevId && this.activeDetail?.relev?.id === doneRelevId ? this.openHistoricoDetail(doneRelevId) : Promise.resolve(),
                doneUnitId && window.padronManager?.activeDetail?.unidad?.id === doneUnitId ? window.padronManager.openUnitDetail(doneUnitId) : Promise.resolve(),
                this.summary ? this.loadSummary() : Promise.resolve(),
                this.currentRows.length ? this.loadHistoricoPage() : Promise.resolve()
            ]);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            this._setUploadProgress(0, `Error en la carga: ${norm.message} — Podés reintentar de forma segura o cancelar para limpiar.`, true);
            window.ui?.showNotification(norm.message, 'error');
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.innerHTML = '<i class="fa-solid fa-rotate"></i> Reintentar Carga';
            }
        } finally {
            this._isSubmitting = false;
        }
    }

    /* ======================================================================
       EDICIÓN DE METADATOS Y BAJA LÓGICA (ARCHIVO) DE FOTOGRAFÍA
       ====================================================================== */
    async openEditPhotoModal(fotoId) {
        if (!this.canWrite() || !fotoId) return;
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.from('fotografias').select('*').eq('id', fotoId).single(),
                { requireAuth: true }
            );
            const f = res.data;
            if (!f) return;
            this._editPhotoContext = f;

            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            setVal('fedit-fecha-captura', f.fecha_captura ? String(f.fecha_captura).slice(0, 10) : '');
            setVal('fedit-observaciones', f.observaciones || '');
            const pEl = document.getElementById('fedit-es-principal');
            if (pEl) pEl.checked = Boolean(f.es_principal);

            window.ui?.openModal('modal-foto-editar');
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    async submitEditPhotoModal(event) {
        if (event) event.preventDefault();
        const f = this._editPhotoContext;
        if (!this.canWrite() || !f || this._isSubmitting) return;

        const fecha = (document.getElementById('fedit-fecha-captura')?.value || '').trim() || null;
        const obs = (document.getElementById('fedit-observaciones')?.value || '').trim() || null;
        const esPrin = Boolean(document.getElementById('fedit-es-principal')?.checked);
        this._isSubmitting = true;
        try {
            await window.supabaseGateway.execute(
                (client) => client.rpc('actualizar_metadatos_fotografia', {
                    p_fotografia_id: f.id,
                    p_observaciones: obs,
                    p_fecha_captura: fecha,
                    p_es_principal: esPrin
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Metadatos de fotografía actualizados (operación auditada).', 'success');
            window.ui?.closeModal('modal-foto-editar');
            this._editPhotoContext = null;
            await Promise.all([
                f.relevamiento_historico_id && this.activeDetail?.relev?.id === f.relevamiento_historico_id ? this.openHistoricoDetail(f.relevamiento_historico_id) : Promise.resolve(),
                f.unidad_funeraria_id && window.padronManager?.activeDetail?.unidad?.id === f.unidad_funeraria_id ? window.padronManager.openUnitDetail(f.unidad_funeraria_id) : Promise.resolve()
            ]);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._isSubmitting = false;
        }
    }

    async openArchivePhotoModal(fotoId) {
        if (!this.isAdmin() || !fotoId) {
            window.ui?.showNotification('La baja lógica de fotografías está reservada exclusivamente al Administrador.', 'error');
            return;
        }
        const motivo = window.prompt('Baja lógica / archivo de fotografía (el archivo histórico NO se borra físicamente de Storage).\nIngresá el motivo obligatorio (mínimo 5 caracteres):');
        if (motivo === null) return;
        if (motivo.trim().length < 5) {
            window.ui?.showNotification('El motivo debe tener al menos 5 caracteres.', 'error');
            return;
        }
        try {
            await window.supabaseGateway.execute(
                (client) => client.rpc('archivar_fotografia_logica', {
                    p_fotografia_id: fotoId,
                    p_motivo: motivo.trim()
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Fotografía archivada mediante baja lógica auditada.', 'success');
            if (this.activeDetail?.relev?.id) await this.openHistoricoDetail(this.activeDetail.relev.id);
            if (window.padronManager?.activeDetail?.unidad?.id) await window.padronManager.openUnitDetail(window.padronManager.activeDetail.unidad.id);
            await Promise.all([this.loadSummary(), this.loadHistoricoPage()]);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }
}

window.historicoManager = new HistoricoManager();
