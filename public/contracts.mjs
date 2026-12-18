const form = document.getElementById('form'), job = document.getElementById('job'), file = document.getElementById('file');
const statusEl = document.getElementById('status'), list = document.getElementById('files'), gate = document.getElementById('gate');
const TYPES = { pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
const say = (text, error = false) => { statusEl.textContent = text; statusEl.dataset.error = String(error); };

async function api(body) {
  const response = await fetch('/api/contracts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) gate.hidden = false;
  if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
  return data;
}
const secure = value => { try { return new URL(value).protocol === 'https:'; } catch { return false; } };
const jobId = () => { const value = job.value.trim(); if (!/^[A-Za-z0-9]{10,40}$/.test(value)) throw new Error('Enter the GHL opportunity id of the contract job.'); return value; };

async function show() {
  const data = await api({ action: 'list', jobId: jobId() });
  list.replaceChildren();
  const rows = Array.isArray(data.contracts) ? data.contracts : [];
  if (!rows.length) { say('No contract files for this job yet.'); return; }
  say(rows.length + ' file' + (rows.length === 1 ? '' : 's') + ' for this job.');
  for (const row of rows) {
    const item = document.createElement('li');
    item.textContent = (row.fileName || 'file') + ' · ' + (Number.isFinite(row.size) ? Math.ceil(row.size / 1024) + ' KB' : '') + ' · ' + (row.uploadedAt ? new Date(row.uploadedAt).toLocaleString() : '');
    const open = document.createElement('button'); open.type = 'button'; open.textContent = 'Open';
    open.addEventListener('click', async () => {
      try { const link = await api({ action: 'link', jobId: jobId(), uploadId: row.id }); if (!secure(link.url)) throw new Error('Unusable link.'); window.open(link.url, '_blank', 'noopener,noreferrer'); }
      catch (error) { say(error.message, true); }
    });
    item.append(open); list.append(item);
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = document.getElementById('upload'); button.disabled = true;
  try {
    const picked = file.files[0];
    if (!picked) throw new Error('Pick a file.');
    const type = TYPES[picked.name.split('.').pop().toLowerCase()];
    if (!type) throw new Error('Only PDF and Word (.docx) files are accepted.');
    const id = jobId();
    say('Preparing upload...');
    const begin = await api({ action: 'begin', jobId: id, fileName: picked.name, contentType: type, size: picked.size });
    if (!secure(begin.putUrl)) throw new Error('Unusable upload link.');
    say('Uploading ' + picked.name + '...');
    const put = await fetch(begin.putUrl, { method: 'PUT', headers: begin.headers || {}, body: picked, signal: AbortSignal.timeout(300000) });
    if (!put.ok) throw new Error('The upload to storage failed (' + put.status + '). Nothing was saved.');
    await api({ action: 'complete', jobId: id, uploadId: begin.uploadId });
    form.reset(); job.value = id;
    await show();
    say('Uploaded.');
  } catch (error) { say(error.message, true); } finally { button.disabled = false; }
});
document.getElementById('refresh').addEventListener('click', () => show().catch(error => say(error.message, true)));
