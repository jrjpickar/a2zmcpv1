// Browsers block window.confirm and window.prompt inside another site's frame, such as a HighLevel Custom Page.
// These use a page dialog instead, so they work the same in and out of a frame. Text nodes only.
function open(message, value) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'ask-dialog';
    const form = document.createElement('form');
    form.method = 'dialog';
    const text = document.createElement('p');
    text.textContent = message;
    text.id = 'ask-dialog-text';
    dialog.setAttribute('aria-labelledby', text.id);
    const input = value === undefined ? null : Object.assign(document.createElement('input'), { value, maxLength: 200 });
    input?.setAttribute('aria-labelledby', text.id);
    const actions = document.createElement('div');
    actions.className = 'actions';
    const ok = Object.assign(document.createElement('button'), { type: 'submit', value: 'ok', className: 'primary', textContent: input ? 'Save' : 'Continue' });
    const cancel = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Cancel' });
    cancel.onclick = () => dialog.close('');
    actions.append(ok, cancel);
    form.append(...[text, input, actions].filter(Boolean));
    dialog.append(form);
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'ok' ? (input ? input.value : true) : (input ? null : false));
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    if (input) input.select(); else cancel.focus();
  });
}
export const askConfirm = message => open(message);
export const askText = (message, value = '') => open(message, value);
