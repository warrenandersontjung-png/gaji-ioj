const ownerLinks = [
  { id: 'overview', label: 'Overview', sectionId: 'overviewSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V5m0 14h16M8 15v-4m4 4V7m4 8v-6m4 6V4"/></svg>' },
  { id: 'table', label: 'Payroll table', sectionId: 'ownerSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v14H4zM4 10h16M9 5v14m6-14v14"/></svg>' },
  { id: 'enter', label: 'Enter payroll', sectionId: 'adminFormSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14m-7-7h14"/></svg>' },
  { id: 'lombok', label: 'Lombok workers', sectionId: 'lombokFormSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V9l8-5 8 5v10M9 19v-6h6v6"/></svg>' },
  { id: 'roster', label: 'Worker roster', sectionId: 'workerRosterSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3"/><path d="M3 19a6 6 0 0 1 12 0m3-11v6m-3-3h6"/></svg>' },
  { id: 'team', label: 'Team', href: 'team.html#team', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3"/><path d="M3 19a6 6 0 0 1 12 0m2-10a3 3 0 0 1 0 6m1 2a5 5 0 0 1 3 4"/></svg>' }
];

const adminLinks = [
  { id: 'enter', label: 'Enter inputs', sectionId: 'adminFormSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14m-7-7h14"/></svg>' },
  { id: 'my-inputs', label: 'My inputs', sectionId: 'adminInputsSection', icon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h12v16H6zM9 8h6m-6 4h6m-6 4h4"/></svg>' }
];

function makeButton(id, label, className, svg) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = id;
  button.className = className;
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
  button.innerHTML = svg;
  return button;
}

export function initializeSidebar({ role, displayName, currentSection }) {
  const isTeamPage = currentSection === 'team';
  const isOwner = role === 'owner';
  const links = isOwner ? ownerLinks : adminLinks;
  const sectionLinks = links.filter((link) => link.sectionId);
  const defaultSection = isTeamPage ? 'team' : isOwner ? 'overview' : 'enter';

  const sidebar = document.createElement('aside');
  sidebar.id = 'portalSidebar';
  sidebar.className = 'portal-sidebar';
  sidebar.setAttribute('aria-label', 'Sidebar');
  sidebar.innerHTML = `
    <div class="portal-sidebar-top">
      <button type="button" id="sidebarCollapseBtn" class="portal-sidebar-collapse" aria-label="Collapse sidebar" aria-expanded="true" aria-controls="portalSidebar" title="Collapse sidebar">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>
      </button>
      <span class="portal-sidebar-brand"><img class="vns-brand-logo" src="vns-logo.png" width="1000" height="314" alt="VNS Payroll Portal" /></span>
      <svg aria-hidden="true" width="0" height="0" class="vns-logo-filters" xmlns="http://www.w3.org/2000/svg"><defs><filter id="vns-logo-dark" color-interpolation-filters="sRGB"><feColorMatrix type="matrix" values="0 0 0 0 1 -1 0 0 0 1 -1 0 0 0 1 0 0 0 1 0"/></filter></defs></svg>
    </div>
    <nav id="portalSidebarNav" class="portal-sidebar-nav" aria-label="Main navigation"></nav>
    <footer class="portal-sidebar-footer">
      <div class="portal-sidebar-user">
        <span class="portal-sidebar-user-label">Signed in as</span>
        <span class="portal-sidebar-role">${isOwner ? 'Owner' : 'Admin'}</span>
      </div>
      <div class="portal-sidebar-actions"></div>
    </footer>
  `;

  const overlay = document.createElement('button');
  overlay.type = 'button';
  overlay.className = 'portal-sidebar-overlay';
  overlay.setAttribute('aria-label', 'Close navigation');
  overlay.setAttribute('aria-hidden', 'true');

  const menuButton = makeButton(
    'sidebarMenuBtn',
    'Open navigation',
    'portal-sidebar-menu',
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>'
  );
  menuButton.setAttribute('aria-expanded', 'false');
  menuButton.setAttribute('aria-controls', 'portalSidebar');

  const nav = sidebar.querySelector('#portalSidebarNav');
  links.forEach((link) => {
    const anchor = document.createElement('a');
    anchor.className = 'portal-nav-link';
    anchor.href = link.href || (isTeamPage ? `payroll.html#${link.id}` : `#${link.id}`);
    anchor.dataset.section = link.id;
    anchor.title = link.label;
    anchor.innerHTML = `${link.icon}<span class="portal-nav-label"></span>`;
    anchor.querySelector('.portal-nav-label').textContent = link.label;
    nav.appendChild(anchor);
  });

  const account = sidebar.querySelector('.portal-sidebar-user');
  const userBadge = document.getElementById('activeUserBadge');
  const themeToggle = document.getElementById('themeToggleBtn');
  const exitButton = document.getElementById('exitSessionBtn');
  const controls = themeToggle?.parentElement;
  const controlGroup = userBadge?.parentElement?.parentElement;
  if (userBadge) {
    userBadge.textContent = displayName || userBadge.textContent.split(' · ')[0] || 'Signed in';
    account.insertBefore(userBadge, account.querySelector('.portal-sidebar-role'));
  }
  if (themeToggle) {
    themeToggle.classList.add('portal-sidebar-theme');
    sidebar.querySelector('.portal-sidebar-actions').appendChild(themeToggle);
  }
  if (exitButton) {
    exitButton.classList.add('portal-sidebar-signout');
    sidebar.querySelector('.portal-sidebar-actions').appendChild(exitButton);
  }
  if (controlGroup && controlGroup !== sidebar && !controlGroup.contains(themeToggle)) controlGroup.remove();
  if (controls && controls !== sidebar && !controls.contains(themeToggle)) controls.remove();

  const pageHeader = document.querySelector('.portal-main > header');
  document.body.prepend(overlay, sidebar);
  (pageHeader || document.body).prepend(menuButton);

  const mobileViewport = window.matchMedia('(max-width: 1023px)');
  const collapseButton = sidebar.querySelector('#sidebarCollapseBtn');
  const setCollapseButtonExpanded = (expanded) => {
    const label = mobileViewport.matches
      ? expanded ? 'Close navigation' : 'Open navigation'
      : expanded ? 'Collapse sidebar' : 'Expand sidebar';
    collapseButton.setAttribute('aria-expanded', String(expanded));
    collapseButton.setAttribute('aria-label', label);
    collapseButton.title = label;
  };
  const resetDesktopCollapse = () => {
    if (!document.body.classList.contains('portal-sidebar-collapsed')) return;
    document.body.classList.remove('portal-sidebar-collapsed');
    setCollapseButtonExpanded(true);
  };
  const setDrawerOpen = (open) => {
    if (open && mobileViewport.matches) resetDesktopCollapse();
    const shouldHideSidebar = mobileViewport.matches && !open;
    if (shouldHideSidebar && sidebar.contains(document.activeElement)) {
      menuButton.focus();
    }
    sidebar.classList.toggle('is-open', open);
    overlay.classList.toggle('is-visible', open);
    overlay.setAttribute('aria-hidden', String(!open));
    menuButton.setAttribute('aria-expanded', String(open));
    sidebar.setAttribute('aria-hidden', String(shouldHideSidebar));
    document.body.classList.toggle('portal-drawer-open', open && mobileViewport.matches);
    if (mobileViewport.matches) setCollapseButtonExpanded(open);
  };
  const closeDrawer = () => setDrawerOpen(false);

  menuButton.addEventListener('click', () => setDrawerOpen(!sidebar.classList.contains('is-open')));
  overlay.addEventListener('click', closeDrawer);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && sidebar.classList.contains('is-open')) {
      closeDrawer();
      menuButton.focus();
    }
  });
  mobileViewport.addEventListener('change', () => {
    if (mobileViewport.matches) resetDesktopCollapse();
    setDrawerOpen(false);
  });
  collapseButton.addEventListener('click', () => {
    if (mobileViewport.matches) {
      closeDrawer();
      menuButton.focus();
      return;
    }
    const collapsed = document.body.classList.toggle('portal-sidebar-collapsed');
    setCollapseButtonExpanded(!collapsed);
  });

  const renderActiveLink = (activeId) => {
    nav.querySelectorAll('.portal-nav-link').forEach((anchor) => {
      const active = anchor.dataset.section === activeId;
      anchor.classList.toggle('is-active', active);
      if (active) anchor.setAttribute('aria-current', 'page');
      else anchor.removeAttribute('aria-current');
    });
  };

  const applyDashboardSection = (sectionId) => {
    const selected = sectionLinks.find((link) => link.id === sectionId) || sectionLinks.find((link) => link.id === defaultSection);
    if (!selected) return;
    const availableSectionIds = new Set(sectionLinks.map((link) => link.sectionId));
    availableSectionIds.forEach((id) => {
      const section = document.getElementById(id);
      if (section) section.classList.toggle('hidden', id !== selected.sectionId);
    });
    renderActiveLink(selected.id);
  };

  const syncDashboardHash = () => {
    if (isTeamPage) {
      if (window.location.hash !== '#team') {
        window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#team`);
      }
      renderActiveLink('team');
      return;
    }
    const requested = window.location.hash.slice(1);
    const selected = sectionLinks.find((link) => link.id === requested);
    const activeId = selected?.id || defaultSection;
    if (!selected) {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}#${defaultSection}`);
    }
    applyDashboardSection(activeId);
  };

  if (isOwner && !isTeamPage) {
    let teamPrefetched = false;
    const prefetchTeamPage = () => {
      if (teamPrefetched) return;
      teamPrefetched = true;
      const hint = document.createElement('link');
      hint.rel = 'prefetch';
      hint.href = 'team.html';
      document.head.appendChild(hint);
    };
    const teamAnchor = nav.querySelector('.portal-nav-link[data-section="team"]');
    teamAnchor?.addEventListener('pointerenter', prefetchTeamPage, { once: true });
    teamAnchor?.addEventListener('focus', prefetchTeamPage, { once: true });
  }

  nav.addEventListener('click', (event) => {
    const anchor = event.target.closest('.portal-nav-link');
    if (!anchor) return;
    closeDrawer();
    if (!isTeamPage && window.location.hash === `#${anchor.dataset.section}`) {
      applyDashboardSection(anchor.dataset.section);
    }
  });
  window.addEventListener('hashchange', syncDashboardHash);
  syncDashboardHash();
}
