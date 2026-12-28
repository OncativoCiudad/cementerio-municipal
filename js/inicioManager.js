/* ==========================================================================
   INICIO MANAGER — ETAPA 4.6 (PÁGINA DE INICIO Y BUSCADOR GENERAL UNIFICADO)
   ==========================================================================
   - Pantalla predeterminada tras iniciar sesión (separada del panel técnico
     Estado y Seguridad).
   - Carga indicadores dinámicos en 1 sola consulta PostgreSQL (RLS + fecha AR):
       * Principales: Unidades, Titulares, Fallecidos, Fichas históricas.
       * Atención administrativa: Alquileres vencidos, Próximos a vencer (30 d),
         Nichos sin grupo asignado, Fichas históricas en revisión e
         Inconsistencias administrativas pendientes (solo según permisos RLS).
   - Buscador General Unificado sobre los 4 dominios (Unidades, Titulares,
     Fallecidos y Relevamiento histórico C1/C2/C3):
       * Reutiliza las RPCs PostgreSQL `unaccent` y numeración exacta 4.4.3
         ('1' == '0001', '618B' == '0618B', '158 A' == '0158A') sin falsos
         positivos parciales; admite modo parcial explícito opcional.
       * NO descarga fotografías originales ni miniaturas durante búsquedas.
       * Abre directamente las fichas integrales existentes y conserva texto,
         categoría, resultados y posición al regresar.
       * Manejo de errores aislado: nunca sustituye un error por 0.
   ========================================================================== */

class InicioManager {
    constructor() {
        this.initialized = false;
        this.summary = null;
        this.summaryError = null;
        this._summaryLoading = false;
        this._summaryReqSeq = 0;

        // Estado persistente del Buscador General (se limpia al cerrar sesión)
        this.searchState = {
            term: '',
            category: 'todas', // 'todas' | 'unidades' | 'titulares' | 'fallecidos' | 'historico'
            partial: false,
            hasSearched: false,
            isSearching: false,
            groups: this._emptyGroups()
        };
        this._searchReqSeq = 0;
        this._searchTimer = null;
        this._savedScrollTop = 0;
    }

    _emptyGroups() {
        return {
            unidades: { rows: [], total: null, loading: false, error: null },
            titulares: { rows: [], total: null, loading: false, error: null },
            fallecidos: { rows: [], total: null, loading: false, error: null },
            historico: { rows: [], total: null, loading: false, error: null }
        };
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

    isAdmin() {
        return Boolean(window.auth && window.auth.isAdmin());
    }

    canViewInconsistencies() {
        return Boolean(window.auth && window.auth.canViewInconsistencies());
    }

    _formatCategoria(cat) {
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

    _formatEstadoVencBadge(est, esCoop = false) {
        if (esCoop || est === 'cooperativa_no_municipal') {
            return '<span class="tag-status purple">Cooperativa (G-28)</span>';
        }
        if (est === 'perpetuo') return '<span class="tag-status blue">Perpetua</span>';
        if (est === 'vigente') return '<span class="tag-status green">Vigente</span>';
        if (est === 'proximo_vencer') return '<span class="tag-status yellow">Próxima a vencer</span>';
        if (est === 'vencido') return '<span class="tag-status red">Vencida</span>';
        if (est === 'dato_invalido') return '<span class="tag-status red">Fecha inválida</span>';
        if (est === 'sin_fecha_definida') return '<span class="tag-status gray">Sin fecha inf.</span>';
        return '';
    }

    _isNumericSearchTerm(term) {
        return /^[0-9]{1,5}\s*[A-Za-z]{0,2}$/.test(String(term || '').trim());
    }

    resetOnLogout() {
        clearTimeout(this._searchTimer);
        this.summary = null;
        this.summaryError = null;
        this._summaryLoading = false;
        this._summaryReqSeq++;
        this._searchReqSeq++;
        this._savedScrollTop = 0;

        this.searchState = {
            term: '',
            category: 'todas',
            partial: false,
            hasSearched: false,
            isSearching: false,
            groups: this._emptyGroups()
        };

        const inp = document.getElementById('inicio-search-input');
        if (inp) inp.value = '';
        const cat = document.getElementById('inicio-search-category');
        if (cat) cat.value = 'todas';
        const par = document.getElementById('inicio-search-partial');
        if (par) par.checked = false;

        ['inicio-main-kpis', 'inicio-attention-panel', 'inicio-quick-links', 'inicio-search-results'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        });
        const summaryBar = document.getElementById('inicio-search-summary');
        if (summaryBar) {
            summaryBar.classList.add('hidden');
            summaryBar.innerHTML = '';
        }
        const dateEl = document.getElementById('inicio-fecha-ar');
        if (dateEl) dateEl.textContent = '';
    }

    bindEvents() {
        if (this.initialized) return;
        this.initialized = true;

        const inp = document.getElementById('inicio-search-input');
        if (inp) {
            inp.addEventListener('input', () => {
                const val = inp.value.trim();
                this.searchState.term = val;
                clearTimeout(this._searchTimer);
                if (!val) {
                    this.clearSearch(false);
                    return;
                }
                if (val.length === 1 && !/^[0-9]$/.test(val)) {
                    this._renderSearchHint('Ingresá al menos 2 caracteres (o un número de unidad como 1 o 0001) para buscar.');
                    return;
                }
                this._searchTimer = setTimeout(() => {
                    this.runSearch();
                }, 320);
            });
            inp.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    clearTimeout(this._searchTimer);
                    this.searchState.term = inp.value.trim();
                    this.runSearch();
                } else if (e.key === 'Escape') {
                    if (inp.value) {
                        e.stopPropagation();
                        this.clearSearch(true);
                    }
                }
            });
        }

        const catEl = document.getElementById('inicio-search-category');
        if (catEl) {
            catEl.addEventListener('change', () => {
                this.searchState.category = catEl.value || 'todas';
                if (this.searchState.term) {
                    this.runSearch();
                } else {
                    this._renderSearchResults();
                }
            });
        }

        const parEl = document.getElementById('inicio-search-partial');
        if (parEl) {
            parEl.addEventListener('change', () => {
                this.searchState.partial = Boolean(parEl.checked);
                if (this.searchState.term) {
                    this.runSearch();
                }
            });
        }
    }

    async onTabActivated() {
        if (!window.auth || !window.auth.isLoggedIn) return;
        this.bindEvents();
        this._renderQuickLinks();
        this._syncSearchInputsFromState();

        if (!this.summary && !this._summaryLoading) {
            await this.loadInicioSummary(false);
        } else {
            this._renderMainKpis();
            this._renderAttentionPanel();
        }

        if (this.searchState.hasSearched) {
            this._renderSearchResults();
            if (this._savedScrollTop > 0) {
                const main = document.querySelector('.content-area');
                if (main) main.scrollTop = this._savedScrollTop;
            }
        }
    }

    _syncSearchInputsFromState() {
        const inp = document.getElementById('inicio-search-input');
        if (inp && inp.value !== this.searchState.term) inp.value = this.searchState.term;
        const cat = document.getElementById('inicio-search-category');
        if (cat && cat.value !== this.searchState.category) cat.value = this.searchState.category;
        const par = document.getElementById('inicio-search-partial');
        if (par) par.checked = Boolean(this.searchState.partial);
    }

    /* ======================================================================
       1. INDICADORES PRINCIPALES Y ATENCIÓN ADMINISTRATIVA (RESILIENTE)
       ====================================================================== */
    async loadInicioSummary(force = false) {
        if (!window.auth || !window.auth.isLoggedIn) return;
        if (this._summaryLoading && !force) return;

        const seq = ++this._summaryReqSeq;
        this._summaryLoading = true;
        this.summaryError = null;
        this._renderMainKpis();
        this._renderAttentionPanel();
        this._renderQuickLinks();

        try {
            const res = await window.supabaseGateway.execute(
                (client) => client.rpc('obtener_resumen_inicio_ar', { p_fecha_referencia: null }),
                { dedupeKey: force ? null : 'inicio:resumen_ar', requireAuth: true }
            );
            if (seq !== this._summaryReqSeq) return;

            const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
            if (!row) {
                throw new Error('La consulta de resumen de Inicio no devolvió datos.');
            }
            this.summary = row;
            this.summaryError = null;
            this._syncSidebarAndHeaderCounters(row);

            const dateEl = document.getElementById('inicio-fecha-ar');
            if (dateEl && row.fecha_referencia_ar) {
                const parts = String(row.fecha_referencia_ar).split('-');
                const fmtDate = parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : row.fecha_referencia_ar;
                dateEl.textContent = `Fecha de referencia (Argentina): ${fmtDate}`;
            }
        } catch (err) {
            if (seq !== this._summaryReqSeq) return;
            const norm = window.supabaseGateway ? window.supabaseGateway.normalizeError(err) : { message: String(err?.message || err) };
            this.summaryError = norm.message || 'Error al consultar los indicadores en PostgreSQL.';
        } finally {
            if (seq === this._summaryReqSeq) {
                this._summaryLoading = false;
                this._renderMainKpis();
                this._renderAttentionPanel();
            }
        }
    }

    _syncSidebarAndHeaderCounters(s) {
        const setTxt = (id, val) => {
            const el = document.getElementById(id);
            if (el && val !== null && val !== undefined) el.textContent = Number(val).toLocaleString('es-AR');
        };
        setTxt('badge-padron-count', s.total_unidades);
        setTxt('badge-fallecidos-count', s.total_fallecidos);
        setTxt('badge-concesiones-count', s.total_concesiones);
        setTxt('badge-historico-count', s.total_fichas_historicas);
        if (s.puede_ver_inconsistencias && s.inconsistencias_pendientes_total !== null && s.inconsistencias_pendientes_total !== undefined) {
            setTxt('badge-inconsistencias-count', s.inconsistencias_pendientes_total);
        }
        setTxt('stat-unidades', s.total_unidades);
        setTxt('stat-fotos', s.total_fotografias_activas);
    }

    _renderMainKpis() {
        const box = document.getElementById('inicio-main-kpis');
        if (!box) return;

        if (this._summaryLoading && !this.summary) {
            box.innerHTML = `<div class="inicio-state-box">
                <i class="fa-solid fa-spinner fa-spin"></i> Consultando indicadores principales en PostgreSQL...
            </div>`;
            return;
        }

        if (this.summaryError && !this.summary) {
            box.innerHTML = `<div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> No se pudieron cargar los indicadores principales: ${this.esc(this.summaryError)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.loadInicioSummary(true)">
                    <i class="fa-solid fa-rotate"></i> Reintentar
                </button>
            </div>`;
            return;
        }

        const s = this.summary;
        if (!s) return;

        const errBanner = this.summaryError
            ? `<div class="detail-error-box" style="margin-bottom:0.75rem;">
                    <span><i class="fa-solid fa-triangle-exclamation"></i> Error al actualizar: ${this.esc(this.summaryError)} (mostrando último dato verificado)</span>
                    <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.loadInicioSummary(true)">Reintentar</button>
               </div>`
            : '';

        box.innerHTML = `
            ${errBanner}
            <div class="inicio-kpi-grid">
                <button type="button" class="inicio-kpi-card" id="inicio-kpi-unidades" style="--kpi-accent:#0284c7;" onclick="inicioManager.openModuleClean('panteones')">
                    <div class="inicio-kpi-top">
                        <span class="inicio-kpi-label">Unidades Funerarias</span>
                        <i class="fa-solid fa-monument" style="color:#0284c7;"></i>
                    </div>
                    <div class="inicio-kpi-val">${this.fmtInt(s.total_unidades)}</div>
                    <div class="inicio-kpi-foot">Abrir Panteones y Nichos →</div>
                </button>

                <button type="button" class="inicio-kpi-card" id="inicio-kpi-titulares" style="--kpi-accent:#0d9488;" onclick="inicioManager.openModuleClean('titulares')">
                    <div class="inicio-kpi-top">
                        <span class="inicio-kpi-label">Titulares Registrados</span>
                        <i class="fa-solid fa-users" style="color:#0d9488;"></i>
                    </div>
                    <div class="inicio-kpi-val">${this.fmtInt(s.total_titulares)}</div>
                    <div class="inicio-kpi-foot">Consultar titulares en Padrón →</div>
                </button>

                <button type="button" class="inicio-kpi-card" id="inicio-kpi-fallecidos" style="--kpi-accent:#6366f1;" onclick="inicioManager.openModuleClean('cuerpos')">
                    <div class="inicio-kpi-top">
                        <span class="inicio-kpi-label">Fallecidos Registrados</span>
                        <i class="fa-solid fa-box-archive" style="color:#6366f1;"></i>
                    </div>
                    <div class="inicio-kpi-val">${this.fmtInt(s.total_fallecidos)}</div>
                    <div class="inicio-kpi-foot">Abrir Gestión de Restos →</div>
                </button>

                <button type="button" class="inicio-kpi-card" id="inicio-kpi-historico" style="--kpi-accent:#8b5cf6;" onclick="inicioManager.openModuleClean('historico')">
                    <div class="inicio-kpi-top">
                        <span class="inicio-kpi-label">Fichas Históricas (C1–C3)</span>
                        <i class="fa-solid fa-landmark-dome" style="color:#8b5cf6;"></i>
                    </div>
                    <div class="inicio-kpi-val">${this.fmtInt(s.total_fichas_historicas)}</div>
                    <div class="inicio-kpi-foot">${this.fmtInt(s.total_fotografias_activas)} fotografías privadas →</div>
                </button>
            </div>
        `;
    }

    _renderAttentionPanel() {
        const box = document.getElementById('inicio-attention-panel');
        if (!box) return;

        if (this._summaryLoading && !this.summary) {
            box.innerHTML = `<div class="inicio-state-box">
                <i class="fa-solid fa-spinner fa-spin"></i> Calculando alertas operativas según fecha local de Argentina...
            </div>`;
            return;
        }

        if (this.summaryError && !this.summary) {
            box.innerHTML = `<div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> No se pudo obtener el resumen de atención administrativa: ${this.esc(this.summaryError)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.loadInicioSummary(true)">
                    <i class="fa-solid fa-rotate"></i> Reintentar
                </button>
            </div>`;
            return;
        }

        const s = this.summary;
        if (!s) return;

        const showInc = Boolean(s.puede_ver_inconsistencias) && s.inconsistencias_pendientes_total !== null;

        const incCardHtml = showInc
            ? `
                <button type="button" class="inicio-attn-card" id="inicio-attn-inconsistencias" style="--attn-accent:#f59e0b;" onclick="inicioManager.openAttentionTarget('inconsistencias')">
                    <div class="inicio-attn-head">
                        <span class="inicio-attn-title"><i class="fa-solid fa-list-check" style="color:#f59e0b;"></i> Inconsistencias administrativas pendientes</span>
                        <span class="inicio-attn-val" style="color:#f59e0b;">${this.fmtInt(s.inconsistencias_pendientes_total)}</span>
                    </div>
                    <div class="inicio-attn-sub">${this.fmtInt(s.inconsistencias_pendientes_padron)} del padrón (${this.fmtInt(s.unidades_con_inconsistencias_activas)} unidades distintas) + ${this.fmtInt(s.fichas_historicas_revision)} históricas. Abrir panel →</div>
                </button>
            `
            : '';

        box.innerHTML = `
            <div class="inicio-attn-grid">
                <button type="button" class="inicio-attn-card" id="inicio-attn-vencidos" style="--attn-accent:#ef4444;" onclick="inicioManager.openAttentionTarget('vencidos')">
                    <div class="inicio-attn-head">
                        <span class="inicio-attn-title"><i class="fa-solid fa-calendar-xmark" style="color:#ef4444;"></i> Alquileres temporarios vencidos</span>
                        <span class="inicio-attn-val" style="color:#ef4444;">${this.fmtInt(s.alquileres_vencidos)}</span>
                    </div>
                    <div class="inicio-attn-sub">Fecha local AR · Excluye concesiones perpetuas y Grupo 28 (Cooperativa). Ver listado →</div>
                </button>

                <button type="button" class="inicio-attn-card" id="inicio-attn-proximos30" style="--attn-accent:#f97316;" onclick="inicioManager.openAttentionTarget('proximos_30d')">
                    <div class="inicio-attn-head">
                        <span class="inicio-attn-title"><i class="fa-solid fa-hourglass-half" style="color:#f97316;"></i> Alquileres próximos a vencer (30 días)</span>
                        <span class="inicio-attn-val" style="color:#f97316;">${this.fmtInt(s.alquileres_proximos_30d)}</span>
                    </div>
                    <div class="inicio-attn-sub">Ventana operativa de los próximos 30 días · Excluye perpetuas y Grupo 28. Ver listado →</div>
                </button>

                <button type="button" class="inicio-attn-card" id="inicio-attn-sin-grupo" style="--attn-accent:#dc2626;" onclick="inicioManager.openAttentionTarget('sin_grupo')">
                    <div class="inicio-attn-head">
                        <span class="inicio-attn-title"><i class="fa-solid fa-layer-group" style="color:#dc2626;"></i> Nichos sin grupo asignado</span>
                        <span class="inicio-attn-val" style="color:#dc2626;">${this.fmtInt(s.nichos_sin_grupo)}</span>
                    </div>
                    <div class="inicio-attn-sub">Requieren asignar su grupo físico para habilitar operaciones ordinarias. Ver nichos →</div>
                </button>

                <button type="button" class="inicio-attn-card" id="inicio-attn-hist-rev" style="--attn-accent:#8b5cf6;" onclick="inicioManager.openAttentionTarget('historico_revision')">
                    <div class="inicio-attn-head">
                        <span class="inicio-attn-title"><i class="fa-solid fa-flag" style="color:#8b5cf6;"></i> Fichas históricas que requieren revisión</span>
                        <span class="inicio-attn-val" style="color:#8b5cf6;">${this.fmtInt(s.fichas_historicas_revision)}</span>
                    </div>
                    <div class="inicio-attn-sub">Sectores C1, C2 y C3 (sin fotografía o contenido SHA-256 en revisión). Ver fichas →</div>
                </button>

                ${incCardHtml}
            </div>
            <p class="text-sm text-muted" style="margin:0.75rem 0 0;">
                <i class="fa-solid fa-circle-info"></i>
                <strong>Aclaración operativa:</strong> los alquileres vencidos y próximos a vencer (30 días) son conjuntos separados y excluyen siempre concesiones perpetuas y Grupo 28.
                Los nichos sin grupo asignado y las fichas históricas en revisión pueden superponerse con las inconsistencias administrativas pendientes${showInc ? ' (se muestran diferenciando registros individuales de entidades afectadas para evitar conteos duplicados)' : ''}.
            </p>
        `;
    }

    _renderQuickLinks() {
        const box = document.getElementById('inicio-quick-links');
        if (!box) return;

        const isAdmin = this.isAdmin();
        const canInc = this.canViewInconsistencies();

        const links = [
            {
                id: 'quick-panteones',
                icon: 'fa-monument',
                color: '#0284c7',
                title: 'Panteones y Nichos',
                desc: 'Padrón general, titulares y fichas integrales',
                action: "inicioManager.openModuleClean('panteones')"
            },
            {
                id: 'quick-cuerpos',
                icon: 'fa-box-archive',
                color: '#6366f1',
                title: 'Gestión de Restos',
                desc: 'Fallecidos, altas, inhumaciones y traslados',
                action: "inicioManager.openModuleClean('cuerpos')"
            },
            {
                id: 'quick-alquileres',
                icon: 'fa-clock',
                color: '#f97316',
                title: 'Alquileres y Vencimientos',
                desc: 'Concesiones, renovaciones y exportación CSV',
                action: "inicioManager.openModuleClean('alquileres')"
            },
            {
                id: 'quick-historico',
                icon: 'fa-landmark-dome',
                color: '#8b5cf6',
                title: 'Relevamiento C1, C2 y C3',
                desc: 'Fichas históricas y fotografías privadas',
                action: "inicioManager.openModuleClean('historico')"
            }
        ];

        if (canInc) {
            links.push({
                id: 'quick-inconsistencias',
                icon: 'fa-list-check',
                color: '#f59e0b',
                title: 'Inconsistencias ETL',
                desc: 'Panel de revisión, seguimiento y resolución auditable',
                action: "inicioManager.openAttentionTarget('inconsistencias')"
            });
        }

        if (isAdmin) {
            links.push({
                id: 'quick-auditoria',
                icon: 'fa-file-shield',
                color: '#10b981',
                title: 'Auditoría y Usuarios',
                desc: 'Registro inmutable de operaciones y roles municipales',
                action: "inicioManager.openModuleClean('auditoria')"
            });
            links.push({
                id: 'quick-normativa',
                icon: 'fa-scale-balanced',
                color: '#0d9488',
                title: 'Configuración Normativa',
                desc: 'Ordenanza N.º 2699/25 Art. 41 (Tarifaria 2026)',
                action: "inicioManager.openNormativaShortcut()"
            });
        }

        links.push({
            id: 'quick-estado',
            icon: 'fa-shield-halved',
            color: '#64748b',
            title: 'Estado y Seguridad',
            desc: 'Sesión verificada, RLS y pruebas técnicas',
            action: "ui.switchTab('conexion')"
        });

        box.innerHTML = `<div class="inicio-quick-grid">
            ${links.map((l) => `
                <button type="button" class="inicio-quick-btn" id="${this.esc(l.id)}" onclick="${l.action}">
                    <span class="inicio-quick-ico" style="color:${l.color};"><i class="fa-solid ${l.icon}"></i></span>
                    <span class="inicio-quick-body">
                        <strong>${this.esc(l.title)}</strong>
                        <small>${this.esc(l.desc)}</small>
                    </span>
                </button>
            `).join('')}
        </div>`;
    }

    /* ======================================================================
       2. NAVEGACIÓN DESDE INDICADORES (LIMPIANDO FILTROS RESIDUALES)
       ====================================================================== */
    openModuleClean(target) {
        this._saveCurrentScroll();
        if (target === 'panteones') {
            window.ui?.switchTab('panteones');
            if (window.padronManager) {
                window.padronManager.bindEvents();
                window.padronManager.clearFilters();
            }
            return;
        }
        if (target === 'titulares') {
            window.ui?.switchTab('panteones');
            if (window.padronManager) {
                window.padronManager.bindEvents();
                window.padronManager.clearFilters();
                const scope = document.getElementById('padron-search-scope');
                if (scope) {
                    scope.value = 'titular';
                    window.padronManager.state.scope = 'titular';
                }
                const inp = document.getElementById('padron-search-input');
                if (inp) inp.focus();
            }
            return;
        }
        if (target === 'cuerpos') {
            window.ui?.switchTab('cuerpos');
            if (window.fallecidosManager) {
                window.fallecidosManager.bindEvents();
                window.fallecidosManager.clearFilters();
            }
            return;
        }
        if (target === 'alquileres') {
            window.ui?.switchTab('alquileres');
            if (window.concesionesManager) {
                window.concesionesManager.bindEvents();
                window.concesionesManager.clearFilters();
            }
            return;
        }
        if (target === 'historico') {
            window.ui?.switchTab('historico');
            if (window.historicoManager) {
                window.historicoManager.bindEvents();
                window.historicoManager.clearFilters();
            }
            return;
        }
        if (target === 'auditoria') {
            if (!this.isAdmin()) {
                window.ui?.showNotification('Acceso restringido: solo el rol Administrador puede acceder a Auditoría y Usuarios.', 'error');
                return;
            }
            window.ui?.switchTab('auditoria');
            if (window.auditoriaUsuariosManager) {
                window.auditoriaUsuariosManager.bindEvents();
                window.auditoriaUsuariosManager.clearAuditFilters();
            }
        }
    }

    async openAttentionTarget(target) {
        this._saveCurrentScroll();
        if (target === 'vencidos' || target === 'proximos_30d' || target === 'sin_grupo') {
            window.ui?.switchTab('alquileres');
            if (window.concesionesManager) {
                window.concesionesManager.bindEvents();
                const preset = target === 'vencidos'
                    ? 'vencido'
                    : (target === 'proximos_30d' ? 'win30' : 'sin_grupo');
                window.concesionesManager.applyQuickPreset(preset);
            }
            return;
        }
        if (target === 'historico_revision') {
            window.ui?.switchTab('historico');
            if (window.historicoManager) {
                window.historicoManager.bindEvents();
                window.historicoManager.applyQuickPreset('revision');
            }
            return;
        }
        if (target === 'inconsistencias') {
            if (!this.canViewInconsistencies()) {
                window.ui?.showNotification('Acceso restringido: requiere rol Operador o Administrador.', 'error');
                return;
            }
            window.ui?.switchTab('inconsistencias');
            if (window.inconsistenciasManager) {
                window.inconsistenciasManager.bindEvents();
                window.inconsistenciasManager.applyQuickPreset('activas');
            }
        }
    }

    async openNormativaShortcut() {
        this._saveCurrentScroll();
        window.ui?.switchTab('alquileres');
        if (window.concesionesManager) {
            window.concesionesManager.bindEvents();
            await window.concesionesManager.openNormativaModal();
        }
    }

    _saveCurrentScroll() {
        const main = document.querySelector('.content-area');
        if (main) this._savedScrollTop = main.scrollTop;
    }

    /* ======================================================================
       3. BUSCADOR GENERAL UNIFICADO (4 DOMINIOS EN POSTGRESQL)
       ====================================================================== */
    clearSearch(focusInput = false) {
        clearTimeout(this._searchTimer);
        this._searchReqSeq++;
        this.searchState.term = '';
        this.searchState.hasSearched = false;
        this.searchState.isSearching = false;
        this.searchState.groups = this._emptyGroups();

        const inp = document.getElementById('inicio-search-input');
        if (inp) {
            inp.value = '';
            if (focusInput) inp.focus();
        }
        const sumEl = document.getElementById('inicio-search-summary');
        if (sumEl) {
            sumEl.classList.add('hidden');
            sumEl.innerHTML = '';
        }
        const resEl = document.getElementById('inicio-search-results');
        if (resEl) resEl.innerHTML = '';
    }

    _renderSearchHint(msg) {
        const resEl = document.getElementById('inicio-search-results');
        const sumEl = document.getElementById('inicio-search-summary');
        if (sumEl) {
            sumEl.classList.add('hidden');
            sumEl.innerHTML = '';
        }
        if (resEl) {
            resEl.innerHTML = `<div class="inicio-state-box text-muted"><i class="fa-solid fa-circle-info"></i> ${this.esc(msg)}</div>`;
        }
    }

    setCategory(cat) {
        const allowed = ['todas', 'unidades', 'titulares', 'fallecidos', 'historico'];
        const nextCat = allowed.includes(cat) ? cat : 'todas';
        this.searchState.category = nextCat;
        const catEl = document.getElementById('inicio-search-category');
        if (catEl) catEl.value = nextCat;

        if (!this.searchState.term) return;

        // Si ya tenemos los conteos y la categoría ya fue consultada con éxito,
        // al cambiar a 'todas' o a una categoría con datos cargados solo re-renderizamos
        // (si falta cargar alguna categoría, ejecutamos la consulta en PostgreSQL).
        const needed = nextCat === 'todas' ? ['unidades', 'titulares', 'fallecidos', 'historico'] : [nextCat];
        const missing = needed.some((k) => this.searchState.groups[k].total === null && !this.searchState.groups[k].error);
        if (missing) {
            this.runSearch();
        } else {
            this._renderSearchResults();
        }
    }

    async runSearch(explicitTerm = null) {
        if (!window.auth || !window.auth.isLoggedIn) return;
        this.bindEvents();

        const inp = document.getElementById('inicio-search-input');
        const catEl = document.getElementById('inicio-search-category');
        const parEl = document.getElementById('inicio-search-partial');

        const rawTerm = explicitTerm !== null ? String(explicitTerm) : (inp ? inp.value : this.searchState.term);
        const term = window.supabaseGateway ? window.supabaseGateway.sanitizeFilterValue(rawTerm) : rawTerm.trim();

        this.searchState.term = term;
        if (inp && explicitTerm !== null) inp.value = term;
        if (catEl) this.searchState.category = catEl.value || 'todas';
        if (parEl) this.searchState.partial = Boolean(parEl.checked);

        if (!term) {
            this.clearSearch(false);
            return;
        }
        if (term.length === 1 && !/^[0-9]$/.test(term)) {
            this._renderSearchHint('Ingresá al menos 2 caracteres (o un número de unidad como 1 o 0001) para buscar.');
            return;
        }

        const reqSeq = ++this._searchReqSeq;
        const isAll = this.searchState.category === 'todas';
        const pageSize = isAll ? 10 : 20;
        const groupsToQuery = isAll ? ['unidades', 'titulares', 'fallecidos', 'historico'] : [this.searchState.category];

        this.searchState.hasSearched = true;
        this.searchState.isSearching = true;
        this.searchState.groups = this._emptyGroups();
        groupsToQuery.forEach((k) => {
            this.searchState.groups[k].loading = true;
        });
        this._renderSearchResults();

        await Promise.allSettled(
            groupsToQuery.map((gKey) => this._fetchGroup(gKey, term, this.searchState.partial, pageSize, 0, reqSeq))
        );

        if (reqSeq !== this._searchReqSeq) return;
        this.searchState.isSearching = false;
        this._renderSearchResults();
    }

    async retryGroup(groupKey) {
        if (!this.searchState.term) return;
        const reqSeq = this._searchReqSeq;
        const pageSize = this.searchState.category === 'todas' ? 10 : 20;
        const g = this.searchState.groups[groupKey];
        if (!g) return;
        g.loading = true;
        g.error = null;
        this._renderSearchResults();
        await this._fetchGroup(groupKey, this.searchState.term, this.searchState.partial, pageSize, 0, reqSeq);
        if (reqSeq !== this._searchReqSeq) return;
        this._renderSearchResults();
    }

    async loadMoreGroup(groupKey) {
        const g = this.searchState.groups[groupKey];
        if (!g || g.loading || g.total === null || g.rows.length >= g.total) return;

        const reqSeq = this._searchReqSeq;
        const pageSize = this.searchState.category === 'todas' ? 10 : 20;
        g.loading = true;
        g.error = null;
        this._renderSearchResults();

        await this._fetchGroup(groupKey, this.searchState.term, this.searchState.partial, pageSize, g.rows.length, reqSeq);
        if (reqSeq !== this._searchReqSeq) return;
        this._renderSearchResults();
    }

    async _fetchGroup(groupKey, term, partial, limit, offset, reqSeq) {
        const gw = window.supabaseGateway;
        const g = this.searchState.groups[groupKey];
        const pKey = partial ? 'par' : 'exa';

        try {
            let res;
            if (groupKey === 'unidades') {
                res = await gw.execute(
                    (client) => client.rpc('buscar_unidades_unaccent', {
                        p_termino: term,
                        p_categoria: null,
                        p_sector_codigo: null,
                        p_grupo_codigo: null,
                        p_estado_vencimiento: null,
                        p_solo_revision: false,
                        p_order_by: 'numero_original',
                        p_ascending: true,
                        p_limit: limit,
                        p_offset: offset,
                        p_busqueda_parcial: Boolean(partial)
                    }),
                    { dedupeKey: `ini:u:${pKey}:${term}:${limit}:${offset}`, requireAuth: true }
                );
            } else if (groupKey === 'titulares') {
                res = await gw.execute(
                    (client) => client.rpc('buscar_titulares_filtrados_unaccent', {
                        p_termino: term,
                        p_categoria: null,
                        p_sector_codigo: null,
                        p_grupo_codigo: null,
                        p_estado_vencimiento: null,
                        p_solo_revision: false,
                        p_limit: limit,
                        p_offset: offset,
                        p_busqueda_parcial: Boolean(partial)
                    }),
                    { dedupeKey: `ini:t:${pKey}:${term}:${limit}:${offset}`, requireAuth: true }
                );
            } else if (groupKey === 'fallecidos') {
                res = await gw.execute(
                    (client) => client.rpc('buscar_padron_fallecidos_unaccent', {
                        p_termino: term,
                        p_sector_codigo: null,
                        p_grupo_codigo: null,
                        p_categoria: null,
                        p_situacion: null,
                        p_solo_revision: false,
                        p_order_by: 'nombre_completo',
                        p_ascending: true,
                        p_limit: limit,
                        p_offset: offset,
                        p_busqueda_parcial: Boolean(partial)
                    }),
                    { dedupeKey: `ini:f:${pKey}:${term}:${limit}:${offset}`, requireAuth: true }
                );
            } else {
                res = await gw.execute(
                    (client) => client.rpc('buscar_relevamiento_historico_unaccent', {
                        p_termino: term,
                        p_sector_codigo: null,
                        p_con_foto: null,
                        p_vinculacion: null,
                        p_solo_revision: false,
                        p_order_by: 'codigo_historico',
                        p_ascending: true,
                        p_limit: limit,
                        p_offset: offset,
                        p_busqueda_parcial: Boolean(partial)
                    }),
                    { dedupeKey: `ini:h:${pKey}:${term}:${limit}:${offset}`, requireAuth: true }
                );
            }

            if (reqSeq !== this._searchReqSeq) return;
            const rows = Array.isArray(res?.data) ? res.data : [];
            g.rows = offset === 0 ? rows : g.rows.concat(rows);
            g.total = rows.length > 0 ? Number(rows[0].total_count || g.rows.length) : (offset === 0 ? 0 : g.total);
            g.error = null;
        } catch (err) {
            if (reqSeq !== this._searchReqSeq) return;
            const norm = gw ? gw.normalizeError(err) : { message: String(err?.message || err) };
            g.error = norm.message || 'Error al consultar PostgreSQL.';
            if (offset === 0) g.total = null;
        } finally {
            if (reqSeq === this._searchReqSeq) {
                g.loading = false;
            }
        }
    }

    _renderSearchResults() {
        const sumEl = document.getElementById('inicio-search-summary');
        const resEl = document.getElementById('inicio-search-results');
        if (!resEl) return;

        const st = this.searchState;
        if (!st.hasSearched || !st.term) {
            if (sumEl) { sumEl.classList.add('hidden'); sumEl.innerHTML = ''; }
            resEl.innerHTML = '';
            return;
        }

        const groups = st.groups;
        const cats = [
            { key: 'unidades', label: 'Unidades', icon: 'fa-monument' },
            { key: 'titulares', label: 'Titulares', icon: 'fa-users' },
            { key: 'fallecidos', label: 'Fallecidos', icon: 'fa-box-archive' },
            { key: 'historico', label: 'Relevamiento Histórico', icon: 'fa-landmark-dome' }
        ];

        const activeKeys = st.category === 'todas' ? cats.map((c) => c.key) : [st.category];
        const anyLoading = activeKeys.some((k) => groups[k].loading);
        const totalSum = cats.reduce((acc, c) => acc + (typeof groups[c.key].total === 'number' ? groups[c.key].total : 0), 0);
        const hasErrors = activeKeys.some((k) => Boolean(groups[k].error));

        // Píldoras de resumen por categoría
        if (sumEl) {
            sumEl.classList.remove('hidden');
            const modeTag = st.partial
                ? '<span class="tag-status yellow" style="margin-left:4px;">Modo parcial</span>'
                : (this._isNumericSearchTerm(st.term)
                    ? '<span class="tag-status blue" style="margin-left:4px;">Búsqueda numérica exacta</span>'
                    : '');

            sumEl.innerHTML = `
                <div class="inicio-search-pills">
                    <button type="button" class="conc-pill-btn ${st.category === 'todas' ? 'active' : ''}" onclick="inicioManager.setCategory('todas')">
                        Todas ${st.category === 'todas' && !anyLoading && !hasErrors ? `<strong>(${this.fmtInt(totalSum)})</strong>` : ''}
                    </button>
                    ${cats.map((c) => {
                        const g = groups[c.key];
                        let badge = '';
                        if (g.loading) badge = '<i class="fa-solid fa-spinner fa-spin"></i>';
                        else if (g.error) badge = '<span style="color:#ef4444;">Error</span>';
                        else if (g.total !== null) badge = `<strong>${this.fmtInt(g.total)}</strong>`;
                        else badge = '<span class="text-muted">·</span>';
                        return `<button type="button" class="conc-pill-btn ${st.category === c.key ? 'active' : ''}" data-search-cat="${c.key}" onclick="inicioManager.setCategory('${c.key}')">
                            <i class="fa-solid ${c.icon}"></i> ${c.label}: ${badge}
                        </button>`;
                    }).join('')}
                    ${modeTag}
                </div>
            `;
        }

        // Estado global "sin resultados" cuando ya terminaron todas las categorías activas sin error
        const allZeroNoError = !anyLoading && !hasErrors && activeKeys.every((k) => groups[k].total === 0);
        if (allZeroNoError) {
            resEl.innerHTML = `<div class="inicio-empty-search">
                <i class="fa-solid fa-magnifying-glass" style="font-size:1.5rem; opacity:0.6;"></i>
                <div><strong>Sin coincidencias para «${this.esc(st.term)}»</strong></div>
                <div class="text-sm text-muted">
                    ${!st.partial && this._isNumericSearchTerm(st.term)
                        ? 'En modo exacto solo se muestran coincidencias con ese número de unidad o código. Si necesitás coincidencias parciales, activá «Búsqueda parcial».'
                        : 'Verificá la ortografía, probá con otro término o cambiá la categoría seleccionada.'}
                </div>
                <div style="display:flex; gap:0.5rem; justify-content:center; flex-wrap:wrap; margin-top:0.5rem;">
                    ${!st.partial ? `<button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.enablePartialAndSearch()">
                        <i class="fa-solid fa-magnifying-glass-plus"></i> Probar búsqueda parcial
                    </button>` : ''}
                    <button type="button" class="btn btn-secondary btn-sm" onclick="inicioManager.clearSearch(true)">Limpiar búsqueda</button>
                </div>
            </div>`;
            return;
        }

        // Renderizar cada bloque activo (ocultando bloques con 0 resultados cuando estamos en 'todas' y otros sí tienen)
        let html = '';
        const showNumericHistNotice = this._isNumericSearchTerm(st.term) && !st.partial;

        activeKeys.forEach((k) => {
            const g = groups[k];
            if (st.category === 'todas' && !g.loading && !g.error && g.total === 0) return;

            if (k === 'unidades') {
                html += this._renderGroupShell('unidades', 'Unidades Funerarias', 'fa-monument', '#0284c7', g,
                    (rows) => rows.map((u) => this._renderUnidadRow(u)).join('')
                );
            } else if (k === 'titulares') {
                html += this._renderGroupShell('titulares', 'Titulares', 'fa-users', '#0d9488', g,
                    (rows) => rows.map((t) => this._renderTitularRow(t)).join('')
                );
            } else if (k === 'fallecidos') {
                html += this._renderGroupShell('fallecidos', 'Fallecidos', 'fa-box-archive', '#6366f1', g,
                    (rows) => rows.map((f) => this._renderFallecidoRow(f)).join('')
                );
            } else if (k === 'historico') {
                const notice = showNumericHistNotice && g.rows.length > 0
                    ? `<div class="inicio-hist-notice"><i class="fa-solid fa-circle-info"></i> Una coincidencia numérica en el Relevamiento Histórico (C1, C2 o C3) <strong>no implica vinculación verificada</strong> con una unidad funeraria del padrón actual.</div>`
                    : '';
                html += this._renderGroupShell('historico', 'Relevamiento Histórico (C1, C2 y C3)', 'fa-landmark-dome', '#8b5cf6', g,
                    (rows) => notice + rows.map((h) => this._renderHistoricoRow(h)).join('')
                );
            }
        });

        resEl.innerHTML = html;
    }

    enablePartialAndSearch() {
        const parEl = document.getElementById('inicio-search-partial');
        if (parEl) parEl.checked = true;
        this.searchState.partial = true;
        this.runSearch();
    }

    _renderGroupShell(key, title, icon, color, g, renderRowsFn) {
        let body = '';
        if (g.loading && g.rows.length === 0) {
            body = `<div class="inicio-state-box"><i class="fa-solid fa-spinner fa-spin"></i> Buscando en ${this.esc(title)}...</div>`;
        } else if (g.error) {
            body = `<div class="detail-error-box">
                <span><i class="fa-solid fa-triangle-exclamation"></i> Error al consultar ${this.esc(title)}: ${this.esc(g.error)}</span>
                <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.retryGroup('${key}')">Reintentar</button>
            </div>`;
        } else if (g.rows.length === 0) {
            body = `<div class="text-sm text-muted" style="padding:0.75rem;">Sin coincidencias en ${this.esc(title)}.</div>`;
        } else {
            const hasMore = g.total !== null && g.rows.length < g.total;
            body = `
                <div class="inicio-result-list">${renderRowsFn(g.rows)}</div>
                ${hasMore ? `<div style="text-align:center; padding-top:0.65rem;">
                    <button type="button" class="btn btn-outline btn-sm" id="inicio-btn-more-${key}" onclick="inicioManager.loadMoreGroup('${key}')" ${g.loading ? 'disabled' : ''}>
                        ${g.loading
                            ? '<i class="fa-solid fa-spinner fa-spin"></i> Cargando...'
                            : `<i class="fa-solid fa-angles-down"></i> Cargar más (${this.fmtInt(g.rows.length)} de ${this.fmtInt(g.total)})`}
                    </button>
                </div>` : ''}
            `;
        }

        const countText = g.error
            ? 'Error'
            : (g.total === null ? '…' : `${this.fmtInt(g.rows.length)} de ${this.fmtInt(g.total)}`);

        return `
            <div class="inicio-result-group" data-result-group="${key}">
                <div class="inicio-result-group-head">
                    <span><i class="fa-solid ${icon}" style="color:${color}; margin-right:6px;"></i> <strong>${this.esc(title)}</strong></span>
                    <small class="text-muted">${countText}</small>
                </div>
                ${body}
            </div>
        `;
    }

    _renderUnidadRow(u) {
        const isCoop = u.grupo_codigo === 'G-28';
        const isSinGrupo = u.categoria_normalizada === 'nicho' && !u.grupo_codigo;
        const ubic = [
            u.sector_nombre || u.sector_codigo,
            u.grupo_codigo ? `${u.grupo_codigo}${isCoop ? ' (Cooperativa)' : ''}` : (isSinGrupo ? 'Sin grupo asignado' : ''),
            u.calle_original ? `Calle ${u.calle_original}` : ''
        ].filter(Boolean).join(' · ');

        return `
            <div class="search-result-row">
                <div>
                    <strong>N° ${this.esc(this.fmtNum(u.numero_original))}</strong>
                    <span class="tag-status gray" style="margin-left:4px;">${this.esc(this._formatCategoria(u.categoria_normalizada))}</span>
                    ${this._formatEstadoVencBadge(u.estado_vencimiento_calculado, isCoop)}
                    ${isSinGrupo ? '<span class="tag-status red" style="margin-left:4px;">Sin grupo</span>' : ''}
                    <div class="padron-cell-sub">
                        <code>${this.esc(u.codigo_interno || '—')}</code>
                        ${ubic ? ` · ${this.esc(ubic)}` : ''}
                        · ${this.fmtInt(u.fallecidos_activos ?? 0)} alojados
                    </div>
                </div>
                <div>
                    <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.openUnitFromSearch('${this.esc(u.unidad_id)}')">
                        <i class="fa-solid fa-eye"></i> Ver Ficha
                    </button>
                </div>
            </div>
        `;
    }

    _renderTitularRow(t) {
        const units = Array.isArray(t.unidades_json) ? t.unidades_json : [];
        const canSensitive = this.canViewInconsistencies(); // Operador o Admin ven contacto completo
        const infoParts = [];
        if (t.dni_cuit) infoParts.push(`DNI/CUIT: ${t.dni_cuit}`);
        if (canSensitive && (t.telefono_principal || t.telefono_original)) {
            infoParts.push(`Tel: ${t.telefono_principal || t.telefono_original}`);
        }
        const unitsHtml = units.length
            ? units.slice(0, 4).map((u) => `
                <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.openUnitFromSearch('${this.esc(u.unidad_id)}')" title="Abrir Ficha Integral de esta unidad">
                    ${this.esc(this._formatCategoria(u.categoria_normalizada))} N° ${this.esc(this.fmtNum(u.numero_original))}${u.grupo_codigo ? ` (${this.esc(u.grupo_codigo)})` : ''}
                </button>
            `).join('') + (units.length > 4 ? `<span class="text-sm text-muted">+${units.length - 4} más</span>` : '')
            : '<span class="text-sm text-muted">Sin unidades vinculadas</span>';

        return `
            <div class="search-result-row">
                <div>
                    <strong>${this.esc(t.nombre_completo || 'Sin nombre')}</strong>
                    ${infoParts.length ? `<div class="padron-cell-sub">${this.esc(infoParts.join(' · '))}</div>` : ''}
                    <div class="padron-cell-sub">${units.length} ${units.length === 1 ? 'unidad relacionada' : 'unidades relacionadas'}</div>
                </div>
                <div style="display:flex; gap:0.35rem; flex-wrap:wrap; justify-content:flex-end; align-items:center;">
                    ${unitsHtml}
                </div>
            </div>
        `;
    }

    _renderFallecidoRow(f) {
        const sitBadge = f.alojado_actualmente
            ? '<span class="tag-status green">Alojado actualmente</span>'
            : (f.ocupacion_id
                ? '<span class="tag-status gray">Registro histórico</span>'
                : '<span class="tag-status yellow">Sin ubicación asignada</span>');
        const unitLabel = f.unidad_id
            ? `${this._formatCategoria(f.unidad_categoria)} N° ${this.fmtNum(f.unidad_numero_original)}${f.grupo_codigo ? ` · ${f.grupo_codigo}` : ''}${f.sector_nombre ? ` · ${f.sector_nombre}` : ''}`
            : 'Sin unidad actual';

        return `
            <div class="search-result-row">
                <div>
                    <strong>${this.esc(f.nombre_completo || f.texto_original_celda || 'Sin nombre')}</strong>
                    ${sitBadge}
                    ${f.dni ? `<span class="tag-status gray" style="margin-left:4px;">DNI ${this.esc(f.dni)}</span>` : ''}
                    <div class="padron-cell-sub">${this.esc(unitLabel)}</div>
                </div>
                <div style="display:flex; gap:0.35rem; flex-wrap:wrap; justify-content:flex-end;">
                    ${f.unidad_id ? `<button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.openUnitFromSearch('${this.esc(f.unidad_id)}')" title="Abrir unidad funeraria">
                        <i class="fa-solid fa-monument"></i> Unidad
                    </button>` : ''}
                    <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.openFallecidoFromSearch('${this.esc(f.fallecido_id)}')">
                        <i class="fa-solid fa-eye"></i> Ver Ficha
                    </button>
                </div>
            </div>
        `;
    }

    _renderHistoricoRow(h) {
        const fotoBadge = h.tiene_foto
            ? `<span class="tag-status green"><i class="fa-solid fa-camera"></i> Con fotografía (${this.fmtInt(h.fotos_count || 1)})</span>`
            : '<span class="tag-status yellow">Sin fotografía</span>';
        const vincBadge = h.unidad_funeraria_id && h.vinculo_unidad_verificado
            ? `<span class="tag-status blue">Vinculada: N° ${this.esc(this.fmtNum(h.unidad_numero_original))}</span>`
            : '<span class="tag-status gray">Pendiente de vinculación</span>';

        return `
            <div class="search-result-row">
                <div>
                    <span class="tag-status purple" style="margin-right:4px;">${this.esc(h.sector_codigo)}</span>
                    <strong>${this.esc(h.id_historico)}</strong>
                    ${fotoBadge}
                    ${vincBadge}
                    <div class="padron-cell-sub">
                        Designación orig.: <strong>${this.esc(h.denominacion_original || '—')}</strong>
                        ${h.familia_titular_historico ? ` · ${this.esc(h.familia_titular_historico)}` : ''}
                        ${h.tipo_estructura_estilo ? ` · ${this.esc(h.tipo_estructura_estilo)}` : ''}
                    </div>
                </div>
                <div>
                    <button type="button" class="btn btn-outline btn-sm" onclick="inicioManager.openHistoricoFromSearch('${this.esc(h.relevamiento_id)}')">
                        <i class="fa-solid fa-eye"></i> Ver Ficha
                    </button>
                </div>
            </div>
        `;
    }

    /* ======================================================================
       4. APERTURA DE FICHAS INTEGRALES PRESERVANDO EL ESTADO DEL BUSCADOR
       ====================================================================== */
    openUnitFromSearch(unidadId) {
        if (!unidadId || !window.padronManager) return;
        this._saveCurrentScroll();
        window.padronManager.bindEvents();
        window.padronManager.openUnitDetail(unidadId);
    }

    openFallecidoFromSearch(fallecidoId) {
        if (!fallecidoId || !window.fallecidosManager) return;
        this._saveCurrentScroll();
        window.fallecidosManager.bindEvents();
        window.fallecidosManager.openFallecidoDetail(fallecidoId);
    }

    openHistoricoFromSearch(relevamientoId) {
        if (!relevamientoId || !window.historicoManager) return;
        this._saveCurrentScroll();
        window.historicoManager.bindEvents();
        window.historicoManager.openHistoricoDetail(relevamientoId);
    }
}

window.inicioManager = new InicioManager();
