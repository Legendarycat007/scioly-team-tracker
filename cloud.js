/* Accounts and shared school workspaces, backed by Supabase.
   - Sign in with email + password. A "school" (workspace) holds one shared copy of the tracker data.
   - The first person creates the school; others join with its 6-letter code.
   - Every change is saved to the cloud a moment later, with a version check so two people editing
     at once never silently overwrite each other. Other open tabs refresh when someone saves.
   - If config.js has no Supabase keys, none of this runs and the app stays local-only. */
(() => {
  const cfg = window.TRACKER_CONFIG || {};
  const enabled = !!(cfg.supabaseUrl && cfg.supabaseAnonKey && window.supabase);
  const WS_KEY = 'scioly-tracker-workspace', OFFLINE_KEY = 'scioly-tracker-offline';
  const C = window.Cloud = { enabled, cacheKey: null, user: null, ws: null, role: null, version: 0, status: 'local', queueSave() {} };
  const acct = document.getElementById('account');
  if (!enabled) { if (acct) acct.remove(); return; }

  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
  const here = location.origin + location.pathname;
  const recovering = /type=recovery/.test(location.hash);      // arrived from a "reset password" email
  let timer = null, saving = false, dirty = false, channel = null, retry = null;

  /* ---------- styles ---------- */
  document.head.insertAdjacentHTML('beforeend', `<style>
    .account { margin-left: auto; display: flex; align-items: center; gap: 8px; }
    .account .chip-btn { display: flex; align-items: center; gap: 8px; padding: 9px 14px; font-size: 14px; }
    .account .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--good); }
    .account .dot.saving { background: var(--warn); } .account .dot.error { background: var(--bad); } .account .dot.local { background: var(--muted); }
    #cloudModal { position: fixed; inset: 0; z-index: 50; background: rgba(15,18,35,.55); backdrop-filter: blur(3px); display: grid; place-items: center; padding: 20px; }
    #cloudModal .box { background: var(--card); border-radius: 20px; box-shadow: 0 20px 60px rgba(0,0,0,.25); width: min(460px, 100%); max-height: 90vh; overflow: auto; padding: 30px 32px; }
    #cloudModal h2 { margin: 0 0 6px; } #cloudModal .sub { color: var(--muted); font-size: 14.5px; margin: 0 0 18px; }
    #cloudModal form { display: grid; gap: 10px; margin: 0; } #cloudModal input { width: 100%; }
    #cloudModal .seg { display: flex; background: var(--soft); border-radius: 12px; padding: 4px; margin-bottom: 16px; }
    #cloudModal .seg button { flex: 1; border: 0; background: transparent; padding: 9px; font-size: 14.5px; }
    #cloudModal .seg button.on { background: var(--card); color: var(--accent); box-shadow: 0 1px 3px rgba(16,24,40,.12); }
    #cloudModal .link { background: none; border: 0; padding: 0; color: var(--accent); font-size: 14px; font-weight: 600; cursor: pointer; }
    #cloudModal .link:hover { background: none; text-decoration: underline; }
    #cloudModal .msg { font-size: 14px; padding: 10px 12px; border-radius: 10px; background: var(--soft); }
    #cloudModal .msg.err { background: var(--bad-soft); color: var(--bad); } #cloudModal .msg.ok { background: var(--good-soft); color: var(--good); }
    #cloudModal .ws-list { display: grid; gap: 8px; margin-bottom: 18px; }
    #cloudModal .ws-list button { text-align: left; display: flex; justify-content: space-between; align-items: center; }
    #cloudModal .code { font: 700 30px ui-monospace, Consolas, monospace; letter-spacing: .18em; text-align: center; padding: 14px; background: var(--accent-soft); color: var(--accent-ink); border-radius: 14px; margin: 6px 0 12px; }
    #cloudModal hr { border: 0; border-top: 1px solid var(--line); margin: 20px 0; }
    #cloudModal ul { padding-left: 18px; margin: 6px 0; font-size: 14.5px; }
    #cloudModal .foot { margin-top: 16px; display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  </style>`);

  /* ---------- modal ---------- */
  function modal(html, closable = true) {
    let m = document.getElementById('cloudModal');
    if (!m) { m = document.createElement('div'); m.id = 'cloudModal'; document.body.appendChild(m); }
    m.innerHTML = `<div class="box">${html}</div>`;
    m.onclick = e => { if (closable && e.target === m) closeModal(); };
    m.querySelector('input')?.focus();
    return m;
  }
  const closeModal = () => document.getElementById('cloudModal')?.remove();
  const msg = (m, text, kind = 'err') => { const el = m.querySelector('.msg-slot'); el.innerHTML = text ? `<div class="msg ${kind}">${esc(text)}</div>` : ''; };
  const busy = (form, on) => form.querySelectorAll('button, input').forEach(x => x.disabled = on);

  /* ---------- account chip in the header ---------- */
  function renderAccount() {
    if (!acct) return;
    if (!C.user) {
      acct.innerHTML = `<span class="small muted">This device only</span><button class="chip-btn primary" data-c="signin">Join / Sign in</button>`;
    } else if (!C.ws) {
      acct.innerHTML = `<button class="chip-btn" data-c="picker">🏫 Choose a school</button>`;
    } else {
      const label = { saved: 'Saved', saving: 'Saving…', error: 'Not saved — retrying' }[C.status] || '';
      acct.innerHTML = `<button class="chip-btn" data-c="share" title="${esc(whoAmI())}"><span class="dot ${C.status}"></span>🏫 ${esc(C.ws.name)}<span class="muted" style="font-weight:500">· ${label}</span></button>`;
    }
  }
  acct.addEventListener('click', e => {
    const a = e.target.closest('[data-c]')?.dataset.c;
    if (a === 'signin') showAuth();
    if (a === 'picker') showPicker();
    if (a === 'share') showShare();
  });
  const setStatus = s => { C.status = s; renderAccount(); };
  const isGuest = () => !!C.user?.is_anonymous;
  const whoAmI = () => isGuest() ? `${C.user.user_metadata?.display_name || 'Guest'} (joined with code)` : C.user?.email || '';

  /* ---------- sign in / create account ---------- */
  function showAuth(mode = 'code', note = '') {
    const seg = `<div class="seg"><button data-m="code" class="${mode === 'code' ? 'on' : ''}">Join with code</button><button data-m="in" class="${mode === 'in' ? 'on' : ''}">Sign in</button><button data-m="up" class="${mode === 'up' ? 'on' : ''}">Create account</button></div>`;
    if (mode === 'code') {
      // no account needed: a guest login that lives in this browser, tied to the school's code
      const m = modal(`
        <h2>Join your school</h2>
        <p class="sub">Got a 6-letter code from your coach? Enter it with your name — no email or password needed.</p>
        ${seg}
        <form>
          <input name="code" placeholder="School code, e.g. 3K9F2A" maxlength="6" autocomplete="off" style="text-transform:uppercase;letter-spacing:.15em" required>
          <input name="name" placeholder="Your name (so your team knows who made changes)" maxlength="60" autocomplete="name" required>
          <div class="msg-slot"></div>
          <button class="primary">Join</button>
        </form>
        <div class="foot"><span class="small muted">Coaches setting up a new school: create an account.</span>
          <button class="link" data-a="offline">Use without an account (this device only)</button></div>`);
      if (note) msg(m, note, 'ok');
      m.querySelectorAll('[data-m]').forEach(b => b.onclick = () => showAuth(b.dataset.m));
      m.querySelector('[data-a=offline]').onclick = () => { localStorage.setItem(OFFLINE_KEY, '1'); closeModal(); renderAccount(); };
      const f = m.querySelector('form');
      f.onsubmit = async e => {
        e.preventDefault(); msg(m, ''); busy(f, true);
        const code = f.code.value.trim().toUpperCase(), name = f.name.value.trim();
        try {
          const { data: s, error: e1 } = await sb.auth.signInAnonymously({ options: { data: { display_name: name } } });
          if (e1) throw e1;
          const { data: ws, error: e2 } = await sb.rpc('join_workspace', { p_code: code, p_name: name });
          if (e2) { await sb.auth.signOut(); throw e2; }       // wrong code: don't leave a stray guest login behind
          C.user = s.user; localStorage.removeItem(OFFLINE_KEY);
          closeModal(); await openWorkspace({ ...ws, role: 'member' }); toast(`Joined ${ws.name} as ${name}`);
        } catch (err) {
          msg(m, /anonymous/i.test(err.message) ? 'Joining with a code isn’t switched on for this site yet — ask your coach.' : err.message);
        } finally { f.isConnected && busy(f, false); }
      };
      return;
    }
    const m = modal(`
      <h2>${mode === 'up' ? 'Create your account' : 'Sign in'}</h2>
      <p class="sub">Your school's teams and results are saved online and shared with your coaches and captains.</p>
      ${seg}
      <form>
        <input type="email" name="email" placeholder="Email" autocomplete="email" required>
        <input type="password" name="password" placeholder="Password${mode === 'up' ? ' (at least 8 characters)' : ''}" autocomplete="${mode === 'up' ? 'new-password' : 'current-password'}" minlength="${mode === 'up' ? 8 : 1}" required>
        <div class="msg-slot"></div>
        <button class="primary">${mode === 'up' ? 'Create account' : 'Sign in'}</button>
      </form>
      <div class="foot">${mode === 'in' ? '<button class="link" data-a="forgot">Forgot password?</button>' : '<span></span>'}
        <button class="link" data-a="offline">Use without an account (this device only)</button></div>`);
    if (note) msg(m, note, 'ok');
    m.querySelectorAll('[data-m]').forEach(b => b.onclick = () => showAuth(b.dataset.m));
    m.querySelector('[data-a=offline]').onclick = () => { localStorage.setItem(OFFLINE_KEY, '1'); closeModal(); renderAccount(); };
    m.querySelector('[data-a=forgot]')?.addEventListener('click', async () => {
      const email = m.querySelector('[name=email]').value.trim();
      if (!email) return msg(m, 'Type your email above first, then click “Forgot password?”.');
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: here });
      msg(m, error ? error.message : 'Check your email for a link to set a new password.', error ? 'err' : 'ok');
    });
    const f = m.querySelector('form');
    f.onsubmit = async e => {
      e.preventDefault(); msg(m, '');
      const email = f.email.value.trim(), password = f.password.value;
      busy(f, true);
      try {
        if (mode === 'up') {
          const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: here } });
          if (error) throw error;
          if (!data.session) return showAuth('in', `Almost done — we sent a confirmation link to ${email}. Click it, then sign in here.`);
          await afterSignIn(data.session.user);
        } else {
          const { data, error } = await sb.auth.signInWithPassword({ email, password });
          if (error) throw error;
          await afterSignIn(data.user);
        }
      } catch (err) { msg(m, err.message || String(err)); }
      finally { f.isConnected && busy(f, false); }
    };
  }

  function showNewPassword() {
    const m = modal(`<h2>Set a new password</h2><p class="sub">Choose a new password for your account.</p>
      <form><input type="password" name="password" placeholder="New password (at least 8 characters)" minlength="8" autocomplete="new-password" required>
      <div class="msg-slot"></div><button class="primary">Save password</button></form>`, false);
    const f = m.querySelector('form');
    f.onsubmit = async e => {
      e.preventDefault(); busy(f, true);
      const { data, error } = await sb.auth.updateUser({ password: f.password.value });
      busy(f, false);
      if (error) return msg(m, error.message);
      toast('Password updated'); await afterSignIn(data.user);
    };
  }

  /* ---------- schools (workspaces) ---------- */
  async function myWorkspaces() {
    const { data, error } = await sb.from('workspace_members').select('role, workspaces(id, name, join_code)').eq('user_id', C.user.id);
    if (error) throw error;
    return data.filter(r => r.workspaces).map(r => ({ ...r.workspaces, role: r.role })).sort((a, b) => a.name.localeCompare(b.name));
  }

  async function afterSignIn(user) {
    C.user = user; localStorage.removeItem(OFFLINE_KEY); renderAccount();
    let list = [];
    try { list = await myWorkspaces(); } catch (e) { toast('Couldn’t load your schools: ' + e.message, true); }
    const last = localStorage.getItem(WS_KEY);
    const pick = list.find(w => w.id === last) || (list.length === 1 ? list[0] : null);
    if (pick) { closeModal(); await openWorkspace(pick); }
    else showPicker(list);
  }

  async function showPicker(list) {
    if (!list) { try { list = await myWorkspaces(); } catch (e) { list = []; } }
    const local = localData();
    const m = modal(`
      <h2>Your school</h2>
      <p class="sub">Signed in as <b>${esc(whoAmI())}</b></p>
      ${list.length ? `<div class="ws-list">${list.map(w => `<button data-ws="${w.id}"><span>🏫 ${esc(w.name)}</span><span class="muted small">${w.role === 'owner' ? 'owner' : 'member'}</span></button>`).join('')}</div><hr>` : ''}
      <h3 style="margin-bottom:8px">Join your school</h3>
      <form data-f="join" style="grid-template-columns:1fr auto"><input name="code" placeholder="6-letter code from your coach" maxlength="6" style="text-transform:uppercase" required><button class="primary">Join</button></form>
      ${isGuest() ? '<p class="small muted" style="margin-top:12px">To set up a new school, sign out and create an account.</p>' : `<hr>
      <h3 style="margin-bottom:8px">Or set up a new school</h3>
      <form data-f="create">
        <input name="name" placeholder="School name, e.g. Lincoln High School" value="${esc(state.school?.name || '')}" maxlength="80" required>
        ${local ? `<label class="small"><input type="checkbox" name="copy" checked>Start with the data already on this device (${local.teams.length} teams, ${new Set(local.results.map(r => r.tournament)).size} tournaments)</label>` : ''}
        <button>Create school</button>
      </form>`}
      <div class="msg-slot" style="margin-top:12px"></div>
      <div class="foot"><span></span><button class="link" data-a="out">Sign out</button></div>`, !!C.ws);
    m.querySelectorAll('[data-ws]').forEach(b => b.onclick = async () => { closeModal(); await openWorkspace(list.find(w => w.id === b.dataset.ws)); });
    m.querySelector('[data-a=out]').onclick = signOut;
    const jf = m.querySelector('[data-f=join]'), cf = m.querySelector('[data-f=create]');
    jf.onsubmit = async e => {
      e.preventDefault(); busy(jf, true);
      const { data, error } = await sb.rpc('join_workspace', { p_code: jf.code.value, p_name: C.user.user_metadata?.display_name || null });
      busy(jf, false);
      if (error) return msg(m, error.message);
      closeModal(); await openWorkspace({ ...data, role: 'member' }); toast(`Joined ${data.name}`);
    };
    if (cf) cf.onsubmit = async e => {
      e.preventDefault(); busy(cf, true);
      const name = cf.name.value.trim();
      const data0 = cf.copy?.checked ? local : EMPTY();
      if (!data0.school?.name) data0.school = { ...(data0.school || {}), name };
      const { data, error } = await sb.rpc('create_workspace', { p_name: name, p_data: data0 });
      busy(cf, false);
      if (error) return msg(m, error.message);
      closeModal(); await openWorkspace({ ...data, role: 'owner' });
      showShare(`${data.name} is ready. Share this code with your coaches and captains so they can join.`);
    };
  }

  // data saved on this device before accounts (local-only mode), if any
  function localData() {
    try { const s = JSON.parse(localStorage.getItem(LS_KEY)); if (s && Array.isArray(s.teams) && (s.teams.length || s.results?.length)) return { ...EMPTY(), ...s }; } catch (e) {}
    return null;
  }

  async function openWorkspace(ws) {
    const { data, error } = await sb.from('workspace_data').select('data, version').eq('workspace_id', ws.id).single();
    if (error) { toast('Couldn’t open that school: ' + error.message, true); return showPicker(); }
    C.ws = ws; C.role = ws.role; C.version = data.version; C.cacheKey = LS_KEY + ':' + ws.id;
    localStorage.setItem(WS_KEY, ws.id);
    useData(data.data);
    setStatus('saved'); subscribe();
  }
  function useData(d) {
    state = normalizeState(d);
    try { localStorage.setItem(C.cacheKey, JSON.stringify(state)); } catch (e) {}
    try { renderAll(); } catch (e) { console.error(e); toast('Some of this school’s data couldn’t be shown: ' + e.message, true); }
  }
  async function refresh(note) {
    const { data, error } = await sb.from('workspace_data').select('data, version').eq('workspace_id', C.ws.id).single();
    if (error || !data) return;
    C.version = data.version; useData(data.data); setStatus('saved');
    if (note) toast(note);
  }
  function subscribe() {
    if (channel) sb.removeChannel(channel);
    channel = sb.channel('ws-' + C.ws.id)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'workspace_data', filter: 'workspace_id=eq.' + C.ws.id },
        p => { if (p.new?.version > C.version && !saving && !dirty) refresh('Updated with changes from another coach'); })
      .subscribe();
  }

  /* ---------- saving ---------- */
  C.queueSave = () => {
    if (!C.ws) return;
    dirty = true; setStatus('saving');
    clearTimeout(timer); timer = setTimeout(flush, 700);
  };
  async function flush() {
    if (!C.ws || saving) return;
    saving = true; dirty = false; clearTimeout(retry);
    const { data, error } = await sb.rpc('save_workspace', { p_ws: C.ws.id, p_data: state, p_version: C.version });
    saving = false;
    if (!error) { C.version = data; if (dirty) return flush(); return setStatus('saved'); }
    if (error.code === '40001' || /conflict/i.test(error.message)) {
      // someone else saved first: take theirs so nobody's work is silently overwritten
      await refresh();
      toast('Another coach saved changes at the same moment — loaded the latest version. Check your last change is still there.', true);
      return;
    }
    dirty = true; setStatus('error');
    retry = setTimeout(flush, 5000);
  }
  addEventListener('beforeunload', e => { if (dirty || saving) { e.preventDefault(); e.returnValue = ''; } });
  addEventListener('online', () => { if (dirty) flush(); });

  /* ---------- share / members / sign out ---------- */
  async function showShare(note = '') {
    if (!C.ws) return showPicker();
    const { data: members } = await sb.from('workspace_members').select('user_id, email, display_name, role').eq('workspace_id', C.ws.id).order('joined_at');
    const owner = C.role === 'owner';
    const m = modal(`
      <h2>🏫 ${esc(C.ws.name)}</h2>
      <p class="sub">Signed in as <b>${esc(whoAmI())}</b></p>
      <div class="msg-slot"></div>
      <div class="small muted">Join code — share it with your coaches and captains:</div>
      <div class="code">${esc(C.ws.join_code)}</div>
      <div class="row" style="gap:8px"><button data-a="copy">Copy code</button>${owner ? '<button data-a="newcode" title="The old code stops working">Make a new code</button>' : ''}</div>
      <hr>
      <div class="small muted">Members (${(members || []).length})</div>
      <ul>${(members || []).map(x => `<li>${esc(x.display_name && x.email ? `${x.display_name} (${x.email})` : x.display_name ? `${x.display_name} · guest` : x.email || 'guest')}${x.role === 'owner' ? ' · <b>owner</b>' : ''}${owner && x.user_id !== C.user.id ? ` <button class="link" data-rm="${x.user_id}">remove</button>` : ''}</li>`).join('')}</ul>
      ${isGuest() ? `<hr><h3 style="margin-bottom:6px">Keep your access</h3>
      <p class="small muted" style="margin:0 0 10px">You joined with the code, so you're only signed in on this browser. Add an email and password to sign in anywhere.</p>
      <form data-f="upgrade"><input type="email" name="email" placeholder="Email" autocomplete="email" required>
        <input type="password" name="password" placeholder="Password (at least 8 characters)" minlength="8" autocomplete="new-password" required>
        <button>Save my account</button></form>` : ''}
      <div class="foot"><button class="link" data-a="switch">Switch school</button><button class="link" data-a="out">Sign out</button></div>`);
    if (note) msg(m, note, 'ok');
    const uf = m.querySelector('[data-f=upgrade]');
    if (uf) uf.onsubmit = async e => {
      e.preventDefault(); busy(uf, true);
      // turn this guest login into a normal account; they stay in the same schools
      const r1 = await sb.auth.updateUser({ email: uf.email.value.trim() });
      const r2 = r1.error ? r1 : await sb.auth.updateUser({ password: uf.password.value });
      busy(uf, false);
      if (r2.error) return msg(m, r2.error.message);
      C.user = r2.data.user; await sb.rpc('sync_my_email');
      if (C.user.is_anonymous) return msg(m, 'Check your email to confirm the address, then you can sign in with it anywhere.', 'ok');
      renderAccount(); showShare('Saved — you can now sign in with your email and password on any device.');
    };
    m.querySelector('[data-a=copy]').onclick = async () => { try { await navigator.clipboard.writeText(C.ws.join_code); toast('Code copied'); } catch (e) { toast('Copy failed — select the code and copy it', true); } };
    m.querySelector('[data-a=newcode]')?.addEventListener('click', async () => {
      if (!confirm('Make a new join code? The old one will stop working.')) return;
      const { data, error } = await sb.rpc('new_join_code', { p_ws: C.ws.id });
      if (error) return msg(m, error.message);
      C.ws.join_code = data; showShare('New code made. The old one no longer works.');
    });
    m.querySelectorAll('[data-rm]').forEach(b => b.onclick = async () => {
      if (!confirm('Remove this person from the school?')) return;
      const { error } = await sb.from('workspace_members').delete().eq('workspace_id', C.ws.id).eq('user_id', b.dataset.rm);
      if (error) return msg(m, error.message);
      showShare('Removed.');
    });
    m.querySelector('[data-a=switch]').onclick = () => showPicker();
    m.querySelector('[data-a=out]').onclick = signOut;
  }

  async function signOut() {
    if (isGuest() && !confirm('You joined with a code and have no password. To get back in after signing out, you’ll need the school code again. Sign out?')) return;
    if (dirty || saving) { await flush(); }
    await sb.auth.signOut();
    if (channel) sb.removeChannel(channel);
    Object.assign(C, { user: null, ws: null, role: null, cacheKey: null, version: 0 });
    localStorage.removeItem(WS_KEY);
    state = localData() || EMPTY(); renderAll();
    setStatus('local'); showAuth();
  }

  /* ---------- start ---------- */
  sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY') setTimeout(showNewPassword, 0); });
  (async () => {
    renderAccount();
    const { data: { session } } = await sb.auth.getSession();
    if (recovering) return;                                    // handled by PASSWORD_RECOVERY
    if (session) await afterSignIn(session.user);
    else if (!localStorage.getItem(OFFLINE_KEY)) showAuth();
  })();
})();
