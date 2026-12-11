/* ==========================================================================
   AUTH MANAGER — AUTENTICACIÓN REAL CON SUPABASE AUTH Y ROLES DESDE POSTGRESQL
   ==========================================================================
   - Elimina 100% las credenciales hardcodeadas y contraseñas en localStorage.
   - Purga automáticamente datos administrativos legados en localStorage/IndexedDB.
   - Roles autoritativos ('administrador' | 'operador' | 'consulta') obtenidos
     exclusivamente desde public.usuarios_perfiles bajo RLS en PostgreSQL.
   - Sin registro público de usuarios.
   - Flujo seguro de recuperación y restablecimiento de contraseña.
   ========================================================================== */

class AuthManager {
    constructor() {
        this.session = null;
        this.user = null;
        this.profile = null; // { id, email, nombre_completo, rol, activo }
        this.isLoggedIn = false;
        this.isRecoveryMode = false;
        this.authSubscription = null;
        this.listeners = [];
    }

    /**
     * Elimina claves legadas de versiones anteriores (contraseñas, URLs de Drive y datos en localStorage).
     */
    purgeLegacyClientStorage() {
        const legacyLocalKeys = [
            'cemetery_panteones_v1',
            'cemetery_historial_v1',
            'cemetery_audit_v1',
            'cemetery_historico_data_v1',
            'cemetery_drive_url_panteones',
            'cemetery_drive_url_nicheras',
            'cemetery_drive_url_c1',
            'cemetery_drive_url_c2',
            'cemetery_drive_url_c3',
            'cemetery_auth_username_v1',
            'cemetery_auth_password_v1',
            'cemetery_auth_logged_v1',
            'cemetery_active_user',
            'cemetery_remembered_user',
            'cemetery_remembered_pass'
        ];
        legacyLocalKeys.forEach((k) => {
            try { localStorage.removeItem(k); } catch (_) {}
            try { sessionStorage.removeItem(k); } catch (_) {}
        });

        // Eliminar base IndexedDB legada si existía
        try {
            if (window.indexedDB && typeof window.indexedDB.deleteDatabase === 'function') {
                window.indexedDB.deleteDatabase('CemeteryPhotosDB');
            }
        } catch (_) {}
    }

    onAuthChange(listener) {
        this.listeners.push(listener);
    }

    _emitAuthChange(eventName) {
        this.listeners.forEach((fn) => {
            try { fn(eventName, this.getState()); } catch (_) {}
        });
    }

    getState() {
        return {
            isLoggedIn: this.isLoggedIn,
            user: this.user,
            profile: this.profile,
            role: this.getRole()
        };
    }

    getRole() {
        return this.profile && this.profile.activo ? this.profile.rol : null;
    }

    getRoleLabel() {
        const r = this.getRole();
        if (r === 'administrador') return 'Administrador';
        if (r === 'operador') return 'Operador Municipal';
        if (r === 'consulta') return 'Solo Consulta';
        return 'Sin rol asignado';
    }

    isAdmin() {
        return this.getRole() === 'administrador';
    }

    canWrite() {
        const r = this.getRole();
        return r === 'administrador' || r === 'operador';
    }

    isReadOnly() {
        return this.getRole() === 'consulta';
    }

    canViewAudit() {
        return this.isAdmin();
    }

    canViewInconsistencies() {
        return this.canWrite();
    }

    getCurrentOperator() {
        if (!this.profile) {
            return { nombre: 'No autenticado', role: 'Sin sesión' };
        }
        return {
            id: this.profile.id,
            email: this.profile.email,
            nombre: this.profile.nombre_completo || this.profile.email,
            role: this.getRoleLabel(),
            rolCode: this.profile.rol
        };
    }

    async init() {
        this.purgeLegacyClientStorage();
        this._renderAuthScreenState();

        if (!window.supabaseGateway || !window.supabaseGateway.isReady()) {
            this.setLoginMessage(
                window.supabaseGateway?.initError || 'Configuración de Supabase pendiente.',
                'error'
            );
            return;
        }

        const client = window.supabaseGateway.getClient();

        // Suscribirse a eventos del ciclo de vida de sesión oficial del SDK.
        // IMPORTANTE (Supabase JS v2): NO invocar getSession()/from() sincrónicamente dentro del
        // callback de onAuthStateChange para evitar deadlocks en NavigatorLockManager; diferir con setTimeout(0).
        const { data: subData } = client.auth.onAuthStateChange((event, session) => {
            if (event === 'INITIAL_SESSION') {
                // La restauración inicial se realiza de forma determinística con getSession() abajo.
                return;
            }
            if (event === 'PASSWORD_RECOVERY') {
                this.isRecoveryMode = true;
                this.session = session;
                this.user = session?.user || null;
                setTimeout(() => this.showSetNewPasswordModal(), 0);
                return;
            }
            if (event === 'SIGNED_OUT' || !session) {
                this._clearSessionState();
                this._renderAuthScreenState();
                this._emitAuthChange('SIGNED_OUT');
                return;
            }
            if (event === 'TOKEN_REFRESHED') {
                this.session = session;
                this.user = session.user || this.user;
                return;
            }
            if (event === 'SIGNED_IN') {
                if (this.isLoggedIn && this.user && this.user.id === session.user?.id) {
                    this.session = session;
                    return;
                }
                setTimeout(() => {
                    this._hydrateVerifiedSession(session, event);
                }, 0);
            }
        });
        this.authSubscription = subData?.subscription || null;

        // Verificar si existe una sesión persistida válida al abrir/recargar la página
        try {
            const { data, error } = await client.auth.getSession();
            if (error) {
                throw error;
            }
            if (data && data.session) {
                await this._hydrateVerifiedSession(data.session, 'RESTORED');
            } else {
                this._clearSessionState();
                this._renderAuthScreenState();
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            this._clearSessionState();
            this._renderAuthScreenState();
            this.setLoginMessage(norm.message, 'error');
        }
    }

    /**
     * Valida la sesión contra PostgreSQL (usuarios_perfiles) para obtener el rol autoritativo.
     */
    async _hydrateVerifiedSession(session, eventName) {
        if (!session || !session.user) {
            this._clearSessionState();
            this._renderAuthScreenState();
            return;
        }

        this.session = session;
        this.user = session.user;

        try {
            const res = await window.supabaseGateway.execute(
                async (client) => {
                    return await client
                        .from('usuarios_perfiles')
                        .select('id, email, nombre_completo, rol, activo')
                        .eq('id', session.user.id)
                        .maybeSingle();
                },
                { dedupeKey: `profile:${session.user.id}`, requireAuth: true }
            );

            const prof = res.data;
            if (!prof || prof.activo !== true) {
                await this._forceRejectInactiveProfile(
                    !prof
                        ? 'Tu cuenta autenticó correctamente pero aún no tiene un perfil asignado en el sistema municipal. Contactá al Administrador.'
                        : 'Tu cuenta se encuentra desactivada. Contactá al Administrador Municipal.'
                );
                return;
            }

            this.profile = prof;
            this.isLoggedIn = true;
            this.setLoginMessage('', 'clear');
            this._renderAuthScreenState();
            this._emitAuthChange(eventName);
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            this._clearSessionState();
            this._renderAuthScreenState();
            this.setLoginMessage(norm.message, 'error');
        }
    }

    async _forceRejectInactiveProfile(reason) {
        try {
            if (window.supabaseGateway.isReady()) {
                await window.supabaseGateway.getClient().auth.signOut();
            }
        } catch (_) {}
        this._clearSessionState();
        this._renderAuthScreenState();
        this.setLoginMessage(reason, 'error');
    }

    _clearSessionState() {
        this.session = null;
        this.user = null;
        this.profile = null;
        this.isLoggedIn = false;
        this.isRecoveryMode = false;
        if (window.storageService) {
            window.storageService.clearCache();
        }
    }

    handleExpiredSession() {
        if (!this.isLoggedIn) return;
        this._clearSessionState();
        if (window.ui && typeof window.ui.closeModals === 'function') {
            window.ui.closeModals();
        }
        this._renderAuthScreenState();
        this.setLoginMessage('Tu sesión venció por seguridad. Iniciá sesión nuevamente para continuar.', 'warning');
        this._emitAuthChange('SESSION_EXPIRED');
    }

    _renderAuthScreenState() {
        const loginScreen = document.getElementById('fullscreen-login-screen');
        const mainNavbar = document.querySelector('.navbar');
        const mainLayout = document.getElementById('main-layout');

        if (this.isLoggedIn && this.profile) {
            if (loginScreen) loginScreen.style.setProperty('display', 'none', 'important');
            if (mainNavbar) mainNavbar.style.setProperty('display', 'flex', 'important');
            if (mainLayout) mainLayout.style.setProperty('display', 'flex', 'important');

            const nameEl = document.getElementById('current-operator-name');
            const roleEl = document.getElementById('current-operator-role');
            const sessionUserEl = document.getElementById('modal-session-user');
            const sessionRoleEl = document.getElementById('modal-session-role');

            if (nameEl) nameEl.textContent = this.profile.nombre_completo || this.profile.email;
            if (roleEl) roleEl.textContent = this.getRoleLabel();
            if (sessionUserEl) sessionUserEl.textContent = `${this.profile.nombre_completo} (${this.profile.email})`;
            if (sessionRoleEl) sessionRoleEl.textContent = this.getRoleLabel();
        } else {
            if (loginScreen) loginScreen.style.setProperty('display', 'flex', 'important');
            if (mainNavbar) mainNavbar.style.setProperty('display', 'none', 'important');
            if (mainLayout) mainLayout.style.setProperty('display', 'none', 'important');
        }
    }

    setLoginMessage(msg, type = 'error') {
        const box = document.getElementById('login-feedback-box');
        if (!box) return;
        if (!msg || type === 'clear') {
            box.style.display = 'none';
            box.textContent = '';
            return;
        }
        const palette = {
            error: { bg: 'rgba(239, 68, 68, 0.14)', border: '#ef4444', color: '#fca5a5' },
            warning: { bg: 'rgba(245, 158, 11, 0.14)', border: '#f59e0b', color: '#fcd34d' },
            success: { bg: 'rgba(16, 185, 129, 0.14)', border: '#10b981', color: '#6ee7b7' },
            info: { bg: 'rgba(2, 132, 199, 0.14)', border: '#0284c7', color: '#7dd3fc' }
        }[type] || { bg: 'rgba(239, 68, 68, 0.14)', border: '#ef4444', color: '#fca5a5' };

        box.style.display = 'block';
        box.style.background = palette.bg;
        box.style.border = `1px solid ${palette.border}`;
        box.style.color = palette.color;
        box.textContent = msg;
    }

    async onSystemLoginSubmit(event) {
        if (event) event.preventDefault();
        this.setLoginMessage('', 'clear');

        const emailInput = document.getElementById('login-email');
        const passInput = document.getElementById('login-password');
        const submitBtn = document.getElementById('login-submit-btn');

        const email = (emailInput?.value || '').trim().toLowerCase();
        const password = passInput?.value || '';

        if (!email || !password) {
            this.setLoginMessage('Ingresá tu correo electrónico y contraseña.', 'error');
            return;
        }

        if (!window.supabaseGateway || !window.supabaseGateway.isReady()) {
            this.setLoginMessage(window.supabaseGateway?.initError || 'Supabase no está configurado.', 'error');
            return;
        }

        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.dataset.origHtml = submitBtn.innerHTML;
            submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Verificando credenciales...';
        }

        try {
            const client = window.supabaseGateway.getClient();
            const { data, error } = await client.auth.signInWithPassword({ email, password });
            if (error) {
                throw error;
            }
            if (passInput) passInput.value = '';
            if (data && data.session) {
                await this._hydrateVerifiedSession(data.session, 'SIGNED_IN');
                if (this.isLoggedIn && window.ui && window.ui.showNotification) {
                    window.ui.showNotification(`Sesión iniciada como ${this.profile.nombre_completo} (${this.getRoleLabel()}).`, 'success');
                }
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            this.setLoginMessage(norm.message, 'error');
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                if (submitBtn.dataset.origHtml) {
                    submitBtn.innerHTML = submitBtn.dataset.origHtml;
                }
            }
        }
    }

    togglePasswordVisibility(inputId, btnEl) {
        const input = document.getElementById(inputId);
        if (!input) return;
        const icon = btnEl ? btnEl.querySelector('i') : null;
        if (input.type === 'password') {
            input.type = 'text';
            if (icon) icon.className = 'fa-solid fa-eye-slash';
        } else {
            input.type = 'password';
            if (icon) icon.className = 'fa-solid fa-eye';
        }
    }

    async logout() {
        try {
            if (window.supabaseGateway && window.supabaseGateway.isReady()) {
                await window.supabaseGateway.getClient().auth.signOut();
            }
        } catch (_) {}
        this._clearSessionState();
        this.purgeLegacyClientStorage();
        if (window.ui && window.ui.closeModals) {
            window.ui.closeModals();
        }
        this._renderAuthScreenState();
        this._emitAuthChange('SIGNED_OUT');
        this.setLoginMessage('Cerraste sesión correctamente.', 'info');
    }

    showAuthModal() {
        this._renderAuthScreenState();
        if (window.ui && window.ui.openModal) {
            window.ui.openModal('modal-auth');
        }
    }

    showRecoveryModal() {
        const emailInput = document.getElementById('recovery-email-input');
        const loginEmail = document.getElementById('login-email');
        if (emailInput && loginEmail && loginEmail.value) {
            emailInput.value = loginEmail.value.trim();
        }
        const feedback = document.getElementById('recovery-feedback-box');
        if (feedback) {
            feedback.style.display = 'none';
            feedback.textContent = '';
        }
        if (window.ui && window.ui.openModal) {
            window.ui.openModal('modal-password-recovery');
        }
    }

    async onPasswordRecoverySubmit(event) {
        if (event) event.preventDefault();
        const emailInput = document.getElementById('recovery-email-input');
        const feedback = document.getElementById('recovery-feedback-box');
        const email = (emailInput?.value || '').trim().toLowerCase();

        if (!email) return;

        try {
            const client = window.supabaseGateway.getClient();
            const redirectTo = window.location.origin + window.location.pathname;
            const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo });
            if (error) throw error;

            if (feedback) {
                feedback.style.display = 'block';
                feedback.style.color = '#6ee7b7';
                feedback.textContent = 'Si el correo corresponde a una cuenta habilitada, recibirás un enlace seguro para restablecer tu contraseña.';
            }
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            if (feedback) {
                feedback.style.display = 'block';
                feedback.style.color = '#fca5a5';
                feedback.textContent = norm.message;
            }
        }
    }

    showSetNewPasswordModal() {
        const p1 = document.getElementById('new-password-input');
        const p2 = document.getElementById('new-password-confirm-input');
        if (p1) p1.value = '';
        if (p2) p2.value = '';
        if (window.ui && window.ui.openModal) {
            window.ui.openModal('modal-change-password');
        }
    }

    async onUpdatePasswordSubmit(event) {
        if (event) event.preventDefault();
        const p1 = document.getElementById('new-password-input')?.value || '';
        const p2 = document.getElementById('new-password-confirm-input')?.value || '';

        if (p1.length < 10) {
            window.ui?.showNotification('La nueva contraseña debe tener al menos 10 caracteres.', 'error');
            return;
        }
        if (p1 !== p2) {
            window.ui?.showNotification('Las contraseñas no coinciden.', 'error');
            return;
        }

        try {
            const client = window.supabaseGateway.getClient();
            const { error } = await client.auth.updateUser({ password: p1 });
            if (error) throw error;
            this.isRecoveryMode = false;
            window.ui?.closeModals();
            window.ui?.showNotification('Contraseña actualizada correctamente en Supabase Auth.', 'success');
        } catch (err) {
            const norm = window.supabaseGateway.normalizeError(err);
            window.ui?.showNotification(norm.message, 'error');
        }
    }
}

window.auth = new AuthManager();
