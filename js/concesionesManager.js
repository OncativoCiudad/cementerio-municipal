/* ==========================================================================
   CONCESIONES MANAGER — ETAPA 4.4 (CONCESIONES, ALQUILERES Y VENCIMIENTOS)
   ==========================================================================
   - 100% conectado a PostgreSQL vía SupabaseGateway + RLS (InitPlan).
   - Fecha de referencia local de Argentina (America/Argentina/Cordoba)
     evaluada dinámicamente en PostgreSQL (sin mutaciones masivas).
   - Panel de situación administrativa con partición disjunta exacta (0
     duplicaciones) e indicadores transversales/operativos explicados.
   - Padrón paginado con filtros combinados AND, búsqueda multi-palabra sin
     acentos/mayúsculas, chips removibles y guardia anti-condición de carrera.
   - Exportación CSV compatible con Excel (UTF-8 BOM, saneamiento anti-fórmula)
     respetando filtros activos y permisos del usuario.
   - Operaciones atómicas ACID con idempotency_key y confirmación previa:
       * Admin / Operador: alta, edición administrativa y renovación temporal.
       * Solo Administrador: cambio de régimen explícito, finalización
         administrativa y rectificación autorizada + auditoría.
       * Consulta: exclusivamente lectura (y exportación según RLS).
   - Independencia estricta respecto de ocupación física, fallecidos y
     titularidad (nunca altera ocupación ni duplica titulares).
   ========================================================================== */

class ConcesionesManager {
    constructor() {
        this.initialized = false;
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.summary = null;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            totalPages: 1,
            search: '',
            anio: '',
            mes: '',
            fechaDesde: '',
            fechaHasta: '',
            ventanaDias: '',
            regimen: '',
            estado: '',
            categoria: '',
            sectorCodigo: '',
            grupoCodigo: '',
            soloRevision: false,
            incluirHistoricas: false,
            orderBy: 'vencimiento',
            ascending: true
        };

        this.currentRows = [];
        this.activeDetail = null;

        // Guardias anti-condición de carrera y doble envío
        this._listReqSeq = 0;
        this._summaryReqSeq = 0;
        this._detailReqSeq = 0;
        this._unitPickSeq = 0;
        this._searchTimer = null;
        this._unitPickTimer = null;
        this._isSubmitting = false;
        this._isExporting = false;

        // Estado de modales administrativos
        this._editingConcesionId = null;
        this._formSelectedUnit = null;
        this._formIdempotencyKey = null;
        this._renewContext = null;
        this._renewPendingConfirm = null;
        this._adminOpContext = null; // { mode: 'cambio_regimen'|'finalizacion'|'rectificacion', conc, idempotencyKey }
        this._adminOpPendingConfirm = null;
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

    isAdmin() {
        return Boolean(window.auth && window.auth.isAdmin());
    }

    _generateIdempotencyKey(prefix = 'conc') {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return `${prefix}_${crypto.randomUUID()}`;
        }
        return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }

    _formatDate(dateStr) {
        if (!dateStr) return '—';
        const s = String(dateStr).slice(0, 10);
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

    _formatRegimen(reg) {
        const map = {
            perpetuo: 'Perpetuo',
            alquilado: 'Alquilado',
            prestado: 'Prestado',
            concesion_temporal: 'Concesión temporal',
            otro: 'Otro',
            desconocido: 'Desconocido'
        };
        return map[reg] || reg || 'Sin especificar';
    }

    _formatEstado(est) {
        const map = {
            vigente: 'Temporal vigente',
            proximo_vencer: 'Próximo a vencer (≤ 30d)',
            vencido: 'Vencida',
            perpetuo: 'Perpetua',
            sin_fecha_definida: 'Sin fecha de vencimiento',
            dato_invalido: 'Fecha inválida (revisar)',
            finalizado: 'Finalizada',
            pendiente_revision: 'Pendiente revisión'
        };
        return map[est] || est || '—';
    }

    _estadoBadgeClass(est) {
        if (est === 'vigente') return 'green';
        if (est === 'perpetuo') return 'blue';
        if (est === 'proximo_vencer') return 'yellow';
        if (est === 'vencido' || est === 'dato_invalido') return 'red';
        if (est === 'sin_fecha_definida') return 'yellow';
        return 'gray';
    }

    _formatTipoEvento(tipo) {
        const map = {
            alta: 'Alta administrativa',
            renovacion: 'Renovación',
            prorroga: 'Prórroga',
            regularizacion: 'Regularización',
            cambio_regimen: 'Cambio de régimen',
            finalizacion: 'Finalización administrativa',
            rectificacion: 'Rectificación autorizada'
        };
        return map[tipo] || tipo || 'Trámite';
    }

    _formatUbicacion(row) {
        const parts = [];
        if (row.sector_nombre) parts.push(row.sector_nombre);
        if (row.grupo_codigo) parts.push(row.grupo_codigo);
        if (row.zona_original) parts.push(`Zona ${row.zona_original}`);
        if (row.calle_original) parts.push(`Calle ${row.calle_original}`);
        if (row.fila_original) parts.push(`Fila ${row.fila_original}`);
        if (row.nivel_planta) parts.push(row.nivel_planta);
        return parts.join(' · ') || 'Sin ubicación detallada';
    }

    resetOnLogout() {
        this.catalogsLoaded = false;
        this.sectores = [];
        this.grupos = [];
        this.summary = null;
        this.currentRows = [];
        this.activeDetail = null;
        this._listReqSeq++;
        this._summaryReqSeq++;
        this._detailReqSeq++;
        this._unitPickSeq++;
        this._isSubmitting = false;
        this._isExporting = false;
        this._editingConcesionId = null;
        this._formSelectedUnit = null;
        this._formIdempotencyKey = null;
        this._renewContext = null;
        this._renewPendingConfirm = null;
        this._adminOpContext = null;
        this._adminOpPendingConfirm = null;

        this.state = {
            page: 1,
            pageSize: 25,
            total: 0,
            totalPages: 1,
            search: '',
            anio: '',
            mes: '',
            fechaDesde: '',
            fechaHasta: '',
            ventanaDias: '',
            regimen: '',
            estado: '',
            categoria: '',
            sectorCodigo: '',
            grupoCodigo: '',
            soloRevision: false,
            incluirHistoricas: false,
            orderBy: 'vencimiento',
            ascending: true
        };

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        [
            'concesiones-search-input', 'concesiones-filter-anio', 'concesiones-filter-mes',
            'concesiones-filter-desde', 'concesiones-filter-hasta', 'concesiones-filter-ventana',
            'concesiones-filter-regimen', 'concesiones-filter-estado', 'concesiones-filter-categoria',
            'concesiones-filter-sector', 'concesiones-filter-grupo'
        ].forEach((id) => setVal(id, ''));
        setVal('concesiones-sort-select', 'vencimiento:asc');
        setVal('concesiones-pagesize-select', '25');

        const rev = document.getElementById('concesiones-filter-revision');
        if (rev) rev.checked = false;
        const hist = document.getElementById('concesiones-filter-historicas');
        if (hist) hist.checked = false;

        const chips = document.getElementById('concesiones-active-filters');
        if (chips) { chips.classList.add('hidden'); chips.innerHTML = ''; }
        const tbody = document.getElementById('concesiones-table-body');
        if (tbody) tbody.innerHTML = '';
        const panel = document.getElementById('concesiones-summary-panel');
        if (panel) panel.innerHTML = '';
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const searchEl = document.getElementById('concesiones-search-input');
        if (searchEl) {
            searchEl.addEventListener('input', () => {
                clearTimeout(this._searchTimer);
                this._searchTimer = setTimeout(() => {
                    this.state.search = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadConcesionesPage();
                }, 350);
            });
            searchEl.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.state.search = searchEl.value.trim();
                    this.state.page = 1;
                    this.loadConcesionesPage();
                }
            });
        }

        const bindChange = (id, prop, isBool = false) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.addEventListener('change', () => {
                this.state[prop] = isBool ? Boolean(el.checked) : el.value;
                this.state.page = 1;
                this.loadConcesionesPage();
            });
        };

        bindChange('concesiones-filter-anio', 'anio');
        bindChange('concesiones-filter-mes', 'mes');
        bindChange('concesiones-filter-desde', 'fechaDesde');
        bindChange('concesiones-filter-hasta', 'fechaHasta');
        bindChange('concesiones-filter-ventana', 'ventanaDias');
        bindChange('concesiones-filter-regimen', 'regimen');
        bindChange('concesiones-filter-estado', 'estado');
        bindChange('concesiones-filter-categoria', 'categoria');
        bindChange('concesiones-filter-sector', 'sectorCodigo');
        bindChange('concesiones-filter-grupo', 'grupoCodigo');
        bindChange('concesiones-filter-revision', 'soloRevision', true);
        bindChange('concesiones-filter-historicas', 'incluirHistoricas', true);

        const sortEl = document.getElementById('concesiones-sort-select');
        if (sortEl) {
            sortEl.addEventListener('change', () => {
                const [col, dir] = sortEl.value.split(':');
                this.state.orderBy = col || 'vencimiento';
                this.state.ascending = dir !== 'desc';
                this.state.page = 1;
                this.loadConcesionesPage();
            });
        }

        const sizeEl = document.getElementById('concesiones-pagesize-select');
        if (sizeEl) {
            sizeEl.addEventListener('change', () => {
                this.state.pageSize = Math.min(Math.max(parseInt(sizeEl.value, 10) || 25, 1), 100);
                this.state.page = 1;
                this.loadConcesionesPage();
            });
        }

        // Modal Alta/Edición: ocultar vencimiento si régimen = perpetuo
        const regFormEl = document.getElementById('cform-regimen');
        if (regFormEl) {
            regFormEl.addEventListener('change', () => this._updateCreateFormRegimenUI());
        }

        // Buscador de unidad en modal Alta de concesión
        const cUnitSearch = document.getElementById('cform-unidad-search');
        if (cUnitSearch) {
            cUnitSearch.addEventListener('input', () => {
                clearTimeout(this._unitPickTimer);
                this._unitPickTimer = setTimeout(() => {
                    this.searchUnitsForConcesion(cUnitSearch.value.trim());
                }, 280);
            });
            cUnitSearch.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._unitPickTimer);
                    this.searchUnitsForConcesion(cUnitSearch.value.trim());
                }
            });
        }

        // Vista previa en vivo al editar fecha en modal Renovación
        ['crenew-fecha-venc-nueva', 'crenew-fecha-inicio-nueva', 'crenew-tipo-evento', 'crenew-plazo', 'crenew-motivo', 'crenew-expediente'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('input', () => {
                    this._resetRenewConfirm();
                    this._renderRenewPreview();
                });
                el.addEventListener('change', () => {
                    this._resetRenewConfirm();
                    this._renderRenewPreview();
                });
            }
        });

        // Vista previa en vivo en modal Operación Sensible (Admin)
        ['cadm-regimen', 'cadm-fecha-venc', 'cadm-fecha-inicio', 'cadm-limpiar-venc', 'cadm-motivo', 'cadm-expediente'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('change', () => {
                    this._resetAdminOpConfirm();
                    this._updateAdminOpFieldsUI();
                });
                el.addEventListener('input', () => {
                    this._resetAdminOpConfirm();
                });
            }
        });
    }

    async onTabActivated() {
        if (!window.auth || !window.auth.isLoggedIn) return;
        this.bindEvents();
        this.applyWritePermissionsUI();

        if (!this.catalogsLoaded) {
            await this.loadCatalogs();
        }
        await Promise.all([
            this.loadSummary(),
            this.loadConcesionesPage()
        ]);
    }

    applyWritePermissionsUI() {
        const writable = this.canWrite();
        document.querySelectorAll('.concesiones-write-only').forEach((el) => {
            el.style.display = writable ? '' : 'none';
        });
    }

    async loadCatalogs() {
        try {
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
        const secEl = document.getElementById('concesiones-filter-sector');
        if (secEl) {
            const prev = this.state.sectorCodigo || secEl.value || '';
            secEl.innerHTML = '<option value="">Todos los sectores</option>' +
                this.sectores.map((s) => {
                    const suffix = s.tipo_sector === 'historico' ? ' (Solo Relevamiento Histórico)' : '';
                    return `<option value="${this.esc(s.codigo)}">${this.esc(s.nombre)}${suffix}</option>`;
                }).join('');
            if (prev && this.sectores.some((s) => s.codigo === prev)) secEl.value = prev;
        }
        const grpEl = document.getElementById('concesiones-filter-grupo');
        if (grpEl) {
            const prev = this.state.grupoCodigo || grpEl.value || '';
            grpEl.innerHTML = '<option value="">Todos los grupos (G-01..G-30)</option>' +
                this.grupos.map((g) => `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}</option>`).join('');
            if (prev && this.grupos.some((g) => g.codigo === prev)) grpEl.value = prev;
        }
    }

    _populateAniosSelect(aniosList) {
        const anioEl = document.getElementById('concesiones-filter-anio');
        if (!anioEl || !Array.isArray(aniosList)) return;
        const prev = this.state.anio || anioEl.value || '';
        anioEl.innerHTML = '<option value="">Todos los años</option>' +
            aniosList.map((a) => `<option value="${this.esc(a)}">${this.esc(a)}</option>`).join('');
        if (prev && aniosList.map(String).includes(String(prev))) {
            anioEl.value = String(prev);
        }
    }

    /* ======================================================================
       PANEL DE SITUACIÓN ADMINISTRATIVA (FECHA ARGENTINA — CLICKEABLE)
       ====================================================================== */
    async loadSummary() {
        const seq = ++this._summaryReqSeq;
        const container = document.getElementById('concesiones-summary-panel');
        if (container && !this.summary) {
            container.innerHTML = '<div class="text-sm text-muted" style="padding:0.75rem;"><i class="fa-solid fa-spinner fa-spin"></i> Calculando indicadores administrativos (fecha local Argentina)...</div>';
        }
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('obtener_resumen_concesiones_ar', { p_fecha_referencia: null }),
                { dedupeKey: 'conc:resumen', requireAuth: true }
            );
            if (seq !== this._summaryReqSeq) return;
            const row = Array.isArray(res.data) ? res.data[0] : res.data;
            if (!row) return;
            this.summary = row;
            this._populateAniosSelect(row.anios_disponibles || []);
            this._renderSummaryPanel();

            const badge = document.getElementById('badge-concesiones-count');
            if (badge) {
                badge.textContent = Number(row.total_concesiones_vigentes || 0).toLocaleString('es-AR');
            }
        } catch (err) {
            if (seq !== this._summaryReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (container) {
                container.innerHTML = `<div class="detail-error-box">
                    <span><i class="fa-solid fa-triangle-exclamation"></i> Error al cargar el panel de situación administrativa: ${this.esc(norm.message)}</span>
                    <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.loadSummary()">Reintentar</button>
                </div>`;
            }
        }
    }

    _renderSummaryPanel() {
        const container = document.getElementById('concesiones-summary-panel');
        const s = this.summary;
        if (!container || !s) return;

        const fmt = (n) => Number(n || 0).toLocaleString('es-AR');
        const st = this.state;

        const card = (key, title, val, sub, accent, active, actionJs) => `
            <button type="button" class="conc-kpi-card ${active ? 'active' : ''}" data-kpi="${this.esc(key)}" style="--kpi-accent:${accent};" onclick="${actionJs}">
                <span class="conc-kpi-title">${this.esc(title)}</span>
                <span class="conc-kpi-val">${fmt(val)}</span>
                <span class="conc-kpi-sub">${this.esc(sub)}</span>
            </button>
        `;

        container.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.5rem; margin-bottom:0.65rem;">
                <div class="text-sm">
                    <strong>Situación administrativa vigente</strong>
                    <span class="tag-status blue" style="margin-left:6px;"><i class="fa-regular fa-calendar"></i> Fecha Argentina: ${this.esc(this._formatDate(s.fecha_referencia_ar))}</span>
                </div>
                <small class="text-muted">Pulsá cualquier indicador para filtrar el listado. Los indicadores de la fila superior son categorías mutuamente excluyentes (suman exactamente ${fmt(s.total_concesiones_vigentes)}).</small>
            </div>

            <!-- Fila 1: Partición disjunta sin duplicaciones -->
            <div class="conc-kpi-grid">
                ${card('total', 'Total Vigentes', s.total_concesiones_vigentes, 'Todas las concesiones activas', '#0284c7', !st.estado && !st.ventanaDias && !st.regimen && !st.soloRevision, "concesionesManager.applyQuickPreset('total')")}
                ${card('vigente', 'Temporales Vigentes', s.temporales_vigentes, 'Vencimiento > 30 días', '#10b981', st.estado === 'vigente' && !st.ventanaDias, "concesionesManager.applyQuickPreset('vigente')")}
                ${card('proximo_vencer', 'Próximas a Vencer', s.proximas_vencer_30d, 'Dentro de los próximos 30 días', '#f59e0b', st.estado === 'proximo_vencer' || st.ventanaDias === '30', "concesionesManager.applyQuickPreset('proximo_vencer')")}
                ${card('vencido', 'Vencidas', s.vencidas, 'Fecha < hoy (AR)', '#ef4444', st.estado === 'vencido', "concesionesManager.applyQuickPreset('vencido')")}
                ${card('perpetuo', 'Perpetuas', s.perpetuas, 'Sin vencimiento temporal', '#38bdf8', st.estado === 'perpetuo', "concesionesManager.applyQuickPreset('perpetuo')")}
                ${card('sin_fecha_definida', 'Sin Fecha Informada', s.sin_fecha_vencimiento, 'No clasificadas como vencidas', '#d97706', st.estado === 'sin_fecha_definida', "concesionesManager.applyQuickPreset('sin_fecha_definida')")}
                ${card('dato_invalido', 'Fecha Inválida', s.dato_invalido, 'Requiere corrección/revisión', '#dc2626', st.estado === 'dato_invalido', "concesionesManager.applyQuickPreset('dato_invalido')")}
            </div>

            <!-- Fila 2: Filtros operativos y banderas transversales (pueden superponerse) -->
            <div class="conc-transversal-bar">
                <span class="text-sm text-muted" style="font-weight:600;" title="Estos indicadores pueden superponerse con las categorías anteriores">
                    <i class="fa-solid fa-layer-group"></i> Filtros operativos y transversales <small>(pueden superponerse)</small>:
                </span>
                <button type="button" class="conc-pill-btn ${st.ventanaDias === '30' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('win30')">
                    Próximos 30 días: <strong>${fmt(s.proximas_vencer_30d)}</strong>
                </button>
                <button type="button" class="conc-pill-btn ${st.ventanaDias === '60' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('win60')">
                    Próximos 60 días: <strong>${fmt(s.vencen_proximos_60d)}</strong>
                </button>
                <button type="button" class="conc-pill-btn ${st.ventanaDias === '90' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('win90')">
                    Próximos 90 días: <strong>${fmt(s.vencen_proximos_90d)}</strong>
                </button>
                <button type="button" class="conc-pill-btn ${st.regimen === 'desconocido_ambiguo' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('regimen_ambiguo')">
                    Régimen desconocido/ambiguo: <strong>${fmt(s.regimen_desconocido_ambiguo)}</strong>
                </button>
                <button type="button" class="conc-pill-btn ${st.soloRevision ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('revision')">
                    Requieren revisión: <strong>${fmt(s.requiere_revision)}</strong>
                </button>
                ${Number(s.total_finalizadas_historicas || 0) > 0 ? `
                    <button type="button" class="conc-pill-btn ${st.estado === 'finalizado' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('finalizado')">
                        Finalizadas históricas: <strong>${fmt(s.total_finalizadas_historicas)}</strong>
                    </button>
                ` : ''}
            </div>
            <div class="conc-legal-note">
                <i class="fa-solid fa-circle-info"></i>
                <span>Las ventanas de 30, 60 y 90 días son <strong>filtros operativos</strong>, no plazos legales. Una concesión vencida <strong>no</strong> implica que la unidad esté físicamente disponible ni habilita automáticamente reasignación o exhumación.</span>
            </div>
        `;
    }

    applyQuickPreset(preset) {
        // Resetear filtros de estado/ventana/régimen/revisión para evitar conflictos silenciosos, manteniendo sector/grupo/categoría/búsqueda si el usuario quiere?
        // Limpiar estado, ventana, regimen, revision, fechas y aplicar exactamente el indicador pulsado
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        this.state.estado = '';
        this.state.ventanaDias = '';
        this.state.regimen = '';
        this.state.soloRevision = false;
        this.state.incluirHistoricas = false;
        this.state.anio = '';
        this.state.mes = '';
        this.state.fechaDesde = '';
        this.state.fechaHasta = '';
        this.state.page = 1;

        ['concesiones-filter-estado', 'concesiones-filter-ventana', 'concesiones-filter-regimen', 'concesiones-filter-anio', 'concesiones-filter-mes', 'concesiones-filter-desde', 'concesiones-filter-hasta'].forEach((id) => setVal(id, ''));
        const revEl = document.getElementById('concesiones-filter-revision');
        if (revEl) revEl.checked = false;
        const histEl = document.getElementById('concesiones-filter-historicas');
        if (histEl) histEl.checked = false;

        if (['vigente', 'proximo_vencer', 'vencido', 'perpetuo', 'sin_fecha_definida', 'dato_invalido'].includes(preset)) {
            this.state.estado = preset;
            setVal('concesiones-filter-estado', preset);
        } else if (preset === 'finalizado') {
            this.state.estado = 'finalizado';
            this.state.incluirHistoricas = true;
            setVal('concesiones-filter-estado', 'finalizado');
            if (histEl) histEl.checked = true;
        } else if (preset === 'win30' || preset === 'win60' || preset === 'win90') {
            const d = preset.replace('win', '');
            this.state.ventanaDias = d;
            setVal('concesiones-filter-ventana', d);
        } else if (preset === 'regimen_ambiguo') {
            this.state.regimen = 'desconocido_ambiguo';
            setVal('concesiones-filter-regimen', 'desconocido_ambiguo');
        } else if (preset === 'revision') {
            this.state.soloRevision = true;
            if (revEl) revEl.checked = true;
        }

        this._renderSummaryPanel();
        this.loadConcesionesPage();
    }

    /* ======================================================================
       SINCRONIZACIÓN DE FILTROS, CHIPS ACTIVOS Y PADRÓN PAGINADO
       ====================================================================== */
    _syncStateFromDOM() {
        const getVal = (id) => document.getElementById(id)?.value ?? '';
        const searchEl = document.getElementById('concesiones-search-input');
        if (searchEl) this.state.search = searchEl.value.trim();

        this.state.anio = getVal('concesiones-filter-anio');
        this.state.mes = getVal('concesiones-filter-mes');
        this.state.fechaDesde = getVal('concesiones-filter-desde');
        this.state.fechaHasta = getVal('concesiones-filter-hasta');
        this.state.ventanaDias = getVal('concesiones-filter-ventana');
        this.state.regimen = getVal('concesiones-filter-regimen');
        this.state.estado = getVal('concesiones-filter-estado');
        this.state.categoria = getVal('concesiones-filter-categoria');
        if (this.catalogsLoaded) {
            this.state.sectorCodigo = getVal('concesiones-filter-sector');
            this.state.grupoCodigo = getVal('concesiones-filter-grupo');
        }
        const revEl = document.getElementById('concesiones-filter-revision');
        if (revEl) this.state.soloRevision = Boolean(revEl.checked);
        const histEl = document.getElementById('concesiones-filter-historicas');
        if (histEl) this.state.incluirHistoricas = Boolean(histEl.checked);

        const sortEl = document.getElementById('concesiones-sort-select');
        if (sortEl && sortEl.value) {
            const [col, dir] = sortEl.value.split(':');
            this.state.orderBy = col || 'vencimiento';
            this.state.ascending = dir !== 'desc';
        }
        const sizeEl = document.getElementById('concesiones-pagesize-select');
        if (sizeEl) {
            this.state.pageSize = Math.min(Math.max(parseInt(sizeEl.value, 10) || 25, 1), 100);
        }
    }

    _getActiveFilterDescriptors() {
        const list = [];
        const s = this.state;
        const meses = ['', 'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
        if (s.estado) list.push({ key: 'estado', label: `Estado: ${this._formatEstado(s.estado)}` });
        if (s.ventanaDias) list.push({ key: 'ventanaDias', label: `Próximos ${s.ventanaDias} días (filtro operativo)` });
        if (s.regimen) {
            list.push({
                key: 'regimen',
                label: s.regimen === 'desconocido_ambiguo' ? 'Régimen: Desconocido / Ambiguo' : `Régimen: ${this._formatRegimen(s.regimen)}`
            });
        }
        if (s.anio) list.push({ key: 'anio', label: `Año venc.: ${s.anio}` });
        if (s.mes) list.push({ key: 'mes', label: `Mes venc.: ${meses[Number(s.mes)] || s.mes}` });
        if (s.fechaDesde) list.push({ key: 'fechaDesde', label: `Venc. desde: ${this._formatDate(s.fechaDesde)}` });
        if (s.fechaHasta) list.push({ key: 'fechaHasta', label: `Venc. hasta: ${this._formatDate(s.fechaHasta)}` });
        if (s.categoria) list.push({ key: 'categoria', label: `Categoría: ${this._formatCategoriaShort(s.categoria)}` });
        if (s.sectorCodigo) {
            const sec = this.sectores.find((x) => x.codigo === s.sectorCodigo);
            list.push({ key: 'sectorCodigo', label: `Sector: ${sec ? sec.nombre : s.sectorCodigo}` });
        }
        if (s.grupoCodigo) list.push({ key: 'grupoCodigo', label: `Grupo: ${s.grupoCodigo}` });
        if (s.soloRevision) list.push({ key: 'soloRevision', label: 'Solo requiere revisión' });
        if (s.incluirHistoricas) list.push({ key: 'incluirHistoricas', label: 'Incluye finalizadas' });
        const cleanSearch = window.supabaseGateway ? window.supabaseGateway.sanitizeFilterValue(s.search) : s.search;
        if (cleanSearch) list.push({ key: 'search', label: `Búsqueda: "${cleanSearch}"` });
        return list;
    }

    _renderActiveFilterChips() {
        const container = document.getElementById('concesiones-active-filters');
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
                    <button type="button" title="Quitar este filtro" aria-label="Quitar ${this.esc(f.label)}" onclick="concesionesManager.removeFilter('${this.esc(f.key)}')">&times;</button>
                </span>
            `).join('')}
        `;
    }

    removeFilter(key) {
        const mapId = {
            search: 'concesiones-search-input',
            anio: 'concesiones-filter-anio',
            mes: 'concesiones-filter-mes',
            fechaDesde: 'concesiones-filter-desde',
            fechaHasta: 'concesiones-filter-hasta',
            ventanaDias: 'concesiones-filter-ventana',
            regimen: 'concesiones-filter-regimen',
            estado: 'concesiones-filter-estado',
            categoria: 'concesiones-filter-categoria',
            sectorCodigo: 'concesiones-filter-sector',
            grupoCodigo: 'concesiones-filter-grupo'
        };
        if (key === 'soloRevision') {
            this.state.soloRevision = false;
            const el = document.getElementById('concesiones-filter-revision');
            if (el) el.checked = false;
        } else if (key === 'incluirHistoricas') {
            this.state.incluirHistoricas = false;
            const el = document.getElementById('concesiones-filter-historicas');
            if (el) el.checked = false;
        } else if (mapId[key]) {
            this.state[key] = '';
            const el = document.getElementById(mapId[key]);
            if (el) el.value = '';
        }
        this.state.page = 1;
        this._renderSummaryPanel();
        this.loadConcesionesPage();
    }

    clearFilters() {
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        this.state.search = '';
        this.state.anio = '';
        this.state.mes = '';
        this.state.fechaDesde = '';
        this.state.fechaHasta = '';
        this.state.ventanaDias = '';
        this.state.regimen = '';
        this.state.estado = '';
        this.state.categoria = '';
        this.state.sectorCodigo = '';
        this.state.grupoCodigo = '';
        this.state.soloRevision = false;
        this.state.incluirHistoricas = false;
        this.state.page = 1;

        [
            'concesiones-search-input', 'concesiones-filter-anio', 'concesiones-filter-mes',
            'concesiones-filter-desde', 'concesiones-filter-hasta', 'concesiones-filter-ventana',
            'concesiones-filter-regimen', 'concesiones-filter-estado', 'concesiones-filter-categoria',
            'concesiones-filter-sector', 'concesiones-filter-grupo'
        ].forEach((id) => setVal(id, ''));
        const revEl = document.getElementById('concesiones-filter-revision');
        if (revEl) revEl.checked = false;
        const histEl = document.getElementById('concesiones-filter-historicas');
        if (histEl) histEl.checked = false;

        this._renderSummaryPanel();
        this.loadConcesionesPage();
    }

    _buildRpcParams(limit, offset) {
        const s = this.state;
        const cleanSearch = window.supabaseGateway.sanitizeFilterValue(s.search);
        return {
            p_termino: cleanSearch || null,
            p_anio_vencimiento: s.anio ? parseInt(s.anio, 10) : null,
            p_mes_vencimiento: s.mes ? parseInt(s.mes, 10) : null,
            p_fecha_desde: s.fechaDesde || null,
            p_fecha_hasta: s.fechaHasta || null,
            p_ventana_dias: s.ventanaDias ? parseInt(s.ventanaDias, 10) : null,
            p_regimen: s.regimen || null,
            p_estado: s.estado || null,
            p_categoria: s.categoria || null,
            p_sector_codigo: s.sectorCodigo || null,
            p_grupo_codigo: s.grupoCodigo || null,
            p_solo_revision: Boolean(s.soloRevision),
            p_incluir_historicas: Boolean(s.incluirHistoricas),
            p_fecha_referencia: null,
            p_order_by: s.orderBy || 'vencimiento',
            p_ascending: Boolean(s.ascending),
            p_limit: limit,
            p_offset: offset
        };
    }

    async loadConcesionesPage() {
        this._syncStateFromDOM();
        this._renderActiveFilterChips();
        this._renderSummaryPanel();

        const reqSeq = ++this._listReqSeq;
        const tbody = document.getElementById('concesiones-table-body');
        const infoEl = document.getElementById('concesiones-pagination-info');
        const statusEl = document.getElementById('concesiones-query-status');

        if (tbody) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center" style="padding:2rem;">
                <i class="fa-solid fa-spinner fa-spin"></i> Consultando concesiones y vencimientos en PostgreSQL...
            </td></tr>`;
        }

        try {
            const offset = (this.state.page - 1) * this.state.pageSize;
            const params = this._buildRpcParams(this.state.pageSize, offset);

            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_concesiones_unaccent', params),
                { dedupeKey: `conc:list:${JSON.stringify(params)}`, requireAuth: true }
            );
            if (reqSeq !== this._listReqSeq) return;

            const rows = res.data || [];
            const total = rows.length > 0 ? Number(rows[0].total_count || 0) : 0;

            if (total === 0 && this.state.page > 1) {
                this.state.page = 1;
                return this.loadConcesionesPage();
            }

            this.currentRows = rows;
            this.state.total = total;
            this.state.totalPages = Math.max(1, Math.ceil(total / this.state.pageSize));
            if (this.state.page > this.state.totalPages) {
                this.state.page = this.state.totalPages;
                return this.loadConcesionesPage();
            }

            this._renderTable();
            this._updatePaginationUI();

            const activeCnt = this._getActiveFilterDescriptors().length;
            if (statusEl) {
                statusEl.textContent = activeCnt > 0
                    ? `${total.toLocaleString('es-AR')} concesiones coincidentes en PostgreSQL (${activeCnt} ${activeCnt === 1 ? 'criterio activo' : 'criterios combinados con Y/AND'})`
                    : `${total.toLocaleString('es-AR')} concesiones en PostgreSQL (paginación real, fecha local Argentina)`;
            }
        } catch (err) {
            if (reqSeq !== this._listReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (tbody) {
                tbody.innerHTML = `<tr><td colspan="6" class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Error al consultar concesiones: ${this.esc(norm.message)}
                    <div class="mt-2"><button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.loadConcesionesPage()">Reintentar</button></div>
                </td></tr>`;
            }
            if (infoEl) infoEl.textContent = 'Error al cargar';
            if (statusEl) statusEl.textContent = `Error de consulta: ${norm.message}`;
        }
    }

    _renderTable() {
        const tbody = document.getElementById('concesiones-table-body');
        if (!tbody) return;
        const writable = this.canWrite();

        if (!this.currentRows.length) {
            const active = this._getActiveFilterDescriptors();
            tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted" style="padding:2.2rem;">
                <i class="fa-solid fa-folder-open" style="font-size:1.5rem; margin-bottom:0.5rem; display:block;"></i>
                No existen concesiones que coincidan con ${active.length ? 'la combinación de filtros aplicada' : 'los criterios seleccionados'}.
                ${active.length ? '<div class="mt-2"><button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.clearFilters()">Limpiar filtros</button></div>' : ''}
            </td></tr>`;
            return;
        }

        tbody.innerHTML = this.currentRows.map((c) => {
            const est = c.estado_calculado;
            const badgeCls = this._estadoBadgeClass(est);
            const ubicStr = this._formatUbicacion(c);

            let vencHtml = '';
            if (c.regimen_normalizado === 'perpetuo') {
                vencHtml = '<div class="padron-cell-main">Sin vencimiento</div><div class="padron-cell-sub">Concesión perpetua</div>';
            } else if (!c.fecha_vencimiento_valida || est === 'dato_invalido') {
                vencHtml = `<div class="padron-cell-main" style="color:#f87171;">Dato inválido</div>
                    <div class="padron-cell-sub">Origen: <code>${this.esc(c.fecha_vencimiento_original || '—')}</code></div>`;
            } else if (!c.fecha_vencimiento) {
                vencHtml = '<div class="padron-cell-main">No informada</div><div class="padron-cell-sub">Sin fecha registrada</div>';
            } else {
                const d = c.dias_hasta_vencimiento;
                let diasTxt = '';
                if (typeof d === 'number') {
                    if (d < 0) diasTxt = `Vencida hace ${Math.abs(d)} ${Math.abs(d) === 1 ? 'día' : 'días'}`;
                    else if (d === 0) diasTxt = 'Vence hoy (AR)';
                    else diasTxt = `Vence en ${d} ${d === 1 ? 'día' : 'días'}`;
                }
                vencHtml = `<div class="padron-cell-main">${this.esc(this._formatDate(c.fecha_vencimiento))}</div>
                    <div class="padron-cell-sub">${this.esc(diasTxt)}${c.plazo_descripcion ? ` · ${this.esc(c.plazo_descripcion)}` : ''}</div>`;
            }

            const canRenewThis = writable && c.es_vigente && est !== 'finalizado' && c.regimen_normalizado !== 'perpetuo';

            return `<tr>
                <td>
                    <div class="padron-cell-main">
                        <button type="button" class="btn-link-inline" onclick="padronManager.openUnitDetail('${this.esc(c.unidad_id)}')" title="Abrir ficha de la unidad funeraria">
                            <strong>${this.esc(this._formatCategoriaShort(c.categoria_normalizada))} N° ${this.esc(c.numero_original || 'S/N')}</strong>
                            <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:0.72rem; margin-left:4px;"></i>
                        </button>
                    </div>
                    <div class="padron-cell-sub"><code>${this.esc(c.codigo_interno || '—')}</code> · ${this.esc(ubicStr)}</div>
                </td>
                <td>
                    <div class="padron-cell-main">${this.esc(c.titulares_vigentes || 'Sin titular vigente')}</div>
                    <div class="padron-cell-sub">
                        ${c.titular_dni_cuit ? `DNI/CUIT: ${this.esc(c.titular_dni_cuit)} · ` : ''}
                        Ocupación física: ${c.fallecidos_activos ?? 0} alojados
                    </div>
                </td>
                <td>
                    <div class="padron-cell-main">${this.esc(this._formatRegimen(c.regimen_normalizado))}</div>
                    ${c.regimen_original && c.regimen_original.toLowerCase() !== String(c.regimen_normalizado).toLowerCase()
                        ? `<div class="padron-cell-sub">Original: "${this.esc(c.regimen_original)}"</div>`
                        : (c.numero_expediente ? `<div class="padron-cell-sub">Exp.: ${this.esc(c.numero_expediente)}</div>` : '')}
                </td>
                <td>${vencHtml}</td>
                <td>
                    <span class="tag-status ${badgeCls}">${this.esc(this._formatEstado(est))}</span>
                    ${c.requiere_revision ? '<div class="padron-cell-sub"><span class="padron-inc-flag"><i class="fa-solid fa-triangle-exclamation"></i> Revisar</span></div>' : ''}
                    ${c.renovaciones_count > 0 ? `<div class="padron-cell-sub"><i class="fa-solid fa-clock-rotate-left"></i> ${c.renovaciones_count} ${c.renovaciones_count === 1 ? 'trámite' : 'trámites'}</div>` : ''}
                </td>
                <td>
                    <div style="display:flex; gap:0.35rem; flex-wrap:wrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(c.concesion_id)}')" title="Abrir ficha de concesión">
                            <i class="fa-solid fa-file-contract"></i> Ficha
                        </button>
                        ${canRenewThis ? `<button type="button" class="btn btn-primary btn-sm" onclick="concesionesManager.openRenewModal('${this.esc(c.concesion_id)}')" title="Registrar renovación o prórroga">
                            <i class="fa-solid fa-rotate"></i> Renovar
                        </button>` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');
    }

    _updatePaginationUI() {
        const infoEl = document.getElementById('concesiones-pagination-info');
        const indEl = document.getElementById('concesiones-page-indicator');
        const prevBtn = document.getElementById('concesiones-btn-prev');
        const nextBtn = document.getElementById('concesiones-btn-next');

        const start = this.state.total === 0 ? 0 : (this.state.page - 1) * this.state.pageSize + 1;
        const end = Math.min(this.state.page * this.state.pageSize, this.state.total);

        if (infoEl) {
            infoEl.textContent = this.state.total === 0
                ? 'Mostrando 0 de 0 concesiones (Página 1 de 1)'
                : `Mostrando ${start.toLocaleString('es-AR')}–${end.toLocaleString('es-AR')} de ${this.state.total.toLocaleString('es-AR')} concesiones (Página ${this.state.page} de ${this.state.totalPages})`;
        }
        if (indEl) indEl.textContent = `${this.state.page} / ${this.state.totalPages}`;
        if (prevBtn) prevBtn.disabled = this.state.page <= 1;
        if (nextBtn) nextBtn.disabled = this.state.page >= this.state.totalPages;
    }

    goToPage(delta) {
        const target = this.state.page + delta;
        if (target < 1 || target > this.state.totalPages) return;
        this.state.page = target;
        this.loadConcesionesPage();
    }

    /* ======================================================================
       EXPORTACIÓN CSV COMPATIBLE CON EXCEL (FILTROS ACTIVOS + ANTI-INYECCIÓN)
       ====================================================================== */
    _sanitizeCsvCell(val) {
        let s = String(val ?? '').replace(/\r\n/g, ' ').replace(/[\r\n]+/g, ' ');
        // Prevenir CSV / Formula Injection en Excel
        if (/^[=+\-@\t\r]/.test(s)) {
            s = `'${s}`;
        }
        if (s.includes(';') || s.includes('"') || s.includes(',')) {
            s = `"${s.replace(/"/g, '""')}"`;
        }
        return s;
    }

    buildCsvFromRows(rows) {
        const headers = [
            'Unidad_Numero', 'Codigo_Interno', 'Categoria', 'Sector', 'Grupo', 'Ubicacion',
            'Titulares_Vigentes', 'Regimen', 'Regimen_Original', 'Estado_Administrativo',
            'Fecha_Inicio', 'Fecha_Vencimiento', 'Dias_Hasta_Vencimiento', 'Plazo',
            'Expediente', 'Requiere_Revision', 'Tramites_Registrados', 'Observaciones'
        ];
        const lines = [headers.join(';')];
        rows.forEach((c) => {
            const vals = [
                c.numero_original || '',
                c.codigo_interno || '',
                this._formatCategoriaShort(c.categoria_normalizada),
                c.sector_nombre || '',
                c.grupo_codigo || '',
                this._formatUbicacion(c),
                c.titulares_vigentes || '',
                this._formatRegimen(c.regimen_normalizado),
                c.regimen_original || '',
                this._formatEstado(c.estado_calculado),
                c.fecha_inicio ? this._formatDate(c.fecha_inicio) : '',
                c.regimen_normalizado === 'perpetuo'
                    ? 'Sin vencimiento (Perpetua)'
                    : (c.fecha_vencimiento ? this._formatDate(c.fecha_vencimiento) : (c.fecha_vencimiento_original || '')),
                c.dias_hasta_vencimiento !== null && c.dias_hasta_vencimiento !== undefined ? c.dias_hasta_vencimiento : '',
                c.plazo_descripcion || '',
                c.numero_expediente || '',
                c.requiere_revision ? 'SI' : 'NO',
                c.renovaciones_count ?? 0,
                c.observaciones || ''
            ];
            lines.push(vals.map((v) => this._sanitizeCsvCell(v)).join(';'));
        });
        return '\uFEFF' + lines.join('\r\n');
    }

    async exportFilteredCsv() {
        if (!window.auth || !window.auth.isLoggedIn || this._isExporting) return;
        this._syncStateFromDOM();

        const btn = document.getElementById('btn-concesiones-export-csv');
        this._isExporting = true;
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Exportando...';
        }

        try {
            const allRows = [];
            const batchSize = 500;
            const maxRows = 5000;
            let offset = 0;
            let totalExpected = null;

            while (offset < maxRows) {
                const params = this._buildRpcParams(batchSize, offset);
                const res = await window.supabaseGateway.execute(
                    (client) => client.rpc('buscar_concesiones_unaccent', params),
                    { requireAuth: true }
                );
                const chunk = res.data || [];
                if (!chunk.length) break;
                if (totalExpected === null) totalExpected = Number(chunk[0].total_count || chunk.length);
                allRows.push(...chunk);
                if (chunk.length < batchSize || allRows.length >= totalExpected) break;
                offset += batchSize;
            }

            if (!allRows.length) {
                window.ui?.showNotification('No hay registros filtrados para exportar.', 'warning');
                return;
            }

            const csvContent = this.buildCsvFromRows(allRows);
            const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const fechaTag = (this.summary?.fecha_referencia_ar || new Date().toISOString().slice(0, 10));
            const a = document.createElement('a');
            a.href = url;
            a.download = `concesiones_oncativo_${fechaTag}.csv`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 1000);

            window.ui?.showNotification(`Exportación CSV generada (${allRows.length.toLocaleString('es-AR')} registros filtrados, compatible con Excel).`, 'success');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(`Error al exportar CSV: ${norm.message}`, 'error');
        } finally {
            this._isExporting = false;
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = '<i class="fa-solid fa-file-csv"></i> Exportar CSV (Excel)';
            }
        }
    }

    /* ======================================================================
       FICHA INDIVIDUAL DE CONCESIÓN (AISLAMIENTO DE ERRORES + TRAZABILIDAD)
       ====================================================================== */
    scrollDetailTo(sectionId) {
        const el = document.getElementById(sectionId);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    async openConcesionDetail(concesionId) {
        if (!concesionId) return;
        this.bindEvents();
        const reqSeq = ++this._detailReqSeq;

        const titleEl = document.getElementById('concesion-detalle-title');
        const actionsEl = document.getElementById('concesion-detalle-header-actions');
        const bodyEl = document.getElementById('concesion-detalle-body');

        if (titleEl) titleEl.innerHTML = '<i class="fa-solid fa-file-contract" style="color:#f97316;"></i> Cargando ficha de concesión...';
        if (actionsEl) actionsEl.innerHTML = '';
        if (bodyEl) {
            bodyEl.innerHTML = '<div class="text-center" style="padding:2.5rem;"><i class="fa-solid fa-spinner fa-spin fa-2x"></i><p class="mt-2 text-muted">Consultando concesión, titularidad, historial y auditoría...</p></div>';
        }
        window.ui?.openModal('modal-concesion-detalle');

        try {
            const gw = window.supabaseGateway;
            const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
            const canAud = Boolean(window.auth && window.auth.canViewAudit());

            // 1. Concesión base + unidad funeraria
            const cRes = await gw.execute(
                (client) => client
                    .from('concesiones_alquileres')
                    .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, zona_original, calle_original, fila_original, nivel_planta, capacidad_fisica, capacidad_verificada, estado_disponibilidad, origen_planilla, origen_fila, sector:sectores(codigo, nombre), grupo:grupos_galerias(codigo, nombre))')
                    .eq('id', concesionId)
                    .single(),
                { dedupeKey: `cdet:c:${concesionId}`, requireAuth: true }
            );
            if (reqSeq !== this._detailReqSeq) return;
            const conc = cRes.data;
            if (!conc) throw new Error('No se encontró la concesión solicitada.');

            const unitId = conc.unidad_id;
            const unit = conc.unidad || {};

            // 2. Consultas paralelas aisladas (titulares, historial concesiones de la unidad, renovaciones, ocupación física solo lectura, inconsistencias ETL)
            const [titS, histConcS, renovS, ocupS, incIdS, incOrigS] = await Promise.allSettled([
                gw.execute(
                    (client) => client
                        .from('unidad_titulares')
                        .select('id, rol_titularidad, es_vigente, titular:titulares(id, nombre_completo, dni_cuit, telefono_principal, telefono_original, direccion)')
                        .eq('unidad_id', unitId)
                        .eq('es_vigente', true),
                    { dedupeKey: `cdet:tit:${unitId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('concesiones_alquileres')
                        .select('id, regimen_normalizado, regimen_original, estado_administrativo, es_vigente, fecha_inicio, fecha_vencimiento, fecha_vencimiento_original, fecha_vencimiento_valida, fecha_finalizacion, motivo_finalizacion, numero_expediente, created_at')
                        .eq('unidad_id', unitId)
                        .order('es_vigente', { ascending: false })
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `cdet:hc:${unitId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('concesiones_renovaciones')
                        .select('*, operador:usuarios_perfiles(nombre_completo, email, rol)')
                        .eq('concesion_id', concesionId)
                        .order('fecha_tramite', { ascending: false })
                        .order('created_at', { ascending: false }),
                    { dedupeKey: `cdet:ren:${concesionId}`, requireAuth: true }
                ),
                gw.execute(
                    (client) => client
                        .from('ocupaciones_fallecidos')
                        .select('id', { count: 'exact', head: true })
                        .eq('unidad_id', unitId)
                        .eq('activa', true),
                    { dedupeKey: `cdet:oc:${unitId}`, requireAuth: true }
                ),
                canInc
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_fila, origen_columna, valor_original, descripcion, estado_revision')
                            .in('registro_destino_id', [concesionId, unitId])
                            .limit(30),
                        { dedupeKey: `cdet:inc_id:${concesionId}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] }),
                canInc && unit.origen_planilla && unit.origen_fila !== null && unit.origen_fila !== undefined
                    ? gw.execute(
                        (client) => client
                            .from('importaciones_inconsistencias')
                            .select('id, tipo_inconsistencia, severidad, origen_planilla, origen_fila, origen_columna, valor_original, descripcion, estado_revision')
                            .eq('origen_planilla', unit.origen_planilla)
                            .eq('origen_fila', unit.origen_fila)
                            .in('tipo_inconsistencia', ['regimen_ambiguo', 'fecha_invalida', 'otro', 'numero_repetido', 'categoria_ambigua'])
                            .limit(30),
                        { dedupeKey: `cdet:inc_orig:${unit.origen_planilla}:${unit.origen_fila}`, requireAuth: true }
                    )
                    : Promise.resolve({ data: [] })
            ]);
            if (reqSeq !== this._detailReqSeq) return;

            const errors = {
                titulares: null,
                historial: null,
                renovaciones: null,
                inconsistencias: null,
                auditoria: null
            };

            const titulares = titS.status === 'fulfilled' ? (titS.value?.data || []) : ((errors.titulares = gw.normalizeError(titS.reason).message), []);
            const histConcesiones = histConcS.status === 'fulfilled' ? (histConcS.value?.data || []) : ((errors.historial = gw.normalizeError(histConcS.reason).message), []);
            const renovaciones = renovS.status === 'fulfilled' ? (renovS.value?.data || []) : ((errors.renovaciones = gw.normalizeError(renovS.reason).message), []);
            const fallecidosActivos = ocupS.status === 'fulfilled' ? (ocupS.value?.count ?? 0) : null;

            const inconsistencias = [];
            if (canInc) {
                const seen = new Set();
                const errMsgs = [];
                [incIdS, incOrigS].forEach((r) => {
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

            // 3. Auditoría (solo administrador)
            let auditoria = [];
            let auditoriaTotal = 0;
            if (canAud) {
                const audIds = new Set([String(concesionId)]);
                renovaciones.forEach((r) => { if (r.id) audIds.add(String(r.id)); });
                try {
                    const audRes = await gw.execute(
                        (client) => client
                            .from('auditoria_operaciones')
                            .select('id, fecha_hora, usuario_email, usuario_rol, tabla_afectada, operacion, registro_id, campos_modificados', { count: 'exact' })
                            .in('tabla_afectada', ['concesiones_alquileres', 'concesiones_renovaciones'])
                            .in('registro_id', Array.from(audIds))
                            .order('fecha_hora', { ascending: false })
                            .limit(40),
                        { dedupeKey: `cdet:aud:${concesionId}:${audIds.size}`, requireAuth: true }
                    );
                    if (reqSeq !== this._detailReqSeq) return;
                    auditoria = audRes.data || [];
                    auditoriaTotal = typeof audRes.count === 'number' ? audRes.count : auditoria.length;
                } catch (audErr) {
                    if (reqSeq !== this._detailReqSeq) return;
                    errors.auditoria = gw.normalizeError(audErr).message;
                }
            }

            // Calcular estado dinámico con fecha AR
            const hoyAr = this.summary?.fecha_referencia_ar || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Cordoba' });
            const estadoCalculado = this._computeEstadoLocal(conc, hoyAr);
            const diasHastaVenc = (conc.es_vigente && conc.estado_administrativo !== 'finalizado' && conc.regimen_normalizado !== 'perpetuo' && conc.fecha_vencimiento && conc.fecha_vencimiento_valida)
                ? Math.round((new Date(`${String(conc.fecha_vencimiento).slice(0, 10)}T00:00:00Z`) - new Date(`${hoyAr}T00:00:00Z`)) / 86400000)
                : null;

            this.activeDetail = {
                concesion: conc,
                unidad: unit,
                estadoCalculado,
                diasHastaVenc,
                hoyAr,
                titulares,
                histConcesiones,
                renovaciones,
                fallecidosActivos,
                inconsistencias,
                auditoria,
                auditoriaTotal,
                errors
            };
            this._renderDetailModal();
        } catch (err) {
            if (reqSeq !== this._detailReqSeq) return;
            const norm = window.supabaseGateway.normalizeError(err);
            if (bodyEl) {
                bodyEl.innerHTML = `<div class="text-center" style="padding:2rem; color:#f87171;">
                    <i class="fa-solid fa-triangle-exclamation"></i> Error al cargar la ficha de concesión: ${this.esc(norm.message)}
                    <div class="mt-3"><button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(concesionId)}')">Reintentar</button></div>
                </div>`;
            }
        }
    }

    _computeEstadoLocal(c, hoyAr) {
        if (!c.es_vigente || c.estado_administrativo === 'finalizado') return 'finalizado';
        if (c.regimen_normalizado === 'perpetuo') return 'perpetuo';
        if (c.fecha_vencimiento_valida === false || c.estado_administrativo === 'dato_invalido') return 'dato_invalido';
        if (!c.fecha_vencimiento) return 'sin_fecha_definida';
        const fv = String(c.fecha_vencimiento).slice(0, 10);
        if (fv < hoyAr) return 'vencido';
        const diff = Math.round((new Date(`${fv}T00:00:00Z`) - new Date(`${hoyAr}T00:00:00Z`)) / 86400000);
        if (diff <= 30) return 'proximo_vencer';
        return 'vigente';
    }

    _renderDetailModal() {
        const d = this.activeDetail;
        if (!d || !d.concesion) return;
        const c = d.concesion;
        const u = d.unidad || {};
        const errs = d.errors || {};
        const writable = this.canWrite();
        const isAdmin = this.isAdmin();
        const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
        const canAud = Boolean(window.auth && window.auth.canViewAudit());

        const titleEl = document.getElementById('concesion-detalle-title');
        const actionsEl = document.getElementById('concesion-detalle-header-actions');
        const bodyEl = document.getElementById('concesion-detalle-body');

        const unitTitle = `${this._formatCategoriaShort(u.categoria_normalizada)} N° ${u.numero_original || 'S/N'}`;
        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-file-contract" style="color:#f97316;"></i> Concesión — ${this.esc(unitTitle)}`;
        }

        const isActive = Boolean(c.es_vigente) && d.estadoCalculado !== 'finalizado';
        const canRenew = writable && isActive && c.regimen_normalizado !== 'perpetuo';

        if (actionsEl) {
            if (!writable) {
                actionsEl.innerHTML = '<span class="tag-status gray">Solo lectura</span>';
            } else {
                actionsEl.innerHTML = `
                    ${canRenew ? `<button type="button" class="btn btn-primary btn-sm" onclick="concesionesManager.openRenewModal('${this.esc(c.id)}')">
                        <i class="fa-solid fa-rotate"></i> Renovar
                    </button>` : ''}
                    ${isActive ? `<button type="button" class="btn btn-secondary btn-sm" onclick="concesionesManager.openEditConcesionModal('${this.esc(c.id)}')">
                        <i class="fa-solid fa-pen"></i> Editar Datos
                    </button>` : ''}
                    ${isAdmin && isActive ? `<button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openAdminOpModal('${this.esc(c.id)}', 'cambio_regimen')">
                        <i class="fa-solid fa-shuffle"></i> Cambiar Régimen
                    </button>
                    <button type="button" class="btn btn-outline btn-sm" style="color:#ef4444; border-color:rgba(239,68,68,0.45);" onclick="concesionesManager.openAdminOpModal('${this.esc(c.id)}', 'finalizacion')">
                        <i class="fa-solid fa-circle-stop"></i> Finalizar
                    </button>` : ''}
                    ${isAdmin ? `<button type="button" class="btn btn-outline btn-sm" style="color:#f59e0b; border-color:rgba(245,158,11,0.45);" onclick="concesionesManager.openAdminOpModal('${this.esc(c.id)}', 'rectificacion')">
                        <i class="fa-solid fa-shield-halved"></i> Rectificar
                    </button>` : ''}
                `;
            }
        }

        const renderSectionError = (label, msg) => `
            <div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> <strong>Error al cargar ${this.esc(label)}:</strong> ${this.esc(msg)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(c.id)}')">Reintentar</button>
            </div>
        `;

        const ubicParts = [];
        if (u.sector?.nombre) ubicParts.push(u.sector.nombre);
        if (u.grupo?.codigo) ubicParts.push(u.grupo.codigo);
        if (u.zona_original) ubicParts.push(`Zona ${u.zona_original}`);
        if (u.calle_original) ubicParts.push(`Calle ${u.calle_original}`);
        if (u.fila_original) ubicParts.push(`Fila ${u.fila_original}`);
        if (u.nivel_planta) ubicParts.push(u.nivel_planta);
        const ubicStr = ubicParts.join(' · ') || 'Sin ubicación detallada';

        const pills = [
            `<button type="button" class="detail-summary-pill ${this._estadoBadgeClass(d.estadoCalculado) === 'green' || this._estadoBadgeClass(d.estadoCalculado) === 'blue' ? 'ok' : (this._estadoBadgeClass(d.estadoCalculado) === 'red' ? 'err' : 'warn')}" onclick="concesionesManager.scrollDetailTo('csec-datos')">
                <i class="fa-solid fa-file-contract"></i> ${this.esc(this._formatEstado(d.estadoCalculado))}
            </button>`,
            `<button type="button" class="detail-summary-pill ${errs.renovaciones ? 'err' : ''}" onclick="concesionesManager.scrollDetailTo('csec-historial')">
                <i class="fa-solid fa-clock-rotate-left"></i> Renovaciones/Trámites: ${errs.renovaciones ? 'Error' : d.renovaciones.length}
            </button>`
        ];
        if (canInc) {
            const ic = d.inconsistencias.length;
            pills.push(`<button type="button" class="detail-summary-pill ${errs.inconsistencias ? 'err' : (ic > 0 ? 'warn' : 'ok')}" onclick="concesionesManager.scrollDetailTo('csec-inconsistencias')">
                <i class="fa-solid fa-list-check"></i> Inconsistencias ETL: ${errs.inconsistencias ? 'Error' : ic}
            </button>`);
        }
        if (canAud) {
            pills.push(`<button type="button" class="detail-summary-pill ${errs.auditoria ? 'err' : 'ok'}" onclick="concesionesManager.scrollDetailTo('csec-auditoria')">
                <i class="fa-solid fa-file-shield"></i> Auditoría: ${errs.auditoria ? 'Error' : `${d.auditoriaTotal} eventos`}
            </button>`);
        }

        let vencResumen = 'No informada';
        if (c.regimen_normalizado === 'perpetuo') {
            vencResumen = 'Sin vencimiento (régimen Perpetuo)';
        } else if (!c.fecha_vencimiento_valida || d.estadoCalculado === 'dato_invalido') {
            vencResumen = `Dato inválido en origen (${c.fecha_vencimiento_original || '—'})`;
        } else if (c.fecha_vencimiento) {
            const ds = d.diasHastaVenc;
            const suf = typeof ds === 'number'
                ? (ds < 0 ? ` (vencida hace ${Math.abs(ds)} días)` : (ds === 0 ? ' (vence hoy)' : ` (faltan ${ds} días)`))
                : '';
            vencResumen = `${this._formatDate(c.fecha_vencimiento)}${suf}`;
        }

        const titularesHtml = errs.titulares
            ? renderSectionError('titulares vigentes', errs.titulares)
            : (d.titulares.length
                ? `<div class="detail-list">${d.titulares.map((r) => `
                    <div class="detail-list-item">
                        <div>
                            <strong>${this.esc(r.titular?.nombre_completo || 'Sin nombre')}</strong>
                            <span class="tag-status green" style="margin-left:6px;">${this.esc(r.rol_titularidad || 'titular')}</span>
                            <div class="padron-cell-sub">
                                ${r.titular?.dni_cuit ? `DNI/CUIT: ${this.esc(r.titular.dni_cuit)} · ` : ''}
                                ${r.titular?.telefono_principal || r.titular?.telefono_original ? `<i class="fa-solid fa-phone"></i> ${this.esc(r.titular.telefono_principal || r.titular.telefono_original)}` : 'Sin teléfono'}
                                ${r.titular?.direccion ? ` · ${this.esc(r.titular.direccion)}` : ''}
                            </div>
                        </div>
                    </div>
                `).join('')}</div>`
                : '<div class="detail-history-box">Sin titulares vigentes registrados para esta unidad.</div>');

        const renovHtml = errs.renovaciones
            ? renderSectionError('historial de renovaciones y trámites', errs.renovaciones)
            : (d.renovaciones.length
                ? `<div class="detail-list">${d.renovaciones.map((r) => {
                    const opStr = r.operador ? `${r.operador.nombre_completo} (${r.operador.rol})` : 'Sistema';
                    const regChange = r.regimen_anterior && r.regimen_nuevo && r.regimen_anterior !== r.regimen_nuevo
                        ? `Régimen: ${this._formatRegimen(r.regimen_anterior)} → ${this._formatRegimen(r.regimen_nuevo)} · `
                        : '';
                    const fvChange = (r.fecha_vencimiento_anterior || r.fecha_vencimiento_nueva)
                        ? `Vencimiento: ${r.fecha_vencimiento_anterior ? this._formatDate(r.fecha_vencimiento_anterior) : '—'} → ${r.fecha_vencimiento_nueva ? this._formatDate(r.fecha_vencimiento_nueva) : 'Sin vencimiento'}`
                        : '';
                    return `<div class="detail-list-item" style="align-items:flex-start;">
                        <div>
                            <span class="tag-status ${r.tipo_evento === 'rectificacion' ? 'yellow' : (r.tipo_evento === 'finalizacion' ? 'red' : 'blue')}">${this.esc(this._formatTipoEvento(r.tipo_evento))}</span>
                            <strong style="margin-left:6px;">${this.esc(regChange)}${this.esc(fvChange)}</strong>
                            <div class="padron-cell-sub" style="margin-top:4px;">
                                ${r.motivo ? `<strong>Motivo:</strong> ${this.esc(r.motivo)} · ` : ''}
                                ${r.numero_expediente_recibo ? `<strong>Expediente/Doc.:</strong> ${this.esc(r.numero_expediente_recibo)} · ` : ''}
                                ${r.plazo_descripcion ? `<strong>Plazo:</strong> ${this.esc(r.plazo_descripcion)} · ` : ''}
                                ${r.observaciones ? `<strong>Obs.:</strong> ${this.esc(r.observaciones)}` : ''}
                            </div>
                            <div class="padron-cell-sub">
                                Fecha efectiva: <strong>${this.esc(this._formatDate(r.fecha_tramite))}</strong> · Registrado: ${this.esc(this._formatDateTime(r.created_at))} · Responsable: ${this.esc(opStr)}
                            </div>
                        </div>
                    </div>`;
                }).join('')}</div>`
                : '<div class="detail-history-box"><i class="fa-solid fa-clock-rotate-left" style="margin-right:5px;"></i> <strong>Renovaciones y trámites registrados (0):</strong> consulta completada sin errores; aún no se registraron trámites posteriores a la migración inicial.</div>');

        const otherConcs = d.histConcesiones.filter((x) => x.id !== c.id);
        const otherConcsHtml = errs.historial
            ? renderSectionError('concesiones anteriores de la unidad', errs.historial)
            : (otherConcs.length
                ? `<div class="detail-list" style="margin-top:0.65rem;">${otherConcs.map((oc) => `
                    <div class="detail-list-item">
                        <div>
                            <span class="tag-status ${oc.es_vigente ? 'green' : 'gray'}">${oc.es_vigente ? 'Vigente' : 'Histórica/Finalizada'}</span>
                            <strong style="margin-left:6px;">${this.esc(this._formatRegimen(oc.regimen_normalizado))}</strong>
                            <span class="padron-cell-sub"> · Inicio: ${this.esc(this._formatDate(oc.fecha_inicio))} · Venc.: ${this.esc(this._formatDate(oc.fecha_vencimiento))}${oc.fecha_finalizacion ? ` · Fin: ${this.esc(this._formatDate(oc.fecha_finalizacion))}` : ''}</span>
                        </div>
                        <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(oc.id)}')">Ver</button>
                    </div>
                `).join('')}</div>`
                : '<div class="detail-history-box" style="margin-top:0.65rem;">Consulta completada sin errores: no existen concesiones anteriores registradas para esta unidad.</div>');

        const incHtml = !canInc ? '' : `
            <div class="detail-section" id="csec-inconsistencias">
                <div class="detail-section-header">
                    <h4><i class="fa-solid fa-list-check" style="color:#f59e0b;"></i> Inconsistencias ETL Asociadas (${errs.inconsistencias ? 'Error' : d.inconsistencias.length})</h4>
                    <span class="text-sm text-muted">Régimen ambiguo, fechas inválidas y observaciones de migración</span>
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
                                <span class="tag-status gray">${this.esc(inc.estado_revision || 'pendiente')}</span>
                            </div>
                        `).join('')}</div>`
                        : '<div class="detail-history-box"><i class="fa-solid fa-circle-check" style="color:#10b981; margin-right:5px;"></i> Consulta completada sin errores: esta concesión no registra inconsistencias ETL asociadas.</div>')}
            </div>
        `;

        const audHtml = !canAud ? '' : `
            <div class="detail-section" id="csec-auditoria">
                <div class="detail-section-header">
                    <h4><i class="fa-solid fa-file-shield" style="color:#10b981;"></i> Auditoría de Modificaciones (${errs.auditoria ? 'Error' : d.auditoriaTotal})</h4>
                    <span class="text-sm text-muted">Concesión y trámites · Solo Administrador (RLS inmutable)</span>
                </div>
                ${errs.auditoria
                    ? renderSectionError('auditoría de modificaciones', errs.auditoria)
                    : (d.auditoria.length
                        ? `<div class="detail-list">${d.auditoria.map((ev) => {
                            const campos = Array.isArray(ev.campos_modificados) && ev.campos_modificados.length
                                ? ` · Campos: ${ev.campos_modificados.join(', ')}`
                                : '';
                            const ent = ev.tabla_afectada === 'concesiones_renovaciones' ? 'Renovación/Trámite' : 'Concesión';
                            return `<div class="detail-list-item">
                                <div>
                                    <span class="tag-status ${ev.operacion === 'INSERT' ? 'green' : (ev.operacion === 'UPDATE' ? 'blue' : 'red')}">${this.esc(ev.operacion)}</span>
                                    <span class="tag-status gray" style="margin-left:4px;">${this.esc(ent)}</span>
                                    <strong style="margin-left:6px;">${this.esc(ev.usuario_email || 'Migración ETL / Sistema')}</strong>
                                    <span class="padron-cell-sub">(${this.esc(ev.usuario_rol || 'sistema')})${this.esc(campos)}</span>
                                </div>
                                <span class="padron-cell-sub">${this.esc(this._formatDateTime(ev.fecha_hora))}</span>
                            </div>`;
                        }).join('')}</div>`
                        : '<div class="detail-history-box">Consulta completada sin errores: sin eventos de auditoría registrados para esta concesión.</div>')}
            </div>
        `;

        if (bodyEl) {
            bodyEl.innerHTML = `
                <div class="detail-summary-bar" id="concesion-summary-bar">${pills.join('')}</div>

                <div class="detail-section" id="csec-datos">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-file-signature" style="color:#f97316;"></i> Situación Administrativa y Trazabilidad</h4>
                        <span class="tag-status ${this._estadoBadgeClass(d.estadoCalculado)}">${this.esc(this._formatEstado(d.estadoCalculado))}</span>
                    </div>
                    <div class="detail-meta-grid">
                        <div><span>Régimen de concesión:</span> <strong>${this.esc(this._formatRegimen(c.regimen_normalizado))}</strong></div>
                        <div><span>Estado administrativo (AR ${this.esc(this._formatDate(d.hoyAr))}):</span> <strong>${this.esc(this._formatEstado(d.estadoCalculado))}</strong></div>
                        <div><span>Fecha de inicio:</span> ${this.esc(c.fecha_inicio ? this._formatDate(c.fecha_inicio) : 'No registrada')}</div>
                        <div><span>Fecha de vencimiento:</span> <strong>${this.esc(vencResumen)}</strong></div>
                        <div><span>Plazo otorgado:</span> ${this.esc(c.plazo_descripcion || 'No registrado')}</div>
                        <div><span>Expediente / Resolución:</span> ${this.esc(c.numero_expediente || 'No registrado')}</div>
                        ${c.fecha_finalizacion ? `<div><span>Fecha de finalización:</span> ${this.esc(this._formatDate(c.fecha_finalizacion))}</div>` : ''}
                        ${c.motivo_finalizacion ? `<div><span>Motivo de finalización:</span> ${this.esc(c.motivo_finalizacion)}</div>` : ''}
                        ${c.regimen_original ? `<div><span>Régimen original (planilla):</span> <code>${this.esc(c.regimen_original)}</code></div>` : ''}
                        ${c.fecha_vencimiento_original ? `<div><span>Vencimiento original (planilla):</span> <code>${this.esc(c.fecha_vencimiento_original)}</code></div>` : ''}
                        ${c.observaciones ? `<div style="grid-column:1/-1;"><span>Observaciones:</span> ${this.esc(c.observaciones)}</div>` : ''}
                        <div style="grid-column:1/-1; font-size:0.78rem; color:var(--text-muted);">
                            Trazabilidad: ${u.origen_planilla ? `Planilla <code>${this.esc(u.origen_planilla)}</code> · Fila <code>${this.esc(u.origen_fila ?? '—')}</code>` : 'Registro administrativo directo'} · ID: <code>${this.esc(c.id)}</code>
                        </div>
                    </div>
                </div>

                <div class="detail-section" id="csec-unidad">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-monument" style="color:#0284c7;"></i> Unidad Funeraria y Titulares Vigentes</h4>
                        <button type="button" class="btn btn-outline btn-sm" onclick="padronManager.openUnitDetail('${this.esc(c.unidad_id)}')">
                            <i class="fa-solid fa-monument"></i> Abrir Ficha de Unidad
                        </button>
                    </div>
                    <div class="detail-subcard" style="margin-bottom:0.75rem;">
                        <div class="detail-meta-grid">
                            <div><span>Unidad:</span> <strong>${this.esc(unitTitle)}</strong> (<code>${this.esc(u.codigo_interno || '—')}</code>)</div>
                            <div><span>Ubicación:</span> ${this.esc(ubicStr)}</div>
                            <div><span>Ocupación física actual (independiente):</span> ${d.fallecidosActivos !== null ? `${d.fallecidosActivos} fallecidos alojados` : '—'}</div>
                            <div><span>Disponibilidad física:</span> ${this.esc(u.estado_disponibilidad || '—')}</div>
                        </div>
                    </div>
                    <div class="text-sm" style="font-weight:600; margin-bottom:0.4rem;">Titulares / Responsables vigentes de esta unidad:</div>
                    ${titularesHtml}
                </div>

                <div class="detail-section" id="csec-historial">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-clock-rotate-left" style="color:#38bdf8;"></i> Historial de Renovaciones, Cambios y Concesiones</h4>
                        <span class="text-sm text-muted">Trazabilidad inmutable de períodos</span>
                    </div>
                    ${renovHtml}
                    <div class="text-sm" style="font-weight:600; margin-top:0.85rem; margin-bottom:0.25rem;">Otras concesiones registradas sobre esta unidad (${otherConcs.length}):</div>
                    ${otherConcsHtml}
                </div>

                ${incHtml}
                ${audHtml}
            `;
        }
    }

    /* ======================================================================
       ALTA Y EDICIÓN ADMINISTRATIVA DE CONCESIONES (ADMIN / OPERADOR)
       ====================================================================== */
    openCreateConcesionModal(preselectedUnitId = null) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés dar de alta concesiones.', 'error');
            return;
        }
        this.bindEvents();
        this._editingConcesionId = null;
        this._formSelectedUnit = null;
        this._formIdempotencyKey = this._generateIdempotencyKey('calta');

        const title = document.getElementById('concesion-form-title');
        if (title) title.innerHTML = '<i class="fa-solid fa-file-circle-plus" style="color:#f97316;"></i> Nueva Concesión Administrativa';

        const form = document.getElementById('form-concesion');
        if (form) form.reset();

        const unitWrap = document.getElementById('cform-unidad-wrap');
        if (unitWrap) unitWrap.style.display = '';
        const regWrap = document.getElementById('cform-regimen-wrap');
        if (regWrap) regWrap.style.display = '';
        const vencWrap = document.getElementById('cform-venc-wrap');
        if (vencWrap) vencWrap.style.display = '';
        const motWrap = document.getElementById('cform-motivo-wrap');
        if (motWrap) motWrap.style.display = '';
        const editNote = document.getElementById('cform-edit-note');
        if (editNote) editNote.classList.add('hidden');

        const selBox = document.getElementById('cform-selected-unit-box');
        if (selBox) selBox.innerHTML = '';
        const listBox = document.getElementById('cform-unit-results');
        if (listBox) listBox.innerHTML = '';
        const searchWrap = document.getElementById('cform-unidad-search-wrap');
        if (searchWrap) searchWrap.style.display = '';

        const regEl = document.getElementById('cform-regimen');
        if (regEl) regEl.value = 'alquilado';

        this._updateCreateFormRegimenUI();
        window.ui?.openModal('modal-concesion-form');

        if (preselectedUnitId) {
            this.selectUnitForConcesion(preselectedUnitId);
        }
    }

    async openEditConcesionModal(concesionId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés editar concesiones.', 'error');
            return;
        }
        this.bindEvents();
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.from('concesiones_alquileres').select('*').eq('id', concesionId).single(),
                { requireAuth: true }
            );
            const c = res.data;
            if (!c) return;

            this._editingConcesionId = c.id;
            this._formSelectedUnit = null;

            const title = document.getElementById('concesion-form-title');
            if (title) title.innerHTML = '<i class="fa-solid fa-pen" style="color:#0284c7;"></i> Editar Datos Administrativos de Concesión';

            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            setVal('cform-fecha-inicio', c.fecha_inicio ? String(c.fecha_inicio).slice(0, 10) : '');
            setVal('cform-plazo', c.plazo_descripcion || '');
            setVal('cform-expediente', c.numero_expediente || '');
            setVal('cform-observaciones', c.observaciones || '');
            const rev = document.getElementById('cform-requiere-revision');
            if (rev) rev.checked = Boolean(c.requiere_revision);

            // En edición no se modifican unidad, régimen ni vencimiento (tienen flujos auditados propios)
            ['cform-unidad-wrap', 'cform-regimen-wrap', 'cform-venc-wrap', 'cform-motivo-wrap'].forEach((id) => {
                const el = document.getElementById(id);
                if (el) el.style.display = 'none';
            });
            const editNote = document.getElementById('cform-edit-note');
            if (editNote) editNote.classList.remove('hidden');

            const btn = document.getElementById('cform-submit-btn');
            if (btn) btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Guardar Cambios';

            window.ui?.openModal('modal-concesion-form');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    _updateCreateFormRegimenUI() {
        if (this._editingConcesionId) return;
        const reg = document.getElementById('cform-regimen')?.value || 'alquilado';
        const isPerp = reg === 'perpetuo';
        const vencWrap = document.getElementById('cform-venc-wrap');
        const vencInput = document.getElementById('cform-fecha-venc');
        if (vencWrap) vencWrap.style.display = isPerp ? 'none' : '';
        if (vencInput && isPerp) vencInput.value = '';
        const btn = document.getElementById('cform-submit-btn');
        if (btn) btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Registrar Concesión';
    }

    async searchUnitsForConcesion(term) {
        const listEl = document.getElementById('cform-unit-results');
        if (!listEl) return;
        const clean = window.supabaseGateway.sanitizeFilterValue(term);
        if (!clean) {
            listEl.innerHTML = '';
            return;
        }
        const seq = ++this._unitPickSeq;
        listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.4rem;"><i class="fa-solid fa-spinner fa-spin"></i> Buscando unidades...</div>';
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('buscar_unidades_unaccent', {
                    p_termino: clean,
                    p_categoria: null,
                    p_sector_codigo: null,
                    p_grupo_codigo: null,
                    p_estado_vencimiento: null,
                    p_solo_revision: false,
                    p_order_by: 'numero_original',
                    p_ascending: true,
                    p_limit: 10,
                    p_offset: 0
                }),
                { dedupeKey: `cpick:${clean}`, requireAuth: true }
            );
            if (seq !== this._unitPickSeq) return;
            const rows = res.data || [];
            if (!rows.length) {
                listEl.innerHTML = '<div class="text-sm text-muted" style="padding:0.4rem;">Sin unidades coincidentes.</div>';
                return;
            }
            listEl.innerHTML = rows.map((u) => {
                const hasVig = u.estado_vencimiento_calculado && u.estado_vencimiento_calculado !== 'sin_concesion_registrada';
                return `<button type="button" class="unit-pick-item" ${hasVig ? 'disabled' : ''} onclick="concesionesManager.selectUnitForConcesion('${this.esc(u.unidad_id)}')">
                    <div style="display:flex; justify-content:space-between; width:100%; gap:0.5rem; flex-wrap:wrap;">
                        <span><strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(u.numero_original || 'S/N')}</strong> <code>${this.esc(u.codigo_interno || '')}</code></span>
                        <span class="tag-status ${hasVig ? 'red' : 'green'}" style="font-size:0.7rem;">${hasVig ? 'Ya posee concesión vigente' : 'Sin concesión vigente'}</span>
                    </div>
                    <div class="padron-cell-sub">${this.esc(u.sector_nombre || 'Sin sector')}${u.grupo_codigo ? ` · ${this.esc(u.grupo_codigo)}` : ''}</div>
                </button>`;
            }).join('');
        } catch (err) {
            if (seq !== this._unitPickSeq) return;
            listEl.innerHTML = `<div class="text-sm" style="color:#f87171;">${this.esc(window.supabaseGateway.normalizeError(err).message)}</div>`;
        }
    }

    async selectUnitForConcesion(unidadId) {
        const listEl = document.getElementById('cform-unit-results');
        const boxEl = document.getElementById('cform-selected-unit-box');
        if (listEl) listEl.innerHTML = '';
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client
                    .from('unidades_funerarias')
                    .select('id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(codigo)')
                    .eq('id', unidadId)
                    .single(),
                { requireAuth: true }
            );
            const u = res.data;
            if (!u) return;
            this._formSelectedUnit = u;
            const searchWrap = document.getElementById('cform-unidad-search-wrap');
            if (searchWrap) searchWrap.style.display = 'none';
            if (boxEl) {
                boxEl.innerHTML = `<div class="detail-subcard" style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
                    <div>
                        <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(u.numero_original || 'S/N')}</strong>
                        <code>${this.esc(u.codigo_interno || '')}</code>
                        <div class="padron-cell-sub">${this.esc(u.sector?.nombre || 'Sin sector')}${u.grupo?.codigo ? ` · ${this.esc(u.grupo.codigo)}` : ''}</div>
                    </div>
                    <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.clearPickedUnit()">Cambiar</button>
                </div>`;
            }
        } catch (err) {
            if (boxEl) boxEl.innerHTML = `<div class="text-sm" style="color:#f87171;">${this.esc(window.supabaseGateway.normalizeError(err).message)}</div>`;
        }
    }

    clearPickedUnit() {
        this._formSelectedUnit = null;
        const boxEl = document.getElementById('cform-selected-unit-box');
        if (boxEl) boxEl.innerHTML = '';
        const searchWrap = document.getElementById('cform-unidad-search-wrap');
        if (searchWrap) searchWrap.style.display = '';
    }

    async onConcesionFormSubmit(event) {
        if (event) event.preventDefault();
        if (!this.canWrite() || this._isSubmitting) return;

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const fechaInicio = getVal('cform-fecha-inicio') || null;
        const plazo = getVal('cform-plazo') || null;
        const expediente = getVal('cform-expediente') || null;
        const observaciones = getVal('cform-observaciones') || null;
        const reqRev = Boolean(document.getElementById('cform-requiere-revision')?.checked);

        const btn = document.getElementById('cform-submit-btn');
        this._isSubmitting = true;
        if (btn) btn.disabled = true;

        try {
            let savedConcId = this._editingConcesionId;
            let affectedUnitId = null;

            if (this._editingConcesionId) {
                await window.supabaseGateway.execute(
                    (client) => client.rpc('editar_concesion_administrativa', {
                        p_concesion_id: this._editingConcesionId,
                        p_fecha_inicio: fechaInicio,
                        p_plazo_descripcion: plazo,
                        p_numero_expediente: expediente,
                        p_observaciones: observaciones,
                        p_requiere_revision: reqRev
                    }),
                    { requireAuth: true }
                );
                affectedUnitId = this.activeDetail?.concesion?.unidad_id || null;
                window.ui?.showNotification('Datos administrativos de la concesión actualizados (operación auditada).', 'success');
            } else {
                if (!this._formSelectedUnit || !this._formSelectedUnit.id) {
                    window.ui?.showNotification('Debés seleccionar una unidad funeraria sin concesión vigente.', 'error');
                    return;
                }
                const regimen = getVal('cform-regimen') || 'alquilado';
                const fechaVenc = regimen === 'perpetuo' ? null : (getVal('cform-fecha-venc') || null);
                if (fechaInicio && fechaVenc && fechaVenc < fechaInicio) {
                    window.ui?.showNotification('La fecha de vencimiento no puede ser anterior a la fecha de inicio.', 'error');
                    return;
                }
                const rpcRes = await window.supabaseGateway.execute(
                    (client) => client.rpc('crear_concesion_administrativa', {
                        p_unidad_id: this._formSelectedUnit.id,
                        p_regimen: regimen,
                        p_fecha_inicio: fechaInicio,
                        p_fecha_vencimiento: fechaVenc,
                        p_plazo_descripcion: plazo,
                        p_numero_expediente: expediente,
                        p_observaciones: observaciones,
                        p_requiere_revision: reqRev,
                        p_motivo: getVal('cform-motivo') || null,
                        p_idempotency_key: this._formIdempotencyKey || this._generateIdempotencyKey('calta')
                    }),
                    { requireAuth: true }
                );
                const info = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
                savedConcId = info?.concesion_id || null;
                affectedUnitId = this._formSelectedUnit.id;
                window.ui?.showNotification(
                    info?.ya_registrado ? 'La concesión ya había sido registrada (protección idempotente).' : 'Concesión administrativa registrada atómicamente.',
                    'success'
                );
            }

            window.ui?.closeModal('modal-concesion-form');
            await this._refreshAfterMutation(savedConcId, affectedUnitId);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        } finally {
            this._isSubmitting = false;
            if (btn) btn.disabled = false;
        }
    }

    /* ======================================================================
       RENOVACIÓN DE CONCESIÓN TEMPORAL (CON VISTA PREVIA Y CONFIRMACIÓN)
       ====================================================================== */
    async openRenewModal(concesionId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés renovar concesiones.', 'error');
            return;
        }
        this.bindEvents();
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client
                    .from('concesiones_alquileres')
                    .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(codigo))')
                    .eq('id', concesionId)
                    .single(),
                { requireAuth: true }
            );
            const c = res.data;
            if (!c) return;
            if (c.regimen_normalizado === 'perpetuo') {
                window.ui?.showNotification('Las concesiones perpetuas no requieren renovación temporal.', 'warning');
                return;
            }
            if (!c.es_vigente || c.estado_administrativo === 'finalizado') {
                window.ui?.showNotification('Esta concesión está finalizada y no puede renovarse.', 'error');
                return;
            }

            this._renewContext = {
                concesion: c,
                idempotencyKey: this._generateIdempotencyKey('crenew')
            };
            this._renewPendingConfirm = null;

            const form = document.getElementById('form-concesion-renovar');
            if (form) form.reset();

            const hoyAr = this.summary?.fecha_referencia_ar || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Cordoba' });
            const tramEl = document.getElementById('crenew-fecha-tramite');
            if (tramEl) tramEl.value = hoyAr;
            const tipoEl = document.getElementById('crenew-tipo-evento');
            if (tipoEl) tipoEl.value = (!c.fecha_vencimiento || !c.fecha_vencimiento_valida) ? 'regularizacion' : 'renovacion';
            const expEl = document.getElementById('crenew-expediente');
            if (expEl) expEl.value = c.numero_expediente || '';

            this._resetRenewConfirm();
            this._renderRenewPreview();
            window.ui?.openModal('modal-concesion-renovar');
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    _resetRenewConfirm() {
        this._renewPendingConfirm = null;
        const box = document.getElementById('crenew-confirm-box');
        const revBtn = document.getElementById('crenew-btn-review');
        const execBtn = document.getElementById('crenew-btn-confirm-exec');
        if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
        if (revBtn) revBtn.style.display = '';
        if (execBtn) execBtn.style.display = 'none';
    }

    _renderRenewPreview() {
        const box = document.getElementById('crenew-preview-box');
        const ctx = this._renewContext;
        if (!box || !ctx) return;
        const c = ctx.concesion;
        const u = c.unidad || {};
        const fvNueva = document.getElementById('crenew-fecha-venc-nueva')?.value || '';
        const plazoNuevo = document.getElementById('crenew-plazo')?.value?.trim() || '';

        box.innerHTML = `
            <div class="mov-preview-grid" style="margin-bottom:0.85rem;">
                <div class="mov-preview-card">
                    <div class="mov-preview-label">PERÍODO ACTUAL (SE CONSERVA EN HISTORIAL)</div>
                    <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(u.numero_original || 'S/N')}</strong>
                    <div class="padron-cell-sub">${this.esc(this._formatRegimen(c.regimen_normalizado))} · ${this.esc(u.sector?.nombre || 'Sin sector')}${u.grupo?.codigo ? ` · ${this.esc(u.grupo.codigo)}` : ''}</div>
                    <div class="padron-cell-sub">Vencimiento actual: <strong>${c.fecha_vencimiento ? this.esc(this._formatDate(c.fecha_vencimiento)) : (c.fecha_vencimiento_original ? `Inválido (${this.esc(c.fecha_vencimiento_original)})` : 'Sin fecha informada')}</strong></div>
                </div>
                <div class="mov-preview-arrow"><i class="fa-solid fa-arrow-right"></i></div>
                <div class="mov-preview-card">
                    <div class="mov-preview-label">NUEVO PERÍODO A REGISTRAR</div>
                    <strong>${fvNueva ? `Vence el ${this.esc(this._formatDate(fvNueva))}` : 'Seleccioná la nueva fecha de vencimiento'}</strong>
                    <div class="padron-cell-sub">${plazoNuevo ? `Plazo informado: ${this.esc(plazoNuevo)}` : 'Plazo definido manualmente por el operador (sin duración fija asumida)'}</div>
                    <div class="padron-cell-sub">No modifica titulares ni ocupación física de la unidad.</div>
                </div>
            </div>
        `;
    }

    prepareRenewConfirmation(event) {
        if (event) event.preventDefault();
        if (!this._renewContext) return;

        const c = this._renewContext.concesion;
        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const fvNueva = getVal('crenew-fecha-venc-nueva');
        const fiNueva = getVal('crenew-fecha-inicio-nueva') || null;
        const fechaTram = getVal('crenew-fecha-tramite') || null;
        const tipoEv = getVal('crenew-tipo-evento') || 'renovacion';
        const plazo = getVal('crenew-plazo') || null;
        const expediente = getVal('crenew-expediente') || null;
        const motivo = getVal('crenew-motivo');
        const obs = getVal('crenew-observaciones') || null;

        if (!fvNueva) {
            window.ui?.showNotification('Indicá la nueva fecha de vencimiento.', 'error');
            return;
        }
        if (!motivo) {
            window.ui?.showNotification('Indicá el motivo administrativo de la renovación.', 'error');
            return;
        }
        if (fiNueva && fvNueva < fiNueva) {
            window.ui?.showNotification('La nueva fecha de vencimiento no puede ser anterior a la nueva fecha de inicio.', 'error');
            return;
        }
        if (c.fecha_vencimiento && c.fecha_vencimiento_valida && fvNueva <= String(c.fecha_vencimiento).slice(0, 10)) {
            window.ui?.showNotification('La nueva fecha de vencimiento debe ser posterior al vencimiento vigente. Si necesitás corregir un error, utilizá Rectificación (solo Administrador).', 'error');
            return;
        }

        this._renewPendingConfirm = {
            p_concesion_id: c.id,
            p_fecha_vencimiento_nueva: fvNueva,
            p_fecha_inicio_nueva: fiNueva,
            p_fecha_tramite: fechaTram,
            p_tipo_evento: tipoEv,
            p_plazo_descripcion: plazo,
            p_numero_expediente: expediente,
            p_motivo: motivo,
            p_observaciones: obs,
            p_idempotency_key: this._renewContext.idempotencyKey
        };

        const box = document.getElementById('crenew-confirm-box');
        if (box) {
            box.classList.remove('hidden');
            box.innerHTML = `
                <div style="font-weight:700; margin-bottom:0.4rem; color:#38bdf8;">
                    <i class="fa-solid fa-shield-halved"></i> Confirmación previa a la renovación atómica
                </div>
                <div class="text-sm">
                    Se conservará el vencimiento anterior (<strong>${c.fecha_vencimiento ? this.esc(this._formatDate(c.fecha_vencimiento)) : 'Sin fecha'}</strong>) en el historial inmutable y se registrará el nuevo vencimiento <strong>${this.esc(this._formatDate(fvNueva))}</strong> (${this.esc(this._formatTipoEvento(tipoEv))}).
                    La titularidad y la ocupación física de la unidad no serán modificadas.
                </div>
            `;
        }
        const revBtn = document.getElementById('crenew-btn-review');
        const execBtn = document.getElementById('crenew-btn-confirm-exec');
        if (revBtn) revBtn.style.display = 'none';
        if (execBtn) execBtn.style.display = '';
    }

    async executeConfirmedRenew() {
        if (!this._renewPendingConfirm || this._isSubmitting) return;
        const execBtn = document.getElementById('crenew-btn-confirm-exec');
        this._isSubmitting = true;
        if (execBtn) execBtn.disabled = true;

        try {
            const payload = this._renewPendingConfirm;
            const unitId = this._renewContext?.concesion?.unidad_id || null;
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('renovar_concesion_administrativa', payload),
                { requireAuth: true }
            );
            const info = Array.isArray(res.data) ? res.data[0] : res.data;
            window.ui?.showNotification(
                info?.ya_registrado ? 'La renovación ya había sido registrada (protección anti-duplicado).' : 'Renovación registrada atómicamente conservando el historial anterior.',
                'success'
            );
            window.ui?.closeModal('modal-concesion-renovar');
            await this._refreshAfterMutation(payload.p_concesion_id, unitId);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._isSubmitting = false;
            if (execBtn) execBtn.disabled = false;
        }
    }

    /* ======================================================================
       OPERACIONES SENSIBLES (SOLO ADMINISTRADOR):
       CAMBIO DE RÉGIMEN · FINALIZACIÓN ADMINISTRATIVA · RECTIFICACIÓN
       ====================================================================== */
    async openAdminOpModal(concesionId, mode) {
        if (!this.isAdmin()) {
            window.ui?.showNotification('Operación restringida exclusivamente a usuarios con rol Administrador.', 'error');
            return;
        }
        this.bindEvents();
        try {
            const res = await window.supabaseGateway.execute(
                (client) => client
                    .from('concesiones_alquileres')
                    .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(codigo))')
                    .eq('id', concesionId)
                    .single(),
                { requireAuth: true }
            );
            const c = res.data;
            if (!c) return;

            this._adminOpContext = {
                mode,
                concesion: c,
                idempotencyKey: this._generateIdempotencyKey(`cadm_${mode}`)
            };
            this._adminOpPendingConfirm = null;

            const form = document.getElementById('form-concesion-admin-op');
            if (form) form.reset();

            const titles = {
                cambio_regimen: '<i class="fa-solid fa-shuffle" style="color:#0284c7;"></i> Cambio Explícito de Régimen (Solo Admin)',
                finalizacion: '<i class="fa-solid fa-circle-stop" style="color:#ef4444;"></i> Finalización Administrativa de Concesión (Solo Admin)',
                rectificacion: '<i class="fa-solid fa-shield-halved" style="color:#f59e0b;"></i> Rectificación Autorizada de Concesión (Solo Admin)'
            };
            const titleEl = document.getElementById('cadm-modal-title');
            if (titleEl) titleEl.innerHTML = titles[mode] || 'Operación Administrativa';

            const u = c.unidad || {};
            const sumEl = document.getElementById('cadm-summary-box');
            if (sumEl) {
                sumEl.innerHTML = `
                    <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(u.numero_original || 'S/N')}</strong>
                    <code>${this.esc(u.codigo_interno || '')}</code> · ${this.esc(u.sector?.nombre || 'Sin sector')}
                    <div class="padron-cell-sub" style="margin-top:4px;">
                        Régimen actual: <strong>${this.esc(this._formatRegimen(c.regimen_normalizado))}</strong> ·
                        Vencimiento actual: <strong>${c.fecha_vencimiento ? this.esc(this._formatDate(c.fecha_vencimiento)) : 'Sin fecha'}</strong>
                    </div>
                `;
            }

            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            setVal('cadm-regimen', c.regimen_normalizado);
            setVal('cadm-fecha-inicio', c.fecha_inicio ? String(c.fecha_inicio).slice(0, 10) : '');
            setVal('cadm-fecha-venc', c.fecha_vencimiento ? String(c.fecha_vencimiento).slice(0, 10) : '');
            setVal('cadm-plazo', c.plazo_descripcion || '');
            setVal('cadm-expediente', c.numero_expediente || '');
            const hoyAr = this.summary?.fecha_referencia_ar || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Cordoba' });
            setVal('cadm-fecha-efectiva', hoyAr);

            const revCheck = document.getElementById('cadm-requiere-revision');
            if (revCheck) revCheck.checked = Boolean(c.requiere_revision);

            this._updateAdminOpFieldsUI();
            this._resetAdminOpConfirm();
            window.ui?.openModal('modal-concesion-admin-op');
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    _updateAdminOpFieldsUI() {
        const ctx = this._adminOpContext;
        if (!ctx) return;
        const m = ctx.mode;
        const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? '' : 'none'; };

        const regVal = document.getElementById('cadm-regimen')?.value || ctx.concesion.regimen_normalizado;
        const isPerp = regVal === 'perpetuo';
        const limpiarVenc = Boolean(document.getElementById('cadm-limpiar-venc')?.checked);

        show('cadm-regimen-wrap', m === 'cambio_regimen' || m === 'rectificacion');
        show('cadm-fecha-inicio-wrap', m === 'cambio_regimen' || m === 'rectificacion');
        show('cadm-fecha-venc-wrap', (m === 'cambio_regimen' || m === 'rectificacion') && !isPerp && !limpiarVenc);
        show('cadm-limpiar-venc-wrap', m === 'rectificacion' && !isPerp);
        show('cadm-plazo-wrap', m === 'cambio_regimen' || m === 'rectificacion');
        show('cadm-fecha-efectiva-wrap', m === 'cambio_regimen' || m === 'finalizacion');
        show('cadm-revision-wrap', m === 'rectificacion');
        show('cadm-finalizacion-alert', m === 'finalizacion');
    }

    _resetAdminOpConfirm() {
        this._adminOpPendingConfirm = null;
        const box = document.getElementById('cadm-confirm-box');
        const revBtn = document.getElementById('cadm-btn-review');
        const execBtn = document.getElementById('cadm-btn-confirm-exec');
        if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
        if (revBtn) revBtn.style.display = '';
        if (execBtn) execBtn.style.display = 'none';
    }

    prepareAdminOpConfirmation(event) {
        if (event) event.preventDefault();
        if (!this.isAdmin() || !this._adminOpContext) return;

        const { mode, concesion: c, idempotencyKey } = this._adminOpContext;
        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const motivo = getVal('cadm-motivo');
        if (!motivo) {
            window.ui?.showNotification('El motivo administrativo es obligatorio.', 'error');
            return;
        }

        const expediente = getVal('cadm-expediente') || null;
        const obs = getVal('cadm-observaciones') || null;
        let summaryMsg = '';
        let rpcName = '';
        let payload = {};

        if (mode === 'finalizacion') {
            rpcName = 'finalizar_concesion_administrativa';
            payload = {
                p_concesion_id: c.id,
                p_motivo: motivo,
                p_fecha_efectiva: getVal('cadm-fecha-efectiva') || null,
                p_numero_expediente: expediente,
                p_observaciones: obs,
                p_idempotency_key: idempotencyKey
            };
            summaryMsg = 'Se cerrará administrativamente esta concesión (pasará a Finalizada en el historial). La ocupación física y los fallecidos alojados NO serán modificados.';
        } else if (mode === 'cambio_regimen') {
            const regNuevo = getVal('cadm-regimen');
            if (regNuevo === c.regimen_normalizado) {
                window.ui?.showNotification('Seleccioná un régimen distinto al vigente para registrar el cambio de régimen.', 'error');
                return;
            }
            const fvNueva = regNuevo === 'perpetuo' ? null : (getVal('cadm-fecha-venc') || null);
            rpcName = 'cambiar_regimen_concesion';
            payload = {
                p_concesion_id: c.id,
                p_regimen_nuevo: regNuevo,
                p_motivo: motivo,
                p_fecha_inicio_nueva: getVal('cadm-fecha-inicio') || null,
                p_fecha_vencimiento_nueva: fvNueva,
                p_plazo_descripcion: getVal('cadm-plazo') || null,
                p_numero_expediente: expediente,
                p_observaciones: obs,
                p_fecha_efectiva: getVal('cadm-fecha-efectiva') || null,
                p_idempotency_key: idempotencyKey
            };
            summaryMsg = `Cambio explícito de régimen: ${this._formatRegimen(c.regimen_normalizado)} → ${this._formatRegimen(regNuevo)}${fvNueva ? ` (vencimiento: ${this._formatDate(fvNueva)})` : ' (sin fecha de vencimiento)'}.`;
        } else {
            const regCorr = getVal('cadm-regimen') || null;
            const limpiar = Boolean(document.getElementById('cadm-limpiar-venc')?.checked);
            const fvCorr = (regCorr === 'perpetuo' || limpiar) ? null : (getVal('cadm-fecha-venc') || null);
            rpcName = 'rectificar_concesion_administrativa';
            payload = {
                p_concesion_id: c.id,
                p_motivo: motivo,
                p_regimen_corregido: regCorr,
                p_fecha_inicio_corregida: getVal('cadm-fecha-inicio') || null,
                p_fecha_vencimiento_corregida: fvCorr,
                p_limpiar_vencimiento: limpiar,
                p_plazo_descripcion: getVal('cadm-plazo') || null,
                p_numero_expediente: expediente,
                p_requiere_revision: Boolean(document.getElementById('cadm-requiere-revision')?.checked),
                p_observaciones: obs,
                p_idempotency_key: idempotencyKey
            };
            summaryMsg = `Se registrará un asiento inmutable de rectificación administrativa y se actualizarán los datos corregidos con auditoría completa.`;
        }

        this._adminOpPendingConfirm = { rpcName, payload };
        const box = document.getElementById('cadm-confirm-box');
        if (box) {
            box.classList.remove('hidden');
            box.innerHTML = `<div style="font-weight:700; margin-bottom:0.35rem; color:#f59e0b;"><i class="fa-solid fa-shield-halved"></i> Confirmación previa obligatoria</div><div class="text-sm">${this.esc(summaryMsg)}</div>`;
        }
        const revBtn = document.getElementById('cadm-btn-review');
        const execBtn = document.getElementById('cadm-btn-confirm-exec');
        if (revBtn) revBtn.style.display = 'none';
        if (execBtn) execBtn.style.display = '';
    }

    async executeConfirmedAdminOp() {
        if (!this.isAdmin() || !this._adminOpPendingConfirm || this._isSubmitting) return;
        const execBtn = document.getElementById('cadm-btn-confirm-exec');
        this._isSubmitting = true;
        if (execBtn) execBtn.disabled = true;

        try {
            const { rpcName, payload } = this._adminOpPendingConfirm;
            const concId = this._adminOpContext.concesion.id;
            const unitId = this._adminOpContext.concesion.unidad_id;
            await window.supabaseGateway.execute(
                (client) => client.rpc(rpcName, payload),
                { requireAuth: true }
            );
            window.ui?.showNotification('Operación administrativa registrada atómicamente con historial y auditoría.', 'success');
            window.ui?.closeModal('modal-concesion-admin-op');
            await this._refreshAfterMutation(concId, unitId);
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._isSubmitting = false;
            if (execBtn) execBtn.disabled = false;
        }
    }

    /* ======================================================================
       REFRESCO AUTOMÁTICO DE FICHAS Y LISTADOS AFECTADOS
       ====================================================================== */
    async _refreshAfterMutation(concesionId = null, affectedUnitId = null) {
        const tasks = [];
        const tabAlq = document.getElementById('tab-alquileres');
        if (tabAlq && tabAlq.style.display !== 'none') {
            tasks.push(this.loadSummary(), this.loadConcesionesPage());
        } else if (this.summary) {
            tasks.push(this.loadSummary());
        }

        const detModal = document.getElementById('modal-concesion-detalle');
        if (concesionId && detModal && !detModal.classList.contains('hidden') && this.activeDetail?.concesion?.id === concesionId) {
            tasks.push(this.openConcesionDetail(concesionId));
        }

        const unitModal = document.getElementById('modal-unidad-detalle');
        if (affectedUnitId && window.padronManager && unitModal && !unitModal.classList.contains('hidden') && window.padronManager.activeDetail?.unit?.id === affectedUnitId) {
            tasks.push(window.padronManager.openUnitDetail(affectedUnitId));
        }

        const tabPan = document.getElementById('tab-panteones');
        if (window.padronManager && tabPan && tabPan.style.display !== 'none') {
            tasks.push(window.padronManager.refreshView());
        }

        await Promise.allSettled(tasks);
    }
}

window.concesionesManager = new ConcesionesManager();
