/* ADRA mobile compatibility: install guidance, touch keyboards, table cards.
   Loaded by admin, store, courier, customer and landing. It never asks for
   notification/location/camera permission by itself; those stay behind the
   explicit buttons already in each app. */
(function () {
  'use strict';
  var deferredInstall = null;
  var isIOS = function () {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  };
  var isStandalone = function () {
    return window.matchMedia('(display-mode: standalone)').matches ||
      navigator.standalone === true;
  };

  function enhanceField(el) {
    if (!el || el.dataset.mobileEnhanced) return;
    el.dataset.mobileEnhanced = '1';
    var type = (el.getAttribute('type') || '').toLowerCase();
    var id = (el.id || '').toLowerCase();
    if (type === 'number' && !el.getAttribute('inputmode')) {
      var step = el.getAttribute('step');
      el.setAttribute('inputmode', step && step !== '1' ? 'decimal' : 'numeric');
    }
    if ((type === 'tel' || /phone|whatsapp|mobile|جوال/.test(id)) && !el.getAttribute('inputmode'))
      el.setAttribute('inputmode', 'tel');
    if (type === 'email' && !el.getAttribute('inputmode')) el.setAttribute('inputmode', 'email');
    if (type === 'search' && !el.getAttribute('enterkeyhint')) el.setAttribute('enterkeyhint', 'search');
    if (type === 'file' && /image/.test(el.getAttribute('accept') || '') &&
        /photo|proof|receipt|delphoto/.test(id) && !el.getAttribute('capture'))
      el.setAttribute('capture', 'environment');
    if (!el.getAttribute('autocomplete')) {
      if (type === 'email' || /email/.test(id)) el.setAttribute('autocomplete', 'email');
      else if (type === 'tel' || /phone|whatsapp|mobile/.test(id)) el.setAttribute('autocomplete', 'tel');
      else if (/customername|clientname/.test(id)) el.setAttribute('autocomplete', 'name');
    }
  }

  function labelTable(table) {
    if (!table || table.dataset.mobileLabelled) return;
    var rows = table.querySelectorAll('tr');
    if (!rows.length) return;
    var heads = Array.prototype.map.call(rows[0].querySelectorAll('th,td'), function (c) {
      return c.textContent.trim();
    });
    if (!heads.length) return;
    table.dataset.mobileLabelled = '1';
    table.classList.add('mobile-card-table');
    Array.prototype.forEach.call(rows, function (row, ri) {
      if (ri === 0 && row.querySelector('th')) return;
      Array.prototype.forEach.call(row.querySelectorAll('td'), function (cell, ci) {
        if (heads[ci]) cell.setAttribute('data-label', heads[ci]);
      });
    });
    if (!table.parentElement.classList.contains('scroll')) {
      var wrap = document.createElement('div');
      wrap.className = 'scroll table-scroll';
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    }
  }

  function enhance(root) {
    (root || document).querySelectorAll('input,select,textarea').forEach(enhanceField);
    (root || document).querySelectorAll('table').forEach(labelTable);
  }

  function installSheet(appName) {
    var old = document.getElementById('adraInstallSheet');
    if (old) old.remove();
    var ua = navigator.userAgent;
    var inApp = /WhatsApp|Instagram|FBAN|FBAV|Twitter|Snapchat|TikTok/.test(ua);
    var steps;
    if (inApp) steps = '<li>افتح هذا الرابط في متصفح ' + (isIOS() ? 'Safari' : 'Chrome') +
      ' من قائمة النقاط الثلاث (فتح في المتصفح).</li><li>ثم اضغط زر التثبيت هناك.</li>';
    else if (isIOS()) steps = '<li>اضغط زر المشاركة <b>⬆</b> أسفل شاشة Safari.</li>' +
      '<li>مرّر واختر <b>«إضافة إلى الشاشة الرئيسية»</b>.</li>' +
      '<li>اضغط <b>«إضافة»</b> — ستظهر أيقونة ' + appName + ' على شاشتك.</li>';
    else steps = '<li>اضغط قائمة النقاط الثلاث <b>⋮</b> في Chrome.</li>' +
      '<li>اختر <b>«تثبيت التطبيق»</b> أو «الإضافة إلى الشاشة الرئيسية».</li>' +
      '<li>أكّد التثبيت — ستظهر أيقونة ' + appName + ' على شاشتك.</li>';
    var sheet = document.createElement('div');
    sheet.id = 'adraInstallSheet';
    sheet.className = 'adra-install-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.innerHTML = '<div class="adra-install-card"><h2>تثبيت ' + appName + ' على جوالك</h2>' +
      '<ol>' + steps + '</ol>' +
      '<p>بعد التثبيت يفتح كتطبيق بأيقونته، وتعمل الإشعارات والموقع والكاميرا بإذنك من داخل التطبيق.</p>' +
      '<button type="button" class="big adra-install-close">حسناً</button></div>';
    document.body.appendChild(sheet);
    var close = function () { sheet.remove(); };
    sheet.querySelector('.adra-install-close').onclick = close;
    sheet.addEventListener('click', function (e) { if (e.target === sheet) close(); });
    sheet.querySelector('.adra-install-close').focus();
  }

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferredInstall = e;
    document.querySelectorAll('[data-install-app]').forEach(function (b) { b.hidden = false; });
  });
  window.addEventListener('appinstalled', function () {
    deferredInstall = null;
    document.querySelectorAll('[data-install-app]').forEach(function (b) { b.hidden = true; });
  });

  function bindInstall() {
    document.querySelectorAll('[data-install-app]').forEach(function (btn) {
      if (isStandalone()) { btn.hidden = true; return; }
      btn.hidden = false;
      btn.addEventListener('click', async function () {
        if (deferredInstall) {
          deferredInstall.prompt();
          var choice = await deferredInstall.userChoice.catch(function () { return null; });
          deferredInstall = null;
          if (choice && choice.outcome === 'accepted') btn.hidden = true;
          return;
        }
        installSheet(btn.getAttribute('data-install-app') || 'أدرى');
      });
    });
  }

  /* Keep the focused field visible above the Android/iOS keyboard without
     hiding the always-visible bottom navigation. */
  document.addEventListener('focusin', function (e) {
    if (!/INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    setTimeout(function () {
      try { e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (err) {}
    }, 280);
  });
  if (window.visualViewport) {
    var setVvh = function () {
      document.documentElement.style.setProperty('--vvh', window.visualViewport.height + 'px');
    };
    window.visualViewport.addEventListener('resize', setVvh);
    setVvh();
  }
  window.addEventListener('orientationchange', function () {
    setTimeout(function () { window.dispatchEvent(new Event('resize')); }, 250);
  });

  function init() {
    enhance(document);
    bindInstall();
    if ('MutationObserver' in window) {
      var queued = false;
      new MutationObserver(function () {
        if (queued) return;
        queued = true;
        requestAnimationFrame(function () { queued = false; enhance(document); });
      }).observe(document.body, { childList: true, subtree: true });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
