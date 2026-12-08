/* global sn, icon, $ */
'use strict';

// Status-bar notice for app updates (lib/updater.js does the work in the main process).
function showUpdate(s) {
  const n = $('#sb-update');
  const show = (title, onclick, ...kids) => { n.hidden = false; n.title = title; n.onclick = onclick; n.replaceChildren(...kids); };
  if (s.status === 'downloading') show(`Downloading SN Editor ${s.available}`, null, icon('loading', 'codicon-modifier-spin'), `Update ${s.progress ? `${s.progress}%` : '…'}`);
  else if (s.status === 'ready') show(`Version ${s.available} is ready. Click to restart and install it.`, () => sn.updates.install(), icon('arrow-circle-up'), `Restart to update to ${s.available}`);
  else if (s.status === 'available') show(`Version ${s.available} is available. Click to open the download page.`, () => sn.updates.open(), icon('arrow-circle-up'), `Update ${s.available} available`);
  else n.hidden = true;
}
sn.updates.onState(showUpdate);
sn.updates.state().then(showUpdate).catch(() => {});
