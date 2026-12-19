(() => {
  const buttons = [...document.querySelectorAll('[data-result-tab]')];
  if (!buttons.length) return;
  function activate(name) {
    for (const b of buttons) {
      const active = b.dataset.resultTab === name;
      b.setAttribute('aria-pressed', String(active));
      b.classList.toggle('btn-primary', active);
      b.classList.toggle('btn-secondary', !active);
      const panel = document.getElementById(b.getAttribute('aria-controls'));
      if (panel) panel.hidden = !active;
    }
  }
  buttons.forEach(b => b.addEventListener('click', () => activate(b.dataset.resultTab)));
  activate('resumen');
})();
