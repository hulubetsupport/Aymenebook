$('wallet').onclick = () => {
  let m = '';
  $('sheet').innerHTML = `
    <div class="sheet-handle"></div>
    <div class="sheet-head"><h2>${t('addFundTitle')}</h2><button class="sheet-x" id="xBtn" type="button">${ICO.closeX}</button></div>
    <div class="sheet-sub">${ICO.wallet}<span>${t('walletBal')}: <strong id="sheetBal" style="color:var(--brand)">${balance} ETB</strong></span></div>
    <div class="sheet-label">${t('choose')}</div>
    <div id="pay">${payButtonsHtml(false)}</div>
    <div id="info" class="acc-box" hidden><small>${t('send')}</small><div class="acc"><span id="acc"></span><button id="copy" class="btn-copy" type="button">${ICO.copy}<span>${t('copy')}</span></button></div></div>
    <input id="am" class="s-input" type="number" min="10" placeholder="${lang === 'am' ? 'የላኩት መጠን (ETB)' : 'Amount you sent (ETB)'}">
    <input id="tx" class="s-input" placeholder="${t('tx')}" autocapitalize="characters">
    <button class="btn-main" id="go" type="button">${ICO.shield}<span>${t('check')}</span></button>
    <p id="msg" role="status"></p><button id="close" class="btn-ghost" type="button">${t('close')}</button>
  `;
  openSheet(); $('close').onclick = $('xBtn').onclick = closeSheet;
  $('pay').onclick = e => {
    const btn = e.target.closest('[data-m]'); if (!btn) return;
    const x = getAllowedMethods().find(y => y.id === btn.dataset.m); if (!x) return;
    m = x.id; $('acc').textContent = x.account; $('info').hidden = false;
    [...$('pay').children].forEach(c => c.classList.toggle('on', c === btn));
  };
  $('copy').onclick = () => navigator.clipboard.writeText($('acc').textContent).then(() => { $('copy').innerHTML = `${ICO.check}<span>${t('copied')}</span>`; });
  $('go').onclick = async () => {
    const go = $('go'), msg = $('msg'); go.disabled = true; msg.textContent = t('wait');
    try {
      const res = await call('fund', { method: m, amount: $('am').value, txid: $('tx').value });
      if (typeof res.balance === 'number') balance = res.balance;
      if ($('sheetBal')) $('sheetBal').textContent = balance + ' ETB';
      if ($('walletTxt')) $('walletTxt').textContent = balance + ' ETB';
      await load();
      if ($('sheetBal')) $('sheetBal').textContent = balance + ' ETB';
      msg.textContent = `✅ +${res.added || $('am').value} ETB → ${balance} ETB`;
    } catch (e) {
      msg.textContent = T[lang][e] || t('err');
      go.disabled = false;
    }
  };
};
