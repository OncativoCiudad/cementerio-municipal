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
            regimenNormativo: '',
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

        // Estado de modales administrativos y normativos
        this._editingConcesionId = null;
        this._formSelectedUnit = null;
        this._formNormativa = null;
        this._formIdempotencyKey = null;
        this._renewContext = null;
        this._renewPendingConfirm = null;
        this._adminOpContext = null; // { mode: 'cambio_regimen'|'finalizacion'|'rectificacion', conc, normativa, idempotencyKey }
        this._adminOpPendingConfirm = null;
        this._normativaRows = [];
        this._editingNormativaRow = null;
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

    _generateIdempotencyKey(prefix = 'conc') {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return `${prefix}_${crypto.randomUUID()}`;
        }
        return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    }

    _hoyArgentinaISO() {
        if (this.summary?.fecha_referencia_ar) {
            return String(this.summary.fecha_referencia_ar).slice(0, 10);
        }
        try {
            return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/Cordoba' });
        } catch (_) {
            return new Date().toISOString().slice(0, 10);
        }
    }

    /**
     * Cálculo determinístico en años calendario idéntico a PostgreSQL:
     * Nueva fecha de vencimiento = Fecha inicio + N años calendario.
     * Si el día original no existe en el año destino (ej. 29/02 en año no bisiesto),
     * se ajusta al último día válido del mes correspondiente (28/02).
     */
    _calcularVencimientoAniosCalendario(fechaIso, anios) {
        if (!fechaIso || !anios) return '';
        const m = String(fechaIso).slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
        const n = parseInt(anios, 10);
        if (!m || !Number.isFinite(n) || n <= 0) return '';
        const year = parseInt(m[1], 10) + n;
        const month = parseInt(m[2], 10); // 1..12
        const day = parseInt(m[3], 10);
        const lastDayOfMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
        const finalDay = Math.min(day, lastDayOfMonth);
        return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(finalDay).padStart(2, '0')}`;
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

    _formatRegimenNormativo(regNorm) {
        const map = {
            temporario_municipal: 'Temporario municipal (Ord. 2699/25)',
            perpetuo: 'Régimen perpetuo',
            cooperativa_no_municipal: 'Cooperativa — No sujeto a alquiler municipal',
            sin_grupo: 'Sin grupo asignado',
            sin_normativa_configurada: 'Sin normativa configurada',
            sin_configuracion: 'Sin normativa configurada'
        };
        return map[regNorm] || regNorm || 'Sin normativa configurada';
    }

    _formatPeriodosAutorizados(arr) {
        if (!Array.isArray(arr) || !arr.length) return 'No corresponde';
        return arr.map((p) => `${p} años`).join(' o ');
    }

    _formatEstado(est) {
        const map = {
            vigente: 'Temporaria vigente',
            proximo_vencer: 'Próxima a vencer (≤ 30d)',
            vencido: 'Temporaria vencida',
            perpetuo: 'Perpetua',
            cooperativa_no_municipal: 'Cooperativa — No sujeto a alquiler municipal',
            sin_fecha_definida: 'Temporaria sin fecha informada',
            dato_invalido: 'Fecha inválida (revisar)',
            finalizado: 'Finalizada',
            pendiente_revision: 'Pendiente revisión'
        };
        return map[est] || est || '—';
    }

    _estadoBadgeClass(est) {
        if (est === 'vigente') return 'green';
        if (est === 'perpetuo') return 'blue';
        if (est === 'cooperativa_no_municipal') return 'teal';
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
        this._formNormativa = null;
        this._formIdempotencyKey = null;
        this._renewContext = null;
        this._renewPendingConfirm = null;
        this._adminOpContext = null;
        this._adminOpPendingConfirm = null;
        this._normativaRows = [];
        this._editingNormativaRow = null;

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
            regimenNormativo: '',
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
            'concesiones-filter-regimen', 'concesiones-filter-regimen-normativo',
            'concesiones-filter-estado', 'concesiones-filter-categoria',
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
        bindChange('concesiones-filter-regimen-normativo', 'regimenNormativo');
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

        // Modal Alta/Edición: recálculo automático al cambiar fecha de inicio o período autorizado
        ['cform-regimen', 'cform-fecha-inicio', 'cform-periodo-anios'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('change', () => {
                    this._updateCreateFormRegimenUI();
                    this._recalcCreateVencimiento();
                });
                el.addEventListener('input', () => this._recalcCreateVencimiento());
            }
        });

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

        // Recálculo automático y vista previa en vivo en modal Renovación
        ['crenew-fecha-inicio-nueva', 'crenew-periodo-anios', 'crenew-tipo-evento', 'crenew-motivo', 'crenew-expediente', 'crenew-observaciones'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('input', () => {
                    this._recalcRenewVencimiento();
                    this._resetRenewConfirm();
                    this._renderRenewPreview();
                });
                el.addEventListener('change', () => {
                    this._recalcRenewVencimiento();
                    this._resetRenewConfirm();
                    this._renderRenewPreview();
                });
            }
        });

        // Vista previa y recálculo en vivo en modal Operación Sensible (Admin)
        ['cadm-regimen', 'cadm-fecha-venc', 'cadm-fecha-inicio', 'cadm-periodo-anios', 'cadm-limpiar-venc', 'cadm-motivo', 'cadm-expediente'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('change', () => {
                    this._resetAdminOpConfirm();
                    this._updateAdminOpFieldsUI();
                });
                el.addEventListener('input', () => {
                    this._resetAdminOpConfirm();
                    this._recalcAdminOpVencimiento();
                });
            }
        });

        // Filtros combinables dentro del modal Configuración Normativa (Etapa 4.4.2)
        const normSearch = document.getElementById('norm-filter-search');
        if (normSearch) {
            normSearch.addEventListener('input', () => this.renderNormativaTable());
        }
        ['norm-filter-categoria', 'norm-filter-regimen', 'norm-filter-anio'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('change', () => this.renderNormativaTable());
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
                '<option value="SIN_GRUPO">Sin grupo asignado (Nichos sin grupo)</option>' +
                this.grupos.map((g) => {
                    const extra = g.codigo === 'G-28' ? ' · Cooperativa' : '';
                    return `<option value="${this.esc(g.codigo)}">${this.esc(g.codigo)} — ${this.esc(g.nombre)}${extra}</option>`;
                }).join('');
            if (prev === 'SIN_GRUPO' || (prev && this.grupos.some((g) => g.codigo === prev))) grpEl.value = prev;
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
        const totalReg = s.total_concesiones_registradas ?? s.total_concesiones_vigentes ?? 0;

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
                    <strong>Situación administrativa — Normativa Municipal (Ord. N.º 2699/25 Art. 41)</strong>
                    <span class="tag-status blue" style="margin-left:6px;"><i class="fa-regular fa-calendar"></i> Fecha Argentina: ${this.esc(this._formatDate(s.fecha_referencia_ar))}</span>
                </div>
                <small class="text-muted">Pulsá cualquier indicador para filtrar. Las 7 categorías siguientes son mutuamente excluyentes (sin duplicaciones) y suman exactamente ${fmt(totalReg)} concesiones no finalizadas.</small>
            </div>

            <!-- Fila 1: Total de concesiones registradas + partición disjunta de 7 rubros (0 duplicaciones) -->
            <div class="conc-kpi-grid">
                ${card('total', 'Total Registradas', totalReg, 'Concesiones no finalizadas', '#0284c7', !st.estado && !st.ventanaDias && !st.regimen && !st.regimenNormativo && !st.soloRevision && !st.categoria && !st.sectorCodigo && !st.grupoCodigo, "concesionesManager.applyQuickPreset('total')")}
                ${card('vigente', 'Temporarias Vigentes', s.temporales_vigentes, 'Alquiler municipal (> 30d)', '#10b981', st.estado === 'vigente' && !st.ventanaDias, "concesionesManager.applyQuickPreset('vigente')")}
                ${card('proximo_vencer', 'Próximas a Vencer', s.proximas_vencer_30d, 'Alquiler municipal (≤ 30d)', '#f59e0b', st.estado === 'proximo_vencer' || st.ventanaDias === '30', "concesionesManager.applyQuickPreset('proximo_vencer')")}
                ${card('vencido', 'Temporarias Vencidas', s.vencidas, 'Excluye perpetuas y G-28', '#ef4444', st.estado === 'vencido', "concesionesManager.applyQuickPreset('vencido')")}
                ${card('perpetuo', 'Perpetuas', s.perpetuas, 'Sin vencimiento ni renovación', '#38bdf8', st.estado === 'perpetuo', "concesionesManager.applyQuickPreset('perpetuo')")}
                ${card('cooperativa_no_municipal', 'Cooperativa (G-28)', s.cooperativa_no_municipal, 'No sujeto a alquiler municipal', '#0d9488', st.estado === 'cooperativa_no_municipal' || st.regimenNormativo === 'cooperativa_no_municipal', "concesionesManager.applyQuickPreset('cooperativa_no_municipal')")}
                ${card('sin_fecha_definida', 'Sin Fecha Informada', s.sin_fecha_vencimiento, 'No perpetuas sin fecha (incl. desconocido)', '#d97706', st.estado === 'sin_fecha_definida', "concesionesManager.applyQuickPreset('sin_fecha_definida')")}
                ${card('dato_invalido', 'Fecha Inválida', s.dato_invalido, 'Revisar dato en origen', '#dc2626', st.estado === 'dato_invalido', "concesionesManager.applyQuickPreset('dato_invalido')")}
            </div>

            <!-- Fila 2: Filtros operativos y banderas transversales (pueden superponerse) -->
            <div class="conc-transversal-bar">
                <span class="text-sm text-muted" style="font-weight:600;" title="Estos indicadores pueden superponerse con las categorías anteriores y excluyen perpetuas y Grupo 28 en vencimientos">
                    <i class="fa-solid fa-layer-group"></i> Filtros operativos y transversales <small>(pueden superponerse · vencimientos excluyen perpetuas y Grupo 28)</small>:
                </span>
                <button type="button" class="conc-pill-btn ${st.ventanaDias === '30' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('win30')">
                    Próximos 30 días: <strong>${fmt(s.vencen_proximos_30d ?? s.proximas_vencer_30d)}</strong>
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
                <button type="button" id="conc-pill-sin-grupo" class="conc-pill-btn ${(st.regimenNormativo === 'sin_grupo' || st.grupoCodigo === 'SIN_GRUPO') ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('sin_grupo')" title="Nichos que todavía no tienen registrado su grupo físico — ingresá a su ficha para asignar el grupo correspondiente">
                    Sin grupo asignado: <strong>${fmt(s.sin_grupo_asignado)}</strong>
                </button>
                <button type="button" id="conc-pill-sin-normativa" class="conc-pill-btn ${(st.regimenNormativo === 'sin_normativa_configurada' || st.regimenNormativo === 'sin_configuracion') ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('sin_normativa_configurada')" title="Grupos existentes o categorías que no cuentan con una regla normativa activa en Configuración Normativa (excluye nichos sin grupo y excluye Grupo 28 Cooperativa)">
                    Sin normativa configurada: <strong>${fmt(s.sin_configuracion_normativa)}</strong>
                </button>
                <button type="button" class="conc-pill-btn ${st.estado === 'finalizado' ? 'active' : ''}" onclick="concesionesManager.applyQuickPreset('finalizado')">
                    Finalizadas: <strong>${fmt(s.total_finalizadas_historicas)}</strong>
                </button>
            </div>
            <div class="conc-legal-note" style="justify-content:space-between; align-items:center; flex-wrap:wrap;">
                <div style="display:flex; align-items:flex-start; gap:0.5rem; flex:1; min-width:260px;">
                    <i class="fa-solid fa-circle-info"></i>
                    <span>Las ventanas de 30, 60 y 90 días son <strong>filtros operativos</strong>, no plazos legales, y excluyen concesiones perpetuas y unidades del Grupo 28 (Cooperativa). Una concesión vencida <strong>no</strong> implica disponibilidad física ni habilita reasignación o exhumación automática.</span>
                </div>
                <button type="button" class="btn btn-normativa-trigger btn-sm" onclick="concesionesManager.openNormativaModal(event)" title="Ver las 36 reglas normativas activas de la Ordenanza N.º 2699/25 Art. 41">
                    <i class="fa-solid fa-scale-balanced"></i> Ver Configuración Normativa (Ord. 2699/25)
                </button>
            </div>
        `;
    }

    applyQuickPreset(preset) {
        clearTimeout(this._searchTimer);
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        this.state.search = '';
        setVal('concesiones-search-input', '');
        this.state.estado = '';
        this.state.ventanaDias = '';
        this.state.regimen = '';
        this.state.regimenNormativo = '';
        this.state.categoria = '';
        this.state.sectorCodigo = '';
        this.state.grupoCodigo = '';
        this.state.soloRevision = false;
        this.state.incluirHistoricas = false;
        this.state.anio = '';
        this.state.mes = '';
        this.state.fechaDesde = '';
        this.state.fechaHasta = '';
        this.state.page = 1;

        [
            'concesiones-filter-estado', 'concesiones-filter-ventana',
            'concesiones-filter-regimen', 'concesiones-filter-regimen-normativo',
            'concesiones-filter-categoria', 'concesiones-filter-sector', 'concesiones-filter-grupo',
            'concesiones-filter-anio', 'concesiones-filter-mes',
            'concesiones-filter-desde', 'concesiones-filter-hasta'
        ].forEach((id) => setVal(id, ''));
        const revEl = document.getElementById('concesiones-filter-revision');
        if (revEl) revEl.checked = false;
        const histEl = document.getElementById('concesiones-filter-historicas');
        if (histEl) histEl.checked = false;

        if (['vigente', 'proximo_vencer', 'vencido', 'perpetuo', 'cooperativa_no_municipal', 'sin_fecha_definida', 'dato_invalido'].includes(preset)) {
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
        } else if (preset === 'sin_grupo') {
            this.state.regimenNormativo = 'sin_grupo';
            setVal('concesiones-filter-regimen-normativo', 'sin_grupo');
        } else if (preset === 'sin_normativa_configurada' || preset === 'sin_configuracion') {
            this.state.regimenNormativo = 'sin_normativa_configurada';
            setVal('concesiones-filter-regimen-normativo', 'sin_normativa_configurada');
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
        this.state.regimenNormativo = getVal('concesiones-filter-regimen-normativo');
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
        if (s.regimenNormativo) list.push({ key: 'regimenNormativo', label: `Normativa: ${this._formatRegimenNormativo(s.regimenNormativo)}` });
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
        if (s.grupoCodigo) {
            const grpLabel = s.grupoCodigo === 'SIN_GRUPO'
                ? 'Sin grupo asignado'
                : (s.grupoCodigo === 'G-28' ? 'G-28 (Cooperativa)' : s.grupoCodigo);
            list.push({ key: 'grupoCodigo', label: `Grupo: ${grpLabel}` });
        }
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
            regimenNormativo: 'concesiones-filter-regimen-normativo',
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
        this.state.regimenNormativo = '';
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
            'concesiones-filter-regimen', 'concesiones-filter-regimen-normativo',
            'concesiones-filter-estado', 'concesiones-filter-categoria',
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
            p_query: cleanSearch || null,
            p_anio_vencimiento: s.anio ? parseInt(s.anio, 10) : null,
            p_mes_vencimiento: s.mes ? parseInt(s.mes, 10) : null,
            p_venc_desde: s.fechaDesde || null,
            p_venc_hasta: s.fechaHasta || null,
            p_ventana_dias: s.ventanaDias ? parseInt(s.ventanaDias, 10) : null,
            p_regimen: s.regimen || null,
            p_regimen_normativo: s.regimenNormativo || null,
            p_estado: s.estado || null,
            p_categoria: s.categoria || null,
            p_sector_codigo: s.sectorCodigo || null,
            p_grupo_codigo: s.grupoCodigo || null,
            p_solo_revision: Boolean(s.soloRevision),
            p_incluir_finalizadas: Boolean(s.incluirHistoricas),
            p_fecha_referencia: null,
            p_order_by: s.orderBy || 'vencimiento',
            p_order_asc: Boolean(s.ascending),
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
            const esCoop = Boolean(c.es_cooperativa || est === 'cooperativa_no_municipal');
            const titularesTxt = c.titulares_vigentes_texto || c.titulares_vigentes || '';
            const dniTxt = c.titulares_dni_texto || c.titular_dni_cuit || '';

            let vencHtml = '';
            if (esCoop) {
                vencHtml = `<div class="padron-cell-main" style="color:#0f766e;">No aplica alquiler municipal</div>
                    <div class="padron-cell-sub">Cooperativa (${this.esc(c.grupo_codigo || 'G-28')})${c.fecha_vencimiento ? ` · Dato hist.: ${this.esc(this._formatDate(c.fecha_vencimiento))}` : ''}</div>`;
            } else if (c.regimen_normalizado === 'perpetuo') {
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
                    <div class="padron-cell-sub">${this.esc(diasTxt)}${c.periodo_anios ? ` · ${c.periodo_anios} años` : (c.plazo_descripcion ? ` · ${this.esc(c.plazo_descripcion)}` : '')}</div>`;
            }

            const esSinGrupo = Boolean(c.sin_grupo_asignado || (c.categoria_normalizada === 'nicho' && !c.grupo_codigo));
            const normSub = esCoop
                ? 'Cooperativa (no municipal)'
                : (esSinGrupo
                    ? '<span style="color:#dc2626; font-weight:600;"><i class="fa-solid fa-triangle-exclamation"></i> Sin grupo asignado</span>'
                    : (c.sin_configuracion_normativa
                        ? '<span style="color:#dc2626;">Sin normativa configurada</span>'
                        : (Array.isArray(c.periodos_autorizados_anios) && c.periodos_autorizados_anios.length
                            ? `Autorizado: ${this.esc(this._formatPeriodosAutorizados(c.periodos_autorizados_anios))}`
                            : (c.regimen_normativo === 'perpetuo' ? 'Categoría perpetua' : ''))));

            const canRenewThis = writable && Boolean(c.permite_renovacion) && !esCoop && !esSinGrupo && c.es_vigente && est !== 'finalizado' && c.regimen_normalizado !== 'perpetuo';
            const needsGroupAssign = esSinGrupo;
            const isAdmin = this.isAdmin();

            return `<tr>
                <td>
                    <div class="padron-cell-main">
                        <button type="button" class="btn-link-inline" onclick="padronManager.openUnitDetail('${this.esc(c.unidad_id)}')" title="Abrir ficha de la unidad funeraria">
                            <strong>${this.esc(this._formatCategoriaShort(c.categoria_normalizada))} N° ${this.esc(this.fmtNum(c.numero_original))}</strong>
                            <i class="fa-solid fa-arrow-up-right-from-square" style="font-size:0.72rem; margin-left:4px;"></i>
                        </button>
                    </div>
                    <div class="padron-cell-sub"><code>${this.esc(c.codigo_interno || '—')}</code> · ${this.esc(ubicStr)}</div>
                </td>
                <td>
                    <div class="padron-cell-main">${this.esc(titularesTxt || 'Sin titular vigente')}</div>
                    <div class="padron-cell-sub">
                        ${dniTxt ? `DNI/CUIT: ${this.esc(dniTxt)} · ` : ''}
                        Ocupación física: ${c.fallecidos_activos ?? 0} alojados
                    </div>
                </td>
                <td>
                    <div class="padron-cell-main">${esCoop ? 'Cooperativa (G-28)' : this.esc(this._formatRegimen(c.regimen_normalizado))}</div>
                    ${normSub ? `<div class="padron-cell-sub">${normSub}</div>` : ''}
                    ${c.numero_expediente ? `<div class="padron-cell-sub">Exp.: ${this.esc(c.numero_expediente)}</div>` : ''}
                </td>
                <td>${vencHtml}</td>
                <td>
                    <span class="tag-status ${badgeCls}">${this.esc(esCoop ? 'Cooperativa — No sujeto a alquiler' : this._formatEstado(est))}</span>
                    ${!esCoop && c.requiere_revision ? '<div class="padron-cell-sub"><span class="padron-inc-flag"><i class="fa-solid fa-triangle-exclamation"></i> Revisar</span></div>' : ''}
                    ${c.renovaciones_count > 0 ? `<div class="padron-cell-sub"><i class="fa-solid fa-clock-rotate-left"></i> ${c.renovaciones_count} ${c.renovaciones_count === 1 ? 'trámite' : 'trámites'}</div>` : ''}
                </td>
                <td>
                    <div style="display:flex; gap:0.35rem; flex-wrap:wrap;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openConcesionDetail('${this.esc(c.concesion_id)}')" title="Abrir ficha de concesión">
                            <i class="fa-solid fa-file-contract"></i> Ficha
                        </button>
                        ${needsGroupAssign ? `<button type="button" class="btn btn-secondary btn-sm" onclick="padronManager.openUnitDetail('${this.esc(c.unidad_id)}')" title="${isAdmin ? 'Abrir Ficha de Unidad para asignar el grupo correspondiente' : 'Ver Ficha de Unidad Funeraria'}">
                            <i class="fa-solid fa-layer-group"></i> ${isAdmin ? 'Ficha / Asignar grupo' : 'Ver unidad'}
                        </button>` : ''}
                        ${canRenewThis ? `<button type="button" class="btn btn-primary btn-sm" onclick="concesionesManager.openRenewModal('${this.esc(c.concesion_id)}')" title="Registrar renovación normativa según grupo">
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
            'Titulares_Vigentes', 'Encuadre_Normativo', 'Periodos_Autorizados',
            'Regimen_Registrado', 'Regimen_Original', 'Estado_Administrativo',
            'Fecha_Inicio', 'Fecha_Vencimiento', 'Dias_Hasta_Vencimiento', 'Periodo_Anios',
            'Plazo', 'Referencia_Normativa', 'Expediente', 'Requiere_Revision',
            'Tramites_Registrados', 'Observaciones'
        ];
        const lines = [headers.join(';')];
        rows.forEach((c) => {
            const esCoop = Boolean(c.es_cooperativa || c.estado_calculado === 'cooperativa_no_municipal');
            const vals = [
                c.numero_original || '',
                c.codigo_interno || '',
                this._formatCategoriaShort(c.categoria_normalizada),
                c.sector_nombre || '',
                c.grupo_codigo || '',
                this._formatUbicacion(c),
                c.titulares_vigentes_texto || c.titulares_vigentes || '',
                c.etiqueta_normativa || this._formatRegimenNormativo(c.regimen_normativo),
                this._formatPeriodosAutorizados(c.periodos_autorizados_anios),
                esCoop ? 'Cooperativa — No sujeto a alquiler municipal' : this._formatRegimen(c.regimen_normalizado),
                c.regimen_original || '',
                this._formatEstado(c.estado_calculado),
                c.fecha_inicio ? this._formatDate(c.fecha_inicio) : '',
                esCoop
                    ? 'No corresponde (Cooperativa)'
                    : (c.regimen_normalizado === 'perpetuo'
                        ? 'Sin vencimiento (Perpetua)'
                        : (c.fecha_vencimiento ? this._formatDate(c.fecha_vencimiento) : (c.fecha_vencimiento_original || ''))),
                (!esCoop && c.dias_hasta_vencimiento !== null && c.dias_hasta_vencimiento !== undefined) ? c.dias_hasta_vencimiento : '',
                c.periodo_anios || '',
                c.plazo_descripcion || '',
                c.ordenanza_referencia ? `${c.ordenanza_referencia} (${c.articulo_referencia || 'Art. 41'})` : '',
                c.numero_expediente || '',
                (!esCoop && c.requiere_revision) ? 'SI' : 'NO',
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

            // 2. Consultas paralelas aisladas (titulares, historial concesiones de la unidad, renovaciones, ocupación física solo lectura, inconsistencias ETL, normativa activa)
            const [titS, histConcS, renovS, ocupS, incIdS, incOrigS, normS] = await Promise.allSettled([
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
                        .select('id, regimen_normalizado, regimen_original, estado_administrativo, es_vigente, fecha_inicio, fecha_vencimiento, fecha_vencimiento_original, fecha_vencimiento_valida, fecha_finalizacion, motivo_finalizacion, numero_expediente, periodo_anios, ordenanza_referencia, created_at')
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
                    : Promise.resolve({ data: [] }),
                gw.execute(
                    (client) => client.rpc('obtener_normativa_unidad', { p_unidad_id: unitId }),
                    { dedupeKey: `cdet:norm:${unitId}`, requireAuth: true }
                )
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
            const normRaw = normS.status === 'fulfilled' ? (normS.value?.data || []) : [];
            const normativa = Array.isArray(normRaw) ? (normRaw[0] || null) : normRaw;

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

            // Calcular estado dinámico con fecha AR y exclusión Grupo 28 (Cooperativa)
            const hoyAr = this._hoyArgentinaISO();
            const esCoop = Boolean(normativa && normativa.es_cooperativa);
            const estadoCalculado = this._computeEstadoLocal(conc, hoyAr, esCoop);
            const diasHastaVenc = (!esCoop && conc.es_vigente && conc.estado_administrativo !== 'finalizado' && conc.regimen_normalizado !== 'perpetuo' && conc.fecha_vencimiento && conc.fecha_vencimiento_valida)
                ? Math.round((new Date(`${String(conc.fecha_vencimiento).slice(0, 10)}T00:00:00Z`) - new Date(`${hoyAr}T00:00:00Z`)) / 86400000)
                : null;

            this.activeDetail = {
                concesion: conc,
                unidad: unit,
                normativa,
                esCoop,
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

    _computeEstadoLocal(c, hoyAr, esCoop = false) {
        if (!c.es_vigente || c.estado_administrativo === 'finalizado') return 'finalizado';
        if (esCoop) return 'cooperativa_no_municipal';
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
        const norm = d.normativa || null;
        const esCoop = Boolean(d.esCoop);
        const esPerpNorm = Boolean(norm && norm.es_perpetua_normativa);
        const sinConfig = Boolean(norm && !norm.configurada);
        const errs = d.errors || {};
        const writable = this.canWrite();
        const isAdmin = this.isAdmin();
        const canInc = Boolean(window.auth && window.auth.canViewInconsistencies());
        const canAud = Boolean(window.auth && window.auth.canViewAudit());

        const titleEl = document.getElementById('concesion-detalle-title');
        const actionsEl = document.getElementById('concesion-detalle-header-actions');
        const bodyEl = document.getElementById('concesion-detalle-body');

        const unitTitle = `${this._formatCategoriaShort(u.categoria_normalizada)} N° ${this.fmtNum(u.numero_original)}`;
        if (titleEl) {
            titleEl.innerHTML = `<i class="fa-solid fa-file-contract" style="color:#f97316;"></i> Concesión — ${this.esc(unitTitle)}`;
        }

        const isActive = Boolean(c.es_vigente) && d.estadoCalculado !== 'finalizado';
        const canRenew = writable && isActive && !esCoop && c.regimen_normalizado !== 'perpetuo' && Boolean(norm && norm.configurada && norm.permite_renovacion_muni);
        const canChangeReg = isAdmin && isActive && !esCoop && !esPerpNorm;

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
                    ${canChangeReg ? `<button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.openAdminOpModal('${this.esc(c.id)}', 'cambio_regimen')">
                        <i class="fa-solid fa-shuffle"></i> Cambiar Régimen
                    </button>` : ''}
                    ${isAdmin && isActive ? `<button type="button" class="btn btn-outline btn-sm" style="color:#ef4444; border-color:rgba(239,68,68,0.45);" onclick="concesionesManager.openAdminOpModal('${this.esc(c.id)}', 'finalizacion')">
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

        const stCls = this._estadoBadgeClass(d.estadoCalculado);
        const pills = [
            `<button type="button" class="detail-summary-pill ${stCls === 'green' || stCls === 'blue' || stCls === 'teal' ? 'ok' : (stCls === 'red' ? 'err' : 'warn')}" onclick="concesionesManager.scrollDetailTo('csec-datos')">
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

        // Banner normativo claro
        let normBannerHtml = '';
        if (esCoop) {
            normBannerHtml = `<div class="norm-banner coop" style="margin-bottom:0.85rem;">
                <i class="fa-solid fa-handshake" style="color:#0d9488;"></i>
                <div>
                    <strong>Cooperativa — No sujeto a alquiler municipal (${this.esc(u.grupo?.codigo || 'G-28')})</strong><br>
                    Este grupo pertenece a la Cooperativa; la Municipalidad no administra ni cobra su alquiler. Los registros históricos migrados se conservan sin alterar y esta unidad queda excluida de vencimientos y renovaciones municipales.
                </div>
            </div>`;
        } else if (sinConfig) {
            const esNichoSinGrupo = u.categoria_normalizada === 'nicho' && !u.grupo;
            const tituloWarn = esNichoSinGrupo ? 'Sin grupo asignado:' : 'Sin normativa configurada:';
            const msgWarn = esNichoSinGrupo
                ? 'Este nicho no tiene registrado su grupo físico. El administrador debe asignarle el grupo correspondiente en la Ficha de Unidad para habilitar alquileres o renovaciones municipales.'
                : (norm.mensaje_normativo || 'El grupo asignado no posee actualmente una regla normativa activa en Configuración Normativa.');
            normBannerHtml = `<div class="norm-banner warn" style="margin-bottom:0.85rem; justify-content:space-between; align-items:center; flex-wrap:wrap;">
                <div style="display:flex; align-items:flex-start; gap:0.6rem; flex:1; min-width:240px;">
                    <i class="fa-solid fa-triangle-exclamation" style="color:#dc2626;"></i>
                    <div>
                        <strong>${tituloWarn}</strong> ${this.esc(msgWarn)}
                    </div>
                </div>
                ${esNichoSinGrupo && isAdmin && u.id ? `<button type="button" class="btn btn-primary btn-sm" onclick="padronManager.openAssignGroupModal('${this.esc(u.id)}')">
                    <i class="fa-solid fa-layer-group"></i> Asignar grupo
                </button>` : ''}
            </div>`;
        } else if (esPerpNorm) {
            normBannerHtml = `<div class="norm-banner perp" style="margin-bottom:0.85rem;">
                <i class="fa-solid fa-infinity" style="color:#10b981;"></i>
                <div>
                    <strong>Régimen perpetuo (${this.esc(this._formatCategoriaShort(u.categoria_normalizada))})</strong> — Sin períodos de alquiler, sin fecha de vencimiento ni renovaciones periódicas.
                </div>
            </div>`;
        } else if (norm && norm.configurada) {
            const pTxt = this._formatPeriodosAutorizados(norm.periodos_autorizados_anios);
            const isHistPerpNicho = c.regimen_normalizado === 'perpetuo';
            normBannerHtml = `<div class="norm-banner ${isHistPerpNicho ? 'perp' : 'temp'}" style="margin-bottom:0.85rem;">
                <i class="fa-solid ${isHistPerpNicho ? 'fa-infinity' : 'fa-scale-balanced'}" style="color:${isHistPerpNicho ? '#10b981' : '#0284c7'};"></i>
                <div>
                    <strong>${this.esc(norm.ordenanza_referencia || 'Ordenanza N.º 2699/25')} · ${this.esc(norm.articulo_referencia || 'Art. 41')} (Vigencia ${this.esc(norm.anio_vigencia || 2026)}):</strong>
                    Períodos autorizados para ${this.esc(norm.grupo_nombre || norm.grupo_codigo || 'este grupo')}: <strong>${this.esc(pTxt)}</strong>.
                    ${isHistPerpNicho ? '<br><em>Concesión perpetua histórica legítimamente conservada en un grupo actualmente sujeto a alquiler temporario (no es una inconsistencia automática ni habilita renovación periódica).</em>' : ''}
                </div>
            </div>`;
        }

        let vencResumen = 'No informada';
        if (esCoop) {
            vencResumen = `No aplica alquiler municipal${c.fecha_vencimiento ? ` (dato histórico: ${this._formatDate(c.fecha_vencimiento)})` : ''}`;
        } else if (c.regimen_normalizado === 'perpetuo') {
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
                                ${r.fecha_inicio_nueva ? `<strong>Inicio nuevo:</strong> ${this.esc(this._formatDate(r.fecha_inicio_nueva))} · ` : ''}
                                ${r.periodo_anios ? `<strong>Período:</strong> ${r.periodo_anios} años · ` : ''}
                                ${r.ordenanza_referencia ? `<strong>Normativa:</strong> ${this.esc(r.ordenanza_referencia)} (${this.esc(r.articulo_referencia || 'Art. 41')}) · ` : ''}
                                ${r.motivo ? `<strong>Motivo:</strong> ${this.esc(r.motivo)} · ` : ''}
                                ${r.numero_expediente_recibo ? `<strong>Expediente/Doc.:</strong> ${this.esc(r.numero_expediente_recibo)} · ` : ''}
                                ${r.plazo_descripcion ? `<strong>Plazo:</strong> ${this.esc(r.plazo_descripcion)} · ` : ''}
                                ${r.observaciones ? `<strong>Obs.:</strong> ${this.esc(r.observaciones)}` : ''}
                            </div>
                            <div class="padron-cell-sub">
                                Fecha trámite: <strong>${this.esc(this._formatDate(r.fecha_tramite))}</strong> · Registrado: ${this.esc(this._formatDateTime(r.created_at))} · Responsable: ${this.esc(opStr)}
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
                                <div style="display:flex; align-items:center; gap:0.45rem; flex-shrink:0;">
                                    <span class="tag-status gray">${this.esc(inc.estado_revision || 'pendiente')}</span>
                                    ${inc.id ? `<button type="button" class="btn btn-outline btn-sm" onclick="inconsistenciasManager.openInconsistenciaDetail('${this.esc(inc.id)}')" title="Abrir ficha de inconsistencia">
                                        <i class="fa-solid fa-magnifying-glass"></i> Revisar
                                    </button>` : ''}
                                </div>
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
                ${normBannerHtml}

                <div class="detail-section" id="csec-datos">
                    <div class="detail-section-header">
                        <h4><i class="fa-solid fa-file-signature" style="color:#f97316;"></i> Situación Administrativa y Trazabilidad</h4>
                        <span class="tag-status ${this._estadoBadgeClass(d.estadoCalculado)}">${this.esc(this._formatEstado(d.estadoCalculado))}</span>
                    </div>
                    <div class="detail-meta-grid">
                        <div><span>Encuadre normativo:</span> <strong>${this.esc(norm?.etiqueta_publica || 'Sin configuración')}</strong></div>
                        <div><span>Períodos autorizados:</span> <strong>${this.esc(this._formatPeriodosAutorizados(norm?.periodos_autorizados_anios))}</strong></div>
                        <div><span>Régimen registrado:</span> <strong>${esCoop ? 'Cooperativa — No sujeto a alquiler municipal' : this.esc(this._formatRegimen(c.regimen_normalizado))}</strong></div>
                        <div><span>Estado administrativo (AR ${this.esc(this._formatDate(d.hoyAr))}):</span> <strong>${this.esc(this._formatEstado(d.estadoCalculado))}</strong></div>
                        <div><span>Fecha de inicio:</span> ${this.esc(c.fecha_inicio ? this._formatDate(c.fecha_inicio) : 'No registrada')}</div>
                        <div><span>Fecha de vencimiento:</span> <strong>${this.esc(vencResumen)}</strong></div>
                        <div><span>Período otorgado:</span> ${c.periodo_anios ? `<strong>${c.periodo_anios} años</strong>` : (this.esc(c.plazo_descripcion || 'No registrado'))}</div>
                        <div><span>Normativa aplicada:</span> ${this.esc(c.ordenanza_referencia ? `${c.ordenanza_referencia} (${c.articulo_referencia || 'Art. 41'}, ${c.anio_vigencia_normativa || '—'})` : 'Dato histórico previo a Tarifaria 2026')}</div>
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
       ALTA Y EDICIÓN ADMINISTRATIVA DE CONCESIONES (NORMATIVA ORD. 2699/25)
       ====================================================================== */
    openCreateConcesionModal(preselectedUnitId = null) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés dar de alta concesiones.', 'error');
            return;
        }
        this.bindEvents();
        this._editingConcesionId = null;
        this._formSelectedUnit = null;
        this._formNormativa = null;
        this._formIdempotencyKey = this._generateIdempotencyKey('calta');

        const title = document.getElementById('concesion-form-title');
        if (title) title.innerHTML = '<i class="fa-solid fa-file-circle-plus" style="color:#f97316;"></i> Nueva Concesión Administrativa';

        const form = document.getElementById('form-concesion');
        if (form) form.reset();

        const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? '' : 'none'; };
        show('cform-unidad-wrap', true);
        show('cform-fields-grid', true);
        show('cform-regimen-wrap', true);
        show('cform-fecha-inicio-wrap', true);
        show('cform-periodo-wrap', false);
        show('cform-venc-wrap', false);
        show('cform-plazo-wrap', true);
        show('cform-motivo-wrap', true);

        const editNote = document.getElementById('cform-edit-note');
        if (editNote) editNote.classList.add('hidden');
        const normBanner = document.getElementById('cform-normativa-banner');
        if (normBanner) { normBanner.classList.add('hidden'); normBanner.innerHTML = ''; }

        const selBox = document.getElementById('cform-selected-unit-box');
        if (selBox) selBox.innerHTML = '';
        const listBox = document.getElementById('cform-unit-results');
        if (listBox) listBox.innerHTML = '';
        const searchWrap = document.getElementById('cform-unidad-search-wrap');
        if (searchWrap) searchWrap.style.display = '';

        const fiEl = document.getElementById('cform-fecha-inicio');
        if (fiEl) fiEl.value = this._hoyArgentinaISO();

        const regEl = document.getElementById('cform-regimen');
        if (regEl) {
            regEl.disabled = false;
            regEl.value = 'alquilado';
        }
        const btn = document.getElementById('cform-submit-btn');
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Registrar Concesión';
        }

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
            this._formNormativa = null;

            const title = document.getElementById('concesion-form-title');
            if (title) title.innerHTML = '<i class="fa-solid fa-pen" style="color:#0284c7;"></i> Editar Datos Administrativos de Concesión';

            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            setVal('cform-fecha-inicio', c.fecha_inicio ? String(c.fecha_inicio).slice(0, 10) : '');
            setVal('cform-plazo', c.plazo_descripcion || '');
            setVal('cform-expediente', c.numero_expediente || '');
            setVal('cform-observaciones', c.observaciones || '');
            const rev = document.getElementById('cform-requiere-revision');
            if (rev) rev.checked = Boolean(c.requiere_revision);

            const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? '' : 'none'; };
            show('cform-fields-grid', true);
            show('cform-unidad-wrap', false);
            show('cform-regimen-wrap', false);
            show('cform-fecha-inicio-wrap', true);
            show('cform-periodo-wrap', false);
            show('cform-venc-wrap', false);
            show('cform-plazo-wrap', true);
            show('cform-motivo-wrap', false);

            const normBanner = document.getElementById('cform-normativa-banner');
            if (normBanner) { normBanner.classList.add('hidden'); normBanner.innerHTML = ''; }
            const editNote = document.getElementById('cform-edit-note');
            if (editNote) editNote.classList.remove('hidden');

            const btn = document.getElementById('cform-submit-btn');
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Guardar Cambios';
            }

            window.ui?.openModal('modal-concesion-form');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }

    _updateCreateFormRegimenUI() {
        if (this._editingConcesionId) return;
        const norm = this._formNormativa;
        if (!norm) return;

        const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? '' : 'none'; };
        const regEl = document.getElementById('cform-regimen');
        const btn = document.getElementById('cform-submit-btn');

        if (!norm.configurada || norm.es_cooperativa) {
            show('cform-fields-grid', false);
            if (btn) btn.disabled = true;
            return;
        }

        show('cform-fields-grid', true);
        if (btn) btn.disabled = false;

        if (norm.es_perpetua_normativa) {
            if (regEl) {
                regEl.innerHTML = '<option value="perpetuo">Perpetuo (sin vencimiento)</option>';
                regEl.value = 'perpetuo';
                regEl.disabled = true;
            }
            show('cform-periodo-wrap', false);
            show('cform-venc-wrap', false);
            show('cform-plazo-wrap', false);
            const fvEl = document.getElementById('cform-fecha-venc');
            if (fvEl) fvEl.value = '';
        } else {
            if (regEl) {
                const cur = regEl.value === 'concesion_temporal' ? 'concesion_temporal' : 'alquilado';
                regEl.innerHTML = `
                    <option value="alquilado">Alquilado (Temporario municipal)</option>
                    <option value="concesion_temporal">Concesión temporal municipal</option>
                `;
                regEl.value = cur;
                regEl.disabled = false;
            }
            show('cform-periodo-wrap', true);
            show('cform-venc-wrap', true);
            show('cform-plazo-wrap', true);
            this._recalcCreateVencimiento();
        }
    }

    _recalcCreateVencimiento() {
        if (this._editingConcesionId || !this._formNormativa || !this._formNormativa.permite_renovacion_muni) return;
        const fi = document.getElementById('cform-fecha-inicio')?.value || '';
        const per = parseInt(document.getElementById('cform-periodo-anios')?.value || '', 10);
        const fvEl = document.getElementById('cform-fecha-venc');
        if (!fvEl) return;
        fvEl.value = (fi && Number.isFinite(per) && per > 0) ? this._calcularVencimientoAniosCalendario(fi, per) : '';
    }

    _applyUnitNormativaToCreateForm(norm) {
        this._formNormativa = norm;
        const banner = document.getElementById('cform-normativa-banner');
        const perSel = document.getElementById('cform-periodo-anios');
        const perHint = document.getElementById('cform-periodo-hint');

        if (!banner) return;
        banner.classList.remove('hidden');

        if (!norm || !norm.configurada) {
            banner.innerHTML = `<div class="norm-banner warn">
                <i class="fa-solid fa-triangle-exclamation" style="color:#dc2626;"></i>
                <div>
                    <strong>Alta bloqueada — Sin configuración normativa válida</strong><br>
                    ${this.esc(norm?.mensaje_normativo || 'El grupo o categoría de esta unidad no tiene una configuración normativa activa. El administrador debe resolverla antes de otorgar una concesión ordinaria.')}
                </div>
            </div>`;
            this._updateCreateFormRegimenUI();
            return;
        }

        if (norm.es_cooperativa) {
            banner.innerHTML = `<div class="norm-banner coop">
                <i class="fa-solid fa-handshake" style="color:#0d9488;"></i>
                <div>
                    <strong>Cooperativa — No sujeto a alquiler municipal (${this.esc(norm.grupo_codigo || 'G-28')})</strong><br>
                    La Municipalidad no administra ni otorga concesiones temporarias sobre los nichos del Grupo 28. Esta operación municipal está bloqueada.
                </div>
            </div>`;
            this._updateCreateFormRegimenUI();
            return;
        }

        if (norm.es_perpetua_normativa) {
            banner.innerHTML = `<div class="norm-banner perp">
                <i class="fa-solid fa-infinity" style="color:#10b981;"></i>
                <div>
                    <strong>Régimen Perpetuo automático (${this.esc(this._formatCategoriaShort(norm.categoria_unidad))})</strong><br>
                    ${this.esc(norm.ordenanza_referencia)} · ${this.esc(norm.articulo_referencia)}. No requiere período de alquiler ni fecha de vencimiento.
                </div>
            </div>`;
            this._updateCreateFormRegimenUI();
            return;
        }

        // Nicho sujeto a alquiler temporario municipal
        const periodos = Array.isArray(norm.periodos_autorizados_anios) ? norm.periodos_autorizados_anios : [];
        if (perSel) {
            if (periodos.length === 1) {
                perSel.innerHTML = `<option value="${periodos[0]}">${periodos[0]} años (único período autorizado)</option>`;
                perSel.value = String(periodos[0]);
            } else {
                perSel.innerHTML = `<option value="">Seleccioná período autorizado...</option>` +
                    periodos.map((p) => `<option value="${p}">${p} años</option>`).join('');
            }
        }
        if (perHint) {
            perHint.textContent = periodos.length === 1
                ? `Único período autorizado para ${norm.grupo_nombre || norm.grupo_codigo} (seleccionado automáticamente).`
                : `Opciones exclusivas para ${norm.grupo_nombre || norm.grupo_codigo}: ${this._formatPeriodosAutorizados(periodos)}.`;
        }

        banner.innerHTML = `<div class="norm-banner temp">
            <i class="fa-solid fa-scale-balanced" style="color:#0284c7;"></i>
            <div>
                <strong>${this.esc(norm.ordenanza_referencia)} · ${this.esc(norm.articulo_referencia)} (Vigencia ${this.esc(norm.anio_vigencia)})</strong><br>
                Unidad: <strong>Nicho (${this.esc(norm.grupo_codigo)} — ${this.esc(norm.grupo_nombre)})</strong> · Períodos autorizados: <strong>${this.esc(this._formatPeriodosAutorizados(periodos))}</strong>.
                La fecha de vencimiento se calcula automáticamente en años calendario y no admite períodos libres.
            </div>
        </div>`;

        this._updateCreateFormRegimenUI();
        this._recalcCreateVencimiento();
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
                const isCoop = u.estado_vencimiento_calculado === 'cooperativa_no_municipal';
                const hasVig = u.estado_vencimiento_calculado && u.estado_vencimiento_calculado !== 'sin_concesion_registrada';
                const statusTag = isCoop
                    ? '<span class="tag-status teal" style="font-size:0.7rem;">Cooperativa (G-28)</span>'
                    : `<span class="tag-status ${hasVig ? 'red' : 'green'}" style="font-size:0.7rem;">${hasVig ? 'Ya posee concesión vigente' : 'Sin concesión vigente'}</span>`;
                return `<button type="button" class="unit-pick-item" ${hasVig && !isCoop ? 'disabled' : ''} onclick="concesionesManager.selectUnitForConcesion('${this.esc(u.unidad_id)}')">
                    <div style="display:flex; justify-content:space-between; width:100%; gap:0.5rem; flex-wrap:wrap;">
                        <span><strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong> <code>${this.esc(u.codigo_interno || '')}</code></span>
                        ${statusTag}
                    </div>
                    <div class="padron-cell-sub">${this.esc(u.sector_nombre || 'Sin sector')}${u.grupo_codigo ? ` · ${this.esc(u.grupo_codigo)}` : (u.categoria_normalizada === 'nicho' ? ' · Sin grupo asignado' : '')}</div>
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
            const [uRes, nRes] = await Promise.all([
                window.supabaseGateway.execute(
                    (client) => client
                        .from('unidades_funerarias')
                        .select('id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(id, codigo, nombre)')
                        .eq('id', unidadId)
                        .single(),
                    { requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (client) => client.rpc('obtener_normativa_unidad', { p_unidad_id: unidadId }),
                    { requireAuth: true }
                )
            ]);
            const u = uRes.data;
            if (!u) return;
            const norm = Array.isArray(nRes.data) ? (nRes.data[0] || null) : nRes.data;

            this._formSelectedUnit = u;
            const searchWrap = document.getElementById('cform-unidad-search-wrap');
            if (searchWrap) searchWrap.style.display = 'none';
            if (boxEl) {
                boxEl.innerHTML = `<div class="detail-subcard" style="display:flex; justify-content:space-between; align-items:center; gap:0.5rem;">
                    <div>
                        <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong>
                        <code>${this.esc(u.codigo_interno || '')}</code>
                        <div class="padron-cell-sub">${this.esc(u.sector?.nombre || 'Sin sector')}${u.grupo?.codigo ? ` · ${this.esc(u.grupo.codigo)} (${this.esc(u.grupo.nombre || '')})` : (u.categoria_normalizada === 'nicho' ? ' · Sin grupo asignado' : '')}</div>
                    </div>
                    <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.clearPickedUnit()">Cambiar</button>
                </div>`;
            }

            this._applyUnitNormativaToCreateForm(norm);
        } catch (err) {
            if (boxEl) boxEl.innerHTML = `<div class="text-sm" style="color:#f87171;">${this.esc(window.supabaseGateway.normalizeError(err).message)}</div>`;
        }
    }

    clearPickedUnit() {
        this._formSelectedUnit = null;
        this._formNormativa = null;
        const boxEl = document.getElementById('cform-selected-unit-box');
        if (boxEl) boxEl.innerHTML = '';
        const normBanner = document.getElementById('cform-normativa-banner');
        if (normBanner) { normBanner.classList.add('hidden'); normBanner.innerHTML = ''; }
        const searchWrap = document.getElementById('cform-unidad-search-wrap');
        if (searchWrap) searchWrap.style.display = '';
        const grid = document.getElementById('cform-fields-grid');
        if (grid) grid.style.display = '';
        const btn = document.getElementById('cform-submit-btn');
        if (btn) btn.disabled = false;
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
                const norm = this._formNormativa;
                if (!norm || !norm.configurada) {
                    window.ui?.showNotification('Esta unidad no tiene una configuración normativa activa. El administrador debe resolverla antes de otorgar la concesión.', 'error');
                    return;
                }
                if (norm.es_cooperativa) {
                    window.ui?.showNotification('Cooperativa — No sujeto a alquiler municipal: no se permiten altas municipales sobre el Grupo 28.', 'error');
                    return;
                }

                const isPerp = Boolean(norm.es_perpetua_normativa);
                const regimen = isPerp ? 'perpetuo' : (getVal('cform-regimen') || 'alquilado');
                const periodoAnios = isPerp ? null : (parseInt(getVal('cform-periodo-anios'), 10) || null);

                if (!isPerp) {
                    if (!fechaInicio) {
                        window.ui?.showNotification('La fecha de inicio es obligatoria.', 'error');
                        return;
                    }
                    if (!periodoAnios) {
                        window.ui?.showNotification('Debés seleccionar un período autorizado según el grupo.', 'error');
                        return;
                    }
                }
                const fechaVenc = isPerp ? null : this._calcularVencimientoAniosCalendario(fechaInicio, periodoAnios);

                const rpcRes = await window.supabaseGateway.execute(
                    (client) => client.rpc('crear_concesion_administrativa', {
                        p_unidad_id: this._formSelectedUnit.id,
                        p_regimen_normalizado: regimen,
                        p_fecha_inicio: fechaInicio,
                        p_periodo_anios: periodoAnios,
                        p_fecha_vencimiento: fechaVenc,
                        p_plazo_descripcion: plazo,
                        p_numero_expediente: expediente,
                        p_observaciones: observaciones,
                        p_requiere_revision: reqRev,
                        p_motivo: getVal('cform-motivo') || null,
                        p_idempotency_key: this._formIdempotencyKey || this._generateIdempotencyKey('calta'),
                        p_configuracion_normativa_id: norm.configuracion_normativa_id || null
                    }),
                    { requireAuth: true }
                );
                const info = Array.isArray(rpcRes.data) ? rpcRes.data[0] : rpcRes.data;
                savedConcId = info?.concesion_id || null;
                affectedUnitId = this._formSelectedUnit.id;
                window.ui?.showNotification(
                    info?.ya_registrado ? 'La concesión ya había sido registrada (protección idempotente).' : 'Concesión administrativa registrada conforme a la normativa municipal.',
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
            if (btn && (!this._formNormativa || (this._formNormativa.configurada && !this._formNormativa.es_cooperativa))) {
                btn.disabled = false;
            }
        }
    }

    /* ======================================================================
       RENOVACIÓN NORMATIVA DESDE FECHA EFECTIVA (CON VISTA PREVIA Y CONFIRMACIÓN)
       Fórmula: Nueva fecha vencimiento = Fecha efectiva de renovación + Período autorizado
       ====================================================================== */
    async openRenewModal(concesionId) {
        if (!this.canWrite()) {
            window.ui?.showNotification('Tu rol es de Solo Consulta: no podés renovar concesiones.', 'error');
            return;
        }
        this.bindEvents();
        try {
            const cRes = await window.supabaseGateway.execute(
                (client) => client
                    .from('concesiones_alquileres')
                    .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(id, codigo, nombre))')
                    .eq('id', concesionId)
                    .single(),
                { requireAuth: true }
            );
            const c = cRes.data;
            if (!c) return;

            const [normRes, titRes] = await Promise.all([
                window.supabaseGateway.execute(
                    (client) => client.rpc('obtener_normativa_unidad', { p_unidad_id: c.unidad_id }),
                    { requireAuth: true }
                ),
                window.supabaseGateway.execute(
                    (client) => client
                        .from('unidad_titulares')
                        .select('titular:titulares(nombre_completo, dni_cuit)')
                        .eq('unidad_id', c.unidad_id)
                        .eq('es_vigente', true),
                    { requireAuth: true }
                )
            ]);

            const norm = Array.isArray(normRes.data) ? (normRes.data[0] || null) : normRes.data;
            const titularesList = (titRes.data || [])
                .map((x) => x.titular?.nombre_completo)
                .filter(Boolean);

            if (!c.es_vigente || c.estado_administrativo === 'finalizado') {
                window.ui?.showNotification('Esta concesión está finalizada y no puede renovarse.', 'error');
                return;
            }
            if (norm?.es_cooperativa) {
                window.ui?.showNotification('Cooperativa — No sujeto a alquiler municipal: no corresponden renovaciones municipales para el Grupo 28.', 'warning');
                return;
            }
            if (c.regimen_normalizado === 'perpetuo' || norm?.es_perpetua_normativa) {
                window.ui?.showNotification('Las concesiones y unidades perpetuas no admiten renovaciones periódicas.', 'warning');
                return;
            }

            const hoyAr = this._hoyArgentinaISO();
            const estadoActual = this._computeEstadoLocal(c, hoyAr, Boolean(norm?.es_cooperativa));

            this._renewContext = {
                concesion: c,
                normativa: norm,
                titularesTexto: titularesList.length ? titularesList.join(' · ') : 'Sin titular vigente',
                estadoActual,
                hoyAr,
                idempotencyKey: this._generateIdempotencyKey('crenew')
            };
            this._renewPendingConfirm = null;

            const form = document.getElementById('form-concesion-renovar');
            if (form) form.reset();

            const blockAlert = document.getElementById('crenew-norm-block-alert');
            const newFields = document.getElementById('crenew-new-fields');
            const reviewBtn = document.getElementById('crenew-btn-review');

            if (!norm || !norm.configurada || !norm.permite_renovacion_muni) {
                if (blockAlert) {
                    blockAlert.classList.remove('hidden');
                    blockAlert.innerHTML = `<div class="norm-banner warn">
                        <i class="fa-solid fa-triangle-exclamation" style="color:#dc2626;"></i>
                        <div><strong>Renovación bloqueada:</strong> ${this.esc(norm?.mensaje_normativo || 'Esta unidad no cuenta con una configuración normativa activa para determinar los períodos autorizados.')}</div>
                    </div>`;
                }
                if (newFields) newFields.style.display = 'none';
                if (reviewBtn) reviewBtn.disabled = true;
            } else {
                if (blockAlert) { blockAlert.classList.add('hidden'); blockAlert.innerHTML = ''; }
                if (newFields) newFields.style.display = '';
                if (reviewBtn) reviewBtn.disabled = false;

                // Precargar fecha efectiva con fecha local actual de Argentina
                const fiEl = document.getElementById('crenew-fecha-inicio-nueva');
                if (fiEl) fiEl.value = hoyAr;

                // Períodos autorizados EXCLUSIVAMENTE según el grupo de la unidad
                const periodos = Array.isArray(norm.periodos_autorizados_anios) ? norm.periodos_autorizados_anios : [];
                const perSel = document.getElementById('crenew-periodo-anios');
                const perHint = document.getElementById('crenew-periodo-hint');
                if (perSel) {
                    if (periodos.length === 1) {
                        perSel.innerHTML = `<option value="${periodos[0]}">${periodos[0]} años (único período autorizado para ${this.esc(norm.grupo_codigo)})</option>`;
                        perSel.value = String(periodos[0]);
                    } else {
                        perSel.innerHTML = `<option value="">Seleccioná período autorizado...</option>` +
                            periodos.map((p) => `<option value="${p}">${p} años</option>`).join('');
                        perSel.value = '';
                    }
                }
                if (perHint) {
                    perHint.textContent = periodos.length === 1
                        ? `${norm.grupo_nombre || norm.grupo_codigo}: único período autorizado (${periodos[0]} años).`
                        : `${norm.grupo_nombre || norm.grupo_codigo}: elegí únicamente entre ${this._formatPeriodosAutorizados(periodos)}.`;
                }

                const normRefEl = document.getElementById('crenew-normativa-ref');
                if (normRefEl) {
                    normRefEl.value = `${norm.ordenanza_referencia} · ${norm.articulo_referencia} (Vigencia ${norm.anio_vigencia})`;
                }

                const tipoEl = document.getElementById('crenew-tipo-evento');
                if (tipoEl) tipoEl.value = (!c.fecha_vencimiento || !c.fecha_vencimiento_valida) ? 'regularizacion' : 'renovacion';
                const expEl = document.getElementById('crenew-expediente');
                if (expEl) expEl.value = c.numero_expediente || '';

                this._recalcRenewVencimiento();
            }

            this._resetRenewConfirm();
            this._renderRenewPreview();
            window.ui?.openModal('modal-concesion-renovar');
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        }
    }

    _recalcRenewVencimiento() {
        const fi = document.getElementById('crenew-fecha-inicio-nueva')?.value || '';
        const per = parseInt(document.getElementById('crenew-periodo-anios')?.value || '', 10);
        const fvEl = document.getElementById('crenew-fecha-venc-nueva');
        if (!fvEl) return;
        fvEl.value = (fi && Number.isFinite(per) && per > 0)
            ? this._calcularVencimientoAniosCalendario(fi, per)
            : '';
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
        const norm = ctx.normativa || {};
        const fiNueva = document.getElementById('crenew-fecha-inicio-nueva')?.value || '';
        const perNuevo = parseInt(document.getElementById('crenew-periodo-anios')?.value || '', 10);
        const fvNueva = (fiNueva && Number.isFinite(perNuevo) && perNuevo > 0)
            ? this._calcularVencimientoAniosCalendario(fiNueva, perNuevo)
            : '';

        const grupoStr = u.grupo ? `${u.grupo.codigo} (${u.grupo.nombre || ''})` : 'Sin grupo';

        box.innerHTML = `
            <div class="mov-preview-grid" style="margin-bottom:0.85rem;">
                <div class="mov-preview-card">
                    <div class="mov-preview-label">CONCESIÓN ANTERIOR (SE CONSERVA EN HISTORIAL)</div>
                    <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong> · <code>${this.esc(grupoStr)}</code>
                    <div class="padron-cell-sub"><strong>Titular(es):</strong> ${this.esc(ctx.titularesTexto)}</div>
                    <div class="padron-cell-sub"><strong>Régimen:</strong> ${this.esc(this._formatRegimen(c.regimen_normalizado))} · <strong>Estado actual:</strong> ${this.esc(this._formatEstado(ctx.estadoActual))}</div>
                    <div class="padron-cell-sub"><strong>Inicio anterior:</strong> ${this.esc(c.fecha_inicio ? this._formatDate(c.fecha_inicio) : 'No informado')} · <strong>Venc. anterior:</strong> ${c.fecha_vencimiento ? this.esc(this._formatDate(c.fecha_vencimiento)) : (c.fecha_vencimiento_original ? `Inválido (${this.esc(c.fecha_vencimiento_original)})` : 'Sin fecha')}</div>
                </div>
                <div class="mov-preview-arrow"><i class="fa-solid fa-arrow-right"></i></div>
                <div class="mov-preview-card">
                    <div class="mov-preview-label">NUEVA CONCESIÓN (DESDE FECHA EFECTIVA)</div>
                    <strong>${fvNueva ? `Vence el ${this.esc(this._formatDate(fvNueva))}` : 'Seleccioná período autorizado'}</strong>
                    <div class="padron-cell-sub"><strong>Inicio renovación:</strong> ${fiNueva ? this.esc(this._formatDate(fiNueva)) : '—'} · <strong>Período:</strong> ${Number.isFinite(perNuevo) && perNuevo > 0 ? `${perNuevo} años` : '—'}</div>
                    <div class="padron-cell-sub"><strong>Normativa:</strong> ${this.esc(norm.ordenanza_referencia || 'Ord. N.º 2699/25')} (${this.esc(norm.articulo_referencia || 'Art. 41')})</div>
                    <div class="padron-cell-sub">No modifica titulares, fallecidos ni ocupación física.</div>
                </div>
            </div>
        `;
    }

    prepareRenewConfirmation(event) {
        if (event) event.preventDefault();
        if (!this._renewContext) return;

        const ctx = this._renewContext;
        const c = ctx.concesion;
        const u = c.unidad || {};
        const norm = ctx.normativa;
        if (!norm || !norm.configurada || !norm.permite_renovacion_muni) {
            window.ui?.showNotification('Esta unidad no habilita renovaciones temporarias municipales.', 'error');
            return;
        }

        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const fiNueva = getVal('crenew-fecha-inicio-nueva');
        const perNuevo = parseInt(getVal('crenew-periodo-anios'), 10);
        const tipoEv = getVal('crenew-tipo-evento') || 'renovacion';
        const expediente = getVal('crenew-expediente') || null;
        const motivo = getVal('crenew-motivo') || null;
        const obs = getVal('crenew-observaciones') || null;

        if (!fiNueva) {
            window.ui?.showNotification('Indicá la fecha efectiva de inicio de la renovación.', 'error');
            return;
        }
        const autorizados = Array.isArray(norm.periodos_autorizados_anios) ? norm.periodos_autorizados_anios : [];
        if (!Number.isFinite(perNuevo) || !autorizados.includes(perNuevo)) {
            window.ui?.showNotification(`Debés seleccionar un período autorizado para este grupo (${this._formatPeriodosAutorizados(autorizados)}).`, 'error');
            return;
        }

        const fvNueva = this._calcularVencimientoAniosCalendario(fiNueva, perNuevo);
        const fvInput = document.getElementById('crenew-fecha-venc-nueva');
        if (fvInput) fvInput.value = fvNueva;

        this._renewPendingConfirm = {
            p_concesion_id: c.id,
            p_periodo_anios: perNuevo,
            p_fecha_inicio_nueva: fiNueva,
            p_fecha_tramite: this._hoyArgentinaISO(),
            p_tipo_renovacion: tipoEv,
            p_plazo_descripcion: `${perNuevo} años (${norm.ordenanza_referencia} — ${norm.articulo_referencia})`,
            p_numero_expediente: expediente,
            p_motivo: motivo,
            p_observaciones: obs,
            p_idempotency_key: ctx.idempotencyKey,
            p_fecha_vencimiento_esperada: fvNueva,
            p_configuracion_normativa_id: norm.configuracion_normativa_id
        };

        const grupoStr = u.grupo ? `${u.grupo.codigo} (${u.grupo.nombre || ''})` : 'Sin grupo';
        const box = document.getElementById('crenew-confirm-box');
        if (box) {
            box.classList.remove('hidden');
            box.innerHTML = `
                <div style="font-weight:700; margin-bottom:0.45rem; color:#0284c7;">
                    <i class="fa-solid fa-shield-halved"></i> Vista previa y confirmación obligatoria antes de guardar
                </div>
                <div class="detail-meta-grid" style="font-size:0.83rem;">
                    <div><span>Unidad funeraria:</span> <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong></div>
                    <div><span>Grupo:</span> <strong>${this.esc(grupoStr)}</strong></div>
                    <div style="grid-column:1/-1;"><span>Titular(es):</span> ${this.esc(ctx.titularesTexto)}</div>
                    <div><span>Período anterior:</span> ${this.esc(c.periodo_anios ? `${c.periodo_anios} años` : (c.plazo_descripcion || 'Dato histórico'))}</div>
                    <div><span>Vencimiento anterior:</span> <strong>${c.fecha_vencimiento ? this.esc(this._formatDate(c.fecha_vencimiento)) : 'Sin fecha'}</strong></div>
                    <div><span>Nueva fecha de inicio:</span> <strong>${this.esc(this._formatDate(fiNueva))}</strong></div>
                    <div><span>Nuevo período autorizado:</span> <strong>${perNuevo} años</strong></div>
                    <div><span>Nuevo vencimiento:</span> <strong style="color:#059669;">${this.esc(this._formatDate(fvNueva))}</strong></div>
                    <div><span>Referencia normativa:</span> ${this.esc(norm.ordenanza_referencia)} · ${this.esc(norm.articulo_referencia)} (${this.esc(norm.anio_vigencia)})</div>
                    ${obs ? `<div style="grid-column:1/-1;"><span>Observaciones:</span> ${this.esc(obs)}</div>` : ''}
                </div>
                <div class="text-sm text-muted" style="margin-top:0.5rem;">
                    El período anterior se conservará íntegramente en el historial administrativo con auditoría automática. No se modificarán titulares, fallecidos ni ocupaciones físicas.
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
                info?.ya_registrado
                    ? 'La renovación ya había sido registrada (protección anti-duplicado).'
                    : `Renovación registrada (${payload.p_periodo_anios} años · nuevo vencimiento ${this._formatDate(payload.p_fecha_vencimiento_esperada)}).`,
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
            const cRes = await window.supabaseGateway.execute(
                (client) => client
                    .from('concesiones_alquileres')
                    .select('*, unidad:unidades_funerarias(id, numero_original, codigo_interno, categoria_normalizada, sector:sectores(nombre), grupo:grupos_galerias(codigo, nombre))')
                    .eq('id', concesionId)
                    .single(),
                { requireAuth: true }
            );
            const c = cRes.data;
            if (!c) return;

            const nRes = await window.supabaseGateway.execute(
                (client) => client.rpc('obtener_normativa_unidad', { p_unidad_id: c.unidad_id }),
                { requireAuth: true }
            );
            const norm = Array.isArray(nRes.data) ? (nRes.data[0] || null) : nRes.data;

            this._adminOpContext = {
                mode,
                concesion: c,
                normativa: norm,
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
                    <strong>${this.esc(this._formatCategoriaShort(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}</strong>
                    <code>${this.esc(u.codigo_interno || '')}</code> · ${this.esc(u.sector?.nombre || 'Sin sector')}${u.grupo?.codigo ? ` · ${this.esc(u.grupo.codigo)}` : ''}
                    <div class="padron-cell-sub" style="margin-top:4px;">
                        Régimen actual: <strong>${this.esc(this._formatRegimen(c.regimen_normalizado))}</strong> ·
                        Vencimiento actual: <strong>${c.fecha_vencimiento ? this.esc(this._formatDate(c.fecha_vencimiento)) : 'Sin fecha'}</strong>
                    </div>
                `;
            }

            // Poblar selector de períodos si es cambio de régimen en nicho temporario
            const perSel = document.getElementById('cadm-periodo-anios');
            const periodos = Array.isArray(norm?.periodos_autorizados_anios) ? norm.periodos_autorizados_anios : [];
            if (perSel) {
                perSel.innerHTML = periodos.length
                    ? periodos.map((p) => `<option value="${p}">${p} años (${this.esc(norm.ordenanza_referencia)})</option>`).join('')
                    : '<option value="">Sin períodos configurados</option>';
            }

            const bannerEl = document.getElementById('cadm-normativa-banner');
            if (bannerEl) {
                if (mode === 'cambio_regimen' && norm) {
                    bannerEl.classList.remove('hidden');
                    bannerEl.innerHTML = `<div class="norm-banner ${norm.es_cooperativa ? 'coop' : (norm.es_perpetua_normativa ? 'perp' : 'temp')}">
                        <i class="fa-solid fa-scale-balanced"></i>
                        <div><strong>Encuadre normativo:</strong> ${this.esc(norm.etiqueta_publica || 'Sin configuración')}${periodos.length ? ` · Períodos autorizados: ${this.esc(this._formatPeriodosAutorizados(periodos))}` : ''}</div>
                    </div>`;
                } else {
                    bannerEl.classList.add('hidden');
                    bannerEl.innerHTML = '';
                }
            }

            const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
            const hoyAr = this._hoyArgentinaISO();
            setVal('cadm-regimen', c.regimen_normalizado);
            setVal('cadm-fecha-inicio', c.fecha_inicio ? String(c.fecha_inicio).slice(0, 10) : hoyAr);
            setVal('cadm-fecha-venc', c.fecha_vencimiento ? String(c.fecha_vencimiento).slice(0, 10) : '');
            setVal('cadm-plazo', c.plazo_descripcion || '');
            setVal('cadm-expediente', c.numero_expediente || '');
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

    _recalcAdminOpVencimiento() {
        const ctx = this._adminOpContext;
        if (!ctx || ctx.mode !== 'cambio_regimen') return;
        const regVal = document.getElementById('cadm-regimen')?.value || '';
        const fvEl = document.getElementById('cadm-fecha-venc');
        if (!fvEl) return;
        if (regVal === 'perpetuo') {
            fvEl.value = '';
            return;
        }
        const fi = document.getElementById('cadm-fecha-inicio')?.value || '';
        const per = parseInt(document.getElementById('cadm-periodo-anios')?.value || '', 10);
        if (fi && Number.isFinite(per) && per > 0) {
            fvEl.value = this._calcularVencimientoAniosCalendario(fi, per);
        }
    }

    _updateAdminOpFieldsUI() {
        const ctx = this._adminOpContext;
        if (!ctx) return;
        const m = ctx.mode;
        const show = (id, cond) => { const el = document.getElementById(id); if (el) el.style.display = cond ? '' : 'none'; };

        const regVal = document.getElementById('cadm-regimen')?.value || ctx.concesion.regimen_normalizado;
        const isPerp = regVal === 'perpetuo';
        const isTemp = regVal === 'alquilado' || regVal === 'concesion_temporal';
        const limpiarVenc = Boolean(document.getElementById('cadm-limpiar-venc')?.checked);

        show('cadm-regimen-wrap', m === 'cambio_regimen' || m === 'rectificacion');
        show('cadm-fecha-inicio-wrap', m === 'cambio_regimen' || m === 'rectificacion');
        show('cadm-periodo-wrap', m === 'cambio_regimen' && isTemp);
        show('cadm-fecha-venc-wrap', (m === 'cambio_regimen' || m === 'rectificacion') && !isPerp && !limpiarVenc);
        show('cadm-limpiar-venc-wrap', m === 'rectificacion' && !isPerp);
        show('cadm-plazo-wrap', m === 'cambio_regimen' || m === 'rectificacion');
        show('cadm-fecha-efectiva-wrap', m === 'cambio_regimen' || m === 'finalizacion');
        show('cadm-revision-wrap', m === 'rectificacion');
        show('cadm-finalizacion-alert', m === 'finalizacion');

        const fvEl = document.getElementById('cadm-fecha-venc');
        if (fvEl) {
            fvEl.readOnly = (m === 'cambio_regimen' && isTemp);
        }
        if (m === 'cambio_regimen' && isTemp) {
            this._recalcAdminOpVencimiento();
        }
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

        const { mode, concesion: c, normativa: norm, idempotencyKey } = this._adminOpContext;
        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const motivo = getVal('cadm-motivo');
        if (!motivo || (mode === 'rectificacion' && motivo.length < 8) || motivo.length < 5) {
            window.ui?.showNotification(
                mode === 'rectificacion' ? 'El motivo de rectificación debe tener al menos 8 caracteres.' : 'El motivo administrativo es obligatorio (mínimo 5 caracteres).',
                'error'
            );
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
            const isTemp = regNuevo === 'alquilado' || regNuevo === 'concesion_temporal';
            const fiNueva = getVal('cadm-fecha-inicio') || this._hoyArgentinaISO();
            const perNuevo = isTemp ? (parseInt(getVal('cadm-periodo-anios'), 10) || null) : null;
            if (isTemp && (!perNuevo || !norm?.permite_renovacion_muni)) {
                window.ui?.showNotification('Esta unidad no admite cambio a régimen temporario municipal o falta seleccionar un período autorizado.', 'error');
                return;
            }
            const fvNueva = regNuevo === 'perpetuo' ? null : (isTemp ? this._calcularVencimientoAniosCalendario(fiNueva, perNuevo) : (getVal('cadm-fecha-venc') || null));
            rpcName = 'cambiar_regimen_concesion';
            payload = {
                p_concesion_id: c.id,
                p_nuevo_regimen: regNuevo,
                p_motivo: motivo,
                p_fecha_inicio: fiNueva,
                p_periodo_anios: perNuevo,
                p_fecha_vencimiento: fvNueva,
                p_plazo_descripcion: getVal('cadm-plazo') || null,
                p_numero_expediente: expediente,
                p_observaciones: obs,
                p_fecha_efectiva: getVal('cadm-fecha-efectiva') || null,
                p_idempotency_key: idempotencyKey
            };
            summaryMsg = `Cambio explícito de régimen: ${this._formatRegimen(c.regimen_normalizado)} → ${this._formatRegimen(regNuevo)}${fvNueva ? ` (${perNuevo} años · vencimiento: ${this._formatDate(fvNueva)})` : ' (sin fecha de vencimiento)'}.`;
        } else {
            const regCorr = getVal('cadm-regimen') || null;
            const limpiar = Boolean(document.getElementById('cadm-limpiar-venc')?.checked);
            const fvCorr = (regCorr === 'perpetuo' || limpiar) ? null : (getVal('cadm-fecha-venc') || null);
            rpcName = 'rectificar_concesion_administrativa';
            payload = {
                p_concesion_id: c.id,
                p_motivo: motivo,
                p_regimen_normalizado: regCorr,
                p_fecha_inicio: getVal('cadm-fecha-inicio') || null,
                p_fecha_vencimiento: fvCorr,
                p_limpiar_vencimiento: limpiar,
                p_plazo_descripcion: getVal('cadm-plazo') || null,
                p_numero_expediente: expediente,
                p_requiere_revision: Boolean(document.getElementById('cadm-requiere-revision')?.checked),
                p_observaciones: obs,
                p_idempotency_key: idempotencyKey
            };
            summaryMsg = 'Se registrará un asiento inmutable de rectificación administrativa y se actualizarán los datos corregidos con auditoría completa.';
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
       CONFIGURACIÓN NORMATIVA PERSISTENTE (CONSULTA TODOS / EDICIÓN ADMIN)
       ====================================================================== */
    async openNormativaModal(event = null) {
        if (event) {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            if (typeof event.stopPropagation === 'function') event.stopPropagation();
        }
        if (!window.auth || !window.auth.isLoggedIn) {
            window.ui?.showNotification('Debés iniciar sesión para consultar la Configuración Normativa.', 'warning');
            return;
        }
        this.bindEvents();
        this.cancelNormativaEdit();

        const roleBadge = document.getElementById('norm-role-badge');
        if (roleBadge) {
            roleBadge.textContent = this.isAdmin()
                ? 'Modo Administrador: podés consultar, filtrar, versionar y actualizar períodos autorizados.'
                : 'Modo consulta: solo el Administrador puede modificar configuraciones normativas.';
        }

        if (window.ui && typeof window.ui.openModal === 'function') {
            window.ui.openModal('modal-normativa-admin');
        } else {
            const m = document.getElementById('modal-normativa-admin');
            if (m) {
                m.classList.remove('hidden');
                m.style.setProperty('display', 'flex', 'important');
                m.style.zIndex = '1065';
            }
        }
        await this.loadNormativaTable();
    }

    _normStr(val) {
        return String(val ?? '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .trim();
    }

    clearNormativaFilters() {
        ['norm-filter-search', 'norm-filter-categoria', 'norm-filter-regimen', 'norm-filter-anio'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        this.renderNormativaTable();
    }

    async _fallbackLoadNormativaDirect(incluirHist) {
        // Fallback de solo lectura bajo RLS si PostgREST reportara caché de esquema desactualizada (PGRST202)
        const [cfgRes, grpRes] = await Promise.all([
            window.supabaseGateway.execute(
                (client) => {
                    let q = client
                        .from('configuracion_normativa_concesiones')
                        .select('id, ambito, grupo_id, categoria_unidad, regimen_normativo, periodos_autorizados_anios, etiqueta_publica, ordenanza_referencia, articulo_referencia, anio_vigencia, estado, version, vigente_desde, vigente_hasta, observaciones, updated_at');
                    if (!incluirHist) q = q.eq('estado', 'activa');
                    return q;
                },
                { requireAuth: true }
            ),
            window.supabaseGateway.execute(
                (client) => client.from('grupos_galerias').select('id, codigo, numero_grupo, nombre'),
                { requireAuth: true }
            )
        ]);
        const grpMap = new Map((grpRes.data || []).map((g) => [g.id, g]));
        const rows = (cfgRes.data || []).map((r) => {
            const g = r.grupo_id ? grpMap.get(r.grupo_id) : null;
            return {
                ...r,
                grupo_codigo: g?.codigo || null,
                grupo_nombre: g?.nombre || null,
                _numOrd: g ? (parseInt(String(g.numero_grupo || g.codigo || '').replace(/\D+/g, ''), 10) || 9999) : 99999,
                unidades_en_ambito: null
            };
        });
        rows.sort((a, b) => {
            if ((a.estado === 'activa') !== (b.estado === 'activa')) return a.estado === 'activa' ? -1 : 1;
            if ((a.ambito === 'grupo_nicho') !== (b.ambito === 'grupo_nicho')) return a.ambito === 'grupo_nicho' ? -1 : 1;
            if (a._numOrd !== b._numOrd) return a._numOrd - b._numOrd;
            return String(a.grupo_codigo || a.categoria_unidad || '').localeCompare(String(b.grupo_codigo || b.categoria_unidad || '')) || ((b.version || 0) - (a.version || 0));
        });
        return rows;
    }

    async loadNormativaTable() {
        const container = document.getElementById('norm-table-container');
        const counterEl = document.getElementById('norm-summary-counter');
        if (!container) return;
        const incluirHist = Boolean(document.getElementById('norm-show-history')?.checked);
        container.innerHTML = '<div class="text-center text-muted" style="padding:1.5rem;"><i class="fa-solid fa-spinner fa-spin"></i> Cargando configuración normativa desde PostgreSQL...</div>';
        if (counterEl) counterEl.textContent = 'Consultando reglas normativas...';

        try {
            let rows = [];
            try {
                const res = await window.supabaseGateway.execute(
                    (client) => client.rpc('listar_configuracion_normativa', { p_incluir_historial: incluirHist }),
                    { requireAuth: true }
                );
                rows = Array.isArray(res.data) ? res.data : [];
            } catch (rpcErr) {
                const code = String(rpcErr?.code || '');
                const msg = String(rpcErr?.message || '');
                if (code === 'PGRST202' || msg.includes('schema cache') || msg.includes('Could not find the function')) {
                    rows = await this._fallbackLoadNormativaDirect(incluirHist);
                } else {
                    throw rpcErr;
                }
            }

            this._normativaRows = rows;

            // Poblar selector de año de vigencia dinámicamente
            const anioSel = document.getElementById('norm-filter-anio');
            if (anioSel) {
                const prevAnio = anioSel.value;
                const anios = Array.from(new Set(rows.map((r) => r.anio_vigencia).filter(Boolean))).sort((a, b) => b - a);
                anioSel.innerHTML = '<option value="">Todos los años</option>' +
                    anios.map((a) => `<option value="${this.esc(a)}">${this.esc(a)}</option>`).join('');
                if (prevAnio && anios.map(String).includes(String(prevAnio))) {
                    anioSel.value = prevAnio;
                }
            }

            this.renderNormativaTable();
        } catch (err) {
            const normErr = window.supabaseGateway.normalizeError(err);
            if (counterEl) counterEl.textContent = 'Error de carga';
            container.innerHTML = `
                <div class="detail-error-box" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:0.75rem;">
                    <div>
                        <strong>Error al cargar la configuración normativa:</strong> ${this.esc(normErr.message)}
                        ${normErr.code ? `<div class="text-sm text-muted">Código: <code>${this.esc(normErr.code)}</code></div>` : ''}
                    </div>
                    <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.loadNormativaTable()">
                        <i class="fa-solid fa-rotate-right"></i> Reintentar
                    </button>
                </div>
            `;
        }
    }

    renderNormativaTable() {
        const container = document.getElementById('norm-table-container');
        const counterEl = document.getElementById('norm-summary-counter');
        if (!container) return;

        const allRows = Array.isArray(this._normativaRows) ? this._normativaRows : [];
        const isAdmin = this.isAdmin();

        const qTerm = this._normStr(document.getElementById('norm-filter-search')?.value || '');
        const fCat = document.getElementById('norm-filter-categoria')?.value || '';
        const fReg = document.getElementById('norm-filter-regimen')?.value || '';
        const fAnio = document.getElementById('norm-filter-anio')?.value || '';

        const filtered = allRows.filter((r) => {
            if (fCat && r.categoria_unidad !== fCat) return false;
            if (fReg && r.regimen_normativo !== fReg) return false;
            if (fAnio && String(r.anio_vigencia || '') !== String(fAnio)) return false;
            if (qTerm) {
                const hay = this._normStr([
                    r.grupo_codigo,
                    r.grupo_nombre,
                    this._formatCategoriaShort(r.categoria_unidad),
                    r.categoria_unidad,
                    r.etiqueta_publica,
                    r.ordenanza_referencia,
                    r.articulo_referencia,
                    this._formatPeriodosAutorizados(r.periodos_autorizados_anios),
                    r.observaciones
                ].filter(Boolean).join(' '));
                if (!hay.includes(qTerm)) return false;
            }
            return true;
        });

        const activasCount = allRows.filter((r) => r.estado === 'activa').length;
        if (counterEl) {
            const suffix = filtered.length !== allRows.length
                ? `Mostrando ${filtered.length} de ${allRows.length} reglas (${activasCount} activas)`
                : `${allRows.length} reglas normativas (${activasCount} activas)`;
            counterEl.textContent = suffix;
        }

        if (!allRows.length) {
            container.innerHTML = '<div class="text-center text-muted" style="padding:1.5rem;">No hay configuraciones normativas registradas en la base de datos.</div>';
            return;
        }

        if (!filtered.length) {
            container.innerHTML = `
                <div class="text-center text-muted" style="padding:1.5rem;">
                    No se encontraron reglas normativas que coincidan con los filtros seleccionados.
                    <div style="margin-top:0.5rem;">
                        <button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.clearNormativaFilters()">Limpiar filtros</button>
                    </div>
                </div>
            `;
            return;
        }

        container.innerHTML = `
            <div class="padron-table-wrap">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th>Grupo / Categoría</th>
                            <th>Régimen Normativo</th>
                            <th>Períodos Autorizados</th>
                            <th>Ordenanza</th>
                            <th>Artículo</th>
                            <th>Año</th>
                            <th>Estado</th>
                            <th>Unidades</th>
                            <th>Acciones</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${filtered.map((r) => {
                            const ambitoLbl = r.ambito === 'grupo_nicho'
                                ? `<strong>${this.esc(r.grupo_codigo || '—')}</strong> <span class="text-muted">(${this.esc(r.grupo_nombre || 'Nicho')})</span><div class="padron-cell-sub">Categoría: Nicho</div>`
                                : `<strong>Categoría: ${this.esc(this._formatCategoriaShort(r.categoria_unidad))}</strong><div class="padron-cell-sub">Fuera de alquiler municipal</div>`;
                            const regCls = r.regimen_normativo === 'cooperativa_no_municipal'
                                ? 'teal'
                                : (r.regimen_normativo === 'perpetuo' ? 'green' : 'blue');
                            const estCls = r.estado === 'activa' ? 'green' : 'gray';
                            const unidadesTxt = r.unidades_en_ambito !== null && r.unidades_en_ambito !== undefined
                                ? Number(r.unidades_en_ambito).toLocaleString('es-AR')
                                : '—';
                            const accionesHtml = isAdmin
                                ? (r.estado === 'activa'
                                    ? `<button type="button" class="btn btn-outline btn-sm" onclick="concesionesManager.startEditNormativa('${this.esc(r.id)}')" title="Crear una nueva versión de esta regla (sin retroactividad)">
                                            <i class="fa-solid fa-pen"></i> Editar
                                       </button>`
                                    : '<span class="text-muted text-sm">Histórica</span>')
                                : '<span class="text-muted text-sm">Solo consulta</span>';
                            return `<tr>
                                <td>${ambitoLbl}</td>
                                <td><span class="tag-status ${regCls}">${this.esc(r.etiqueta_publica || this._formatRegimenNormativo(r.regimen_normativo))}</span></td>
                                <td><strong>${this.esc(this._formatPeriodosAutorizados(r.periodos_autorizados_anios))}</strong></td>
                                <td>${this.esc(r.ordenanza_referencia || '—')}</td>
                                <td><span class="text-sm">${this.esc(r.articulo_referencia || '—')}</span></td>
                                <td><strong>${this.esc(r.anio_vigencia || '—')}</strong></td>
                                <td><span class="tag-status ${estCls}">${this.esc(r.estado)} · v${this.esc(r.version)}</span></td>
                                <td>${unidadesTxt}</td>
                                <td>${accionesHtml}</td>
                            </tr>`;
                        }).join('')}
                    </tbody>
                </table>
            </div>
        `;
    }

    startEditNormativa(rowId) {
        if (!this.isAdmin()) return;
        const row = this._normativaRows.find((r) => r.id === rowId);
        if (!row) return;
        this._editingNormativaRow = row;

        const card = document.getElementById('norm-editor-card');
        const title = document.getElementById('norm-editor-title');
        if (title) {
            const targetName = row.ambito === 'grupo_nicho'
                ? `${row.grupo_codigo} (${row.grupo_nombre})`
                : `Categoría ${this._formatCategoriaShort(row.categoria_unidad)}`;
            title.innerHTML = `<i class="fa-solid fa-pen-to-square" style="color:#0284c7;"></i> Nueva versión normativa para ${this.esc(targetName)} (actual: v${this.esc(row.version)})`;
        }
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v ?? ''; };
        setVal('norm-edit-regimen', row.regimen_normativo);
        setVal('norm-edit-periodos', Array.isArray(row.periodos_autorizados_anios) ? row.periodos_autorizados_anios.join(', ') : '');
        setVal('norm-edit-ordenanza', row.ordenanza_referencia || '');
        setVal('norm-edit-articulo', row.articulo_referencia || '');
        setVal('norm-edit-anio', row.anio_vigencia || 2026);
        setVal('norm-edit-etiqueta', row.etiqueta_publica || '');
        setVal('norm-edit-obs', row.observaciones || '');

        this.onNormEditRegimenChange();
        if (card) {
            card.classList.remove('hidden');
            card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
    }

    onNormEditRegimenChange() {
        const reg = document.getElementById('norm-edit-regimen')?.value || 'temporario_municipal';
        const wrap = document.getElementById('norm-edit-periodos-wrap');
        if (wrap) wrap.style.display = reg === 'temporario_municipal' ? '' : 'none';
    }

    cancelNormativaEdit() {
        this._editingNormativaRow = null;
        const card = document.getElementById('norm-editor-card');
        if (card) card.classList.add('hidden');
    }

    async saveNormativaConfig(event) {
        if (event) event.preventDefault();
        if (!this.isAdmin() || !this._editingNormativaRow || this._isSubmitting) return;

        const row = this._editingNormativaRow;
        const getVal = (id) => (document.getElementById(id)?.value || '').trim();
        const regimen = getVal('norm-edit-regimen');
        const periodosRaw = getVal('norm-edit-periodos');
        const periodos = regimen === 'temporario_municipal'
            ? periodosRaw.split(/[,\s;]+/).map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n) && n > 0)
            : [];

        if (regimen === 'temporario_municipal' && !periodos.length) {
            window.ui?.showNotification('Indicá al menos un período autorizado en años (ej. "2, 5" o "10").', 'error');
            return;
        }

        const btn = document.getElementById('norm-edit-submit-btn');
        this._isSubmitting = true;
        if (btn) btn.disabled = true;

        try {
            await window.supabaseGateway.execute(
                (client) => client.rpc('guardar_configuracion_normativa', {
                    p_ambito: row.ambito,
                    p_grupo_id: row.ambito === 'grupo_nicho' ? row.grupo_id : null,
                    p_categoria_unidad: row.categoria_unidad,
                    p_regimen_normativo: regimen,
                    p_periodos_autorizados_anios: periodos,
                    p_ordenanza_referencia: getVal('norm-edit-ordenanza'),
                    p_articulo_referencia: getVal('norm-edit-articulo'),
                    p_anio_vigencia: parseInt(getVal('norm-edit-anio'), 10) || 2026,
                    p_etiqueta_publica: getVal('norm-edit-etiqueta') || null,
                    p_observaciones: getVal('norm-edit-obs') || null
                }),
                { requireAuth: true }
            );
            window.ui?.showNotification('Nueva versión normativa guardada. La versión anterior se conserva en el historial sin afectar concesiones previas.', 'success');
            this.cancelNormativaEdit();
            await this.loadNormativaTable();
            await this._refreshAfterMutation();
        } catch (err) {
            window.ui?.showNotification(window.supabaseGateway.normalizeError(err).message, 'error');
        } finally {
            this._isSubmitting = false;
            if (btn) btn.disabled = false;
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
        if (affectedUnitId && window.padronManager && unitModal && !unitModal.classList.contains('hidden') && window.padronManager.activeDetail?.unidad?.id === affectedUnitId) {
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
