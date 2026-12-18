module.exports = {
  content: ['./*.html', './*.js'],
  theme: {
    extend: {
      colors: {
        base:           'rgb(var(--c-base) / <alpha-value>)',
        panel:          'rgb(var(--c-panel) / <alpha-value>)',
        inset:          'rgb(var(--c-inset) / <alpha-value>)',
        line:           'rgb(var(--c-line) / <alpha-value>)',
        'line-strong':  'rgb(var(--c-line-soft) / <alpha-value>)',
        fg:             'rgb(var(--c-fg) / <alpha-value>)',
        'fg-soft':      'rgb(var(--c-fg-soft) / <alpha-value>)',
        muted:          'rgb(var(--c-muted) / <alpha-value>)',
        dim:            'rgb(var(--c-dim) / <alpha-value>)',
        brand:          'rgb(var(--c-brand) / <alpha-value>)',
        'brand-solid':  'rgb(var(--c-brand-solid) / <alpha-value>)',
        success:        'rgb(var(--c-success) / <alpha-value>)',
        'success-solid':'rgb(var(--c-success-solid) / <alpha-value>)',
        warn:           'rgb(var(--c-warn) / <alpha-value>)',
        'warn-solid':   'rgb(var(--c-warn-solid) / <alpha-value>)',
        danger:         'rgb(var(--c-danger) / <alpha-value>)',
        'danger-solid': 'rgb(var(--c-danger-solid) / <alpha-value>)'
      }
    }
  }
};
