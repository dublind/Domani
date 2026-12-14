/* Dashboards Domani: lee /api/dashboard y dibuja KPIs, graficos, tablas y recomendaciones. */
(function () {
  // Paleta categorica en orden fijo: el color sigue al local (LOC1 = slot 1...), nunca al ranking.
  const SERIES = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
  const INK2 = '#666666', GRID = '#e7e7e7', AXIS = '#c2c2c2';
  const STATUS = { alerta: '#dc3c3d', atencion: '#f18a59', oportunidad: '#257de0', positivo: '#0aac23', info: '#9c9c9c' };
  const PRIO = { alta: '#dc3c3d', media: '#fbb315', baja: '#9c9c9c' };
  const DIAS = ['', 'Lun', 'Mar', 'Mie', 'Jue', 'Vie', 'Sab', 'Dom'];
  const CAT_LABEL = { menu: 'Carta', precios: 'Precios', promociones: 'Promociones', operacion: 'Operacion', personal: 'Personal', marketing: 'Marketing', datos: 'Datos' };

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clp = v => '$' + Math.round(v || 0).toLocaleString('es-CL');
  const compact = v => {
    const a = Math.abs(v);
    if (a >= 1e6) return '$' + (v / 1e6).toLocaleString('es-CL', { maximumFractionDigits: 1 }) + 'M';
    if (a >= 1e4) return '$' + Math.round(v / 1e3).toLocaleString('es-CL') + 'K';
    return clp(v);
  };
  const int = v => Math.round(v || 0).toLocaleString('es-CL');
  const pct = v => (v == null ? '—' : (v >= 0 ? '+' : '') + (v * 100).toFixed(1).replace('.', ',') + '%');
  const colorFor = loc => SERIES[(loc - 1) % SERIES.length];
  const ymd = d => d.toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
  const daysAgo = n => ymd(new Date(Date.now() - n * 86400000));

  const state = { data: null, locations: [], charts: {} };

  Chart.defaults.font.family = "system-ui, -apple-system, 'Segoe UI', sans-serif";
  Chart.defaults.font.size = 12;
  Chart.defaults.color = INK2;
  Chart.defaults.plugins.legend.display = false;
  Chart.defaults.plugins.tooltip.backgroundColor = '#191919';
  Chart.defaults.plugins.tooltip.padding = 10;
  Chart.defaults.plugins.tooltip.cornerRadius = 8;
  Chart.defaults.plugins.tooltip.boxPadding = 4;
  Chart.defaults.maintainAspectRatio = false;

  async function api(url, opts) {
    const r = await fetch(url, opts);
    if (r.status === 401) { location.href = '/login'; throw new Error('Sesion expirada'); }
    const d = await r.json().catch(() => ({ success: false, error: 'Respuesta invalida del servidor' }));
    if (!d.success) throw Object.assign(new Error(d.error || 'Error'), { setup: d.setup });
    return d;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  function scope() {
    const s = { start: $('start').value, end: $('end').value };
    if ($('loc').value) s.loc = $('loc').value;
    return s;
  }
  const qs = o => new URLSearchParams(o).toString();

  // ── Filtros ───────────────────────────────────────────────────────────────
  function setPreset(p) {
    let start, end = daysAgo(1);
    if (p === 'mtd') { end = ymd(new Date()); start = end.slice(0, 8) + '01'; }
    else if (p === 'lm') {
      const t = ymd(new Date());
      const firstThis = new Date(t.slice(0, 8) + '01T12:00:00Z');
      const lastPrev = new Date(firstThis); lastPrev.setUTCDate(0);
      end = lastPrev.toISOString().slice(0, 10); start = end.slice(0, 8) + '01';
    } else start = daysAgo(parseInt(p, 10));
    $('start').value = start; $('end').value = end;
    document.querySelectorAll('#presets .chip').forEach(c => c.classList.toggle('on', c.dataset.p === p));
  }
  $('presets').addEventListener('click', e => { if (e.target.dataset.p) { setPreset(e.target.dataset.p); load(); } });
  ['start', 'end'].forEach(id => $(id).addEventListener('change', () => document.querySelectorAll('#presets .chip').forEach(c => c.classList.remove('on'))));
  $('apply').addEventListener('click', load);
  $('loc').addEventListener('change', load);

  // ── Carga principal ───────────────────────────────────────────────────────
  async function load() {
    $('notice').innerHTML = '';
    $('content').classList.add('loading');
    try {
      const d = await api('/api/dashboard?' + qs(scope()));
      state.data = d.data;
      state.aiEnabled = d.aiEnabled;
      if (!state.locations.length) {
        state.locations = d.data.locations;
        $('loc').innerHTML = '<option value="">Todos los locales</option>' + d.data.locations.map(l => `<option value="${l.index}">${esc(l.name)}</option>`).join('');
      }
      $('content').hidden = false;
      renderCoverage(d.data.coverage);
      if (d.data.kpis.current.orders === 0) {
        $('notice').innerHTML = `<div class="msg info"><b>No hay ventas guardadas para este periodo.</b><br>
          Las ventas se guardan automaticamente cada dia a las 8:00 (junto con la exportacion a MarketMan).
          Para ver el historial ahora, usa <b>Cargar historial desde Toteat</b>: Toteat permite ~1 consulta por minuto,
          asi que 90 dias de 5 locales tardan cerca de una hora (puedes cerrar esta pagina mientras corre).</div>`;
      }
      renderKpis(d.data.kpis);
      renderAlerts(d.insights);
      renderCharts(d.data);
      renderProducts(d.data);
      loadRecommendation();
      loadRuns();
      loadQuestions();
    } catch (err) {
      $('content').hidden = !!err.setup;
      $('notice').innerHTML = err.setup
        ? `<div class="msg info"><b>Falta conectar la base de datos.</b><br>${esc(err.message)}<br>
           En Railway: <b>+ New → Database → PostgreSQL</b>, y en el servicio de esta app agrega la variable
           <code>DATABASE_URL = \${{Postgres.DATABASE_URL}}</code>. Despues vuelve a desplegar.</div>`
        : `<div class="msg err">Error: ${esc(err.message)}</div>`;
    }
    $('content').classList.remove('loading');
  }

  // ── Estado de datos / backfill ─────────────────────────────────────────────
  function renderCoverage(cov) {
    $('status').hidden = false;
    const names = Object.fromEntries(state.locations.map(l => [l.index, l.name]));
    $('coverage').innerHTML = cov.length
      ? '<span>Datos guardados:</span>' + cov.map(c => `<span><b>${esc(names[c.loc] || c.name)}</b> ${c.first} → ${c.last} (${c.days} dias)</span>`).join('')
      : '<span>Aun no hay ventas guardadas.</span>';
  }

  let pollTimer = null;
  function renderSync(s) {
    if (s.running) {
      $('syncBtn').disabled = true;
      $('syncProgress').textContent = `Cargando ${s.done}/${s.total} consultas${s.current ? ' · ' + s.current : ''} · ~${Math.ceil((s.total - s.done) * s.minIntervalSeconds / 60)} min restantes`;
    } else {
      $('syncBtn').disabled = false;
      $('syncProgress').textContent = s.finishedAt ? `Ultima carga terminada ${new Date(s.finishedAt).toLocaleString('es-CL')}${s.errors.length ? ` · ${s.errors.length} errores: ${s.errors[s.errors.length - 1]}` : ''}` : '';
    }
  }
  async function pollSync(reloadOnFinish) {
    clearTimeout(pollTimer);
    try {
      const { status } = await api('/api/dashboard/sync');
      renderSync(status);
      if (status.running) pollTimer = setTimeout(() => pollSync(true), 15000);
      else if (reloadOnFinish) load();
    } catch (e) { /* sin base de datos: se informa en load() */ }
  }
  $('syncBtn').addEventListener('click', async () => {
    const days = $('syncDays').value;
    if (!confirm(`Se cargaran hasta ${days} dias de ventas de ${$('loc').value ? 'este local' : 'todos los locales'} desde Toteat (solo los dias que faltan). ¿Continuar?`)) return;
    try {
      const { status } = await post('/api/dashboard/sync', { days: Number(days), loc: $('loc').value || null });
      renderSync(status);
      pollTimer = setTimeout(() => pollSync(true), 5000);
    } catch (err) { $('syncProgress').textContent = 'Error: ' + err.message; }
  });

  // ── KPIs ──────────────────────────────────────────────────────────────────
  function delta(v, prevLabel) {
    if (v == null) return `<div class="delta">Sin datos del periodo anterior</div>`;
    const cls = v >= 0 ? 'up' : 'down';
    return `<div class="delta"><span class="${cls}">${v >= 0 ? '▲' : '▼'} ${pct(v)}</span> vs ${prevLabel}</div>`;
  }
  function renderKpis(k) {
    const prev = 'periodo anterior';
    const c = k.current;
    $('kpis').innerHTML = `
      <div class="tile hero"><div class="label">Venta total con IVA</div><div class="value">${compact(c.total)}</div>${delta(k.change.total, prev)}</div>
      <div class="tile"><div class="label">Ordenes</div><div class="value">${int(c.orders)}</div>${delta(k.change.orders, prev)}</div>
      <div class="tile"><div class="label">Ticket promedio</div><div class="value">${clp(c.avgTicket)}</div>${delta(k.change.avgTicket, prev)}</div>
      <div class="tile"><div class="label">Productos por orden</div><div class="value">${c.itemsPerOrder.toFixed(1).replace('.', ',')}</div>${delta(k.change.itemsPerOrder, prev)}</div>`;
  }

  // ── Graficos ──────────────────────────────────────────────────────────────
  function card(el, title, sub, legendItems) {
    el.innerHTML = `
      <div class="card-h"><div><h3>${esc(title)}</h3>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>
        <button class="toggle">Ver tabla</button></div>
      <div class="card-b">
        ${legendItems && legendItems.length > 1 ? `<div class="legend">${legendItems.map(l => `<span><i style="background:${l.color}"></i>${esc(l.name)}</span>`).join('')}</div>` : ''}
        <div class="chart-box${el.classList.contains('wide') ? ' tall' : ''}"><canvas></canvas></div>
        <div class="table-wrap" hidden></div>
      </div>`;
    const btn = el.querySelector('.toggle');
    btn.onclick = () => {
      const box = el.querySelector('.chart-box'), tbl = el.querySelector('.table-wrap');
      const showTable = tbl.hidden;
      tbl.hidden = !showTable; box.hidden = showTable;
      btn.textContent = showTable ? 'Ver grafico' : 'Ver tabla';
    };
    return { canvas: el.querySelector('canvas'), table: el.querySelector('.table-wrap') };
  }

  function tableHtml(cols, rows) {
    if (!rows.length) return '<div class="empty">Sin datos</div>';
    return `<table><thead><tr>${cols.map(c => `<th class="${c.n ? 'n' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${r.map((v, i) => `<td class="${cols[i].n ? 'n' : ''}">${v}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }

  const axes = (moneyAxis, horizontal) => {
    const valueAxis = {
      beginAtZero: true,
      grid: { color: GRID, lineWidth: 1 },
      border: { display: false },
      ticks: { callback: v => (moneyAxis ? compact(v) : int(v)), maxTicksLimit: 6 }
    };
    const catAxis = { grid: { display: false }, border: { color: AXIS }, ticks: { autoSkip: true, maxRotation: 0 } };
    return horizontal ? { x: valueAxis, y: catAxis } : { x: catAxis, y: valueAxis };
  };

  const bar = (color, horizontal) => ({
    backgroundColor: color, hoverBackgroundColor: color, borderRadius: 4, borderSkipped: 'start',
    maxBarThickness: 24, categoryPercentage: 0.8, barPercentage: 0.9
  });

  function draw(key, canvas, config) {
    if (state.charts[key]) state.charts[key].destroy();
    state.charts[key] = new Chart(canvas, config);
  }

  function renderCharts(d) {
    const names = Object.fromEntries(d.locations.map(l => [l.index, l.name]));
    const nameOf = i => names[i] || 'Local ' + i;

    // Venta diaria: una linea por local (o una sola si hay filtro)
    const dates = [...new Set(d.daily.map(r => r.date))].sort();
    const locs = [...new Set(d.daily.map(r => r.loc))].sort((a, b) => a - b);
    const byKey = Object.fromEntries(d.daily.map(r => [r.date + '|' + r.loc, r]));
    let el = document.querySelector('[data-chart=daily]');
    let c = card(el, 'Venta diaria', d.range.loc ? nameOf(d.range.loc) : 'Por local, con IVA', locs.map(l => ({ name: nameOf(l), color: colorFor(l) })));
    draw('daily', c.canvas, {
      type: 'line',
      data: {
        labels: dates.map(x => x.slice(8, 10) + '/' + x.slice(5, 7)),
        datasets: locs.map(l => ({
          label: nameOf(l), data: dates.map(x => (byKey[x + '|' + l] ? byKey[x + '|' + l].total : null)),
          borderColor: colorFor(l), backgroundColor: colorFor(l), borderWidth: 2, tension: 0.25,
          pointRadius: 0, pointHoverRadius: 5, pointHoverBorderColor: '#fff', pointHoverBorderWidth: 2,
          borderCapStyle: 'round', borderJoinStyle: 'round'
        }))
      },
      options: {
        interaction: { mode: 'index', intersect: false },
        scales: axes(true),
        plugins: { tooltip: { callbacks: { label: ctx => ` ${ctx.dataset.label}: ${clp(ctx.parsed.y)}` } } }
      }
    });
    c.table.innerHTML = tableHtml([{ label: 'Fecha' }].concat(locs.map(l => ({ label: nameOf(l), n: 1 }))),
      dates.map(x => [x].concat(locs.map(l => (byKey[x + '|' + l] ? clp(byKey[x + '|' + l].total) : '—')))));

    // Comparativa de locales (siempre todos los locales del periodo)
    el = document.querySelector('[data-chart=locations]');
    c = card(el, 'Venta por local', 'Todos los locales · ticket promedio en la tabla');
    draw('locations', c.canvas, {
      type: 'bar',
      data: {
        labels: d.byLocation.map(r => r.name),
        datasets: [{ label: 'Venta', data: d.byLocation.map(r => r.total), ...bar(d.byLocation.map(r => colorFor(r.loc)), true) }]
      },
      options: {
        indexAxis: 'y', scales: axes(true, true),
        plugins: { tooltip: { callbacks: { label: ctx => { const r = d.byLocation[ctx.dataIndex]; return [` Venta: ${clp(r.total)}`, ` Ordenes: ${int(r.orders)}`, ` Ticket: ${clp(r.avgTicket)}`]; } } } }
      }
    });
    c.table.innerHTML = tableHtml([{ label: 'Local' }, { label: 'Venta', n: 1 }, { label: 'Ordenes', n: 1 }, { label: 'Ticket prom.', n: 1 }, { label: 'Dias', n: 1 }],
      d.byLocation.map(r => [esc(r.name), clp(r.total), int(r.orders), clp(r.avgTicket), r.days]));

    // Categorias
    const cats = d.categories.slice(0, 12);
    el = document.querySelector('[data-chart=categories]');
    c = card(el, 'Venta por categoria', d.categories.length > 12 ? `Top 12 de ${d.categories.length}` : 'Con IVA');
    draw('categories', c.canvas, {
      type: 'bar',
      data: { labels: cats.map(r => r.category), datasets: [{ label: 'Venta', data: cats.map(r => r.total), ...bar(SERIES[0], true) }] },
      options: { indexAxis: 'y', scales: axes(true, true), plugins: { tooltip: { callbacks: { label: ctx => ` ${clp(ctx.parsed.x)} · ${int(cats[ctx.dataIndex].qty)} unid.` } } } }
    });
    c.table.innerHTML = tableHtml([{ label: 'Categoria' }, { label: 'Venta', n: 1 }, { label: 'Unidades', n: 1 }],
      d.categories.map(r => [esc(r.category), clp(r.total), int(r.qty)]));

    // Por hora
    el = document.querySelector('[data-chart=hours]');
    c = card(el, 'Venta por hora del dia', d.byHour.length ? 'Total del periodo' : 'Toteat no entrega la hora de las ordenes');
    draw('hours', c.canvas, {
      type: 'bar',
      data: { labels: d.byHour.map(r => r.hour + 'h'), datasets: [{ label: 'Venta', data: d.byHour.map(r => r.total), ...bar(SERIES[0]) }] },
      options: { scales: axes(true), plugins: { tooltip: { callbacks: { label: ctx => [` Venta: ${clp(ctx.parsed.y)}`, ` Ordenes: ${int(d.byHour[ctx.dataIndex].orders)}`] } } } }
    });
    c.table.innerHTML = tableHtml([{ label: 'Hora' }, { label: 'Venta', n: 1 }, { label: 'Ordenes', n: 1 }],
      d.byHour.map(r => [r.hour + ':00', clp(r.total), int(r.orders)]));

    // Por dia de semana
    el = document.querySelector('[data-chart=weekdays]');
    c = card(el, 'Venta promedio por dia de la semana', 'Promedio de los dias con venta');
    draw('weekdays', c.canvas, {
      type: 'bar',
      data: { labels: d.byWeekday.map(r => DIAS[r.dow]), datasets: [{ label: 'Venta promedio', data: d.byWeekday.map(r => r.avgTotal), ...bar(SERIES[0]) }] },
      options: { scales: axes(true), plugins: { tooltip: { callbacks: { label: ctx => { const r = d.byWeekday[ctx.dataIndex]; return [` Venta prom.: ${clp(r.avgTotal)}`, ` Ordenes prom.: ${r.avgOrders.toFixed(1)}`, ` Dias: ${r.days}`]; } } } } }
    });
    c.table.innerHTML = tableHtml([{ label: 'Dia' }, { label: 'Venta prom.', n: 1 }, { label: 'Ordenes prom.', n: 1 }, { label: 'Dias', n: 1 }],
      d.byWeekday.map(r => [DIAS[r.dow], clp(r.avgTotal), r.avgOrders.toFixed(1), r.days]));
  }

  // ── Tablas de productos ───────────────────────────────────────────────────
  function tableCard(id, title, sub, cols, rows) {
    $(id).innerHTML = `<div class="card-h"><div><h3>${esc(title)}</h3>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div></div>
      <div class="card-b"><div class="table-wrap">${tableHtml(cols, rows)}</div></div>`;
  }
  const trend = p => {
    if (!p.prevTotal) return '<span class="pill">Nuevo</span>';
    const v = (p.total - p.prevTotal) / p.prevTotal;
    return `<span style="color:${v >= 0 ? 'var(--good)' : 'var(--bad)'};font-weight:600">${v >= 0 ? '▲' : '▼'} ${pct(v)}</span>`;
  };

  function renderProducts(d) {
    const total = d.kpis.current.total || 1;
    tableCard('topProducts', 'Productos mas vendidos', `Clase A = productos que suman el 80% de la venta (${d.abc.counts.A} de ${d.abc.products})`,
      [{ label: 'Producto' }, { label: 'Categoria' }, { label: 'Clase' }, { label: 'Unidades', n: 1 }, { label: 'Venta', n: 1 }, { label: '% venta', n: 1 }, { label: 'vs anterior', n: 1 }],
      d.topProducts.map(p => [`<b>${esc(p.name)}</b>`, `<span class="pill">${esc(p.category)}</span>`, p.abc || '—', int(p.qty), clp(p.total), (p.total / total * 100).toFixed(1).replace('.', ',') + '%', trend(p)]));
    tableCard('growers', 'En alza', 'Mayor aumento de venta vs periodo anterior',
      [{ label: 'Producto' }, { label: 'Venta', n: 1 }, { label: 'Anterior', n: 1 }, { label: 'Cambio', n: 1 }],
      d.growers.map(p => [esc(p.name), clp(p.total), clp(p.prevTotal), trend(p)]));
    tableCard('decliners', 'En caida', 'Mayor baja de venta vs periodo anterior',
      [{ label: 'Producto' }, { label: 'Venta', n: 1 }, { label: 'Anterior', n: 1 }, { label: 'Cambio', n: 1 }],
      d.decliners.map(p => [esc(p.name), clp(p.total), clp(p.prevTotal), trend(p)]));
    tableCard('pairs', 'Se piden juntos', 'Candidatos a combo · afinidad = veces mas que lo esperado por azar',
      [{ label: 'Producto A' }, { label: 'Producto B' }, { label: 'Ordenes', n: 1 }, { label: 'Afinidad', n: 1 }],
      d.pairs.map(p => [esc(p.a), esc(p.b), int(p.together), p.lift.toFixed(1).replace('.', ',') + '×']));
    tableCard('noSales', 'Carta sin ventas en el periodo', 'Productos con precio en Toteat que no se vendieron',
      [{ label: 'Producto' }, { label: 'Categoria' }, { label: 'Precio', n: 1 }, { label: 'Locales sin venta', n: 1 }],
      d.noSales.map(p => [esc(p.name), `<span class="pill">${esc(p.category)}</span>`, clp(p.price), p.locs]));
  }

  // ── Historial de corridas ─────────────────────────────────────────────────
  const KIND = { 'export-auto': 'Exportacion 8:00', 'export-manual': 'Exportacion manual', 'resumen-diario': 'Resumen por correo', backfill: 'Carga historial' };
  const RUN_ST = { ok: ['#0aac23', 'OK'], error: ['#dc3c3d', 'Error'], omitido: ['#fbb315', 'Omitido'] };
  const yn = v => (v == null ? '—' : v ? 'Si' : 'No');
  async function loadRuns() {
    try {
      const d = await api('/api/dashboard/runs?days=30');
      $('runsSub').textContent = 'Exportacion 8:00 · resumen 10:00 a ' + (d.recipients.length ? d.recipients.join(', ') : 'SIN DESTINATARIO (configura DAILY_SUMMARY_TO)') + ' · ultimos 30 dias';
      $('runs').innerHTML = tableHtml(
        [{ label: 'Fecha y hora' }, { label: 'Tipo' }, { label: 'Dia de venta' }, { label: 'Local' }, { label: 'Estado' }, { label: 'Ordenes', n: 1 }, { label: 'Venta', n: 1 }, { label: 'MarketMan' }, { label: 'Correo' }, { label: 'Archivo' }, { label: 'Detalle' }],
        d.runs.map(r => {
          const st = RUN_ST[r.status] || ['#9c9c9c', r.status];
          return [new Date(r.finished_at).toLocaleString('es-CL', { timeZone: 'America/Santiago', dateStyle: 'short', timeStyle: 'short' }),
            esc(KIND[r.kind] || r.kind), r.business_date || '—', esc(r.location_name || 'Todos'),
            `<span class="prio" style="--c:${st[0]}">${st[1]}</span>`,
            r.orders == null ? '—' : int(r.orders), r.total == null ? '—' : clp(r.total),
            yn(r.marketman_uploaded), yn(r.email_sent),
            r.file_name ? `<a href="/api/dashboard/exports/${encodeURIComponent(r.file_name)}">Excel</a>` : '—',
            esc(r.message || '')];
        }));
    } catch (err) { $('runs').innerHTML = `<div class="msg err">${esc(err.message)}</div>`; }
  }
  $('sendSummary').addEventListener('click', async () => {
    if (!confirm('¿Enviar ahora el resumen de ayer a los destinatarios configurados?')) return;
    const btn = $('sendSummary');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Enviando...';
    try { const r = await post('/api/dashboard/summary/send', {}); alert(r.message); }
    catch (err) { alert('No se envio: ' + err.message); }
    btn.disabled = false; btn.textContent = 'Enviar resumen ahora';
    loadRuns();
  });

  // ── Alertas y recomendaciones ─────────────────────────────────────────────
  function renderAlerts(list) {
    $('alerts').innerHTML = list.length
      ? list.map(a => `<div class="alert" style="--c:${STATUS[a.severidad] || STATUS.info}"><div class="dot"></div>
          <div><div class="k">${esc(a.severidad)} · ${esc(a.tipo)}</div><div class="t">${esc(a.titulo)}</div><div class="d">${esc(a.detalle)}</div></div></div>`).join('')
      : '<div class="empty">Sin alertas para este periodo</div>';
  }

  function renderRecommendation(r) {
    const box = $('aiBox');
    if (!state.aiEnabled) {
      box.innerHTML = `<div class="msg info" style="margin-top:0">Para activar las recomendaciones agrega la variable <code>DEEPSEEK_API_KEY</code> en Railway y vuelve a desplegar.</div>`;
      $('genBtn').disabled = true; $('askBtn').disabled = true;
      return;
    }
    $('genBtn').disabled = false; $('askBtn').disabled = false;
    if (!r) {
      box.innerHTML = '<div class="empty">Aun no hay recomendaciones para este periodo y filtro. Presiona <b>Generar</b>.</div>';
      $('genBtn').textContent = 'Generar';
      return;
    }
    $('genBtn').textContent = 'Regenerar';
    box.innerHTML = (r.resumen ? `<div class="summary">${esc(r.resumen)}</div>` : '') +
      r.recomendaciones.map(x => `<div class="rec">
        <div class="rec-top"><h4>${esc(x.titulo)}</h4>
          <span class="prio" style="--c:${PRIO[x.prioridad]}">Prioridad ${esc(x.prioridad)}</span>
          <span class="pill">${esc(CAT_LABEL[x.categoria] || x.categoria)}</span>
          <span class="pill">${esc(x.local)}</span></div>
        <p>${esc(x.accion)}</p>
        ${x.evidencia ? `<p><b>Evidencia:</b> ${esc(x.evidencia)}</p>` : ''}
        ${x.impacto_esperado ? `<p><b>Impacto esperado:</b> ${esc(x.impacto_esperado)}</p>` : ''}
      </div>`).join('') +
      `<div class="meta">Generado ${new Date(r.createdAt).toLocaleString('es-CL')} · ${esc(r.model)} · revisa las cifras antes de actuar</div>`;
  }

  async function loadRecommendation() {
    try {
      const d = await api('/api/dashboard/recommendations?' + qs(scope()));
      state.aiEnabled = d.aiEnabled;
      renderRecommendation(d.result);
    } catch (err) { $('aiBox').innerHTML = `<div class="msg err">${esc(err.message)}</div>`; }
  }

  $('genBtn').addEventListener('click', async () => {
    const btn = $('genBtn');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Analizando...';
    try { renderRecommendation((await post('/api/dashboard/recommendations', scope())).result); }
    catch (err) { $('aiBox').innerHTML = `<div class="msg err">${esc(err.message)}</div>`; btn.textContent = 'Reintentar'; }
    btn.disabled = false;
  });

  const EXAMPLES = ['¿Cuanto vendio cada local el mes pasado vs el anterior?', '¿Cual es el producto mas vendido los fines de semana?',
    '¿Que dias fallo la exportacion o MarketMan?', '¿Cual es el ticket promedio por hora en cada local?'];
  $('examples').innerHTML = EXAMPLES.map(e => `<button class="chip" type="button">${esc(e)}</button>`).join('');
  $('examples').addEventListener('click', e => { if (e.target.classList.contains('chip')) { $('question').value = e.target.textContent; ask(); } });

  async function loadQuestions() {
    try {
      const d = await api('/api/dashboard/questions');
      if (!d.sqlMode) $('askSub').textContent = 'Responde con los datos agregados del periodo seleccionado (la base no permitio crear el usuario de solo lectura)';
      $('askHistory').innerHTML = d.questions.length
        ? '<div class="k" style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:var(--gray-500);margin-bottom:6px">Preguntas recientes</div>' +
          d.questions.map(q => `<details style="border-top:1px solid var(--gray-100);padding:8px 0;font-size:13px">
            <summary style="cursor:pointer;color:var(--ink)">${esc(q.question)} <span style="color:var(--ink-2);font-size:11px">· ${new Date(q.created_at).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })}</span></summary>
            <div style="white-space:pre-wrap;color:var(--gray-700);margin-top:6px">${esc(q.answer || ('Error: ' + (q.error || '')))}</div></details>`).join('')
        : '';
    } catch (e) { /* sin base de datos */ }
  }

  const cell = v => (v == null ? '—' : /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(v).toLocaleString('es-CL', { maximumFractionDigits: 2 }) : esc(v));

  async function ask() {
    const q = $('question').value.trim();
    if (q.length < 3) return;
    const btn = $('askBtn');
    btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Consultando...';
    $('answer').textContent = ''; $('answerDetail').hidden = true;
    try {
      const r = await post('/api/dashboard/ask', Object.assign({ question: q }, scope()));
      $('answer').textContent = r.answer;
      if (r.sql) {
        $('answerSql').textContent = (r.explanation ? '-- ' + r.explanation + '\n' : '') + r.sql;
        $('answerTable').innerHTML = tableHtml(r.columns.map(c => ({ label: c })), r.rows.map(row => r.columns.map(c => cell(row[c])))) +
          (r.truncated ? '<div class="meta">Se muestran las primeras 50 filas</div>' : '');
        $('answerDetail').hidden = false;
      }
    } catch (err) { $('answer').textContent = 'Error: ' + err.message; }
    btn.disabled = false; btn.textContent = 'Preguntar';
    loadQuestions();
  }
  $('askBtn').addEventListener('click', ask);
  $('question').addEventListener('keydown', e => { if (e.key === 'Enter') ask(); });

  setPreset('30');
  load();
  pollSync(false);
})();
