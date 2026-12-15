(() => {
  const glyphs = {
    claude: '<path fill="currentColor" d="m12.1 1.2 1.05 7.43 3.62-6.08 1.83 1.11-3.03 6.22 6.38-3.26.94 2.09-6.62 3.02 6.77.85-.25 2.14-7.23-.37 5.37 4.44-1.51 1.69-5.45-4.3 2.27 6.45-2.17.74-2.49-6.52-.83 6.85-2.2-.26.58-7.41-4.63 5.11-1.68-1.47 4.37-5.49-6.6 2.04-.65-2.12 6.68-2.49-6.76-1.08.35-2.17 7.04.75-4.72-4.81 1.6-1.56 5.13 4.58-1.7-6.75Z"/>',
    codex: '<rect x="1.5" y="2.5" width="21" height="19" rx="5" fill="currentColor"/><path d="m6.4 8.1 4.15 3.8-4.15 3.8m6.7 0h4.4" fill="none" stroke="var(--terminal-ink, white)" stroke-width="2.15" stroke-linecap="round" stroke-linejoin="round"/>',
    gemini: '<path fill="#7265d9" d="M12 .8C13.29 7.61 16.38 10.71 23.2 12 16.38 13.29 13.29 16.39 12 23.2 10.71 16.39 7.62 13.29.8 12 7.62 10.71 10.71 7.61 12 .8Z"/><path fill="#4695ed" d="M12 .8C13.29 7.61 16.38 10.71 23.2 12 16.75 11.78 13.35 9.07 12 .8Z"/><path fill="#a47ee7" d="M.8 12c6.82 1.29 9.91 4.39 11.2 11.2-.91-7.77-4.18-10.47-11.2-11.2Z"/>',
  };
  window.Brands = Object.freeze({
    icon(brand) {
      if (!Object.prototype.hasOwnProperty.call(glyphs, brand)) return '';
      return '<svg class="brand-symbol brand-' + brand + '" data-brand="' + brand +
        '" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">' + glyphs[brand] + '</svg>';
    },
  });
})();
