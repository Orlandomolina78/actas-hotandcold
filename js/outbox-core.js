/* Hot and Cold · Actas — núcleo de datos y cola de envío (outbox).
 * Se usa desde la página (window) y desde el service worker (self).
 * Sin DOM: solo IndexedDB, fetch y BroadcastChannel.
 *
 * Envío a Google Apps Script:
 *  - POST con Content-Type text/plain;charset=utf-8 y un JSON en el cuerpo.
 *    Así el navegador no hace preflight OPTIONS (Apps Script no lo atiende bien).
 *  - fetch con redirect: 'follow' (Apps Script responde 302 a googleusercontent).
 *  - El acta se marca "Enviado" SOLO si se puede leer un JSON con ok:true.
 *    Una respuesta opaca no cuenta: queda pendiente y se reintenta.
 *  - El script no vuelve a mandar el mismo acta_id.
 */
(function (g) {
  'use strict';
  var DB_NAME = 'hc-actas';
  var DB_VER = 1;
  var LOCK_MS = 2 * 60 * 1000;      // un envío "en curso" caduca a los 2 min
  var TIMEOUT_MS = 90 * 1000;

  var COMPANY_EMAIL = 'hycsystem176746@gmail.com';
  var DEFAULT_TO_EXTRA = 'margarethvog@permoda.com.co';

  var DEFAULTS = {
    empresa: {
      nombre: 'HOT ANDA COLD SYSTEM SAS',
      marca: 'Hot and Cold',
      nit: '901.694.443-5',
      direccion: 'CR 17 No. 67-42',
      ciudad: 'Bogotá D.C.',
      tel1: '311 866 1394',
      tel2: '310 246 5622',
      email: COMPANY_EMAIL
    },
    tecnico: { nombre: '', cedula: '', cargo: 'Técnico' },
    clienteDefault: 'Permoda',
    correoClienteDefault: DEFAULT_TO_EXTRA,
    whatsappDefault: '',
    clientes: [
      { nombre: 'Permoda', nit: '', correo: DEFAULT_TO_EXTRA, direccion: '', sede: '', ciudad: 'Bogotá', contacto: '', telefono: '', cargo: '' },
      /* Amarilo S.A.S.: datos tomados de las OT 1042–1045. Contacto: Jeison Enrique Orduz Avilez. */
      { nombre: 'Amarilo S.A.S.', nit: '800.185.295-1', correo: 'jeison.orduz@amarilo.com', direccion: 'Calle 90 # 11A-27', sede: '', ciudad: 'Bogotá D.C.', contacto: 'Jeison Enrique Orduz Avilez', telefono: '601 580 3330', cargo: '' }
    ],
    year: 2026,
    nextRet: 1,
    nextEnt: 1,
    nextOS: 1042,          // Orden de servicio: sigue la numeración del talonario (no se reinicia por año)
    nextCC: 1,             // Cuenta de cobro: CC-AAAA-001, se reinicia cada año
    nextCOT: 583,          // Cotización: continúa después de COT 582 (Permoda hidrolavadoras, último número hallado)
    nextRT: 1,             // Reporte técnico: serie nueva RT-1, no se reinicia por año
    cotValidezDias: 30,
    cotFormaPago: '50 % para iniciar el trabajo y 50 % contra entrega.',
    cotTiempoEntrega: '8 días hábiles.',
    cotGarantia: '90 días calendario sobre el trabajo realizado y los repuestos instalados.',
    cotObservaciones: 'La cotización incluye únicamente los ítems listados. Cualquier requerimiento adicional se cotiza aparte. De no ser autorizado el proceso, solo se genera cobro por el diagnóstico.',
    cotRespNombre: '',
    cotRespCargo: '',
    sedes: [
      { nombre: 'Principal', direccion: 'CR 17 No. 67-42', telefono: '' },
      { nombre: 'Suba', direccion: '', telefono: '' },
      { nombre: 'Salitre', direccion: '', telefono: '' }
    ],
    /* Mis datos (cuenta de cobro): persona natural, se llenan una vez en Ajustes */
    persona: {
      nombre: 'ORLANDO JAVIER MOLINA ESCOBAR', cedula: '79.878.080', cedulaExpedida: '', telefono: '311 866 1394',
      direccion: '', ciudad: 'Bogotá D.C.', email: '',
      banco: 'Bancolombia', tipoCuenta: 'Cuenta de ahorros', numeroCuenta: '91251198271',
      nequi: '311 866 1394', daviplata: '311 866 1394', breb: '311 866 1394', otroPago: ''
    },
    apiUrl: '',
    apiToken: '',
    deviceId: ''
  };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function bogotaYear() {
    return parseInt(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Bogota', year: 'numeric' }).format(new Date()), 10);
  }

  function openDB() {
    return new Promise(function (res, rej) {
      var r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = function () {
        var db = r.result;
        if (!db.objectStoreNames.contains('actas')) {
          var s = db.createObjectStore('actas', { keyPath: 'id' });
          s.createIndex('createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }

  function reqP(r) {
    return new Promise(function (res, rej) {
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }

  async function withStore(name, mode, fn) {
    var db = await openDB();
    try {
      var t = db.transaction(name, mode);
      var done = new Promise(function (res, rej) {
        t.oncomplete = res;
        t.onerror = function () { rej(t.error); };
        t.onabort = function () { rej(t.error || new Error('Transacción abortada')); };
      });
      var result = await fn(t.objectStore(name));
      await done;
      return result;
    } finally {
      db.close();
    }
  }

  function kvGet(key) { return withStore('kv', 'readonly', function (s) { return reqP(s.get(key)); }); }
  function kvSet(key, val) { return withStore('kv', 'readwrite', function (s) { return reqP(s.put(val, key)); }); }
  function kvDel(key) { return withStore('kv', 'readwrite', function (s) { return reqP(s.delete(key)); }); }

  function mergeSettings(saved) {
    var s = clone(DEFAULTS);
    if (saved) {
      Object.keys(saved).forEach(function (k) {
        if (k === 'empresa' || k === 'tecnico' || k === 'persona') s[k] = Object.assign({}, s[k], saved[k] || {});
        else s[k] = saved[k];
      });
    }
    s.empresa.email = COMPANY_EMAIL;
    /* Datos fijos del emisor y del pago: si nunca se llenaron (cadena vacía en un ajuste viejo), se aplican los predeterminados. Dirección y correo siguen opcionales. */
    ['nombre', 'cedula', 'telefono', 'banco', 'tipoCuenta', 'numeroCuenta', 'nequi', 'daviplata', 'breb'].forEach(function (f) {
      if (!String((s.persona && s.persona[f]) || '').trim()) s.persona[f] = DEFAULTS.persona[f];
    });
    if (!s.correoClienteDefault) s.correoClienteDefault = DEFAULT_TO_EXTRA;
    if (s.whatsappDefault == null) s.whatsappDefault = '';
    if (!(parseInt(s.nextOS, 10) >= 1)) s.nextOS = DEFAULTS.nextOS;
    if (!(parseInt(s.nextCC, 10) >= 1)) s.nextCC = 1;
    if (!(parseInt(s.nextCOT, 10) >= 1)) s.nextCOT = DEFAULTS.nextCOT;
    if (!(parseInt(s.nextRT, 10) >= 1)) s.nextRT = DEFAULTS.nextRT;
    if (!s.cotValidezDias) s.cotValidezDias = DEFAULTS.cotValidezDias;
    ['cotFormaPago', 'cotTiempoEntrega', 'cotGarantia', 'cotObservaciones'].forEach(function (f) {
      if (s[f] == null) s[f] = DEFAULTS[f];
    });
    if (s.cotRespNombre == null) s.cotRespNombre = '';
    if (s.cotRespCargo == null) s.cotRespCargo = '';
    if (!Array.isArray(s.sedes) || !s.sedes.length) s.sedes = clone(DEFAULTS.sedes);
    /* Ajustes guardados antes de agregar Amarilo: se agrega Amarilo S.A.S. si falta, sin tocar Permoda ni los demás clientes guardados. */
    if (!Array.isArray(s.clientes)) s.clientes = clone(DEFAULTS.clientes);
    if (!s.clientes.some(function (c) { return /^amarilo\b/.test(String((c && c.nombre) || '').trim().toLowerCase()); })) {
      var amariloDef = DEFAULTS.clientes.filter(function (c) { return c.nombre === 'Amarilo S.A.S.'; })[0];
      if (amariloDef) s.clientes = s.clientes.concat([clone(amariloDef)]);
    }
    (s.clientes || []).forEach(function (c) {
      if ((c.nombre || '').trim().toLowerCase() === 'permoda' && !c.correo) c.correo = DEFAULT_TO_EXTRA;
    });
    if (!s.deviceId) s.deviceId = 'dev-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return s;
  }

  async function getSettings() {
    var saved = await kvGet('settings');
    var s = mergeSettings(saved);
    if (!saved || !saved.deviceId || saved.empresa && saved.empresa.email !== COMPANY_EMAIL) await kvSet('settings', s);
    return s;
  }
  function saveSettings(s) {
    s = mergeSettings(s);
    return kvSet('settings', s);
  }

  function pad3(n) { return String(n).padStart(3, '0'); }

  var PREFIX = { retiro: 'REC-', entrega: 'ENT-', cobro: 'CC-' };
  var NEXT_KEY = { retiro: 'nextRet', entrega: 'nextEnt', cobro: 'nextCC', orden: 'nextOS', cotizacion: 'nextCOT', reporte: 'nextRT' };
  var TALON = { orden: 1, cotizacion: 1, reporte: 1 };  // no se reinician cada año
  function fmtId(kind, y, n) {
    if (kind === 'orden') return 'OS-' + n;
    if (kind === 'cotizacion') return 'COT-' + n;
    if (kind === 'reporte') return 'RT-' + n;
    return PREFIX[kind] + y + '-' + pad3(n);
  }

  function previewConsecutive(s, kind) {
    var y = bogotaYear();
    var n = (s.year !== y && !TALON[kind]) ? 1 : parseInt(s[NEXT_KEY[kind]], 10) || 1;
    return fmtId(kind, y, n);
  }

  /* Reserva el consecutivo de forma atómica (una sola transacción).
   * REC/ENT/CC se reinician cada año; OS, COT y RT siguen su propia numeración. */
  function takeConsecutive(kind) {
    return withStore('kv', 'readwrite', async function (st) {
      var s = mergeSettings(await reqP(st.get('settings')));
      var y = bogotaYear();
      if (s.year !== y) { s.year = y; s.nextRet = 1; s.nextEnt = 1; s.nextCC = 1; }
      var key = NEXT_KEY[kind];
      var n = parseInt(s[key], 10) || 1;
      s[key] = n + 1;
      await reqP(st.put(s, 'settings'));
      return fmtId(kind, y, n);
    });
  }

  function putActa(a) { return withStore('actas', 'readwrite', function (s) { return reqP(s.put(a)); }); }
  function getActa(id) { return withStore('actas', 'readonly', function (s) { return reqP(s.get(id)); }); }
  function deleteActa(id) { return withStore('actas', 'readwrite', function (s) { return reqP(s.delete(id)); }); }
  async function listActas() {
    var all = await withStore('actas', 'readonly', function (s) { return reqP(s.getAll()); });
    return all.sort(function (a, b) { return (b.createdAt || '').localeCompare(a.createdAt || ''); });
  }

  /* ---------- Cola de envío ---------- */
  var chan = null;
  try { chan = new BroadcastChannel('hc-outbox'); } catch (e) { chan = null; }
  function notify(msg) { try { if (chan) chan.postMessage(msg); } catch (e) {} }

  function isOnline() {
    return !(typeof navigator !== 'undefined' && navigator.onLine === false);
  }

  function money(n) { n = Math.round(Number(n) || 0); return '$ ' + n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }

  function resumenTexto(a) {
    if (a.kind === 'orden') {
      var e = a.equipo || {};
      return [[e.tipo, e.marca, e.modelo, e.serie ? ('Serie ' + e.serie) : ''].filter(Boolean).join(' · '),
        a.falla ? 'Falla: ' + a.falla : '', 'Total: ' + money(a.total)].filter(Boolean).join('\n');
    }
    if (a.kind === 'cobro') return (a.concepto || '') + '\nValor: ' + money(a.total);
    if (a.kind === 'cotizacion') return (a.objeto || a.observaciones || '') + '\nTotal: ' + money(a.total);
    if (a.kind === 'reporte') {
      var e = a.equipo || {};
      return [[e.tipo, e.marca, e.modelo, e.serie ? ('Serie ' + e.serie) : ''].filter(Boolean).join(' · '),
        a.diagnostico ? 'Diagnóstico: ' + a.diagnostico : '', a.estadoFinal ? 'Estado: ' + a.estadoFinal : ''].filter(Boolean).join('\n');
    }
    var eq = (a.items || []).map(function (it, i) {
      return (i + 1) + '. ' + [it.tipo, it.marca, it.modelo, it.serie ? ('Serie ' + it.serie) : '', it.activo ? ('Activo ' + it.activo) : ''].filter(Boolean).join(' · ');
    }).join('\n');
    return eq;
  }

  function kindTitle(k) {
    return { retiro: 'Acta de recepción', entrega: 'Acta de entrega', orden: 'Orden de servicio', cobro: 'Cuenta de cobro', cotizacion: 'Cotización', reporte: 'Reporte técnico' }[k] || 'Acta';
  }
  function docLabel(a) {
    if (a.kind === 'orden') return 'Orden de servicio No. ' + String(a.id).replace(/^OS-/, '');
    if (a.kind === 'cotizacion') return 'Cotización No. ' + String(a.id).replace(/^COT-/, '');
    if (a.kind === 'reporte') return 'Reporte técnico No. ' + String(a.id).replace(/^RT-/, '');
    return kindTitle(a.kind) + ' ' + a.id;
  }

  function fmtBogota(iso) {
    try {
      var d = new Date(iso);
      var f = new Intl.DateTimeFormat('es-CO', { timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
      return f.format(d) + ' (hora de Bogotá)';
    } catch (e) { return iso || ''; }
  }

  function emailSubject(a, s) {
    if (a.kind === 'cobro') return docLabel(a) + ' · ' + (a.cliente || '') + ' · ' + ((s.persona && s.persona.nombre) || 'Orlando Javier Molina Escobar');
    return docLabel(a) + ' · ' + (a.cliente || '') + ' · ' + ((s.empresa && s.empresa.marca) || 'Hot and Cold');
  }

  function emailBody(a, s) {
    var firma = ((s.empresa && s.empresa.nombre) || 'HOT ANDA COLD SYSTEM SAS') +
      ' · NIT ' + ((s.empresa && s.empresa.nit) || '901.694.443-5') +
      ' · Tel. ' + ((s.empresa && s.empresa.tel1) || '311 866 1394') + ' · ' + COMPANY_EMAIL;
    if (a.kind === 'orden') {
      var e = a.equipo || {};
      return ['Cordial saludo,', '', 'Adjuntamos la orden de servicio No. ' + String(a.id).replace(/^OS-/, '') + ' firmada.', '',
        'Orden No.: ' + String(a.id).replace(/^OS-/, ''), 'Cliente: ' + (a.cliente || ''), a.ticket ? 'Ticket / OC: ' + a.ticket : '',
        'Dirección: ' + [a.direccion, a.ciudad].filter(Boolean).join(' · '), 'Fecha: ' + fmtBogota(a.createdAt),
        'Equipo: ' + [e.tipo, e.marca, e.modelo].filter(Boolean).join(' · '), a.falla ? 'Falla reportada: ' + a.falla : '',
        'Total: ' + money(a.total), 'Técnico: ' + ((a.firmaTecnico && a.firmaTecnico.nombre) || ''), '', firma
      ].filter(function (l, i) { return l !== '' || i === 1 || i === 3 || i === 13; }).join('\n');
    }
    if (a.kind === 'cobro') {
      var P = s.persona || {};
      return ['Cordial saludo,', '', 'Adjunto la cuenta de cobro ' + a.id + '.', '',
        'Cliente: ' + (a.cliente || ''), 'Concepto: ' + (a.concepto || ''), 'Valor: ' + money(a.total), 'Fecha: ' + fmtBogota(a.createdAt), '',
        (P.nombre || 'Orlando Javier Molina Escobar') + ' · Tel. ' + (P.telefono || '311 866 1394') + (P.email ? ' · ' + P.email : '')
      ].join('\n');
    }
    if (a.kind === 'cotizacion') {
      return ['Cordial saludo,', '', 'Adjuntamos la cotización No. ' + String(a.id).replace(/^COT-/, '') + '.', '',
        'Cliente: ' + (a.cliente || ''), a.objeto ? 'Objeto: ' + a.objeto : '', 'Total: ' + money(a.total),
        a.validezDias ? ('Validez: ' + a.validezDias + ' días') : '', 'Fecha: ' + fmtBogota(a.createdAt), '', firma
      ].filter(Boolean).join('\n');
    }
    if (a.kind === 'reporte') {
      var er = a.equipo || {};
      return ['Cordial saludo,', '', 'Adjuntamos el reporte técnico No. ' + String(a.id).replace(/^RT-/, '') + ' firmado en sitio.', '',
        'Cliente: ' + (a.cliente || ''), 'Equipo: ' + [er.tipo, er.marca, er.modelo].filter(Boolean).join(' · '),
        a.estadoFinal ? 'Estado final: ' + a.estadoFinal : '', a.osRef ? ('Orden de servicio: ' + a.osRef) : '',
        'Técnico: ' + ((a.firmaTecnico && a.firmaTecnico.nombre) || ''), 'Fecha: ' + fmtBogota(a.createdAt), '', firma
      ].filter(Boolean).join('\n');
    }
    var rec = (a.firmaCliente && a.firmaCliente.nombre) || '';
    var tec = (a.firmaTecnico && a.firmaTecnico.nombre) || '';
    var recLabel = a.kind === 'retiro' ? 'Entrega (cliente)' : 'Recibe (cliente)';
    var lines = [
      'Cordial saludo,',
      '',
      'Adjuntamos el ' + kindTitle(a.kind).toLowerCase() + ' ' + a.id + ' firmada en sitio.',
      '',
      'Consecutivo: ' + a.id,
      'Cliente: ' + (a.cliente || ''),
      a.oc ? 'OC / REQ: ' + a.oc : '',
      'Sitio: ' + [a.sede, a.direccion, a.ciudad].filter(Boolean).join(' · '),
      'Fecha: ' + fmtBogota(a.createdAt),
      'Técnico: ' + tec,
      rec ? (recLabel + ': ' + rec) : '',
      '',
      'Equipos:',
      resumenTexto(a) || '(sin detalle)',
      '',
      firma
    ];
    return lines.filter(function (l, i) { return l !== '' || i === 1 || i === 4 || i === 12 || i === 15; }).join('\n');
  }

  function asBlob(pdf) {
    if (pdf instanceof Blob) return pdf;
    return new Blob([pdf], { type: 'application/pdf' });
  }

  function blobToBase64(blob) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () {
        var s = String(r.result || '');
        var i = s.indexOf(',');
        res(i >= 0 ? s.slice(i + 1) : s);
      };
      r.onerror = function () { rej(r.error || new Error('No se pudo leer el PDF')); };
      r.readAsDataURL(blob);
    });
  }

  function safeFilename(a) {
    return (a.id + '_' + (a.cliente || 'acta')).replace(/[^\w.-]+/g, '_') + '.pdf';
  }

  /* POST text/plain a Apps Script. Solo se considera éxito un JSON {ok:true}. */
  async function postScript(url, payload) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
    var resp;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        cache: 'no-store',
        mode: 'cors',
        signal: ctrl ? ctrl.signal : undefined
      });
    } catch (e) {
      throw new Error('Sin conexión con el servidor');
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!resp || resp.type === 'opaque' || resp.type === 'opaqueredirect') {
      throw new Error('El servidor respondió pero no se pudo confirmar el envío. Se reintentará (no se duplicará).');
    }
    var data = null;
    try { data = await resp.json(); } catch (e) { data = null; }
    if (!resp.ok || !data || !data.ok) {
      throw new Error((data && data.error) ? data.error : ('El servidor respondió ' + resp.status));
    }
    return data;
  }

  async function sendOne(a, s) {
    var pdfB64 = await blobToBase64(asBlob(a.pdf));
    return postScript(s.apiUrl, {
      token: s.apiToken,
      acta_id: a.id,
      tipo: a.kind,
      to_extra: a.correoCliente || '',
      subject: emailSubject(a, s),
      body: emailBody(a, s),
      pdf_base64: pdfB64,
      filename: safeFilename(a)
    });
  }

  var running = false;
  async function processOutbox(opts) {
    opts = opts || {};
    if (running) return { skipped: true };
    running = true;
    var out = { sent: 0, failed: 0, pending: 0 };
    try {
      var s = await getSettings();
      var all = await listActas();
      var pend = all.filter(function (a) { return a.status !== 'enviado'; })
        .sort(function (a, b) { return (a.createdAt || '').localeCompare(b.createdAt || ''); });
      out.pending = pend.length;
      if (!pend.length) return out;
      if (!s.apiUrl || !s.apiToken) { out.noConfig = true; notify({ type: 'outbox', noConfig: true }); return out; }
      if (!isOnline()) { out.offline = true; return out; }
      for (var i = 0; i < pend.length; i++) {
        var a = await getActa(pend[i].id);
        if (!a || a.status === 'enviado') continue;
        if (a.sendingSince && Date.now() - a.sendingSince < LOCK_MS && !opts.force) continue;
        a.sendingSince = Date.now();
        await putActa(a);
        notify({ type: 'acta', id: a.id, status: 'enviando' });
        try {
          var r = await sendOne(a, s);
          a.status = 'enviado';
          a.sentAt = new Date().toISOString();
          a.sentTo = r.to || null;
          a.lastError = null;
          out.sent++;
        } catch (e) {
          a.status = 'pendiente';
          a.lastError = String((e && e.message) || e);
          out.failed++;
        }
        a.attempts = (a.attempts || 0) + 1;
        a.lastAttempt = new Date().toISOString();
        a.sendingSince = null;
        await putActa(a);
        notify({ type: 'acta', id: a.id, status: a.status, error: a.lastError });
        if (out.failed && !isOnline()) break;
      }
      out.pending = out.pending - out.sent;
      return out;
    } finally {
      running = false;
      notify({ type: 'outbox-done', result: out });
    }
  }

  /* Prueba del script: valida URL y token sin enviar correo. */
  async function pingServer(url, token) {
    return postScript(url, { token: token, ping: 1 });
  }

  g.HC = {
    DEFAULTS: DEFAULTS,
    COMPANY_EMAIL: COMPANY_EMAIL,
    DEFAULT_TO_EXTRA: DEFAULT_TO_EXTRA,
    getSettings: getSettings, saveSettings: saveSettings,
    previewConsecutive: previewConsecutive, takeConsecutive: takeConsecutive,
    putActa: putActa, getActa: getActa, deleteActa: deleteActa, listActas: listActas,
    kvGet: kvGet, kvSet: kvSet, kvDel: kvDel,
    processOutbox: processOutbox, pingServer: pingServer, resumenTexto: resumenTexto,
    kindTitle: kindTitle, docLabel: docLabel, money: money, emailSubject: emailSubject, emailBody: emailBody
  };
})(typeof self !== 'undefined' ? self : this);
